/** Scrape parsers: home nodes, forum page, thread lists and thread metadata. */

import { PER_PAGE, PREFIX_CLASS, attr, avatarUrls, decodeEntities, elementSpan, findPagination, parseCount, stripTags, timeFromTag, withTotal } from './base.js';

// ── Parsers: home / nodes ────────────────────────────────────────────────────

export function parseNodeExtra(extra) {
  const data = {};
  if (!extra) return data;
  const linkTag = /<a\b[^>]*class="node-extra-title"[^>]*>/i.exec(extra)?.[0] || '';
  const href = attr(linkTag, 'href');
  const lm = /\/t\/(?:[^/"]*\.)?(\d+)\/post-(\d+)/.exec(href) || /\/t\/(?:[^/"]*\.)?(\d+)\/?/.exec(href);
  if (lm) {
    data.last_thread_id = Number(lm[1]);
    if (lm[2]) data.last_post_id = Number(lm[2]);
  }
  let title = attr(linkTag, 'title');
  if (!title) {
    const inner = /<a\b[^>]*class="node-extra-title"[^>]*>([\s\S]*?)<\/a>/i.exec(extra)?.[1] || '';
    title = stripTags(inner.replace(/<span class="label[^"]*"[^>]*>[\s\S]*?<\/span>/gi, '').replace(/<span class="label-append">[\s\S]*?<\/span>/gi, ''));
  }
  if (title) data.last_thread_title = title;
  const time = /<time\b[^>]*>/i.exec(extra)?.[0] || '';
  const ts = timeFromTag(time);
  if (ts) data.last_post_date = ts;
  const user = /<li class="node-extra-user">([\s\S]*?)<\/li>/i.exec(extra)?.[1] || '';
  const userTag = /<a\b[^>]*>/i.exec(user)?.[0] || '';
  const uid = attr(userTag, 'data-user-id');
  if (uid) data.last_post_user_id = Number(uid);
  const uname = stripTags(user.replace(/<a\b[^>]*>/i, '').replace(/<\/a>/i, ''));
  if (uname) data.last_post_username = uname;
  const avatar = /<img\b[^>]*src="([^"]*avatars[^"]*)"/i.exec(extra)?.[1] || '';
  if (avatar) data.last_post_avatar_urls = { s: decodeEntities(avatar) };
  return data;
}

export function parseNodes(html) {
  const nodes = [];
  const treeMap = {};
  const chunks = String(html).split(/<div class="block block--category/).slice(1);
  const catIds = [];
  for (const chunk of chunks) {
    const anchor = /<span class="u-anchorTarget" id="([^"]+)"/.exec(chunk);
    const header = /<h2 class="block-header">([\s\S]*?)<\/h2>/.exec(chunk);
    const catId = anchor ? Number(String(anchor[1]).slice(String(anchor[1]).lastIndexOf('.') + 1)) : 0;
    if (!catId) continue;
    catIds.push(catId);
    treeMap[String(catId)] = [];
    nodes.push({
      node_id: catId,
      title: header ? stripTags(header[1]) : '',
      node_type_id: 'Category',
      description: '',
      display_in_list: true,
      type_data: {},
    });
    const parts = chunk.split(/(?=<div class="node node--id\d+ )/).slice(1);
    const lastAtDepth = {};
    for (const part of parts) {
      const head = /^<div class="node node--id(\d+) node--depth(\d+) node--(\w+)([^"]*)"/.exec(part);
      if (!head) continue;
      const nodeId = Number(head[1]);
      const depth = Number(head[2]);
      const kind = head[3];
      const parentId = depth <= 2 ? catId : (lastAtDepth[depth - 1] || catId);
      if (!treeMap[String(parentId)]) treeMap[String(parentId)] = [];
      if (!treeMap[String(parentId)].includes(nodeId)) treeMap[String(parentId)].push(nodeId);
      lastAtDepth[depth] = nodeId;

      const titleHtml = /<h3 class="node-title">([\s\S]*?)<\/h3>/.exec(part)?.[1] || '';
      const stats = {};
      for (const m of part.matchAll(/<dt>([^<]+)<\/dt>\s*<dd>([^<]+)<\/dd>/g)) {
        const label = stripTags(m[1]);
        if (/chủ đề|threads?/i.test(label)) stats.discussion_count = parseCount(m[2]);
        else if (/bài viết|messages?/i.test(label)) stats.message_count = parseCount(m[2]);
      }
      const extraAt = part.indexOf('<div class="node-extra">');
      const extra = extraAt >= 0 ? part.slice(extraAt) : '';
      const extraData = parseNodeExtra(extra);
      nodes.push({
        node_id: nodeId,
        title: stripTags(titleHtml),
        node_type_id: kind === 'search' ? 'SearchForum' : 'Forum',
        description: '',
        display_in_list: true,
        type_data: {
          discussion_count: stats.discussion_count || 0,
          message_count: stats.message_count || 0,
          is_unread: /node--unread/.test(head[0]),
          ...extraData,
        },
      });
    }
  }
  if (catIds.length) treeMap['0'] = catIds;
  return { nodes, tree_map: treeMap };
}

// ── Parsers: forum page + breadcrumbs ────────────────────────────────────────

export function parseBreadcrumbs(html) {
  const crumbs = [];
  const block = /<ul class="p-breadcrumbs[^"]*"[^>]*>([\s\S]*?)<\/ul>/.exec(html)?.[1] || '';
  for (const m of block.matchAll(/<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const href = m[1];
    const title = stripTags(m[2]);
    if (!title) continue;
    const idMatch = /(?:^|\/)f\/[^/]*?\.(\d+)\/?$/i.exec(href) || /#[-a-z0-9]+\.(\d+)/i.exec(href);
    // voz's list starts with the site root ("Diễn đàn" → "/", proxied "/forum/", translate
    // hosts "/?…"); the SPA prepends its own "Diễn đàn" crumb and REST breadcrumbs only
    // hold the parent forums.
    if (!idMatch) {
      const pathOnly = href.replace(/^https?:\/\/[^/]*/i, '').replace(/[?#].*$/, '');
      if (/^\/?(?:forum)?\/?$/i.test(pathOnly) || /^Diễn đàn$/i.test(title)) continue;
    }
    const crumb = { title };
    if (idMatch) crumb.node_id = Number(idMatch[1]);
    crumbs.push(crumb);
  }
  return crumbs;
}

export function parseForum(html, nodeId) {
  const title = stripTags(/<h1 class="p-title-value">([\s\S]*?)<\/h1>/.exec(html)?.[1] || '');
  return {
    forum: {
      node_id: Number(nodeId),
      title,
      description: '',
      breadcrumbs: parseBreadcrumbs(html),
    },
  };
}

// ── Parsers: thread lists (forum view + what's new) ─────────────────────────

export function prefixFromPart(part) {
  const link = /<a href="([^"]*prefix_id=(\d+))"[^>]*class="labelLink"[^>]*>([\s\S]*?)<\/a>/.exec(part);
  if (link) {
    const label = /<span class="label label--(\w+)[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(link[3]);
    return {
      prefix_id: Number(link[2]),
      prefix: stripTags(link[3]),
      prefixClass: label ? label[1] : '',
    };
  }
  const label = /<div class="structItem-title">[\s\S]{0,300}?<span class="label label--(\w+)[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(part);
  if (label) return { prefix_id: PREFIX_CLASS[label[1]] || 0, prefix: stripTags(label[2]), prefixClass: label[1] };
  return null;
}

export function parseThreadItem(part) {
  const idMatch = /js-threadListItem-(\d+)/.exec(part) || /\/t\/(?:[^/"]*\.)?(\d+)\//.exec(part);
  if (!idMatch) return null;
  const thread_id = Number(idMatch[1]);
  const titleHtml = /<div class="structItem-title">([\s\S]*?)<\/div>/.exec(part)?.[1] || '';
  const titleAnchor = /<a\b[^>]*>([\s\S]*?)<\/a>/.exec(titleHtml.replace(/<a\b[^>]*class="labelLink"[^>]*>[\s\S]*?<\/a>/i, ''))?.[1] || '';
  const title = stripTags(titleAnchor) || attr(/<a\b[^>]*>/.exec(titleHtml)?.[0] || '', 'title');
  const prefix = prefixFromPart(part);

  // Starter avatar: only the first <a class="avatar"> in the icon cell. The cell can
  // also hold a .structItem-secondaryIcon span with the *viewer's* avatar ("you posted
  // in this thread"), so a plain img scan inside the cell grabs the wrong person.
  const iconCell = /<div class="structItem-iconContainer">([\s\S]{0,900}?)<\/div>/.exec(part)?.[1] || '';
  const starterAnchor = /<a\b[^>]*class="[^"]*\bavatar\b[^"]*"[^>]*>/.exec(iconCell);
  const starterSpan = starterAnchor ? elementSpan(iconCell, starterAnchor.index, 'a') : null;
  const avatarUrl = starterSpan ? (/\bsrc="([^"]+)"/.exec(starterSpan.inner)?.[1] || '') : '';
  const firstUser = /<a\b[^>]*class="username[^"]*"[^>]*>([\s\S]*?)<\/a>/.exec(part);
  const userTag = /<a\b[^>]*class="username[^"]*"[^>]*>/.exec(part)?.[0] || '';
  const username = firstUser ? stripTags(firstUser[1]) : '';
  const user_id = Number(attr(userTag, 'data-user-id')) || 0;
  const startTimeTag = /<li class="structItem-startDate">[\s\S]{0,600}?<time\b[^>]*>/i.exec(part)?.[0] || '';
  const post_date = timeFromTag(startTimeTag);

  const meta = /<div class="structItem-cell--meta"[\s\S]*?<\/div>\s*<\/div>/.exec(part)?.[0] || part;
  let reply_count = 0;
  let view_count = 0;
  for (const m of meta.matchAll(/<dt>([^<]+)<\/dt>\s*<dd>([^<]+)<\/dd>/g)) {
    const label = stripTags(m[1]);
    if (/trả lời|replies|replies?/i.test(label)) reply_count = parseCount(m[2]);
    else if (/lượt xem|views?/i.test(label)) view_count = parseCount(m[2]);
  }

  // The latest-post cell's class is "structItem-cell structItem-cell--latest" — the old
  // regex expected the bare class, never matched, and the part.slice fallback took the
  // thread's own startDate + starter username (right column showed the starter).
  const latestStart = part.search(/<div\b[^>]*class="[^"]*\bstructItem-cell--latest\b[^"]*"[^>]*>/);
  const latestSpan = latestStart >= 0 ? elementSpan(part, latestStart, 'div') : null;
  const latest = latestSpan ? latestSpan.inner : '';
  const latestTimeTag = /<time\b[^>]*>/i.exec(latest)?.[0] || '';
  const last_post_date = timeFromTag(latestTimeTag);
  const latestUser = /<a\b[^>]*class="username[^"]*"[^>]*>([\s\S]*?)<\/a>/.exec(latest);
  const latestUserTag = /<a\b[^>]*class="username[^"]*"[^>]*>/.exec(latest)?.[0] || '';
  const last_post_username = latestUser ? stripTags(latestUser[1]) : '';
  const last_post_user_id = Number(attr(latestUserTag, 'data-user-id')) || 0;

  // Forum link (what's new list shows it as a plain link in the minor row).
  const forumLink = /<li><a href="([^"]*\/f\/(?:[^/"]*\.)?(\d+)\/?)"[^>]*>([^<]+)<\/a><\/li>/.exec(part);
  const Forum = forumLink ? { node_id: Number(forumLink[2]), title: stripTags(forumLink[3]) } : undefined;

  const thread = {
    thread_id,
    title,
    username,
    user_id,
    post_date,
    reply_count,
    view_count,
    last_post_date,
    last_post_user_id,
    last_post_username,
    discussion_open: !/structItem-status--locked/.test(part),
    sticky: /structItem-status--sticky/.test(part),
    is_unread: /structItem--thread[^"]*\bis-unread\b/.test(part),
    // Mods see soft-deleted threads: row gets `is-deleted` + a deleted status icon and
    // "Đã xóa bởi <name>" + delete time in the minor row (voz still marks them locked too).
    is_deleted: /structItem--thread[^"]*\bis-deleted\b/.test(part) || /structItem-status--deleted/.test(part),
    User: { user_id, username, avatar_urls: avatarUrls(avatarUrl ? decodeEntities(avatarUrl) : '') },
  };
  if (thread.is_deleted) {
    const del = /<li>\s*Đã x[óo]a b[ởo]i\s+([^<]{1,80})<\/li>\s*<li>\s*<time\b[^>]*>/i.exec(part);
    if (del) {
      thread.deleted_by = stripTags(del[1]);
      thread.delete_date = timeFromTag(/<time\b[^>]*>/i.exec(del[0])?.[0] || '');
    }
  }
  if (prefix) {
    thread.prefix = prefix.prefix;
    thread.prefix_title = prefix.prefix;
    if (prefix.prefix_id) thread.prefix_id = prefix.prefix_id;
  }
  if (Forum) thread.Forum = Forum;
  return thread;
}

export function parseThreadList(html, { forumId = 0, forumTitle = '' } = {}) {
  const text = String(html);
  const parts = text.split(/(?=<(?:div|li)\s+class="structItem structItem--thread)/).slice(1);
  const threads = [];
  const sticky = [];
  for (const part of parts) {
    const thread = parseThreadItem(part);
    if (!thread) continue;
    if (forumId && !thread.Forum) thread.Forum = { node_id: Number(forumId), title: forumTitle };
    if (thread.sticky) sticky.push(thread);
    else threads.push(thread);
  }
  const page = findPagination(text);
  const count = sticky.length + threads.length;
  const total = page.last_page > 1
    ? (page.current_page === page.last_page ? (page.last_page - 1) * PER_PAGE + count : page.last_page * PER_PAGE)
    : count;
  return { threads, sticky, pagination: withTotal(page, total) };
}

// ── Parsers: thread page (metadata + posts) ──────────────────────────────────

export function parseThreadMeta(html, threadId) {
  const head = /<h1 class="p-title-value">([\s\S]*?)<\/h1>/.exec(html)?.[1] || '';
  const labelMatch = /<span class="label label--(\w+)[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(head);
  const title = stripTags(head.replace(/<span class="label[^"]*"[^>]*>[\s\S]*?<\/span>/gi, '').replace(/<span class="label-append">[\s\S]*?<\/span>/gi, ''));
  const desc = /<div class="p-description">([\s\S]*?)<\/div>\s*<\/div>/.exec(html)?.[1] || /<div class="p-description">([\s\S]*?)<\/div>/.exec(html)?.[1] || '';
  const authorTag = /<a\b[^>]*class="username[^"]*"[^>]*>/i.exec(desc)?.[0] || '';
  const authorInner = /<a\b[^>]*class="username[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(desc)?.[1] || '';
  const timeTag = /<time\b[^>]*>/i.exec(desc)?.[0] || '';
  const crumbs = parseBreadcrumbs(html);
  const forumCrumb = [...crumbs].reverse().find((c) => c.node_id) || null;

  const statsBlock = /data-widget-key="thread_view__thread_statistics"[\s\S]*?<\/dl>\s*<\/div>\s*<\/div>/.exec(html)?.[0] || html;
  const replyMatch = /count--replies[\s\S]{0,200}?<dd>([^<]+)<\/dd>/.exec(statsBlock);
  const viewMatch = /count--views[\s\S]{0,200}?<dd>([^<]+)<\/dd>/.exec(statsBlock);

  const thread = {
    thread_id: Number(threadId),
    title,
    username: authorInner ? stripTags(authorInner) : '',
    user_id: Number(attr(authorTag, 'data-user-id')) || 0,
    post_date: timeFromTag(timeTag),
    reply_count: replyMatch ? parseCount(replyMatch[1]) : 0,
    view_count: viewMatch ? parseCount(viewMatch[1]) : 0,
    can_reply: /js-quickReply|quick-reply|\/add-reply\b|id="reply-message"/.test(html),
    is_unread: false,
  };
  if (labelMatch) {
    thread.prefix = stripTags(labelMatch[2]);
    thread.prefix_title = thread.prefix;
    thread.prefix_id = PREFIX_CLASS[labelMatch[1]] || 0;
  }
  if (forumCrumb) thread.Forum = { node_id: forumCrumb.node_id, title: forumCrumb.title };
  thread.User = { user_id: thread.user_id, username: thread.username, avatar_urls: {} };
  return thread;
}
