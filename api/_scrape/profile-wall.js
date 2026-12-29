/** Scrape profile wall: wall post views (comments via load-previous) and wall writes (post, comment, react, delete). */

import { PER_PAGE, decodeEntities, elementSpan } from './base.js';
import { challengeOrFail, cookieJarFrom, fail, fetchPage, hasForumSession, htmlErrorText, isChallenge, jarRequest, writeDoc, writeError, writeFailure, writePost, xfTokenFrom } from './http.js';
import { parseMe } from './parsers-account.js';
import { parseProfileComments, parseProfilePostPage, parseProfilePosts, parseUserProfile } from './parsers-profile.js';

// Older comments of a wall post come from voz's load-previous fragment (plain HTML, no token).
export async function profileOlderComments(site, request, postId, before) {
  if (!before) return [];
  const frag = await fetchPage(site, request, `/profile-posts/${postId}/load-previous?before=${before}`);
  if (!frag.ok || isChallenge(frag.status, frag.text)) return [];
  return parseProfileComments(frag.text, postId);
}

export async function loadProfileWallPost(site, request, postId) {
  const res = await fetchPage(site, request, `/profile-posts/${postId}/`);
  if (/\/login(\/|\?|$)/.test(res.url || '') || /<title>\s*(?:Log in|Đăng nhập)/i.test(res.text)) {
    return { error: fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xem bài trên tường.') };
  }
  const bad = challengeOrFail(res, request);
  if (bad) return { error: bad };
  const found = parseProfilePostPage(res.text, postId);
  if (!found) return { error: fail(404, 'not_found', 'Không tìm thấy bài trên tường.') };
  const inline = found.post.latest_comments.slice();
  const older = await profileOlderComments(site, request, postId, found.loaderBefore);
  const seen = new Set(inline.map((c) => c.profile_post_comment_id));
  const comments = older.filter((c) => !seen.has(c.profile_post_comment_id)).concat(inline);
  const post = found.post;
  post.comment_count = comments.length;
  post.latest_comments = comments.slice(-3);
  post.LatestComments = post.latest_comments;
  // The permalink lands on /u/<slug>.<id>/ (or /page-N): the owner is in the resolved URL.
  const ownerId = Number(/\/u\/[^/"]+\.(\d+)\//.exec(res.url || '')?.[1]) || 0;
  if (ownerId) {
    const owner = parseUserProfile(res.text, ownerId);
    if (owner.username) post.ProfileUser = { user_id: ownerId, username: owner.username, avatar_urls: owner.avatar_urls };
  }
  return { post, comments, url: res.url };
}

export async function profilePostView({ site, request, postId, page = 1, commentsOnly = false }) {
  const loaded = await loadProfileWallPost(site, request, postId);
  if (loaded.error) return loaded.error;
  const { post, comments } = loaded;
  const total = comments.length;
  const lastPage = Math.max(1, Math.ceil(total / PER_PAGE));
  const current = Math.min(Math.max(1, page), lastPage);
  const slice = comments.slice((current - 1) * PER_PAGE, current * PER_PAGE);
  const pagination = { current_page: current, last_page: lastPage, per_page: PER_PAGE, total };
  if (commentsOnly) return { ok: true, status: 200, payload: { comments: slice, pagination } };
  return { ok: true, status: 200, payload: { profile_post: post, comments: slice, pagination } };
}

// /profile-posts/comments/{id}/ resolves to the owning wall post; the URL fragment
// names it (#profile-post-<id>) or, for inline comments, the enclosing <article> does.
export async function profileCommentView({ site, request, commentId }) {
  const res = await fetchPage(site, request, `/profile-posts/comments/${commentId}/`);
  if (/\/login(\/|\?|$)/.test(res.url || '')) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xem bình luận.');
  }
  const bad = challengeOrFail(res, request);
  if (bad) return bad;
  let postId = Number(/#profile-post-(\d+)/.exec(res.url || '')?.[1]) || 0;
  if (!postId) {
    // Inline comment: the fragment names the comment, so look for the wall-post <article>
    // that actually wraps it (the post body is a nested <article class="message-body">).
    const at = res.text.indexOf(`data-content="profile-post-comment-${commentId}"`);
    if (at > 0) {
      let candidate = 0;
      for (const m of res.text.slice(0, at).matchAll(/<article\b[^>]*\bdata-content="profile-post-(\d+)"[^>]*>/gi)) candidate = m.index;
      if (candidate) {
        const m = /<article\b[^>]*\bdata-content="profile-post-(\d+)"[^>]*>/i.exec(res.text.slice(candidate));
        const span = elementSpan(res.text, candidate, 'article');
        if (m && span && candidate + span.end > at) postId = Number(m[1]);
      }
    }
  }
  if (!postId) return fail(404, 'not_found', 'Không tìm thấy bình luận.');
  const loaded = await loadProfileWallPost(site, request, postId);
  if (loaded.error) return loaded.error;
  const comment = loaded.comments.find((c) => c.profile_post_comment_id === commentId);
  if (!comment) return fail(404, 'not_found', 'Không tìm thấy bình luận.');
  return { ok: true, status: 200, payload: { comment, profile_post_comment: comment, profile_post_id: postId } };
}

// ── Profile wall: writes (new post, comment, reactions, deletes) ─────────────

// Wall status form on the member page: /u/<slug>.<id>/post (or /profile-posts/add).
export function profileWallAction(html) {
  for (const m of String(html).matchAll(/<form\b[^>]*action="([^"]+)"[^>]*>/gi)) {
    if (!/js-quickReply|quick-reply/.test(m[0])) continue;
    if (/\/post$/.test(m[1]) || /\/profile-posts\/add$/.test(m[1])) return decodeEntities(m[1]);
  }
  return '';
}

export function profileCommentAction(html, postId) {
  const re = new RegExp(`<form\\b[^>]*action="([^"]*\\/profile-posts\\/${postId}\\/add-comment)"[^>]*>`, 'i');
  return decodeEntities(re.exec(String(html))?.[1] || '');
}

export function profilePostIdFromJson(json) {
  const html = typeof json?.html === 'string' ? json.html : (json?.html?.content || '');
  const target = String(json?.redirect || json?._redirect || json?.location || '');
  return Number(/(?:profile-posts[/-]|profile-post-)(\d+)/.exec(target)?.[1])
    || Number(/data-content="profile-post-(\d+)"/.exec(html)?.[1])
    || 0;
}

// POST /profile-posts/ {user_id, message} — status on a member's wall.
export async function scrapeCreateProfilePost({ site, request, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để đăng bài lên tường.');
  }
  const userId = Number(body?.user_id) || 0;
  const message = String(body?.message ?? '');
  if (!userId) return fail(400, 'missing_user', 'Thiếu user_id.');
  if (!message.trim()) return fail(400, 'empty_message', 'Nội dung bài viết trống.');
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/members/${userId}/`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  if (/\/login(\/|\?|$)/.test(page.url || '')) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để đăng bài lên tường.');
  }
  const action = profileWallAction(page.text);
  const token = xfTokenFrom(page.text);
  if (!action || !token) {
    return fail(403, 'scrape_write_denied', 'Không đăng được lên tường thành viên này (tường đang khoá hoặc thiếu quyền).');
  }
  const res = await writePost(site, action, {
    message,
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: new URL(page.url).pathname,
  }, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  let postId = profilePostIdFromJson(res.json);
  const req = jarRequest(jar);
  if (!postId) {
    // No id in the answer: the newest post on the wall by us is the one just written.
    const wall = await fetchPage(site, req, `/members/${userId}/`);
    const me = parseMe(wall.text);
    const mine = parseProfilePosts(wall.text, { ownerId: userId }).profile_posts
      .filter((p) => (!me?.user_id || p.user_id === me.user_id) && Math.floor(Date.now() / 1000) - Number(p.post_date || 0) < 300);
    if (mine.length) postId = mine[0].profile_post_id;
  }
  if (!postId) return fail(502, 'scrape_write_failed', 'voz.vn đã nhận bài nhưng không đọc được bài mới.');
  const loaded = await loadProfileWallPost(site, req, postId);
  if (loaded.error) return loaded.error;
  return { ok: true, status: 200, payload: { profile_post: loaded.post } };
}

// POST /profile-post-comments/ {profile_post_id, message} — comment on a wall post.
export async function scrapeCreateProfileComment({ site, request, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để bình luận.');
  }
  const postId = Number(body?.profile_post_id ?? body?.post_id) || 0;
  const message = String(body?.message ?? '');
  if (!postId) return fail(400, 'missing_profile_post', 'Thiếu profile_post_id.');
  if (!message.trim()) return fail(400, 'empty_message', 'Nội dung bình luận trống.');
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/profile-posts/${postId}/`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  if (/\/login(\/|\?|$)/.test(page.url || '')) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để bình luận.');
  }
  const action = profileCommentAction(page.text, postId);
  const token = xfTokenFrom(page.text);
  if (!action || !token) {
    return fail(403, 'scrape_write_denied', 'Không bình luận được bài này (đã khoá hoặc thiếu quyền).');
  }
  const res = await writePost(site, action, {
    message,
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: new URL(page.url).pathname,
  }, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  const resHtml = typeof res.json?.html === 'string' ? res.json.html : (res.json?.html?.content || '');
  const target = String(res.json?.redirect || res.json?._redirect || res.json?.location || res.location || '');
  // XF redirects to /profile-posts/comments/<id>/; the html block uses #profile-post-comment-<id>.
  const CMT_ID = /(?:profile-post-comment-|profile-posts\/comments\/)(\d+)/;
  const commentId = Number(CMT_ID.exec(target)?.[1]) || Number(CMT_ID.exec(resHtml)?.[1]) || 0;
  const loaded = await loadProfileWallPost(site, jarRequest(jar), postId);
  if (loaded.error) return loaded.error;
  let comment = commentId ? loaded.comments.find((c) => c.profile_post_comment_id === commentId) : null;
  if (!comment) {
    const last = loaded.comments[loaded.comments.length - 1] || null;
    if (last && Math.floor(Date.now() / 1000) - Number(last.comment_date || 0) < 300) comment = last;
  }
  if (!comment) return fail(502, 'scrape_write_failed', 'voz.vn đã nhận bình luận nhưng không đọc lại được.');
  return { ok: true, status: 200, payload: { comment, profile_post_comment: comment, profile_post_id: postId } };
}

// DELETE /profile-posts/{id}/ — author (or mod) removes a wall post via /profile-posts/<id>/delete.
export async function scrapeDeleteProfilePost({ site, request, postId }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xoá bài trên tường.');
  }
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/profile-posts/${postId}/`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const token = xfTokenFrom(page.text);
  if (!token || !new RegExp(`/profile-posts/${postId}/delete`).test(page.text)) {
    return fail(403, 'scrape_write_denied', htmlErrorText(page.text) || 'Không xoá được bài trên tường này.');
  }
  const res = await writePost(site, `/profile-posts/${postId}/delete`, {
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: `/profile-posts/${postId}/`,
  }, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  return { ok: true, status: 200, payload: { success: true, deleted: true, profile_post_id: postId } };
}

// DELETE /profile-post-comments/{id}/ — remove a wall comment via /profile-posts/comments/<id>/delete.
export async function scrapeDeleteProfileComment({ site, request, commentId }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xoá bình luận.');
  }
  const jar = cookieJarFrom(request);
  const page = await writeDoc(site, `/profile-posts/comments/${commentId}/`, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const token = xfTokenFrom(page.text);
  if (!token || !new RegExp(`/profile-posts/comments/${commentId}/delete`).test(page.text)) {
    return fail(403, 'scrape_write_denied', htmlErrorText(page.text) || 'Không xoá được bình luận này.');
  }
  const res = await writePost(site, `/profile-posts/comments/${commentId}/delete`, {
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: new URL(page.url).pathname,
  }, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  return { ok: true, status: 200, payload: { success: true, deleted: true, profile_post_comment_id: commentId } };
}

// POST /profile-posts/{id}/react + /profile-post-comments/{id}/react — XF reaction endpoint.
export async function scrapeReactProfileItem({ site, request, reactPath, body, query, itemId }) {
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
  const res = await writePost(site, `${reactPath}?reaction_id=${reactionId}`, {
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
  const newReactionId = Number(res.json.reactionId) || 0;
  return {
    ok: true,
    status: 200,
    payload: {
      success: true,
      action: newReactionId > 0 ? 'insert' : 'delete',
      reaction_id: newReactionId,
      content_id: itemId,
      content_type: reactPath.includes('/comments/') ? 'profile_post_comment' : 'profile_post',
    },
  };
}
