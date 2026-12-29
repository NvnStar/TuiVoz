/** Scrape parsers: direct messages, alerts, account identity, reactions/smilies catalogues, bookmarks and member lookup. */

import { REACTION_CATALOGUE, attr, avatarUrls, balancedDiv, decodeEntities, findPagination, pageTotal, parseCount, stripTags, timeFromTag, withTotal } from './base.js';
import { normalizeQuotes, parseAttachments, parseAuthorAvatar, parseAuthorSignature, rewritePostImages, signatureBbcode } from './bbcode.js';

// ── Parsers: conversations (DM) ──────────────────────────────────────────────

// Username entries inside a container (list row or conversation description).
export function parseParticipants(html) {
  const recipients = {};
  let starter = null;
  const re = /<(a|span)\b[^>]*class="username[^"]*"[^>]*>/g;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[0];
    const uid = Number(attr(tag, 'data-user-id')) || 0;
    if (!uid) continue;
    const close = html.indexOf(`</${m[1]}>`, m.index + tag.length);
    if (close < 0) continue;
    const name = stripTags(html.slice(m.index + tag.length, close));
    if (!name) continue;
    if (!recipients[String(uid)]) recipients[String(uid)] = name;
    if (!starter) starter = { user_id: uid, username: name };
    // XF marks the conversation opener in the title attribute (en + vi).
    if (/starter|bắt đầu/i.test(attr(tag, 'title'))) starter = { user_id: uid, username: name };
  }
  return { recipients, starter };
}

export function lastMessageDate(part) {
  const latest = /<time\b[^>]*class="[^"]*structItem-latestDate[^"]*"[^>]*>/.exec(part)?.[0]
    || /class="[^"]*structItem-latestDate[^"]*"[^>]*>\s*<time\b[^>]*>/.exec(part)?.[0];
  if (latest) return timeFromTag(latest);
  const start = /class="structItem-startDate"[\s\S]{0,500}?<time\b[^>]*>/.exec(part)?.[0] || '';
  return timeFromTag(start);
}

export function parseConversationItem(part) {
  const href = /<a href="([^"]*\/direct-messages\/[^"]+)" class="structItem-title"/.exec(part)?.[1]
    || /<a href="([^"]*\/direct-messages\/[^"]+)"/.exec(part)?.[1] || '';
  const idMatch = /\.(\d+)\/(?:unread|latest)?\/?$/.exec(href.replace(/\/(unread|latest)\/?$/, '/'))
    || /\.(\d+)\//.exec(href)
    || /value="(\d+)" class="js-inlineModToggle"/.exec(part);
  const conversation_id = Number(idMatch?.[1]) || 0;
  if (!conversation_id) return null;
  const titleBlock = /class="structItem-title"[^>]*>([\s\S]*?)<\/a>/.exec(part)?.[1] || '';
  const partsBlock = /<ul class="structItem-parts">([\s\S]*?)<li class="structItem-startDate">/.exec(part)?.[1] || part;
  const { recipients, starter } = parseParticipants(partsBlock);
  const iconCell = /<div class="structItem-iconContainer">([\s\S]{0,900}?)<\/div>/.exec(part)?.[1] || '';
  const avatar = /\bsrc="([^"]+)"/.exec(iconCell)?.[1] || '';
  const repliesMatch = /<dt>\s*(?:Replies|Trả lời)\s*<\/dt>\s*<dd>([^<]+)<\/dd>/i.exec(part);
  return {
    conversation_id,
    title: stripTags(titleBlock),
    user_id: starter?.user_id || 0,
    username: starter?.username || '',
    Starter: { user_id: starter?.user_id || 0, username: starter?.username || '', avatar_urls: avatar ? { s: decodeEntities(avatar) } : {} },
    recipients,
    reply_count: repliesMatch ? parseCount(repliesMatch[1]) : 0,
    last_message_date: lastMessageDate(part),
    is_unread: /structItem--conversation[^"]*\bis-unread\b/.test(part),
    can_reply: true,
  };
}

export function parseConversations(html) {
  const text = String(html);
  const parts = text.split(/(?=<div class="structItem structItem--conversation)/).slice(1);
  const conversations = [];
  for (const part of parts) {
    const conv = parseConversationItem(part);
    if (conv) conversations.push(conv);
  }
  const page = findPagination(text);
  return { conversations, pagination: withTotal(page, pageTotal(page, conversations.length)) };
}

export function parseConversationMessagePart(part) {
  const idm = /id="convMessage-(\d+)"/.exec(part) || /data-content="message-(\d+)"/.exec(part);
  if (!idm) return null;
  const message_id = Number(idm[1]);
  const openTag = /<article\b[^>]*>/i.exec(part)?.[0] || '';
  const dataAuthor = attr(openTag, 'data-author');
  const nameBlock = /<h4 class="message-name">([\s\S]*?)<\/h4>/.exec(part)?.[1] || '';
  const nameInner = /<a\b[^>]*data-user-id[^>]*>([\s\S]*?)<\/a>/i.exec(nameBlock)?.[0] || nameBlock;
  const user_id = Number(attr(nameInner, 'data-user-id')) || 0;
  const username = stripTags(nameBlock) || dataAuthor;
  const avatarUrl = parseAuthorAvatar(part);
  const titleBlock = /<h5 class="userTitle message-userTitle"[^>]*>([\s\S]*?)<\/h5>/.exec(part)?.[1] || '';
  const dateTag = /<time\b[^>]*>/i.exec(part)?.[0] || '';
  let parsedHtml = '';
  const bodyIdx = part.indexOf('message-body js-selectToQuote');
  if (bodyIdx >= 0) {
    const wrap = part.indexOf('<div class="bbWrapper">', bodyIdx);
    if (wrap >= 0) parsedHtml = normalizeQuotes(rewritePostImages(balancedDiv(part, wrap)));
  }
  const lastEdit = /message-lastEdit[\s\S]{0,400}?<time\b[^>]*>/i.exec(part)?.[0] || '';
  const signatureHtml = parseAuthorSignature(part);
  const signatureBbc = signatureHtml ? signatureBbcode(signatureHtml) : '';
  return {
    message_id,
    conversation_id: 0,
    user_id,
    username,
    message_date: timeFromTag(dateTag),
    last_edit_date: lastEdit ? timeFromTag(/<time\b[^>]*>/i.exec(lastEdit)?.[0] || '') : 0,
    message: signatureBbcode(parsedHtml),
    message_parsed: parsedHtml,
    can_edit: /actionBar-action--edit|data-xf-click="edit"/.test(part),
    Attachments: parseAttachments(part),
    User: {
      user_id,
      username,
      avatar_urls: avatarUrls(avatarUrl),
      ...(titleBlock ? { user_title: stripTags(titleBlock) } : {}),
      ...(signatureHtml ? { signature_html: signatureHtml, ...(signatureBbc ? { signature: signatureBbc } : {}) } : {}),
    },
  };
}

export function parseConversation(html, convId) {
  const text = String(html);
  const lbid = /data-lb-id="conversation-(\d+)"/.exec(text) || /\.(\d+)\/add-reply/.exec(text);
  const conversation_id = Number(convId) || Number(lbid?.[1]) || 0;
  const title = stripTags(/<h1 class="p-title-value">([\s\S]*?)<\/h1>/.exec(text)?.[1] || '');
  const desc = /<div class="p-description">([\s\S]*?)<\/div>\s*<\/div>/.exec(text)?.[1] || '';
  const { recipients, starter } = parseParticipants(desc);
  const starts = [...text.matchAll(/<article\b[^>]*class="message message--conversationMessage[^"]*"[^>]*>/gi)];
  const messages = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i].index;
    const end = i + 1 < starts.length ? starts[i + 1].index : text.length;
    const msg = parseConversationMessagePart(text.slice(start, end));
    if (msg) {
      msg.conversation_id = conversation_id;
      messages.push(msg);
    }
  }
  const page = findPagination(text);
  const total = pageTotal(page, messages.length);
  const last_message_date = messages.reduce((max, m) => Math.max(max, Number(m.message_date) || 0), 0);
  const conversation = {
    conversation_id,
    title,
    user_id: starter?.user_id || 0,
    username: starter?.username || '',
    reply_count: Math.max(0, total - 1),
    last_message_date,
    is_unread: false,
    can_reply: /js-quickReply|\/add-reply\b|quick-reply/.test(text),
  };
  if (starter) conversation.Starter = { user_id: starter.user_id, username: starter.username, avatar_urls: {} };
  conversation.recipients = recipients;
  return { conversation, messages, pagination: withTotal(page, total) };
}

// ── Parsers: alerts ──────────────────────────────────────────────────────────

export function parseAlertItem(part) {
  const idm = /data-alert-id="(\d+)"/.exec(part);
  if (!idm) return null;
  const alert_id = Number(idm[1]);
  const openTag = /<li\b[^>]*data-alert-id[^>]*>/i.exec(part)?.[0] || '';
  const isUnread = /\bis-unread\b/.test(openTag);
  const dateTag = /<time\b[^>]*>/i.exec(part)?.[0] || '';
  const event_date = timeFromTag(dateTag);
  const figure = /contentRow-figure--user(["\s\S]*?)<\/div>/i.exec(part)?.[1] || '';
  const figureLink = /<a\b[^>]*>/i.exec(figure)?.[0] || '';
  const user_id = Number(attr(figureLink, 'data-user-id')) || 0;
  const avatar = attr(/<img\b[^>]*>/i.exec(figure)?.[0] || '', 'src');
  const userBlock = /<div class="contentRow-main[^"]*">([\s\S]*?)<div class="contentRow-minor/i.exec(part)?.[1] || part;
  const username = stripTags(/<a\b[^>]*class="username[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(userBlock)?.[1] || '');
  const reactionTag = /<span\b[^>]*class="reaction[^"]*"[^>]*data-reaction-id="(\d+)"[^>]*>[\s\S]*?<img\b[^>]*alt="([^"]*)"/i.exec(userBlock);
  const reaction_title = reactionTag ? decodeEntities(reactionTag[2]) : '';

  let alert_url = '';
  let content_type = '';
  let content_id = 0;
  for (const m of userBlock.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>/gi)) {
    const href = m[1];
    let cm = /^\/p\/(\d+)\//.exec(href);
    if (cm) { content_type = 'post'; content_id = Number(cm[1]); alert_url = `https://voz.vn/p/${cm[1]}/`; break; }
    cm = /^\/profile-posts\/comments\/(\d+)\//.exec(href);
    if (cm) { content_type = 'profile_post_comment'; content_id = Number(cm[1]); alert_url = `https://voz.vn${href}`; break; }
    cm = /^\/profile-posts\/(\d+)\//.exec(href);
    if (cm) { content_type = 'profile_post'; content_id = Number(cm[1]); alert_url = `https://voz.vn${href}`; break; }
    cm = /^\/direct-messages\/replies\/(\d+)\//.exec(href);
    if (cm) { content_type = 'conversation_message'; content_id = Number(cm[1]); alert_url = `https://voz.vn${href}`; break; }
    cm = /^\/t\/(?:[^/"]*\.)?(\d+)\/(?:post-)?(\d+)/.exec(href);
    if (cm) { content_type = 'post'; content_id = Number(cm[2]) || Number(cm[1]); alert_url = `https://voz.vn${href}`; break; }
  }

  // Thread title follows the prefix label markup ("<span class=label>..</span><span class=label-append>..</span>Title").
  let content_title = '';
  const labelled = /<span class="label-append">[^<]*<\/span>([\s\S]*)$/.exec(userBlock);
  if (labelled) content_title = stripTags(labelled[1]);
  else {
    const plain = stripTags(userBlock);
    const tm = /(?:trong chủ đề|in the thread|in thread)\s+(.+)$/i.exec(plain);
    if (tm) content_title = tm[1].trim();
  }

  return {
    alert_id,
    user_id,
    username,
    User: { user_id, username, avatar_urls: avatar ? { s: decodeEntities(avatar) } : {} },
    content_type,
    content_id,
    content_title,
    content_action: '',
    event_date,
    read_date: isUnread ? 0 : event_date,
    alert_url,
    alert_text: stripTags(userBlock),
    reaction_title,
    action: reaction_title ? 'reaction' : '',
  };
}

export function parseAlerts(html, { unread = false } = {}) {
  const text = String(html);
  const parts = text.split(/(?=<li\b[^>]*data-alert-id=")/).slice(1);
  let alerts = [];
  for (const part of parts) {
    const alert = parseAlertItem(part);
    if (alert) alerts.push(alert);
  }
  if (unread) alerts = alerts.filter((a) => !a.read_date);
  const page = findPagination(text);
  return { alerts, pagination: withTotal(page, pageTotal(page, alerts.length)) };
}

// ── Parsers: account identity ────────────────────────────────────────────────

// Best-effort identity from a logged-in voz page (account page carries the
// username input; every page carries userId). Null when the visitor is a guest.
export function parseMe(html) {
  const text = String(html || '');
  const loggedIn = /data-logged-in="true"/i.test(text);
  const userId = Number(/(?:^|[\s,{//])userId:\s*(\d+)/.exec(text)?.[1]) || 0;
  if (!loggedIn && !userId) return null;
  if (!userId || userId <= 0) return null;
  let username = '';
  const accountField = /<input\b[^>]*name="username"[^>]*>/i.exec(text)?.[0]
    || /<input\b[^>]*value="[^"]*"[^>]*name="username"[^>]*>/i.exec(text)?.[0]
    || '';
  if (accountField) username = attr(accountField, 'value');
  if (!username) {
    const nav = /<a\b[^>]*class="p-navgroup-link[^"]*p-navgroup-link--user[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(text)?.[1] || '';
    const textSpan = /<span class="p-navgroup-linkText">([\s\S]*?)<\/span>/.exec(nav)?.[1] || '';
    username = stripTags(textSpan || nav);
  }
  if (!username) {
    const menu = /id="menu--account"[\s\S]{0,1500}?<h2[^>]*>([\s\S]*?)<\/h2>/.exec(text)?.[1] || '';
    username = stripTags(menu);
  }
  const bucket = Math.floor(userId / 1000);
  const avatar = `https://data.voz.vn/avatars/m/${bucket}/${userId}.jpg`;
  return {
    user_id: userId,
    username,
    avatar_urls: { s: avatar, m: avatar, l: avatar },
    can_warn: /warning_definition|canWarn/i.test(text),
    is_staff: /p-navgroup-link--user[\s\S]{0,2000}?username--staff|username--staff/.test(text),
  };
}

export function parseReactions() {
  return { reactions: REACTION_CATALOGUE.map((r) => ({ ...r })) };
}

// voz's REST /voz/smilies is blocked with the rest of /api; /help/smilies/ (public page)
// lists the same catalog as a table: image + title + code spans.
export function parseSmilies(html) {
  const smilies = [];
  for (const m of String(html || '').matchAll(/<tr class="dataList-row[^"]*">([\s\S]*?)<\/tr>/g)) {
    const row = m[1];
    const imgTag = /<img\b[^>]*>/i.exec(row)?.[0] || '';
    if (!/\bsmilie\b/.test(attr(imgTag, 'class'))) continue;
    const src = attr(imgTag, 'src');
    if (!/^https?:\/\//i.test(src)) continue;
    const srcset = attr(imgTag, 'srcset');
    const twoX = /,\s*(\S+)\s+2x(?:,|$)/.exec(srcset)?.[1] || '';
    const codes = [...row.matchAll(/class="smilieText">([^<]*)</g)]
      .map((x) => decodeEntities(x[1]).trim())
      .filter(Boolean);
    if (!codes.length) {
      const short = decodeEntities(attr(imgTag, 'data-shortname')).trim();
      if (short) codes.push(short);
    }
    if (!codes.length) continue;
    const title = stripTags(/class="dataList-mainRow"[^>]*>([\s\S]*?)<\/div>/.exec(row)?.[1] || '')
      || decodeEntities(attr(imgTag, 'alt'));
    // popo smilies are 24×24, popopo (the big set) 48×48; the help table has no
    // width/height attrs, so take the size from the folder name.
    const size = /\/smilies\/popopo\//.test(src) ? 48 : 24;
    smilies.push({
      title,
      image_url: decodeEntities(src),
      image_url_2x: twoX ? decodeEntities(twoX) : '',
      width: Number(attr(imgTag, 'width')) || size,
      height: Number(attr(imgTag, 'height')) || size,
      codes,
    });
  }
  return { smilies };
}

// The help page rarely changes; keep the parsed catalog per isolate for a while.
export const SMILIE_CACHE = { t: 0, payload: null };

export const SMILIE_CACHE_TTL = 6 * 60 * 60 * 1000;

export function cachedSmilies() {
  return SMILIE_CACHE.payload && Date.now() - SMILIE_CACHE.t < SMILIE_CACHE_TTL ? SMILIE_CACHE.payload : null;
}

// /account/bookmarks — one contentRow per bookmarked post; REST shape is
// {bookmarks:[{bookmark_id, bookmark_date, Post:{…, Thread:{…}}}], pagination}.
export function parseBookmarks(html) {
  const text = String(html);
  const bookmarks = [];
  for (const chunk of text.split(/(?=<li class="block-row block-row--separated)/).slice(1)) {
    const postId = Number(/(?:href=")?\/p\/(\d+)\/bookmark/.exec(chunk)?.[1]) || 0;
    if (!postId) continue;
    // Labeled bookmarks link the thread (/t/<slug>.<id>/); untitled ones link /p/<id>/
    // with the thread title inside "Bài viết trong chủ đề '…'" (no thread id).
    const threadHref = /<a href="([^"]*\/t\/([^"/]+)\.(\d+)\/)"[^>]*>([\s\S]*?)<\/a>/.exec(chunk);
    const titleBlock = /<div class="contentRow-title">([\s\S]*?)<\/div>/.exec(chunk)?.[1] || '';
    const threadId = Number(threadHref?.[3]) || 0;
    const rawTitle = threadHref ? decodeEntities(stripTags(threadHref[4])) : decodeEntities(stripTags(titleBlock));
    const title = rawTitle.replace(/^.*?trong chủ đề\s+/i, '').replace(/^Chủ đề\s+/, '').replace(/^['"“]|['"”]$/g, '').trim();
    const snippetBlock = /<div class="contentRow-snippet">([\s\S]*?)<\/div>/.exec(chunk)?.[1] || '';
    const message = decodeEntities(stripTags(snippetBlock)).replace(/\s+/g, ' ').trim();
    const user = /<a href="\/u\/([^/"]+)\.(\d+)\/"[^>]*class="[^"]*username/.exec(chunk)
      || /<a href="\/u\/([^/"]+)\.(\d+)\/"/.exec(chunk);
    const username = user ? decodeURIComponent(user[1]) : '';
    const userId = user ? Number(user[2]) : 0;
    const avatar = /<img[^>]*src="([^"]*\/avatars\/[^"]*)"/.exec(chunk)?.[1] || '';
    const dateMatch = /<time[^>]*data-timestamp="(\d+)"/.exec(chunk);
    bookmarks.push({
      bookmark_id: postId,
      bookmark_date: dateMatch ? Number(dateMatch[1]) : 0,
      Post: {
        post_id: postId,
        thread_id: threadId,
        user_id: userId,
        username,
        post_date: 0,
        message,
        message_parsed: '',
        position: null,
        User: { user_id: userId, username, avatar_urls: avatar ? avatarUrls(decodeEntities(avatar)) : { s: '', m: '', l: '' } },
        Thread: { thread_id: threadId, title, slug: threadHref?.[2] || '' },
      },
    });
  }
  const page = findPagination(text);
  return { bookmarks, pagination: withTotal(page, pageTotal(page, bookmarks.length)) };
}

// /u/find?q=&_xfResponseType=json returns {results:[{id, iconHtml}]} with the
// user id + avatar inside iconHtml; REST /users/find-name returns {exact, recommendations}.
export function parseFindUsers(text, query) {
  let json = null;
  try { json = JSON.parse(String(text || '')); } catch { json = null; }
  const rows = Array.isArray(json?.results) ? json.results : [];
  const users = [];
  for (const row of rows) {
    const username = String(row?.id || row?.text || '').trim();
    if (!username) continue;
    const icon = String(row?.iconHtml || '');
    const user_id = Number(/data-user-id="(\d+)"/.exec(icon)?.[1]) || 0;
    const avatar = /<img[^>]*src="([^"]+)"/.exec(icon)?.[1] || '';
    users.push({ user_id, username, avatar_urls: avatar ? avatarUrls(avatar) : { s: '', m: '', l: '' } });
  }
  const q = String(query || '').trim().toLowerCase();
  const exact = users.find((u) => u.username.toLowerCase() === q) || null;
  return exact ? { exact, recommendations: users.filter((u) => u !== exact) } : { recommendations: users };
}

// /p/{id}/reactions — same rows parseReactionRows (v1) reads, kept local here.
export function parseReactionUsers(html, postId) {
  const rows = [];
  for (const chunk of String(html || '').split(/block-row--separated/).slice(1)) {
    const userId = /data-user-id="(\d+)"/.exec(chunk)?.[1];
    if (!userId) continue;
    const userMatch = /<a[^>]*class="[^"]*username[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(chunk)
      || /<a[^>]*data-user-id="\d+"[^>]*>([\s\S]*?)<\/a>/i.exec(chunk);
    const reactionId = /data-reaction-id="(\d+)"/.exec(chunk)?.[1];
    const imgTag = /<img[^>]*class="[^"]*reaction-image[^"]*"[^>]*>/i.exec(chunk)?.[0] || '';
    const avatar = /<img[^>]*class="[^"]*avatar[^"]*"[^>]*src="([^"]+)"/i.exec(chunk)?.[1]
      || /<img[^>]*src="([^"]*avatars[^"]*)"[^>]*>/i.exec(chunk)?.[1];
    rows.push({
      user_id: Number(userId),
      username: userMatch ? decodeEntities(stripTags(userMatch[1])) : '',
      reaction_id: reactionId ? Number(reactionId) : null,
      reaction_title: imgTag ? decodeEntities(attr(imgTag, 'alt')) : null,
      avatar_url: avatar ? decodeEntities(avatar) : '',
    });
  }
  return { post_id: Number(postId) || 0, users: rows };
}
