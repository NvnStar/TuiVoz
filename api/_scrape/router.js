/** Scrape router: xfPath → voz HTML page, including the write dispatcher. */

import { challengeOrFail, fail, fetchPage, isChallenge } from './http.js';
import { elementSpan } from './base.js';
import { parseForum, parseNodes, parseThreadList } from './parsers-forum.js';
import { parsePostPart, parseThread } from './parsers-thread.js';
import { SMILIE_CACHE, cachedSmilies, parseAlerts, parseBookmarks, parseConversation, parseConversations, parseFindUsers, parseMe, parseReactionUsers, parseReactions, parseSmilies } from './parsers-account.js';
import { parseProfilePosts, parseUserAbout, parseUserProfile } from './parsers-profile.js';
import { scrapeConversationReply, scrapeDeletePost, scrapeEditConversationMessage, scrapeEditPost, scrapeReact, scrapeReply } from './writes-posts.js';
import { scrapeAttachmentDelete, scrapeAttachmentKey, scrapeAttachmentUpload } from './writes-attachments.js';
import { scrapeBookmarkPost, scrapeCreateConversation, scrapeCreateThread, scrapeDeleteThread, scrapeEditThread, scrapeLeaveConversation, scrapeMarkAlert, scrapeMarkConversationRead, scrapeMarkThreadRead, scrapeMoveThread, scrapeReportPost, scrapeWarnPost, scrapeWatchThread } from './writes-threads.js';
import { profileCommentView, profilePostView, scrapeCreateProfileComment, scrapeCreateProfilePost, scrapeDeleteProfileComment, scrapeDeleteProfilePost, scrapeReactProfileItem } from './profile-wall.js';
import { scrapeMemberSearch, scrapeSearchCreate, searchResultsView } from './search.js';

// Mods see a soft-deleted post as a notice-only div in the thread; voz keeps the real
// message behind /p/<id>/show (post template). Fetch that so the post renders like any
// other post, with only the "Đã xóa bởi X" line added at the bottom.
async function hydrateDeletedPosts(site, request, parsed) {
  const hidden = (parsed?.posts || []).filter((p) => p.is_deleted && !p.message_parsed);
  if (!hidden.length) return parsed;
  await Promise.all(hidden.map(async (post) => {
    try {
      const res = await fetchPage(site, request, `/p/${post.post_id}/show`);
      if (!res.ok || isChallenge(res.status, res.text)) return;
      const at = res.text.search(new RegExp(`<article\\b[^>]*data-content="post-${post.post_id}"[^>]*>`, 'i'));
      if (at < 0) return;
      const span = elementSpan(res.text, at, 'article');
      const full = span ? parsePostPart(res.text.slice(at, span.end)) : null;
      if (!full) return;
      Object.assign(post, full, {
        thread_id: post.thread_id,
        is_deleted: true,
        deleted_by: post.deleted_by,
        delete_date: post.delete_date,
        position: post.position, // voz doesn't number deleted posts in the thread
      });
    } catch {
      /* keep the notice-only stub */
    }
  }));
  return parsed;
}

export function scrapeWrite({ request, site, path, body, query, verb = 'POST', rawBody = null, contentType = '' }) {
  let m = null;
  if (verb === 'POST' && path === '/threads/') {
    return scrapeCreateThread({ site, request, body: body || {} });
  }
  if (verb === 'POST' && path === '/posts/') {
    const threadId = Number(body?.thread_id) || 0;
    if (!threadId) return Promise.resolve(fail(400, 'missing_thread', 'Thiếu thread_id.'));
    return scrapeReply({ site, request, threadId, body });
  }
  if ((m = /^\/posts\/(\d+)\/$/.exec(path))) {
    if (verb === 'DELETE') return scrapeDeletePost({ site, request, postId: Number(m[1]) });
    if (verb === 'POST') return scrapeEditPost({ site, request, postId: Number(m[1]), body: body || {} });
    return null;
  }
  if (verb === 'POST' && (m = /^\/posts\/(\d+)\/react\/$/.exec(path))) {
    return scrapeReact({ site, request, postId: Number(m[1]), body: body || {}, query });
  }
  if (verb === 'POST' && path === '/conversation-messages/') {
    const conversationId = Number(body?.conversation_id) || 0;
    if (!conversationId) return Promise.resolve(fail(400, 'missing_conversation', 'Thiếu conversation_id.'));
    return scrapeConversationReply({ site, request, conversationId, body });
  }
  if (verb === 'POST' && (m = /^\/conversation-messages\/(\d+)\/$/.exec(path))) {
    return scrapeEditConversationMessage({ site, request, messageId: Number(m[1]), body: body || {} });
  }
  if (verb === 'POST' && path === '/attachments/new-key/') {
    return scrapeAttachmentKey({ site, request, body: body || {} });
  }
  if (verb === 'POST' && path === '/attachments/') {
    return scrapeAttachmentUpload({ site, request, rawBody, contentType });
  }
  if ((m = /^\/attachments\/(\d+)\/$/.exec(path))) {
    if (verb === 'DELETE') return scrapeAttachmentDelete({ site, request, attachmentId: Number(m[1]), query, body });
    return null;
  }
  if (verb === 'POST' && (m = /^\/voz\/threads\/(\d+)\/watch\/$/.exec(path))) {
    return scrapeWatchThread({ site, request, threadId: Number(m[1]), body });
  }
  if (verb === 'POST' && (m = /^\/voz\/posts\/(\d+)\/bookmark\/$/.exec(path))) {
    return scrapeBookmarkPost({ site, request, postId: Number(m[1]), body });
  }
  if (verb === 'POST' && (m = /^\/voz\/posts\/(\d+)\/report\/$/.exec(path))) {
    return scrapeReportPost({ site, request, postId: Number(m[1]), body });
  }
  if (verb === 'POST' && (m = /^\/voz\/posts\/(\d+)\/warn\/$/.exec(path))) {
    return scrapeWarnPost({ site, request, postId: Number(m[1]), body });
  }
  if (verb === 'POST' && path === '/voz/signals/') {
    return { ok: true, status: 200, payload: { success: true } };
  }
  if (verb === 'POST' && (m = /^\/threads\/(\d+)\/mark-read\/$/.exec(path))) {
    return scrapeMarkThreadRead({ site, request, threadId: Number(m[1]), body });
  }
  if (verb === 'POST' && (m = /^\/threads\/(\d+)\/move\/$/.exec(path))) {
    return scrapeMoveThread({ site, request, threadId: Number(m[1]), body });
  }
  if (verb === 'POST' && (m = /^\/threads\/(\d+)\/$/.exec(path))) {
    return scrapeEditThread({ site, request, threadId: Number(m[1]), body });
  }
  if (verb === 'DELETE' && (m = /^\/threads\/(\d+)\/$/.exec(path))) {
    return scrapeDeleteThread({ site, request, threadId: Number(m[1]) });
  }
  if (verb === 'POST' && path === '/conversations/') {
    return scrapeCreateConversation({ site, request, body });
  }
  if (verb === 'POST' && (m = /^\/conversations\/(\d+)\/mark-read\/$/.exec(path))) {
    return scrapeMarkConversationRead({ site, request, conversationId: Number(m[1]) });
  }
  if (verb === 'DELETE' && (m = /^\/conversations\/(\d+)\/$/.exec(path))) {
    return scrapeLeaveConversation({ site, request, conversationId: Number(m[1]) });
  }
  if (verb === 'POST' && (m = /^\/alerts\/(\d+)\/mark\/$/.exec(path))) {
    return scrapeMarkAlert({ site, request, alertId: Number(m[1]) });
  }
  if (verb === 'POST' && path === '/profile-posts/') {
    return scrapeCreateProfilePost({ site, request, body: body || {} });
  }
  if (verb === 'POST' && path === '/profile-post-comments/') {
    return scrapeCreateProfileComment({ site, request, body: body || {} });
  }
  if (verb === 'POST' && (m = /^\/profile-posts\/(\d+)\/react\/$/.exec(path))) {
    return scrapeReactProfileItem({ site, request, reactPath: `/profile-posts/${m[1]}/react`, body: body || {}, query, itemId: Number(m[1]) });
  }
  if (verb === 'POST' && (m = /^\/profile-post-comments\/(\d+)\/react\/$/.exec(path))) {
    return scrapeReactProfileItem({ site, request, reactPath: `/profile-posts/comments/${m[1]}/react`, body: body || {}, query, itemId: Number(m[1]) });
  }
  if (verb === 'DELETE' && (m = /^\/profile-posts\/(\d+)\/$/.exec(path))) {
    return scrapeDeleteProfilePost({ site, request, postId: Number(m[1]) });
  }
  if (verb === 'DELETE' && (m = /^\/profile-post-comments\/(\d+)\/$/.exec(path))) {
    return scrapeDeleteProfileComment({ site, request, commentId: Number(m[1]) });
  }
  if (verb === 'POST' && path === '/search/') {
    return scrapeSearchCreate({ site, request, body: body || {} });
  }
  if (verb === 'POST' && path === '/search/member/') {
    return scrapeMemberSearch({ site, request, body: body || {} });
  }
  return null;
}

// Normalise "/threads/123?x=1" + query object into a voz HTML path.
export async function scrapeXf({ request, xfPath, query, site = 'https://voz.vn', method = 'GET', body = null, forumCookie = '', rawBody = null, contentType = '' }) {
  const verb = String(method || 'GET').toUpperCase();
  // A stored forum cookie (app session) stands in when the request carries none.
  if (forumCookie && request && !(request.headers.get('x-forum-cookie') || '').trim()) {
    const headers = new Headers(request.headers);
    headers.set('x-forum-cookie', forumCookie);
    request = { headers };
  }
  const raw = String(xfPath || '/').split('?')[0].replace(/\/+$/, '') || '';
  const path = `${raw}/`;
  const page = Math.max(1, Number(query?.page) || 1);
  if (verb !== 'GET' && verb !== 'HEAD') {
    if (verb === 'POST' || verb === 'DELETE') {
      const written = await scrapeWrite({ request, site, path, body, query, verb, rawBody, contentType });
      if (written) return written;
    }
    return fail(503, 'scrape_read_only', 'Chế độ cào HTML chỉ đọc được dữ liệu; REST API voz.vn đang bị chặn.');
  }

  // /nodes/
  if (path === '/nodes/') {
    const res = await fetchPage(site, request, '/');
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    return { ok: true, status: 200, payload: parseNodes(res.text) };
  }

  // /me/
  if (path === '/me/') {
    const res = await fetchPage(site, request, '/account/');
    if (res.status === 403 || res.status === 302 || /\/login\//.test(res.url || '') || isChallenge(res.status, res.text)) {
      return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để lấy thông tin tài khoản.');
    }
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    const me = parseMe(res.text);
    if (!me) return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để lấy thông tin tài khoản.');
    // Account page may not repeat the username; the home header does.
    if (!me.username) {
      const home = await fetchPage(site, request, '/');
      const fromHome = home.ok ? parseMe(home.text) : null;
      if (fromHome?.username) me.username = fromHome.username;
    }
    return { ok: true, status: 200, payload: { me } };
  }

  // /voz/reactions
  if (path === '/voz/reactions/') return { ok: true, status: 200, payload: parseReactions() };

  // /voz/smilies — editor emoji picker + post smilie rendering catalog.
  if (path === '/voz/smilies/') {
    const cached = cachedSmilies();
    if (cached) return { ok: true, status: 200, payload: cached };
    const res = await fetchPage(site, request, '/help/smilies/');
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    const payload = parseSmilies(res.text);
    if (!payload.smilies.length) return fail(502, 'scrape_failed', 'Không đọc được danh sách emoji voz.');
    SMILIE_CACHE.t = Date.now();
    SMILIE_CACHE.payload = payload;
    return { ok: true, status: 200, payload };
  }

  // /voz/app-config — the SPA only reads maintenance out of it; voz's REST app-config is unreachable here.
  if (path === '/voz/app-config/') {
    return { ok: true, status: 200, payload: { maintenance: { active: false, message: '' } } };
  }

  // /voz/watched-threads — HTML /watched/threads, same thread rows as a forum list.
  if (path === '/voz/watched-threads/') {
    const res = await fetchPage(site, request, `/watched/threads${page > 1 ? `?page=${page}` : ''}`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    return { ok: true, status: 200, payload: parseThreadList(res.text) };
  }

  // /voz/bookmarks — voz's /account/bookmarks page.
  if (path === '/voz/bookmarks/') {
    const res = await fetchPage(site, request, `/account/bookmarks${page > 1 ? `?page=${page}` : ''}`);
    if (/\/login(\/|\?|$)/.test(res.url || '') || /<title>\s*(?:Log in|Đăng nhập)/i.test(res.text)) {
      return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xem dấu trang.');
    }
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    return { ok: true, status: 200, payload: parseBookmarks(res.text) };
  }

  // /search/{id}/?page=N — results of a search created via POST /search/ or /search/member.
  const searchPath = /^\/search\/(\d+)\/$/.exec(path);
  if (searchPath) return searchResultsView({ site, request, searchId: Number(searchPath[1]), page });

  // /users/find-name?username= — voz autocomplete /u/find.
  if (path === '/users/find-name/') {
    const q = String(query?.username || query?.q || '').trim();
    if (!q) return { ok: true, status: 200, payload: { recommendations: [] } };
    const res = await fetchPage(site, request, `/u/find?q=${encodeURIComponent(q)}&_xfResponseType=json`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    return { ok: true, status: 200, payload: parseFindUsers(res.text, q) };
  }

  // /users/{id}/ — member page (redirects to /u/<name>.<id>/) + about page for bios.
  const userPath = /^\/users\/(\d+)\/$/.exec(path);
  if (userPath) {
    const uid = Number(userPath[1]);
    const [res, about] = await Promise.all([
      fetchPage(site, request, `/members/${uid}/`),
      fetchPage(site, request, `/members/${uid}/about`),
    ]);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    const user = parseUserProfile(res.text, uid);
    if (about.ok && !isChallenge(about.status, about.text)) {
      const extra = parseUserAbout(about.text);
      for (const key of ['about', 'location', 'website', 'signature', 'signature_html', 'custom_fields']) {
        if (extra[key] !== undefined) user[key] = extra[key];
      }
    }
    return { ok: true, status: 200, payload: { user } };
  }

  // /users/{id}/profile-posts?page=N — member wall (the member page / page-N).
  const wallPath = /^\/users\/(\d+)\/profile-posts\/$/.exec(path);
  if (wallPath) {
    const uid = Number(wallPath[1]);
    const first = await fetchPage(site, request, `/members/${uid}/`);
    let res = first;
    if (page > 1) {
      const base = new URL(first.url || `${site}/members/${uid}/`).pathname.replace(/\/+$/, '');
      res = await fetchPage(site, request, `${base}/page-${page}`);
    }
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    return { ok: true, status: 200, payload: parseProfilePosts(res.text, { ownerId: uid }) };
  }

  // /profile-posts/{id}/ — one wall post with its comments (voz resolves it onto the wall page).
  const ppPath = /^\/profile-posts\/(\d+)\/$/.exec(path);
  if (ppPath) return profilePostView({ site, request, postId: Number(ppPath[1]), page });

  // /profile-posts/{id}/comments?page=N — comments only.
  const ppCommentsPath = /^\/profile-posts\/(\d+)\/comments\/$/.exec(path);
  if (ppCommentsPath) return profilePostView({ site, request, postId: Number(ppCommentsPath[1]), page, commentsOnly: true });

  // /profile-post-comments/{id}/ — one comment (resolves its wall post through the redirect).
  const ppcPath = /^\/profile-post-comments\/(\d+)\/$/.exec(path);
  if (ppcPath) return profileCommentView({ site, request, commentId: Number(ppcPath[1]) });

  // /posts/{id}/reactions — reactor list page.
  const reactPath = /^\/posts\/(\d+)\/reactions\/$/.exec(path);
  if (reactPath) {
    const res = await fetchPage(site, request, `/p/${reactPath[1]}/reactions`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    return { ok: true, status: 200, payload: parseReactionUsers(res.text, Number(reactPath[1])) };
  }

  // /stats and /voz/warnings have no HTML equivalent; answer empties so clients render.
  if (path === '/stats/') return { ok: true, status: 200, payload: { stats: {} } };
  if (path === '/voz/warnings/') return { ok: true, status: 200, payload: { warnings: [] } };

  // /alerts/?page=N&unread=bool
  if (path === '/alerts/') {
    const unread = query?.unread === true || query?.unread === '1' || query?.unread === 'true';
    const qs = new URLSearchParams({ skip_summarize: '1', show_only: unread ? 'unread' : 'all' });
    if (page > 1) qs.set('page', String(page));
    const res = await fetchPage(site, request, `/account/alerts?${qs.toString()}`);
    if (/\/login(\/|\?|$)/.test(res.url || '') || /<title>\s*(?:Log in|Đăng nhập)/i.test(res.text)) {
      return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xem thông báo.');
    }
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    return { ok: true, status: 200, payload: parseAlerts(res.text, { unread }) };
  }

  // /conversations/?page=N&unread=bool — DM list
  if (path === '/conversations/') {
    const unread = query?.unread === true || query?.unread === '1' || query?.unread === 'true';
    const res = await fetchPage(site, request, page > 1 ? `/direct-messages/page-${page}` : '/direct-messages/');
    if (/\/login(\/|\?|$)/.test(res.url || '') || /<title>\s*(?:Log in|Đăng nhập)/i.test(res.text)) {
      return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xem hộp thư.');
    }
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    const parsed = parseConversations(res.text);
    if (unread) {
      const list = parsed.conversations.filter((conv) => conv.is_unread);
      return { ok: true, status: 200, payload: { conversations: list, pagination: { ...parsed.pagination, total: list.length } } };
    }
    return { ok: true, status: 200, payload: parsed };
  }

  // /conversations/{id}/messages?page=N — append pages use the same conversation HTML
  let m = /^\/conversations\/(\d+)\/messages\/$/.exec(path);
  if (m) {
    const res = await fetchPage(site, request, `/direct-messages/${m[1]}/${page > 1 ? `page-${page}` : ''}`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    const parsed = parseConversation(res.text, Number(m[1]));
    return { ok: true, status: 200, payload: { messages: parsed.messages, pagination: parsed.pagination } };
  }

  // /conversations/{id}/ — conversation + messages
  m = /^\/conversations\/(\d+)\/$/.exec(path);
  if (m) {
    const res = await fetchPage(site, request, `/direct-messages/${m[1]}/${page > 1 ? `page-${page}` : ''}`);
    if (/\/login(\/|\?|$)/.test(res.url || '') || /<title>\s*(?:Log in|Đăng nhập)/i.test(res.text)) {
      return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xem hộp thư.');
    }
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    return { ok: true, status: 200, payload: parseConversation(res.text, Number(m[1])) };
  }

  // /forums/{id}/
  m = /^\/forums\/(\d+)\/$/.exec(path);
  if (m) {
    const res = await fetchPage(site, request, `/f/${m[1]}/`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    return { ok: true, status: 200, payload: parseForum(res.text, Number(m[1])) };
  }

  // /forums/{id}/threads?page=N
  m = /^\/forums\/(\d+)\/threads\/$/.exec(path);
  if (m) {
    const res = await fetchPage(site, request, `/f/${m[1]}/${page > 1 ? `page-${page}` : ''}`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    const forum = parseForum(res.text, Number(m[1])).forum;
    return { ok: true, status: 200, payload: parseThreadList(res.text, { forumId: Number(m[1]), forumTitle: forum.title }) };
  }

  // /threads/?page=N&order=… — the "Bài mới" list
  if (path === '/threads/') {
    const res = await fetchPage(site, request, `/whats-new/${page > 1 ? `?page=${page}` : ''}`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    return { ok: true, status: 200, payload: parseThreadList(res.text) };
  }

  // /threads/{id}/posts?page=N
  m = /^\/threads\/(\d+)\/posts\/$/.exec(path);
  if (m) {
    const res = await fetchPage(site, request, `/t/${m[1]}/${page > 1 ? `page-${page}` : ''}`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    const parsed = await hydrateDeletedPosts(site, request, parseThread(res.text, Number(m[1])));
    return { ok: true, status: 200, payload: { posts: parsed.posts, pagination: parsed.pagination } };
  }

  // /threads/{id}/ — with_posts=false asks for metadata only
  m = /^\/threads\/(\d+)\/$/.exec(path);
  if (m) {
    const res = await fetchPage(site, request, `/t/${m[1]}/${page > 1 ? `page-${page}` : ''}`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    const parsed = parseThread(res.text, Number(m[1]));
    const withPosts = query?.with_posts === undefined || query.with_posts === true || String(query.with_posts) === '1' || String(query.with_posts) === 'true';
    if (!withPosts) return { ok: true, status: 200, payload: { thread: parsed.thread } };
    await hydrateDeletedPosts(site, request, parsed);
    return { ok: true, status: 200, payload: parsed };
  }

  // /posts/{id}/ — voz redirects to the owning thread page
  m = /^\/posts\/(\d+)\/$/.exec(path);
  if (m) {
    const postId = Number(m[1]);
    const res = await fetchPage(site, request, `/posts/${postId}/`);
    const bad = challengeOrFail(res, request);
    if (bad) return bad;
    const threadId = Number(/\/t\/(?:[^/"]*\.)?(\d+)/.exec(res.url || '')?.[1]) || Number(/\/t\/(?:[^/"]*\.)?(\d+)/.exec(res.text)?.[1]) || 0;
    if (!threadId) return fail(404, 'not_found', 'Không tìm thấy bài viết.');
    const parsed = await hydrateDeletedPosts(site, request, parseThread(res.text, threadId));
    const post = parsed.posts.find((p) => p.post_id === postId) || null;
    if (!post) return fail(404, 'not_found', 'Không tìm thấy bài viết.');
    post.Thread = parsed.thread;
    post.thread_id = threadId;
    return { ok: true, status: 200, payload: { post } };
  }

  return fail(501, 'scrape_unsupported', `Chế độ cào HTML chưa hỗ trợ: ${verb} ${xfPath}`);
}
