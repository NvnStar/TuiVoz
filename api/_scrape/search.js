/** Scrape search: results-page parser + keyword and member search creation. */

import { attr, avatarUrls, decodeEntities, elementSpan, findPagination, pageTotal, parseCount, stripTags, timeFromTag, withTotal } from './base.js';
import { challengeOrFail, cookieJarFrom, fail, fetchPage, hasForumSession, writeDoc, writeError, writeFailure, writePost, xfTokenFrom } from './http.js';

const NO_AVATAR = { s: '', m: '', l: '' };

function userObject(userId, username, avatarUrl) {
  return { user_id: userId, username, avatar_urls: avatarUrl ? avatarUrls(avatarUrl) : { ...NO_AVATAR } };
}

// One <li class="block-row block-row--separated"> result row of voz's search_results page.
// The title href decides the kind: /t/<slug>.<id>/post-<id> = post, /t/<slug>.<id>/ = thread,
// /profile-posts/(comments/)<id>/ = wall item, /p/<id>/ = post with no thread info.
export function parseSearchRow(row) {
  const openTag = /<li\b[^>]*>/i.exec(row)?.[0] || '';
  const dataAuthor = attr(openTag, 'data-author');
  const titleMatch = /<h3 class="contentRow-title">\s*<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(row);
  if (!titleMatch) return null;
  const href = decodeEntities(titleMatch[1]).trim();
  // The link may start with a prefix <span class="label">khoe</span> + <span class="label-append">.
  const linkHtml = titleMatch[2].replace(/<span class="label[^"]*"[^>]*>[\s\S]*?<\/span>/gi, '').replace(/<span class="label-append"[^>]*>[\s\S]*?<\/span>/gi, '');
  const title = stripTags(linkHtml);

  let avatarUrl = '';
  const figAt = row.indexOf('class="contentRow-figure');
  if (figAt >= 0) {
    const figOpen = row.lastIndexOf('<span', figAt);
    const figSpan = figOpen >= 0 ? elementSpan(row, figOpen, 'span') : null;
    const img = figSpan ? /<img\b[^>]*>/i.exec(figSpan.inner)?.[0] || '' : '';
    if (img) avatarUrl = decodeEntities(attr(img, 'src'));
  }

  const snippet = stripTags(/<div class="contentRow-snippet">([\s\S]*?)<\/div>/i.exec(row)?.[1] || '');
  const minorAt = row.indexOf('class="contentRow-minor');
  const minor = minorAt >= 0 ? row.slice(minorAt) : '';

  let userId = 0;
  let username = '';
  const userTag = /<a\b[^>]*class="username[^"]*"[^>]*>/i.exec(minor)?.[0] || '';
  if (userTag) {
    userId = Number(attr(userTag, 'data-user-id')) || 0;
    if (!userId) userId = Number(/\/u\/[^"/]+\.(\d+)\//.exec(userTag)?.[1]) || 0;
    username = stripTags(/<a\b[^>]*class="username[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(minor)?.[1] || '');
  }
  if (!username) username = dataAuthor;

  const timeTag = /<time\b[^>]*>/i.exec(minor)?.[0] || '';
  const stamp = timeFromTag(timeTag);
  const posMatch = /\b(?:Bài viết|Post)\s*#(\d+)/i.exec(minor);
  const position = posMatch ? Number(posMatch[1]) - 1 : null;
  const repliesMatch = /\b(?:Trả lời|Replies)\s*:\s*([\d.,]+[KMB]?)/i.exec(minor);
  const replyCount = repliesMatch ? parseCount(repliesMatch[1]) : 0;
  const forumMatch = /(?:Diễn đàn|Forum)\s*:\s*<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(minor);
  const forum = forumMatch
    ? { node_id: Number(/\/f\/(?:[^"/]+\.)?(\d+)\/$/.exec(forumMatch[1])?.[1]) || 0, title: stripTags(forumMatch[2]) }
    : null;
  const isDeleted = /class="contentRow[^"]*\bis-deleted\b/.test(row);
  const user = userObject(userId, username, avatarUrl);

  let m = /^\/t\/(?:[^"/]+\.)?(\d+)\/post-(\d+)\/?$/.exec(href);
  if (m) {
    const threadId = Number(m[1]);
    return {
      type: 'post',
      result: {
        post_id: Number(m[2]),
        thread_id: threadId,
        user_id: userId,
        username,
        post_date: stamp,
        message: snippet,
        message_parsed: '',
        position,
        ...(isDeleted ? { is_deleted: true } : {}),
        Thread: { thread_id: threadId, title, slug: /^\/t\/([^"/]+)\.\d+/.exec(href)?.[1] || '', ...(forum ? { Forum: forum } : {}) },
        User: user,
      },
    };
  }
  m = /^\/t\/(?:[^"/]+\.)?(\d+)\/?$/.exec(href);
  if (m) {
    const threadId = Number(m[1]);
    return {
      type: 'thread',
      result: {
        thread_id: threadId,
        title,
        slug: /^\/t\/([^"/]+)\.\d+\/?$/.exec(href)?.[1] || '',
        user_id: userId,
        username,
        post_date: stamp,
        reply_count: replyCount,
        message: snippet,
        FirstPost: { message: snippet },
        ...(isDeleted ? { is_deleted: true } : {}),
        ...(forum ? { Forum: forum } : {}),
        User: user,
      },
    };
  }
  m = /^\/profile-posts\/comments\/(\d+)\/?$/.exec(href);
  if (m) {
    const commentId = Number(m[1]);
    return {
      type: 'profile_post_comment',
      result: {
        profile_post_comment_id: commentId,
        comment_id: commentId,
        // The wall post id is not in the row; the client resolves it via the comment permalink.
        profile_post_id: 0,
        user_id: userId,
        username,
        comment_date: stamp,
        message: snippet,
        message_parsed: '',
        User: user,
      },
    };
  }
  m = /^\/profile-posts\/(\d+)\/?$/.exec(href);
  if (m) {
    return {
      type: 'profile_post',
      result: {
        profile_post_id: Number(m[1]),
        user_id: userId,
        username,
        post_date: stamp,
        message: snippet,
        message_parsed: '',
        User: user,
      },
    };
  }
  m = /^\/p\/(\d+)\/?$/.exec(href);
  if (m) {
    return {
      type: 'post',
      result: {
        post_id: Number(m[1]),
        thread_id: 0,
        user_id: userId,
        username,
        post_date: stamp,
        message: snippet,
        message_parsed: '',
        position: null,
        Thread: { thread_id: 0, title },
        User: user,
      },
    };
  }
  return null;
}

// voz /search/<id>/ page → XF REST /search/<id>/ shape {results:[{type, result}], pagination}.
export function parseSearchResults(html) {
  const text = String(html);
  const results = [];
  for (const m of text.matchAll(/<li\b[^>]*class="[^"]*\bblock-row--separated\b[^"]*"[^>]*>/gi)) {
    const span = elementSpan(text, m.index, 'li');
    if (!span) continue;
    const item = parseSearchRow(text.slice(m.index, span.end));
    if (item) results.push(item);
  }
  const page = findPagination(text);
  return { results, pagination: withTotal(page, pageTotal(page, results.length)) };
}

// GET /search/{id}/?page=N — results of a search created through /search/ or /search/member.
export async function searchResultsView({ site, request, searchId, page = 1 }) {
  const res = await fetchPage(site, request, `/search/${searchId}/${page > 1 ? `?page=${page}` : ''}`);
  if (/\/login(\/|\?|$)/.test(res.url || '') || /<title>\s*(?:Log in|Đăng nhập)/i.test(res.text)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xem kết quả tìm kiếm.');
  }
  const bad = challengeOrFail(res, request);
  if (bad) return bad;
  if (/data-template="error"/.test(res.text)) return fail(404, 'not_found', 'Không tìm thấy kết quả tìm kiếm (có thể đã hết hạn).');
  return { ok: true, status: 200, payload: parseSearchResults(res.text) };
}

// POST /search/ {keywords, order?} — create a keyword search via voz's quick-search form.
export async function scrapeSearchCreate({ site, request, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để tìm kiếm.');
  }
  const keywords = String(body?.keywords ?? body?.q ?? '').trim();
  if (!keywords) return fail(400, 'empty_search', 'Cần nhập từ khoá tìm kiếm.');
  const jar = cookieJarFrom(request);
  const form = await writeDoc(site, '/search/', jar);
  const bad = challengeOrFail(form, request);
  if (bad) return bad;
  const token = xfTokenFrom(form.text);
  if (!token) return fail(502, 'scrape_write_failed', 'Không lấy được mã CSRF của voz.vn.');
  const order = /^relevance$/i.test(String(body?.order || '')) ? 'relevance' : 'date';
  const payload = {
    keywords,
    order,
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: '/search/',
  };
  // The quick-search form only accepts these extra criteria.
  if (body?.title_only) payload['c[title_only]'] = 1;
  if (body?.users) payload['c[users]'] = String(body.users);
  const res = await writePost(site, '/search/search', payload, jar, `${site}/search/`);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  const target = String(res.json?.redirect || res.json?._redirect || res.location || '');
  const searchId = Number(/\/search\/(\d+)/.exec(target)?.[1]) || 0;
  if (!searchId) return fail(502, 'scrape_write_failed', 'voz.vn không trả về mã tìm kiếm.');
  return {
    ok: true,
    status: 200,
    payload: { search: { search_id: searchId, search_type: /^thread$/i.test(String(body?.search_type || '')) ? 'thread' : 'post', order } },
  };
}

// POST /search/member {user_id, content?} — voz turns GET /search/member?user_id=… into
// /search/<id>/?c[users]=<name>&…; the generated id is the REST search_id for the results page.
export async function scrapeMemberSearch({ site, request, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xem hoạt động thành viên.');
  }
  const userId = Number(body?.user_id ?? 0) || 0;
  if (!userId) return fail(400, 'missing_user', 'Thiếu user_id.');
  const content = String(body?.content ?? '').trim().toLowerCase();
  const query = new URLSearchParams({ user_id: String(userId) });
  if (content === 'post' || content === 'thread') query.set('content', content);
  const res = await fetchPage(site, request, `/search/member?${query.toString()}`);
  if (/\/login(\/|\?|$)/.test(res.url || '') || /<title>\s*(?:Log in|Đăng nhập)/i.test(res.text)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xem hoạt động thành viên.');
  }
  const bad = challengeOrFail(res, request);
  if (bad) return bad;
  const searchId = Number(/\/search\/(\d+)/.exec(res.url || '')?.[1]) || 0;
  if (!searchId) return fail(502, 'scrape_failed', 'voz.vn không tạo được tìm kiếm thành viên.');
  return {
    ok: true,
    status: 200,
    payload: { search: { search_id: searchId, user_id: userId, content: content || '', ...(content === 'thread' ? { search_type: 'thread' } : {}) } },
  };
}
