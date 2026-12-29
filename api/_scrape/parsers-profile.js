/** Scrape parsers: member profile/about pages and the profile wall (profile posts + comments). */

import { attr, avatarUrls, balancedDiv, decodeEntities, elementSpan, escAttr, findPagination, pageTotal, parseCount, stripTags, timeFromTag, withTotal } from './base.js';
import { normalizeQuotes, rewritePostImages, signatureBbcode } from './bbcode.js';

// ── Remaining reads: watched list, users, reactions, stats/warnings ─────────

export function parseUserProfile(html, userId) {
  const text = String(html);
  const name = stripTags(/<span[^>]*class="[^"]*username[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(text)?.[1] || '')
    || stripTags(/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(text)?.[1] || '');
  let avatar = /<img[^>]*class="[^"]*avatar[^"]*"[^>]*src="([^"]+)"/.exec(text)?.[1]
    || (/data\.voz\.vn\/avatars\/[^"\s]+/.exec(text)?.[0] || '');
  if (avatar && !/^https?:\/\//i.test(avatar)) avatar = `https://${avatar.replace(/^\/+/, '')}`;
  // Raw dd inner first: the join date only survives inside the <time> tag.
  const pairRaw = (label) => {
    const re = new RegExp(`<dt[^>]*>\\s*${label}\\s*</dt>\\s*<dd[^>]*>([\\s\\S]{0,400}?)</dd>`, 'i');
    const m = re.exec(text);
    return m ? m[1] : '';
  };
  const pair = (label) => stripTags(pairRaw(label)).replace(/\s+/g, ' ').trim();
  const messageCount = parseCount(pair('Bài viết'));
  const reactionScore = parseCount(pair('Điểm cảm xúc'));
  const joinTime = /data-timestamp="(\d+)"/.exec(pairRaw('Đã tham gia'));
  const registerDate = joinTime ? Number(joinTime[1]) : 0;
  const trophy = parseCount(pair('Điểm'));
  const titleTag = /<span[^>]*class="[^"]*userTitle[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(text)?.[1] || '';
  return {
    user_id: Number(userId) || 0,
    username: name,
    avatar_urls: avatar ? avatarUrls(avatar) : { s: '', m: '', l: '' },
    message_count: messageCount,
    reaction_score: reactionScore,
    register_date: registerDate,
    trophy_points: parseCount(trophy),
    ...(titleTag ? { user_title: stripTags(titleTag) } : {}),
    ...memberPageExtras(text, Number(userId) || 0),
  };
}

// Extras REST exposes on User that only the member page HTML carries.
export function memberPageExtras(text, userId = 0) {
  const out = {};
  const seenDd = /<dt[^>]*>\s*(?:Lần cuối trực tuyến|Last seen)\s*<\/dt>[\s\S]{0,400}?<time\b[^>]*>/i.exec(text)?.[0] || '';
  const seenTime = /<time\b[^>]*>/i.exec(seenDd)?.[0] || '';
  const lastActivity = seenTime ? timeFromTag(seenTime) : 0;
  if (lastActivity) out.last_activity = lastActivity;
  // First /u/<slug>.<id>/ in the page is the viewer's own menu; pin it to this member's id.
  // Absolute like REST (the SPA runs new URL(view_url).pathname on it).
  const viewMatch = userId ? new RegExp(`/u/([^"/]+\\.${userId})/`).exec(text) : null;
  if (viewMatch) out.view_url = `https://voz.vn/u/${viewMatch[1]}/`;
  // The wall status form and the DM button exist only when the viewer may use them.
  out.can_post_profile = /<form\b[^>]*action="\/u\/[^"]+\/post"/i.test(text) || /<form\b[^>]*action="\/profile-posts\/add"/i.test(text);
  out.can_converse = /href="\/direct-messages\/(?:add|new)\?to=/.test(text);
  const banner = /memberProfileBanner[^>]*style="[^"]*background-image:\s*url\(['"]?([^'")]+)/i.exec(text)?.[1] || '';
  if (banner) out.profile_banner_urls = { l: decodeEntities(banner) };
  return out;
}

// /members/{id}/about (member_about): REST keeps about/location/website/signature on the user.
export function parseUserAbout(html) {
  const text = String(html);
  const out = {};
  const pairDd = (label) => {
    const m = new RegExp(`<dt[^>]*>\\s*(?:${label})\\s*</dt>\\s*<dd[^>]*>([\\s\\S]{0,800}?)</dd>`, 'i').exec(text);
    return m ? m[1] : '';
  };
  const section = (title) => {
    const at = new RegExp(`<h4 class="block-textHeader">\\s*${title}\\s*</h4>`, 'i').exec(text);
    if (!at) return '';
    const wrap = text.indexOf('<div class="bbWrapper">', at.index);
    if (wrap < 0) return '';
    const next = text.indexOf('block-textHeader', at.index + at[0].length);
    if (next > 0 && next < wrap) return '';
    return normalizeQuotes(rewritePostImages(balancedDiv(text, wrap).trim()));
  };
  const about = section('Giới thiệu') || section('About you');
  if (about) out.about = about;
  const location = stripTags(pairDd('Nơi ở|Đến từ|Location'));
  if (location) out.location = location;
  const web = pairDd('Website');
  const webUrl = /href="([^"]+)"/.exec(web)?.[1] || stripTags(web);
  if (webUrl) out.website = decodeEntities(webUrl);
  const sigHtml = section('Chữ ký') || section('Signature');
  if (sigHtml) {
    out.signature_html = sigHtml;
    const sigBbc = signatureBbcode(sigHtml);
    if (sigBbc) out.signature = sigBbc;
  }
  const fields = {};
  for (const [key, label] of [['facebook', 'Facebook'], ['twitter', 'Twitter'], ['skype', 'Skype']]) {
    const val = stripTags(pairDd(label));
    if (val) fields[key] = val;
  }
  if (Object.keys(fields).length) out.custom_fields = fields;
  return out;
}

// ── Parsers: profile wall (profile posts + comments) ─────────────────────────

// <div class="comment" data-author data-content="profile-post-comment-N"> blocks.
export function profileCommentBlocks(html) {
  const text = String(html);
  const blocks = [];
  for (const m of text.matchAll(/<div\b[^>]*\bclass="comment(?:\s[^"]*)?"[^>]*>/gi)) {
    if (!/data-content="profile-post-comment-\d+"/.test(text.slice(m.index, m.index + 500))) continue;
    const span = elementSpan(text, m.index, 'div');
    if (span) blocks.push(text.slice(m.index, span.end));
  }
  return blocks;
}

export function parseProfileCommentPart(block, postId = 0) {
  const idm = /data-content="profile-post-comment-(\d+)"/.exec(block) || /id="js-profilePostComment-(\d+)"/.exec(block);
  if (!idm) return null;
  const commentId = Number(idm[1]);
  const openTag = /<div\b[^>]*>/i.exec(block)?.[0] || '';
  const dataAuthor = attr(openTag, 'data-author');
  const userTag = /<a\b[^>]*class="username[^"]*comment-user[^"]*"[^>]*>/i.exec(block)?.[0] || '';
  const userName = /<a\b[^>]*class="username[^"]*comment-user[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(block)?.[1] || '';
  const avAt = block.indexOf('class="comment-avatar');
  const avOpen = avAt >= 0 ? block.lastIndexOf('<span', avAt) : -1;
  const avSpan = avOpen >= 0 ? elementSpan(block, avOpen, 'span') : null;
  const avInner = avSpan?.inner || '';
  const avatarTag = /<img\b[^>]*>/i.exec(avInner)?.[0] || '';
  const avatarUrl = avatarTag ? attr(avatarTag, 'src') : '';
  let userId = Number(attr(userTag, 'data-user-id')) || 0;
  if (!userId) userId = Number(/data-user-id="(\d+)"/.exec(avInner)?.[1]) || Number(/\/u\/[^"/]+\.(\d+)\//.exec(avInner)?.[1]) || 0;
  const username = stripTags(userName) || dataAuthor;
  const dateTag = /<time\b[^>]*>/i.exec(block)?.[0] || '';
  let parsedHtml = '';
  let deleted = false;
  const bodyAt = block.indexOf('class="comment-body"');
  if (bodyAt >= 0) {
    const wrap = block.indexOf('<div class="bbWrapper">', bodyAt);
    if (wrap >= 0) parsedHtml = normalizeQuotes(rewritePostImages(balancedDiv(block, wrap)));
  } else if (block.includes('messageNotice--deleted')) {
    // Soft-deleted comment: voz swaps the body for a notice ("Đã xóa bởi …").
    deleted = true;
    const ulStart = block.indexOf('<ul', block.indexOf('messageNotice'));
    const ulSpan = ulStart >= 0 ? elementSpan(block, ulStart, 'ul') : null;
    const notice = stripTags(ulSpan?.inner || '');
    if (notice) parsedHtml = `<span class="u-muted">${escAttr(notice)}</span>`;
  }
  const message = deleted ? stripTags(parsedHtml) : signatureBbcode(parsedHtml);
  return {
    profile_post_comment_id: commentId,
    comment_id: commentId,
    profile_post_id: postId,
    user_id: userId,
    username,
    comment_date: timeFromTag(dateTag),
    message,
    message_parsed: parsedHtml,
    ...(deleted ? { is_deleted: true } : {}),
    User: { user_id: userId, username, avatar_urls: avatarUrls(/^https?:\/\//i.test(avatarUrl) ? avatarUrl : '') },
  };
}

export function parseProfileComments(html, postId = 0) {
  return profileCommentBlocks(html).map((block) => parseProfileCommentPart(block, postId)).filter(Boolean);
}

// One wall post article; returns the post plus the load-previous cursor for older comments.
export function parseProfilePostBlock(block) {
  const idm = /data-content="profile-post-(\d+)"/.exec(block) || /id="js-profilePost-(\d+)"/.exec(block);
  if (!idm) return null;
  const profile_post_id = Number(idm[1]);
  const openTag = /<article\b[^>]*>/i.exec(block)?.[0] || '';
  const dataAuthor = attr(openTag, 'data-author');
  const bodyAt = block.indexOf('class="message-body');
  const head = block.slice(0, bodyAt > 0 ? bodyAt : 4000);
  const nameBlock = /<h4 class="attribution"[^>]*>\s*<a\b[^>]*>([\s\S]*?)<\/a>/i.exec(head);
  const nameTag = nameBlock ? /<a\b[^>]*>/i.exec(nameBlock[0])?.[0] || '' : '';
  let userId = Number(attr(nameTag, 'data-user-id')) || 0;
  if (!userId) userId = Number(/\/u\/[^"/]+\.(\d+)\//.exec(nameTag)?.[1]) || 0;
  const username = stripTags(nameBlock?.[1] || '') || dataAuthor;
  const avAt = head.indexOf('class="avatar');
  let avatarUrl = '';
  if (avAt >= 0) {
    const avOpen = head.lastIndexOf('<a', avAt);
    const avSpan = avOpen >= 0 ? elementSpan(head, avOpen, 'a') : null;
    const img = avSpan ? /<img\b[^>]*>/i.exec(avSpan.inner)?.[0] || '' : '';
    avatarUrl = img ? attr(img, 'src') : '';
  }
  const headTime = /<time\b[^>]*>/i.exec(head)?.[0] || '';
  let parsedHtml = '';
  if (bodyAt >= 0) {
    const wrap = block.indexOf('<div class="bbWrapper">', bodyAt);
    if (wrap >= 0) parsedHtml = normalizeQuotes(rewritePostImages(balancedDiv(block, wrap)));
  }
  const comments = profileCommentBlocks(bodyAt > 0 ? block.slice(bodyAt) : block)
    .map((b) => parseProfileCommentPart(b, profile_post_id))
    .filter(Boolean);
  const loader = new RegExp(`/profile-posts/${profile_post_id}/load-previous\\?before=(\\d+)`).exec(block);
  const canComment = new RegExp(`action="/profile-posts/${profile_post_id}/add-comment"`).test(block);
  const post = {
    profile_post_id,
    user_id: userId,
    username,
    post_date: timeFromTag(headTime),
    message: signatureBbcode(parsedHtml),
    message_parsed: parsedHtml,
    comment_count: comments.length,
    latest_comments: comments,
    LatestComments: comments,
    can_comment: canComment,
    // voz renders the last few comments inline and a load-previous link for the rest;
    // comment_count then only counts the inline ones, so flag that older ones exist.
    ...(loader ? { has_more_comments: true } : {}),
    User: { user_id: userId, username, avatar_urls: avatarUrls(/^https?:\/\//i.test(avatarUrl) ? avatarUrl : '') },
  };
  return { post, loaderBefore: loader ? Number(loader[1]) : 0 };
}

export function parseProfilePosts(html, { ownerId = 0 } = {}) {
  const text = String(html);
  const posts = [];
  for (const m of text.matchAll(/<article\b[^>]*\bdata-content="profile-post-\d+"[^>]*>/gi)) {
    const span = elementSpan(text, m.index, 'article');
    if (!span) continue;
    const parsed = parseProfilePostBlock(text.slice(m.index, span.end));
    if (parsed) posts.push(parsed.post);
  }
  const page = findPagination(text);
  const owner = parseUserProfile(text, ownerId);
  const payload = {
    profile_posts: posts,
    pagination: withTotal(page, pageTotal(page, posts.length)),
  };
  if (owner.username) {
    payload.ProfileUser = { user_id: owner.user_id, username: owner.username, avatar_urls: owner.avatar_urls };
    for (const post of posts) post.ProfileUser = payload.ProfileUser;
  }
  return payload;
}

export function parseProfilePostPage(html, postId) {
  const text = String(html);
  const m = new RegExp(`<article\\b[^>]*\\bdata-content="profile-post-${postId}"[^>]*>`, 'i').exec(text);
  if (!m) return null;
  const span = elementSpan(text, m.index, 'article');
  if (!span) return null;
  return parseProfilePostBlock(text.slice(m.index, span.end));
}
