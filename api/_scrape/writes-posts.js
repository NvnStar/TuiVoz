/** Scrape writes: thread replies, reactions, DM replies and post/DM-message edits. */

import { decodeEntities } from './base.js';
import { challengeOrFail, cookieJarFrom, fail, hasForumSession, htmlErrorText, writeDoc, writeError, writeFailure, writePost, xfTokenFrom } from './http.js';
import { parseThread } from './parsers-thread.js';
import { parseConversation } from './parsers-account.js';
import { attachUploadFields } from './writes-attachments.js';

// The quick reply form carries both the slugged action and the CSRF token.
export function quickReplyAction(html) {
  let action = '';
  for (const m of String(html).matchAll(/<form\b[^>]*action="([^"]*\/add-reply)"[^>]*>/gi)) {
    const tag = m[0];
    if (/js-quickReply|quick-reply/.test(tag)) return decodeEntities(m[1]);
    if (!action) action = decodeEntities(m[1]);
  }
  return action;
}

// A reply answers with redirect /p/<id>/ (or #post-<id>, /posts/<id>); the quick reply
// html block (object with .content) carries data-content="post-<id>".
export function postIdFromTarget(target) {
  const s = String(target || '');
  const m = /\/(?:posts?|p)\/(\d+)(?:[/?#]|$)/.exec(s) || /#?post-(\d+)/.exec(s);
  return m ? Number(m[1]) : 0;
}

export function postIdFromHtml(payload) {
  const html = typeof payload?.html === 'string' ? payload.html : (payload?.html?.content || '');
  if (!html) return 0;
  const ids = [...String(html).matchAll(/data-content="post-(\d+)"/g)].map((mm) => Number(mm[1]));
  return ids.length ? Math.max(...ids) : 0;
}

// POST /posts/ — reply to a thread through its quick reply form.
export async function scrapeReply({ site, request, threadId, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để trả lời.');
  }
  const message = String(body?.message ?? '');
  if (!message.trim()) return fail(400, 'empty_message', 'Nội dung trả lời trống.');
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/t/${threadId}/`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  if (/\/login(\/|\?|$)/.test(page.url || '')) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để trả lời.');
  }
  const action = quickReplyAction(page.text);
  const token = xfTokenFrom(page.text);
  if (!action || !token) {
    return fail(403, 'scrape_write_denied', 'Chủ đề này không cho trả lời (đã khoá hoặc tài khoản thiếu quyền).');
  }
  const payload = {
    message,
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: new URL(page.url).pathname,
  };
  attachUploadFields(payload, body?.attachment_key, { thread_id: threadId });
  const res = await writePost(site, action, payload, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  const target = String(res.json?.redirect || res.json?._redirect || res.json?.location || res.location || '');
  let postId = postIdFromTarget(target) || postIdFromHtml(res.json);
  if (!postId) {
    // Answer carried no id: take the thread's newest post if fresh. XF updates the
    // reply counter in a background job, so the new post may be on last_page + 1.
    const fresh = await writeDoc(site, `/t/${threadId}/`, jar);
    const lastPage = Number(parseThread(fresh.text, threadId).pagination?.last_page) || 1;
    for (const candidate of [lastPage, lastPage + 1]) {
      const doc = candidate > 1 ? await writeDoc(site, `/t/${threadId}/page-${candidate}`, jar) : fresh;
      const tail = parseThread(doc.text, threadId).posts;
      const newest = tail[tail.length - 1] || null;
      if (newest && newest.post_date && Math.floor(Date.now() / 1000) - Number(newest.post_date) < 600) {
        postId = newest.post_id;
        break;
      }
    }
  }
  if (!postId) return fail(502, 'scrape_write_failed', 'voz.vn đã nhận trả lời nhưng không đọc được bài mới.');
  const back = await writeDoc(site, `/p/${postId}/`, jar);
  const threadFromUrl = Number(/\/t\/(?:[^/"]*\.)?(\d+)/.exec(back.url || '')?.[1]) || threadId;
  const parsed = parseThread(back.text, threadFromUrl);
  const post = parsed.posts.find((p) => p.post_id === postId) || null;
  if (!post) return fail(502, 'scrape_write_failed', 'Đã gửi trả lời nhưng không đọc lại được bài mới.');
  // The permalink resolves to /page-N: trust it for navigation when counters lag.
  const pageFromUrl = Number(/\/page-(\d+)/.exec(back.url || '')?.[1]) || 0;
  const pagination = { ...parsed.pagination };
  if (pageFromUrl) {
    pagination.current_page = pageFromUrl;
    pagination.last_page = Math.max(Number(pagination.last_page) || 1, pageFromUrl);
  }
  return { ok: true, status: 200, payload: { post, pagination } };
}

// POST /posts/{id}/react — voz's reaction endpoint (POST /p/{id}/react?reaction_id=N).
export async function scrapeReact({ site, request, postId, body, query }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để thả cảm xúc.');
  }
  const reactionId = Number(body?.reaction_id ?? query?.reaction_id) || 0;
  if (!reactionId) return fail(400, 'missing_reaction', 'Thiếu reaction_id.');
  const jar = cookieJarFrom(request);
  const home = await writeDoc(site, '/', jar);
  const bad = challengeOrFail(home, request);
  if (bad) return bad;
  const token = xfTokenFrom(home.text);
  if (!token) return fail(502, 'scrape_write_failed', 'Không lấy được mã CSRF của voz.vn.');
  const res = await writePost(site, `/p/${postId}/react?reaction_id=${reactionId}`, {
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: '/',
  }, jar, `${site}/`);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  if (!res.json || typeof res.json !== 'object') {
    return fail(502, 'scrape_write_failed', 'voz.vn không trả về kết quả cảm xúc (có thể bị Cloudflare chặn).');
  }
  // Picking the same reaction again removes it; XF then answers reactionId 0.
  const newReactionId = Number(res.json.reactionId) || 0;
  return {
    ok: true,
    status: 200,
    payload: {
      success: true,
      action: newReactionId > 0 ? 'insert' : 'delete',
      reaction_id: newReactionId,
      post_id: postId,
    },
  };
}

// POST /conversation-messages/ — reply inside a direct message conversation.
export async function scrapeConversationReply({ site, request, conversationId, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để gửi tin nhắn.');
  }
  const message = String(body?.message ?? '');
  if (!message.trim()) return fail(400, 'empty_message', 'Nội dung tin nhắn trống.');
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/direct-messages/${conversationId}/`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  if (/\/login(\/|\?|$)/.test(page.url || '')) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để gửi tin nhắn.');
  }
  const action = quickReplyAction(page.text);
  const token = xfTokenFrom(page.text);
  if (!action || !token) return fail(403, 'scrape_write_denied', 'Hội thoại này không cho trả lời.');
  const payload = {
    message,
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: new URL(page.url).pathname,
  };
  const res = await writePost(site, action, payload, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  const inserted = String(res.json?.html || '');
  const ids = [...inserted.matchAll(/(?:convMessage-|data-content="message-)(\d+)/g)].map((mm) => Number(mm[1]));
  const messageId = ids.length ? Math.max(...ids) : 0;
  // Read the conversation back (last page) for the stored message object.
  let back = await writeDoc(site, `/direct-messages/${conversationId}/`, jar);
  let parsed = parseConversation(back.text, conversationId);
  const lastPage = Number(parsed.pagination?.last_page) || 1;
  if (lastPage > 1) {
    back = await writeDoc(site, `/direct-messages/${conversationId}/page-${lastPage}`, jar);
    parsed = parseConversation(back.text, conversationId);
  }
  const stored = (messageId && parsed.messages.find((msg) => msg.message_id === messageId))
    || parsed.messages[parsed.messages.length - 1]
    || null;
  if (!stored) return fail(502, 'scrape_write_failed', 'Đã gửi tin nhắn nhưng không đọc lại được.');
  return { ok: true, status: 200, payload: { message: stored, pagination: parsed.pagination } };
}

// POST /posts/{id}/ — edit an own post through voz's edit form (GET /posts/{id}/edit).
export async function scrapeEditPost({ site, request, postId, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để sửa bài viết.');
  }
  const message = String(body?.message ?? '');
  if (!message.trim()) return fail(400, 'empty_message', 'Nội dung bài viết trống.');
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/posts/${postId}/edit`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  if (/\/login(\/|\?|$)/.test(page.url || '')) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để sửa bài viết.');
  }
  // The edit page's form action is /p/<id>/edit and carries the CSRF token.
  const formAction = /<form\b[^>]*action="([^"]*\/edit)"[^>]*>/i.exec(page.text)?.[1] || '';
  const token = xfTokenFrom(page.text);
  if (!formAction || !token) {
    const why = htmlErrorText(page.text);
    return fail(403, 'scrape_write_denied', why || 'Không sửa được bài viết này (hết hạn sửa hoặc không phải bài của bạn).');
  }
  const editPayload = {
    message,
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: `/posts/${postId}/edit`,
  };
  // A thread's first post edits through the thread form: it needs its title + prefix,
  // otherwise voz rejects the save with "Nhập tiêu đề hợp lệ.".
  const titleInput = /<input\b[^>]*name="title"[^>]*>/.exec(page.text)?.[0] || '';
  if (titleInput) {
    const currentTitle = decodeEntities(/\bvalue="([^"]*)"/.exec(titleInput)?.[1] || '');
    const nextTitle = String(body?.title ?? '').trim() || currentTitle;
    if (nextTitle) editPayload.title = nextTitle;
    const prefixBlock = /<select\b[^>]*name="prefix_id"[^>]*>([\s\S]*?)<\/select>/.exec(page.text)?.[1] || '';
    if (prefixBlock) {
      const selected = /<option\b[^>]*value="(\d+)"[^>]*selected\b[^>]*>/.exec(prefixBlock)?.[1];
      const wanted = body?.prefix_id !== undefined ? Number(body.prefix_id) : Number(selected || 0);
      if (wanted > 0) editPayload.prefix_id = wanted;
    }
  }
  attachUploadFields(editPayload, body?.attachment_key, { post_id: postId });
  const res = await writePost(site, decodeEntities(formAction), editPayload, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  const back = await writeDoc(site, `/p/${postId}/`, jar);
  const threadId = Number(/\/t\/(?:[^/"]*\.)?(\d+)/.exec(back.url || '')?.[1]) || 0;
  const parsed = parseThread(back.text, threadId);
  const post = parsed.posts.find((p) => p.post_id === postId) || null;
  if (!post) return fail(502, 'scrape_write_failed', 'Đã sửa bài viết nhưng không đọc lại được.');
  const pageFromUrl = Number(/\/page-(\d+)/.exec(back.url || '')?.[1]) || 0;
  const pagination = { ...parsed.pagination };
  if (pageFromUrl) {
    pagination.current_page = pageFromUrl;
    pagination.last_page = Math.max(Number(pagination.last_page) || 1, pageFromUrl);
  }
  return { ok: true, status: 200, payload: { post, pagination } };
}

// ── Post delete + DM message edit ───────────────────────────────────────────

// DELETE /posts/{id} — voz deletes via POST /p/{id}/delete + that page's token.
export async function scrapeDeletePost({ site, request, postId }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xoá bài viết.');
  }
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/p/${postId}/`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const token = xfTokenFrom(page.text);
  if (!token || /data-template="error"/.test(page.text)) {
    return fail(403, 'scrape_write_denied', htmlErrorText(page.text) || 'Không xoá được bài viết này.');
  }
  const res = await writePost(site, `/p/${postId}/delete`, {
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: `/p/${postId}/`,
  }, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  return { ok: true, status: 200, payload: { success: true, deleted: true, post_id: postId } };
}

// POST /conversation-messages/{id} — edit a DM message via /direct-messages/replies/{id}/edit.
export async function scrapeEditConversationMessage({ site, request, messageId, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để sửa tin nhắn.');
  }
  const message = String(body?.message ?? '');
  if (!message.trim()) return fail(400, 'empty_message', 'Nội dung tin nhắn trống.');
  const jar = cookieJarFrom(request);
  const editPath = `/direct-messages/replies/${messageId}/edit`;
  const page = await writeDoc(site, editPath, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const token = xfTokenFrom(page.text);
  if (!token || !/data-template="conversation_message_edit"/.test(page.text)) {
    return fail(403, 'scrape_write_denied', htmlErrorText(page.text) || 'Không sửa được tin nhắn này (quá hạn hoặc không phải tin của bạn).');
  }
  const res = await writePost(site, editPath, {
    message,
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: editPath,
  }, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  // The reply redirect points at /direct-messages/replies/<id>/ which resolves to the
  // conversation page; read it back so the stored message is returned.
  const target = String(res.json?.redirect || res.json?._redirect || res.location || '');
  let doc = null;
  if (target) {
    try {
      doc = await writeDoc(site, new URL(target, site).pathname, jar);
    } catch {
      doc = null;
    }
  }
  const convId = Number(/\/direct-messages\/(?:[^/"]*\.)?(\d+)/.exec(doc?.url || '')?.[1]) || 0;
  const parsed = doc ? parseConversation(doc.text, convId) : { messages: [], pagination: null };
  const stored = parsed.messages.find((msg) => msg.message_id === messageId)
    || {
      message_id: messageId,
      conversation_id: convId,
      message,
      message_parsed: '',
      last_edit_date: Math.floor(Date.now() / 1000),
    };
  return { ok: true, status: 200, payload: { message: stored, pagination: parsed.pagination } };
}
