/** Scrape parsers: thread page posts (reactions, attachments, User payload) and pagination. */

import { PER_PAGE, attr, avatarUrls, balancedDiv, findPagination, stripTags, timeFromTag, withTotal } from './base.js';
import { normalizeQuotes, parseAttachments, parseAuthorAvatar, parseAuthorSignature, rewritePostImages, signatureBbcode } from './bbcode.js';
import { parseThreadMeta } from './parsers-forum.js';

// XenForo renders every react button with data-reaction-id (even with no reactions
// at all), so types must come from the `reactionSummary` strip only. The real total
// is the bar link text ("A, B và N người khác"); the userInteractionCount meta is
// sometimes stale (e.g. 44798513: meta 2, 4 real). Per-type counts are not in the
// HTML, so multi-type totals put the remainder on the first type.
export function parseReactionCounts(part) {
  const text = String(part || '');
  const summary = /<ul class="reactionSummary">([\s\S]*?)<\/ul>/.exec(text)?.[1] || '';
  const ids = [];
  for (const m of summary.matchAll(/data-reaction-id="(\d+)"/g)) {
    const id = Number(m[1]);
    if (id && !ids.includes(id)) ids.push(id);
  }
  const bar = /<a class="reactionsBar-link"[^>]*>([\s\S]*?)<\/a>/.exec(text)?.[1] || '';
  let total = 0;
  if (bar) {
    const names = (bar.match(/<bdi>/g) || []).length;
    const others = /(?:và|and)\s+(\d[\d.,]*)\s*(?:người khác|người nữa|others?)/i.exec(bar);
    total = names + (others ? Number(others[1].replace(/[.,]/g, '')) : 0);
  } else {
    total = Number(/<meta\s+itemprop="userInteractionCount"\s+content="(\d+)"/.exec(text)?.[1]) || 0;
  }
  if (!(total > 0) || !ids.length) return {};
  const counts = {};
  if (ids.length === 1) {
    counts[String(ids[0])] = total;
  } else {
    const rest = Math.max(1, total - (ids.length - 1));
    ids.forEach((id, i) => { counts[String(id)] = i === 0 ? rest : 1; });
  }
  return counts;
}

export function parsePostPart(part) {
  const idm = /data-content="post-(\d+)"/.exec(part) || /id="js-post-(\d+)"/.exec(part);
  if (!idm) return null;
  const post_id = Number(idm[1]);
  const openTag = /<article\b[^>]*>/i.exec(part)?.[0] || '';
  const dataAuthor = attr(openTag, 'data-author');
  const nameBlock = /<h4 class="message-name">([\s\S]*?)<\/h4>/.exec(part)?.[1] || '';
  const nameTag = /<a\b[^>]*>/i.exec(nameBlock)?.[0] || '';
  const user_id = Number(attr(nameTag, 'data-user-id')) || 0;
  const username = stripTags(nameBlock) || dataAuthor;
  const avatarUrl = parseAuthorAvatar(part);
  const titleBlock = /<h5 class="userTitle message-userTitle"[^>]*>([\s\S]*?)<\/h5>/.exec(part)?.[1] || '';
  const banners = [...part.matchAll(/<div class="userBanner[^"]*message-userBanner[^"]*"[^>]*>([\s\S]*?)<\/div>/gi)]
    .map((m) => ({ text: stripTags(m[1]) }))
    .filter((b) => b.text);

  const dateTag = /<time\b[^>]*>/i.exec(part)?.[0] || '';
  const post_date = timeFromTag(dateTag);

  let parsedHtml = '';
  const bodyIdx = part.indexOf('message-body js-selectToQuote');
  if (bodyIdx >= 0) {
    const wrap = part.indexOf('<div class="bbWrapper">', bodyIdx);
    if (wrap >= 0) parsedHtml = normalizeQuotes(rewritePostImages(balancedDiv(part, wrap)));
  }
  // REST's `message` is BBCode: inline edit re-fills the editor from it and voz
  // reparses it on save — plain text would drop quotes, bold, links, images, attachments.
  const message = signatureBbcode(parsedHtml);

  const numMatch = /rel="nofollow">\s*#(\d+)\s*<\/a>/.exec(part) || /class="message-postNumber"[^>]*>#(\d+)/.exec(part);
  const position = numMatch ? Number(numMatch[1]) - 1 : null;

  const reaction_counts = parseReactionCounts(part);
  const ownReaction = /class="reaction[^"]*has-reaction[^"]*"[^>]*data-reaction-id="(\d+)"/.exec(part);
  const lastEdit = /message-lastEdit[\s\S]{0,400}?<time\b[^>]*>/i.exec(part)?.[0] || '';
  const last_edit_date = lastEdit ? timeFromTag(/<time\b[^>]*>/i.exec(lastEdit)?.[0] || '') : 0;
  const signatureHtml = parseAuthorSignature(part);
  const signatureBbc = signatureHtml ? signatureBbcode(signatureHtml) : '';

  return {
    post_id,
    thread_id: 0,
    user_id,
    username,
    post_date,
    message,
    message_parsed: parsedHtml,
    position,
    reaction_counts,
    visitor_reaction_id: ownReaction ? Number(ownReaction[1]) : 0,
    is_reacted_to: !!ownReaction,
    is_bookmarked: /bookmarkLink[^"]*is-bookmarked|is-bookmarked[^"]*bookmarkLink/.test(part),
    can_react: /data-xf-init="reaction"/.test(part),
    can_edit: /actionBar-action--edit|data-xf-click="edit"/.test(part),
    can_soft_delete: /actionBar-action--delete/.test(part),
    last_edit_date,
    Attachments: parseAttachments(part),
    User: {
      user_id,
      username,
      avatar_urls: avatarUrls(avatarUrl),
      ...(titleBlock ? { user_title: stripTags(titleBlock) } : {}),
      ...(banners.length ? { banners } : {}),
      ...(signatureHtml ? { signature_html: signatureHtml, ...(signatureBbc ? { signature: signatureBbc } : {}) } : {}),
    },
  };
}

// Soft-deleted posts are rendered for moderators as a sibling
// <div class="message message--deleted message--post js-post" data-content="post-N">:
// author cell + attribution + a "Đã xóa bởi X" notice, no body.
export function parseDeletedPostPart(part) {
  const idm = /data-content="post-(\d+)"/.exec(part);
  if (!idm) return null;
  const post_id = Number(idm[1]);
  const openTag = /<div\b[^>]*>/i.exec(part)?.[0] || '';
  const dataAuthor = attr(openTag, 'data-author');
  const userAnchor = /<a\b[^>]*class="[^"]*\busername\b[^"]*"[^>]*>/i.exec(part)?.[0] || '';
  const userInner = /<a\b[^>]*class="[^"]*\busername\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(part)?.[1] || '';
  const username = stripTags(userInner) || dataAuthor;
  let user_id = Number(attr(userAnchor, 'data-user-id')) || 0;
  if (!user_id) user_id = Number(/\/u\/[^"/]+\.(\d+)\//.exec(userAnchor)?.[1]) || 0;
  const avatarUrl = parseAuthorAvatar(part);
  const post_date = timeFromTag(/<time\b[^>]*>/i.exec(part)?.[0] || '');
  let deleted_by = '';
  let delete_date = 0;
  const noticeAt = part.indexOf('messageNotice--deleted');
  if (noticeAt >= 0) {
    const notice = part.slice(noticeAt, noticeAt + 1500);
    const by = /Đã x[óo]a b[ởo]i\s+([\s\S]{0,80}?)<\/li>/i.exec(notice);
    if (by) deleted_by = stripTags(by[1]);
    const times = [...notice.matchAll(/<time\b[^>]*>/gi)];
    delete_date = times.length ? timeFromTag(times[times.length - 1][0]) : 0;
  }
  return {
    post_id,
    thread_id: 0,
    user_id,
    username,
    post_date,
    message: '',
    message_parsed: '',
    position: null,
    reaction_counts: {},
    visitor_reaction_id: 0,
    is_reacted_to: false,
    is_bookmarked: false,
    can_react: false,
    can_edit: false,
    can_soft_delete: false,
    last_edit_date: 0,
    is_deleted: true,
    ...(deleted_by ? { deleted_by } : {}),
    ...(delete_date ? { delete_date } : {}),
    Attachments: [],
    User: { user_id, username, avatar_urls: avatarUrls(avatarUrl) },
  };
}

export function parsePosts(html) {
  const text = String(html);
  const blocks = [];
  for (const m of text.matchAll(/<article\b[^>]*class="message message--post[^"]*"[^>]*>/gi)) blocks.push({ index: m.index, deleted: false });
  for (const m of text.matchAll(/<div\b[^>]*class="[^"]*\bmessage message--deleted\b[^"]*"[^>]*>/gi)) blocks.push({ index: m.index, deleted: true });
  blocks.sort((a, b) => a.index - b.index);
  const posts = [];
  for (let i = 0; i < blocks.length; i++) {
    const start = blocks[i].index;
    const end = i + 1 < blocks.length ? blocks[i + 1].index : text.length;
    const part = text.slice(start, end);
    const post = blocks[i].deleted ? parseDeletedPostPart(part) : parsePostPart(part);
    if (post) posts.push(post);
  }
  return posts;
}

export function parseThread(html, threadId) {
  const text = String(html);
  const thread = parseThreadMeta(text, threadId);
  const posts = parsePosts(text);
  for (const post of posts) post.thread_id = thread.thread_id;
  const page = findPagination(text);
  const firstPos = posts.length && Number.isFinite(posts[0].position) ? Number(posts[0].position) : null;
  const lastPos = posts.length && Number.isFinite(posts[posts.length - 1].position) ? Number(posts[posts.length - 1].position) : null;
  const derived = lastPos !== null ? lastPos + 1 : (page.last_page > 1 ? page.last_page * PER_PAGE : posts.length);
  if (!thread.reply_count && derived > 1) thread.reply_count = derived - 1;
  const totalPosts = thread.reply_count ? thread.reply_count + 1 : (derived > 1 || page.last_page > 1 ? derived : posts.length);
  const pagination = withTotal(page, totalPosts);
  if (firstPos === null) {
    // Deleted posts don't take a number: voz numbers visible posts only (#31.803 → #31.804).
    let nextPos = (pagination.current_page - 1) * PER_PAGE;
    for (const post of posts) post.position = post.is_deleted ? null : nextPos++;
  }
  return { thread, posts, pagination };
}
