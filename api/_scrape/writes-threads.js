/** Scrape writes: new thread, watch/bookmark/mark-read, DM create/leave, report, warn, thread edit/delete/move. */

import { decodeEntities } from './base.js';
import { challengeOrFail, cookieJarFrom, fail, hasForumSession, htmlErrorText, writeDoc, writeError, writeFailure, writePost, xfTokenFrom } from './http.js';
import { parseThread } from './parsers-thread.js';
import { parseConversation } from './parsers-account.js';
import { parseUserProfile } from './parsers-profile.js';
import { postIdFromTarget } from './writes-posts.js';
import { attachUploadFields } from './writes-attachments.js';

// POST /threads/ — create a thread through voz's "Đăng chủ đề" form.
export async function scrapeCreateThread({ site, request, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để đăng chủ đề.');
  }
  const nodeId = Number(body?.node_id) || 0;
  const title = String(body?.title ?? '').trim();
  const message = String(body?.message ?? '');
  if (!nodeId) return fail(400, 'missing_node', 'Thiếu node_id.');
  if (!title) return fail(400, 'empty_title', 'Tiêu đề chủ đề trống.');
  if (!message.trim()) return fail(400, 'empty_message', 'Nội dung bài viết trống.');
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/forums/${nodeId}/post-thread`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  if (/\/login(\/|\?|$)/.test(page.url || '')) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để đăng chủ đề.');
  }
  const formAction = /<form\b[^>]*action="([^"]*\/post-thread)"[^>]*>/i.exec(page.text)?.[1] || '';
  const token = xfTokenFrom(page.text);
  if (!formAction || !token) {
    return fail(403, 'scrape_write_denied', htmlErrorText(page.text) || 'Bạn không có quyền đăng chủ đề ở chuyên mục này.');
  }
  const payload = {
    title,
    message,
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: new URL(page.url).pathname,
  };
  const prefixId = Number(body?.prefix_id);
  if (prefixId > 0) payload.prefix_id = prefixId;
  if (body?.attachment_key) {
    attachUploadFields(payload, body.attachment_key, { node_id: nodeId });
  } else {
    const hash = /name="attachment_hash"\s+value="([^"]+)"/.exec(page.text)?.[1] || '';
    const combined = /name="attachment_hash_combined"\s+value="([^"]+)"/.exec(page.text)?.[1] || '';
    if (hash) payload.attachment_hash = hash;
    if (combined) payload.attachment_hash_combined = decodeEntities(combined);
  }
  const res = await writePost(site, decodeEntities(formAction), payload, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  const target = String(res.json?.redirect || res.json?._redirect || res.location || '');
  let threadId = Number(/\/t\/(?:[^/"]*\.)?(\d+)/.exec(target)?.[1]) || 0;
  if (!threadId) {
    // Some builds redirect to the first post (/p/<id>/); resolve through it.
    const pid = postIdFromTarget(target);
    if (pid) {
      const back = await writeDoc(site, `/p/${pid}/`, jar);
      threadId = Number(/\/t\/(?:[^/"]*\.)?(\d+)/.exec(back.url || '')?.[1]) || 0;
    }
  }
  if (!threadId) return fail(502, 'scrape_write_failed', 'voz.vn đã nhận chủ đề mới nhưng không đọc được đường dẫn.');
  const threadDoc = await writeDoc(site, `/t/${threadId}/`, jar);
  const parsed = parseThread(threadDoc.text, threadId);
  return { ok: true, status: 200, payload: { thread: parsed.thread, pagination: parsed.pagination } };
}

// ── Remaining writes: watch, bookmark, mark-read, alerts, DM create/leave, report, thread edit/delete/move, warn ──

export function watchButton(html) {
  const m = /<a\b[^>]*href="(\/t\/[^"]+\/watch)"[^>]*>[\s\S]{0,160}?<span[^>]*>\s*([^<]+)</.exec(html)
    || /<a\b[^>]*href="(\/t\/[^"]+\/watch)"[^>]*>([^<]+)</.exec(html);
  if (!m) return { href: '', watching: false };
  return { href: decodeEntities(m[1]), watching: /ngừng/i.test(decodeEntities(m[2])) };
}

export function threadSlugPath(html) {
  return /\/t\/([^"\/\s]+\.\d+)\//.exec(String(html))?.[1] || '';
}

// POST /voz/threads/{id}/watch {state: 'watch'|'unwatch'} — voz toggles /t/<slug>/watch
// (stop=1 to unwatch, plain POST to watch) and answers {status:'ok', switchKey}.
export async function scrapeWatchThread({ site, request, threadId, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để theo dõi chủ đề.');
  }
  const want = body?.state ? String(body.state) === 'watch' : body?.watch !== false;
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/t/${threadId}/`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const { href, watching } = watchButton(page.text);
  if (!href) return fail(403, 'scrape_write_denied', 'Không thấy nút theo dõi trên chủ đề này.');
  const state = want ? 'watch' : 'unwatch';
  if (watching === want) return { ok: true, status: 200, payload: { success: true, state } };
  const token = xfTokenFrom(page.text);
  if (!token) return fail(403, 'scrape_write_denied', 'Không lấy được mã CSRF của voz.vn.');
  const payload = { _xfToken: token, _xfResponseType: 'json', _xfWithData: 1, _xfRequestUri: `/t/${threadId}/` };
  if (!want) payload.stop = 1;
  const res = await writePost(site, href, payload, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  return { ok: true, status: 200, payload: { success: true, state } };
}

// POST /voz/posts/{id}/bookmark {state: 'bookmark'|'unbookmark'}.
// voz: POST /p/<id>/bookmark (JSON _xfToken + message) saves; ?delete=1 removes.
// Answer carries switchKey 'bookmarked'|'bookmarkremoved'.
export async function scrapeBookmarkPost({ site, request, postId, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để đánh dấu bài viết.');
  }
  const want = body?.state ? String(body.state) === 'bookmark' : body?.bookmark !== false;
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/p/${postId}/`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const token = xfTokenFrom(page.text);
  if (!token) return fail(403, 'scrape_write_denied', 'Không lấy được mã CSRF của voz.vn.');
  const target = `/p/${postId}/bookmark${want ? '' : '?delete=1'}`;
  const res = await writePost(site, target, {
    message: '',
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: `/p/${postId}/`,
  }, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  return { ok: true, status: 200, payload: { success: true, state: want ? 'bookmark' : 'unbookmark' } };
}

// POST /threads/{id}/mark-read — voz marks a thread read with the thread's token.
export async function scrapeMarkThreadRead({ site, request, threadId, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để đánh dấu đã đọc.');
  }
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/t/${threadId}/`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const slug = threadSlugPath(page.text);
  const token = xfTokenFrom(page.text);
  if (slug && token) {
    // Best effort: voz may answer 404/405 for some accounts; read state is cosmetic.
    await writePost(site, `/t/${slug}/mark-read`, {
      date: Number(body?.date) || Math.floor(Date.now() / 1000),
      _xfToken: token,
      _xfResponseType: 'json',
      _xfWithData: 1,
      _xfRequestUri: `/t/${threadId}/`,
    }, jar, page.url);
  }
  return { ok: true, status: 200, payload: { success: true } };
}

// POST /conversations/{id}/mark-read — opening the conversation page marks it read.
export async function scrapeMarkConversationRead({ site, request, conversationId }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để đánh dấu đã đọc.');
  }
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/direct-messages/${conversationId}/`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  return { ok: true, status: 200, payload: { success: true } };
}

// POST /alerts/{id}/mark — voz's HTML only offers "mark all alerts read".
export async function scrapeMarkAlert({ site, request, alertId }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để đánh dấu thông báo.');
  }
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, '/account/alerts', jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const token = xfTokenFrom(page.text);
  if (token) {
    await writePost(site, '/account/alerts/mark-read', {
      _xfToken: token,
      _xfResponseType: 'json',
      _xfWithData: 1,
      _xfRequestUri: '/account/alerts',
    }, jar, page.url);
  }
  return { ok: true, status: 200, payload: { success: true, alert_id: Number(alertId) || 0 } };
}

// POST /conversations/ {recipient_ids, title, message} — voz's /direct-messages/add form.
export async function scrapeCreateConversation({ site, request, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để tạo hội thoại.');
  }
  const title = String(body?.title ?? '').trim();
  const message = String(body?.message ?? '');
  let ids = body?.recipient_ids ?? body?.recipients ?? [];
  if (!Array.isArray(ids)) ids = [ids];
  ids = ids.map((v) => Number(v)).filter((v) => v > 0);
  if (!ids.length) return fail(400, 'missing_recipients', 'Thiếu người nhận.');
  if (!message.trim()) return fail(400, 'empty_message', 'Nội dung tin nhắn trống.');
  const jar = cookieJarFrom(request);
  const recipients = [];
  for (const uid of ids) {
    const mp = await writeDoc(site, `/members/${uid}/`, jar);
    const fromUrl = /\/u\/([^/"]+)\.\d+\//.exec(mp.url || '')?.[1];
    const name = fromUrl ? decodeURIComponent(fromUrl) : (parseUserProfile(mp.text, uid).username || '');
    if (name) recipients.push(name);
  }
  if (!recipients.length) return fail(404, 'recipients_not_found', 'Không tìm thấy người nhận.');
  const page = await writeDoc(site, '/direct-messages/add', jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const formAction = /<form\b[^>]*action="([^"]*\/direct-messages\/add)"[^>]*>/i.exec(page.text)?.[1] || '/direct-messages/add';
  const token = xfTokenFrom(page.text);
  if (!token) return fail(403, 'scrape_write_denied', 'Không lấy được mã CSRF của voz.vn.');
  const res = await writePost(site, decodeEntities(formAction), {
    recipients: recipients.join(', '),
    title,
    message,
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: '/direct-messages/add',
  }, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  const target = String(res.json?.redirect || res.json?._redirect || res.location || '');
  const convId = Number(/\/direct-messages\/(?:[^/"]*\.)?(\d+)/.exec(target)?.[1]) || 0;
  if (!convId) return fail(502, 'scrape_write_failed', 'Đã tạo hội thoại nhưng không đọc được đường dẫn.');
  const back = await writeDoc(site, `/direct-messages/${convId}/`, jar);
  const parsed = parseConversation(back.text, convId);
  return { ok: true, status: 200, payload: { conversation: parsed.conversation, messages: parsed.messages, pagination: parsed.pagination } };
}

// DELETE /conversations/{id}/ — voz's /direct-messages/<slug>/leave.
export async function scrapeLeaveConversation({ site, request, conversationId }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để rời hội thoại.');
  }
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/direct-messages/${conversationId}/`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const href = /href="(\/direct-messages\/[^"]+\/leave)"/.exec(page.text)?.[1];
  if (!href) return fail(403, 'scrape_write_denied', 'Không thấy nút rời hội thoại.');
  const token = xfTokenFrom(page.text);
  if (!token) return fail(403, 'scrape_write_denied', 'Không lấy được mã CSRF của voz.vn.');
  const res = await writePost(site, decodeEntities(href), {
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: `/direct-messages/${conversationId}/`,
  }, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  return { ok: true, status: 200, payload: { success: true, conversation_id: conversationId } };
}

// POST /voz/posts/{id}/report {message} — voz's /posts/<id>/report overlay.
export async function scrapeReportPost({ site, request, postId, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để báo cáo bài viết.');
  }
  const message = String(body?.message ?? '').trim();
  if (!message) return fail(400, 'empty_message', 'Chưa nhập nội dung báo cáo.');
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/posts/${postId}/report`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const formAction = /<form\b[^>]*action="([^"]*\/report)"[^>]*>/i.exec(page.text)?.[1] || `/posts/${postId}/report`;
  const token = xfTokenFrom(page.text);
  if (!token) return fail(403, 'scrape_write_denied', 'Không lấy được mã CSRF của voz.vn.');
  const res = await writePost(site, decodeEntities(formAction), {
    message,
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: `/posts/${postId}/report`,
  }, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  return { ok: true, status: 200, payload: { success: true } };
}

// POST /threads/{id}/ — edit a thread's title / prefix via /threads/<id>/edit.
export async function scrapeEditThread({ site, request, threadId, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để sửa chủ đề.');
  }
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/threads/${threadId}/edit`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const formAction = /<form\b[^>]*action="([^"]*\/edit)"[^>]*>/i.exec(page.text)?.[1] || '';
  const token = xfTokenFrom(page.text);
  if (!formAction || !token) {
    return fail(403, 'scrape_write_denied', htmlErrorText(page.text) || 'Không sửa được chủ đề này.');
  }
  // The form's select carries the current prefix; without it voz clears the prefix.
  const titleTag = /<input\b[^>]*name="title"[^>]*>/.exec(page.text)?.[0] || '';
  const keepTitle = decodeEntities(/\bvalue="([^"]*)"/.exec(titleTag)?.[1] || '');
  const prefixBlock = /<select\b[^>]*name="prefix_id"[^>]*>([\s\S]*?)<\/select>/.exec(page.text)?.[1] || '';
  const selectedPrefix = /<option\b[^>]*value="(\d+)"[^>]*selected\b[^>]*>/.exec(prefixBlock)?.[1];
  const payload = {
    title: String(body?.title ?? '').trim() || keepTitle,
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: `/threads/${threadId}/edit`,
  };
  const wantedPrefix = body?.prefix_id !== undefined ? Number(body.prefix_id) : Number(selectedPrefix || 0);
  if (wantedPrefix > 0) payload.prefix_id = wantedPrefix;
  const res = await writePost(site, decodeEntities(formAction), payload, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  const threadDoc = await writeDoc(site, `/t/${threadId}/`, jar);
  const parsed = parseThread(threadDoc.text, threadId);
  return { ok: true, status: 200, payload: { thread: parsed.thread } };
}

// DELETE /threads/{id}/ — voz's /threads/<id>/delete overlay.
export async function scrapeDeleteThread({ site, request, threadId }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xoá chủ đề.');
  }
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/threads/${threadId}/delete`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const formAction = /<form\b[^>]*action="([^"]*\/delete)"[^>]*>/i.exec(page.text)?.[1] || '';
  const token = xfTokenFrom(page.text);
  if (!formAction || !token) {
    return fail(403, 'scrape_write_denied', htmlErrorText(page.text) || 'Không xoá được chủ đề này.');
  }
  const res = await writePost(site, decodeEntities(formAction), {
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: `/threads/${threadId}/delete`,
  }, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  return { ok: true, status: 200, payload: { success: true, thread_id: threadId } };
}

// POST /threads/{id}/move — mod tool: overlay /threads/<id>/move, form field node_id.
export async function scrapeMoveThread({ site, request, threadId, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để di chuyển chủ đề.');
  }
  const nodeId = Number(body?.target_node_id ?? body?.node_id) || 0;
  if (!nodeId) return fail(400, 'missing_node', 'Thiếu target_node_id.');
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/threads/${threadId}/move`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const formAction = /<form\b[^>]*action="([^"]*\/move)"[^>]*>/i.exec(page.text)?.[1] || '';
  const token = xfTokenFrom(page.text);
  if (!formAction || !token) {
    return fail(403, 'scrape_write_denied', htmlErrorText(page.text) || 'Không di chuyển được chủ đề này.');
  }
  const res = await writePost(site, decodeEntities(formAction), {
    node_id: nodeId,
    starter_alert: body?.starter_alert ? 1 : 0,
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: `/threads/${threadId}/move`,
  }, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  return { ok: true, status: 200, payload: { success: true } };
}

// POST /voz/posts/{id}/warn — mod warning via /posts/<id>/warn overlay.
export async function scrapeWarnPost({ site, request, postId, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để cảnh cáo.');
  }
  const definition = Number(body?.warning_definition_id) || 0;
  if (!definition) return fail(400, 'missing_definition', 'Thiếu warning_definition_id.');
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/posts/${postId}/warn`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const formAction = /<form\b[^>]*action="([^"]*\/warn)"[^>]*>/i.exec(page.text)?.[1] || '';
  const token = xfTokenFrom(page.text);
  if (!formAction || !token) {
    return fail(403, 'scrape_write_denied', htmlErrorText(page.text) || 'Không cảnh cáo được bài viết này.');
  }
  const res = await writePost(site, decodeEntities(formAction), {
    warning_definition_id: definition,
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: `/posts/${postId}/warn`,
  }, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  return { ok: true, status: 200, payload: { success: true } };
}
