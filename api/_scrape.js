/** HTML scraper: voz.vn pages → XenForo REST-shaped payloads (fallback when /api is blocked). */

const PER_PAGE = 20;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PREFIX_CLASS = {
  primary: 12, accent: 13, red: 14, green: 15, orange: 16, royalBlue: 17, gray: 18, olive: 19,
};

// voz.vn only has two reactions (Ưng / Gạch); the catalogue is normally /voz/reactions.
const REACTION_CATALOGUE = [
  { reaction_id: 1, title: 'Ưng', image_url: 'https://statics.voz.tech/styles/next/xenforo/reactions/popo/sweet_kiss.png', active: true },
  { reaction_id: 2, title: 'Gạch', image_url: 'https://statics.voz.tech/styles/next/xenforo/reactions/popo/beat_brick.png', active: true },
];

// ── Generic helpers ──────────────────────────────────────────────────────────

function decodeEntities(value) {
  return String(value || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)));
}

function stripTags(html) {
  return decodeEntities(String(html || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function attr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i');
  const single = new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`, 'i');
  const m = re.exec(tag) || single.exec(tag);
  return m ? decodeEntities(m[1]) : '';
}

// XenForo abbreviates big counts per locale: "3,4K" (vi) / "74.5K" (en) / "118.502" (vi raw).
function parseCount(raw) {
  const text = String(raw || '').replace(/[^\d.,KMB+]/gi, '');
  if (!text) return 0;
  const m = /^([\d.,]+)\s*([KMB])?/i.exec(text);
  if (!m) return 0;
  const numText = m[1];
  const suffix = m[2];
  if (suffix) {
    // Last separator is the decimal mark whichever locale wrote it.
    const lastSep = Math.max(numText.lastIndexOf('.'), numText.lastIndexOf(','));
    let normalized = numText;
    if (lastSep >= 0) {
      normalized = numText.slice(0, lastSep).replace(/[.,]/g, '') + '.' + numText.slice(lastSep + 1);
    }
    const n = parseFloat(normalized) * ({ k: 1e3, m: 1e6, b: 1e9 }[suffix.toLowerCase()] || 1);
    return Number.isFinite(n) ? Math.round(n) : 0;
  }
  const n = parseInt(numText.replace(/[.,]/g, ''), 10);
  return Number.isFinite(n) ? n : 0;
}

function timeFromTag(tag) {
  const stamp = /\bdata-timestamp="(\d+)"/.exec(tag || '');
  if (stamp) return Number(stamp[1]);
  const iso = /\bdatetime="([^"]+)"/.exec(tag || '');
  if (!iso) return 0;
  const ms = Date.parse(iso[1]);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

// REST avatar_urls shape; all-empty means "no avatar" (skips avatar.js's guessed URL).
function avatarUrls(src) {
  const url = String(src || '').trim();
  return { s: url, m: url, l: url };
}

// Inner HTML of a <div> whose opening tag starts at `start`.
function balancedDiv(html, start) {
  const gt = html.indexOf('>', start);
  if (gt < 0) return '';
  let depth = 1;
  const re = /<\/?div\b/gi;
  re.lastIndex = gt + 1;
  let m;
  while ((m = re.exec(html))) {
    if (m[0][1] === '/') {
      depth--;
      if (!depth) return html.slice(gt + 1, m.index);
    } else {
      depth++;
    }
  }
  return '';
}

function findPagination(html) {
  let current = 0;
  let last = 0;
  // Desktop pager marks the current page as a bare number in the active <li>.
  const cur = /pageNav-page--current[\s\S]{0,400}?<(?:a|span)[^>]*>\s*(\d+)\s*<\/(?:a|span)>/.exec(html);
  if (cur) current = Number(cur[1]);
  // Mobile pager prints "1/34" (vi) or "1 of 34" (en).
  const simple = /pageNavSimple-el--current[\s\S]{0,400}?(\d+)\s*(?:of|\/|trên)\s*(\d+)/.exec(html);
  if (simple) {
    if (!current) current = Number(simple[1]);
    last = Math.max(last, Number(simple[2]));
  }
  // The jump box pre-fills the NEXT page, so only its max is trustworthy.
  const jump = /js-pageJumpPage[^>]*min="\d+"[^>]*max="(\d+)"/.exec(html)
    || /js-pageJumpPage[^>]*value="\d+"[^>]*min="\d+"[^>]*max="(\d+)"/.exec(html);
  if (jump) last = Math.max(last, Number(jump[1]));
  return { current_page: current || 1, last_page: Math.max(last, current || 1) };
}

function withTotal(pagination, total) {
  return { ...pagination, per_page: PER_PAGE, total: Math.max(Number(total) || 0, 0) };
}

// ── Cookies / fetching ───────────────────────────────────────────────────────

// Forward the voz session cookies (xf_* plus the voz_m remember cookie — Cloudflare
// wants voz_m on /t/* from Vercel egress; the forum proxy forwards it too).
export function forumCookieHeader(request) {
  if (!request) return '';
  const custom = (request.headers.get('x-forum-cookie') || '').trim();
  const raw = custom || (request.headers.get('cookie') || '');
  return raw
    .split(';')
    .map((part) => part.trim())
    .filter((part) => /^xf_[a-z0-9_]+=/i.test(part) || /^voz_m=/i.test(part))
    .join('; ');
}

export function hasForumSession(request) {
  return /(?:^|;\s*)xf_(?:session|user)=/i.test(forumCookieHeader(request));
}

export function isChallenge(status, text) {
  if (status !== 403 && status !== 429 && status !== 503) return false;
  return /just a moment|attention required|cf-error-details|__cf_chl|cloudflare/i.test(String(text || '').slice(0, 6000));
}

async function fetchPage(site, request, path, { headers: extra } = {}) {
  const target = `${site}${path}`;
  const headers = {
    'User-Agent': BROWSER_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
    Referer: `${site}/`,
    'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'same-origin',
    'Upgrade-Insecure-Requests': '1',
    ...(extra || {}),
  };
  const cookie = forumCookieHeader(request);
  if (cookie) headers.Cookie = cookie;
  try {
    const res = await fetch(target, { headers, redirect: 'follow' });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text, url: res.url || target };
  } catch (err) {
    return { ok: false, status: 502, text: '', url: target, error: String(err?.message || err) };
  }
}

// Inline post images link to /attachments/<id>/; voz 301s to the slug URL and
// serves the bytes only with the member's session cookies (guest → Cloudflare/login).
export async function fetchAttachment(site, request, id) {
  const target = `${site}/attachments/${encodeURIComponent(id)}/`;
  const headers = {
    'User-Agent': BROWSER_UA,
    Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
    Referer: `${site}/`,
  };
  const cookie = forumCookieHeader(request);
  const attempt = async (withCookie) => {
    const h = withCookie && cookie ? { ...headers, Cookie: cookie } : headers;
    try {
      const res = await fetch(target, { headers: h, redirect: 'follow' });
      const type = res.headers.get('content-type') || '';
      const good = res.ok && !/text\/html/i.test(type);
      return { res, status: res.status, url: res.url || target, hasCookie: Boolean(cookie), good };
    } catch (err) {
      return { res: null, status: 502, url: target, hasCookie: Boolean(cookie), good: false, error: String(err?.message || err) };
    }
  };
  let out = await attempt(true);
  // A stale/invalid session bounces to /login/two-step (414/HTML); guests can still read attachments.
  if (!out.good && cookie) {
    try { await out.res?.body?.cancel?.(); } catch {}
    const guest = await attempt(false);
    if (guest.good) out = { ...guest, hasCookie: false };
  }
  return out;
}

// ── Parsers: home / nodes ────────────────────────────────────────────────────

function parseNodeExtra(extra) {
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

function parseBreadcrumbs(html) {
  const crumbs = [];
  const block = /<ul class="p-breadcrumbs[^"]*"[^>]*>([\s\S]*?)<\/ul>/.exec(html)?.[1] || '';
  for (const m of block.matchAll(/<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const href = m[1];
    const title = stripTags(m[2]);
    if (!title) continue;
    const idMatch = /(?:^|\/)f\/[^/]*?\.(\d+)\/?$/i.exec(href) || /#[-a-z0-9]+\.(\d+)/i.exec(href);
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

function prefixFromPart(part) {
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

function parseThreadItem(part) {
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
    User: { user_id, username, avatar_urls: avatarUrls(avatarUrl ? decodeEntities(avatarUrl) : '') },
  };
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

function parseThreadMeta(html, threadId) {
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

function escAttr(value) {
  return String(value || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Real URL behind voz's /proxy.php?image=<encoded external url>&hash=… wrapper.
function resolveImageSrc(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  if (/^(?:https?:\/\/voz\.vn)?\/proxy\.php\?/i.test(value)) {
    try {
      const image = new URL(value, 'https://voz.vn').searchParams.get('image') || '';
      if (/^https?:\/\//i.test(image)) return image;
    } catch {
      // malformed proxy url: fall through
    }
  }
  return '';
}

// Lazy-loaded image wrappers: swap data-src in as the real src, drop placeholders.
// Keep the original class (smilie / bbCodeBlockUnfurl-image have layout CSS); fall back to bbImage.
function rewritePostImages(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
    .replace(/<img\b[^>]*>/gi, (tag) => {
      let real = resolveImageSrc(attr(tag, 'data-src'));
      if (!real) real = resolveImageSrc(attr(tag, 'src'));
      if (!real) return '';
      const alt = attr(tag, 'alt');
      const cls = attr(tag, 'class').replace(/\blazyload\b/g, '').trim() || 'bbImage';
      // Emoji smilies ship width="72" height="72" (voz sizes them with CSS); drop the attrs.
      const isSmilie = /(?:^|\s)smilie(?:\s|$)/.test(cls);
      const w = isSmilie ? '' : attr(tag, 'width');
      const h = isSmilie ? '' : attr(tag, 'height');
      // Keep a usable srcset (smilies: 1x + 2x); only absolute http(s) candidates survive.
      const srcsetOut = attr(tag, 'srcset')
        .split(',')
        .map((part) => part.trim().split(/\s+/))
        .map(([url, density]) => {
          const resolved = resolveImageSrc(url);
          if (!resolved) return '';
          return density ? `${resolved} ${density}` : resolved;
        })
        .filter(Boolean)
        .join(', ');
      return `<img src="${escAttr(real)}"${srcsetOut ? ` srcset="${escAttr(srcsetOut)}"` : ''}${alt ? ` alt="${escAttr(alt)}"` : ''}${w ? ` width="${w}"` : ''}${h ? ` height="${h}"` : ''} class="${escAttr(cls)}">`;
    });
}

// { inner, end } of the element whose opening tag begins at `start`.
function elementSpan(html, start, tag) {
  const gt = html.indexOf('>', start);
  if (gt < 0) return null;
  const re = new RegExp(`<\\/?${tag}\\b`, 'gi');
  re.lastIndex = gt + 1;
  let depth = 1;
  let m;
  while ((m = re.exec(html))) {
    if (m[0][1] === '/') {
      depth--;
      if (!depth) {
        const closeEnd = html.indexOf('>', m.index);
        return { inner: html.slice(gt + 1, m.index), end: closeEnd < 0 ? html.length : closeEnd + 1 };
      }
    } else {
      depth++;
    }
  }
  return null;
}

// Author avatar <img> inside the first .message-avatar wrapper only. Dynamic avatars
// (users without a picture) render a letter <span>, no <img> — an unbounded regex would
// walk into post images or the quick-reply block below and grab the viewer's avatar.
function parseAuthorAvatar(part) {
  const at = part.indexOf('class="message-avatar');
  if (at < 0) return '';
  const open = part.lastIndexOf('<div', at);
  const span = open >= 0 ? elementSpan(part, open, 'div') : null;
  const img = span ? /<img\b[^>]*>/i.exec(span.inner)?.[0] || '' : '';
  const src = img ? attr(img, 'src') : '';
  return /^https?:\/\//i.test(src) ? src : '';
}

// Member signature: voz renders it as <aside class="message-signature"><div class="bbWrapper">…
// (HTML). REST payloads carry BBCode in user.signature instead, so expose the rendered
// HTML as user.signature_html; the web client sanitises and shows it as-is.
function parseAuthorSignature(part) {
  const at = part.indexOf('class="message-signature');
  if (at < 0) return '';
  const open = part.lastIndexOf('<aside', at);
  const span = open >= 0 ? elementSpan(part, open, 'aside') : null;
  if (!span) return '';
  const inner = span.inner.trim();
  if (!inner) return '';
  const body = /<div class="bbWrapper">([\s\S]*)<\/div>\s*$/.exec(inner);
  return normalizeQuotes(rewritePostImages(body ? body[1].trim() : inner));
}

function rgbToHex(value) {
  const m = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(String(value || ''));
  if (!m) return '';
  const hex = (n) => Number(n).toString(16).padStart(2, '0');
  return `#${hex(m[1])}${hex(m[2])}${hex(m[3])}`;
}

// BBCode derived from the rendered signature HTML so clients that read the REST
// `user.signature` field (Android, MCP) render signatures too.
// /attachments/<name>.<id>/ (voz) or /attachments/<dir>/<file>?hash= (data.voz.vn) → id.
function attachmentIdFromUrl(url) {
  const m = /\/attachments\/(?:[^/?#]*\.)?(\d+)\/?(?:[?#]|$)/.exec(String(url || ''));
  return m ? Number(m[1]) : 0;
}

function signatureBbcode(html) {
  const knownColors = ['red', 'green', 'blue', 'orange', 'yellow', 'purple', 'pink', 'brown', 'gray', 'grey', 'black', 'white', 'teal', 'navy', 'cyan'];
  const out = [];
  const stack = [];
  const markersForStyle = (style) => {
    const opens = [];
    const closes = [];
    const color = /(?:^|;)\s*color\s*:\s*([^;]+)/i.exec(style || '');
    if (color) {
      const raw = color[1].trim().toLowerCase();
      const value = /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/.test(raw) ? raw
        : knownColors.includes(raw) ? raw : rgbToHex(raw);
      if (value) { opens.push(`[COLOR=${value}]`); closes.push('[/COLOR]'); }
    }
    const size = /(?:^|;)\s*font-size\s*:\s*([\d.]+)px/i.exec(style || '');
    if (size) {
      const px = Math.round(Number(size[1]));
      if (px >= 8 && px <= 40) { opens.push(`[SIZE=${px}px]`); closes.push('[/SIZE]'); }
    }
    const font = /(?:^|;)\s*font-family\s*:\s*([^;]+)/i.exec(style || '');
    if (font) {
      const f = font[1].toLowerCase();
      const fam = f.includes('be vietnam pro') ? 'Be Vietnam Pro' : f.includes('be vietnam') ? 'Be Vietnam'
        : f.includes('sf pro') ? 'SF Pro Display' : f.includes('segoe') ? 'Segoe UI' : f.includes('roboto') ? 'Roboto' : '';
      if (fam) { opens.push(`[FONT=${fam}]`); closes.push('[/FONT]'); }
    }
    return { opens, closes };
  };
  const token = /<(\/?)([a-z0-9]+)([^>]*)>|([^<]+)/gi;
  let m;
  // Inside the lead <a class="quote-source"> the author already rides in the QUOTE arg.
  let skipAnchor = 0;
  let trimAfterQuote = false;
  const push = (opens, closes) => {
    stack.push({ opens, closes });
    for (const o of opens) out.push(o);
  };
  while ((m = token.exec(html))) {
    if (m[4] !== undefined) {
      if (skipAnchor > 0) continue;
      let text = decodeEntities(m[4]).replace(/\s+/g, ' ');
      if (trimAfterQuote) {
        trimAfterQuote = false;
        text = text.replace(/^ /, '');
      }
      if (!text) continue;
      // A literal '[' in text would open an unclosed BBCode tag in TuiVoz's parser
      // (it duplicates the rest); a zero-width space after it keeps it text.
      out.push(text.replace(/\[/g, '[\u200b'));
      continue;
    }
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    const attrs = m[3] || '';
    if (skipAnchor > 0) {
      // The close tag carries no class, so match it by name only.
      if (closing && tag === 'a') skipAnchor = 0;
      continue;
    }
    if (tag === 'a' && !closing && /quote-source/.test(attr(attrs, 'class'))) {
      skipAnchor = 1;
      continue;
    }
    // Inline attachment image: voz wraps it in <a class="js-lbImage" href="/attachments/<slug>.<id>/">.
    if (tag === 'a' && !closing && /js-lbImage/.test(attr(attrs, 'class'))) {
      const attId = attachmentIdFromUrl(attr(attrs, 'href'));
      if (attId) {
        out.push(`[ATTACH]${attId}[/ATTACH]`);
        skipAnchor = 1;
        continue;
      }
    }
    if (tag === 'br') {
      if (!closing) out.push('\n');
      continue;
    }
    if (tag === 'img') {
      if (closing) continue;
      const cls = attr(attrs, 'class');
      const alt = attr(attrs, 'alt');
      if (/smilie/.test(cls)) out.push(alt || '');
      else {
        const src = attr(attrs, 'src');
        const attId = attachmentIdFromUrl(src);
        if (attId) out.push(`[ATTACH]${attId}[/ATTACH]`);
        else if (/^https?:\/\//i.test(src)) out.push(`[IMG]${src}[/IMG]`);
      }
      continue;
    }
    trimAfterQuote = false;
    if (closing) {
      const entry = stack.pop();
      if (entry) for (const close of [...entry.closes].reverse()) out.push(close);
      if (tag === 'p') out.push('\n');
      continue;
    }
    if (tag === 'b' || tag === 'strong') push(['[B]'], ['[/B]']);
    else if (tag === 'i' || tag === 'em') push(['[I]'], ['[/I]']);
    else if (tag === 'u') push(['[U]'], ['[/U]']);
    else if (tag === 's' || tag === 'strike' || tag === 'del') push(['[S]'], ['[/S]']);
    else if (tag === 'div' || tag === 'p') {
      const align = /text-align\s*:\s*(center|left|right)/i.exec(attr(attrs, 'style'));
      if (align) {
        const name = align[1].toUpperCase();
        push([`[${name}]`], [`[/${name}]`]);
      } else {
        push([], []);
      }
    } else if (tag === 'span') {
      const pair = markersForStyle(attr(attrs, 'style'));
      push(pair.opens, pair.closes);
    } else if (tag === 'a') {
      const href = attr(attrs, 'href');
      const safe = /^https?:\/\//i.test(href);
      push(safe ? [`[URL='${href}']`] : [], safe ? ['[/URL]'] : []);
    } else if (tag === 'blockquote') {
      const qname = attr(attrs, 'data-name').replace(/"/g, '').trim();
      const after = html.slice(token.lastIndex, token.lastIndex + 400);
      const qpid = Number((/<a\b[^>]*class="[^"]*quote-source[^"]*"[^>]*href="\/(?:p|posts)\/(\d+)\//.exec(after)
        || /<a\b[^>]*href="\/(?:p|posts)\/(\d+)\/"[^>]*class="[^"]*quote-source[^"]*"/.exec(after) || [])[1]) || 0;
      const arg = qname && qpid ? `="${qname}, post: ${qpid}"` : qname ? `="${qname}"` : '';
      push([`[QUOTE${arg}]`], ['[/QUOTE]']);
      trimAfterQuote = true;
    } else if (tag === 'ul' || tag === 'ol') {
      push(['[LIST]'], ['[/LIST]']);
    } else if (tag === 'li') {
      push(['[*]'], []);
    } else {
      push([], []);
    }
  }
  return out.join('').replace(/ *\n */g, '\n').replace(/[ \t]+/g, ' ').trim();
}

// voz forum HTML renders [QUOTE] as <blockquote class="bbCodeBlock bbCodeBlock--quote"> with a
// .bbCodeBlock-title row and .bbCodeBlock-expandContent; TuiVoz web + Android expect the
// XenForo API shape: <blockquote class="xfBb-quote" data-name="…"> with a lead quote-source link.
function convertQuoteBlock(openTag, inner) {
  let name = attr(openTag, 'data-quote').trim();
  let postId = Number((/\bpost:\s*(\d+)/.exec(attr(openTag, 'data-source')) || [])[1]) || 0;
  let body = inner;

  const titleCls = body.search(/class="[^"]*bbCodeBlock-title[^"]*"/i);
  if (titleCls >= 0) {
    const start = body.lastIndexOf('<div', titleCls);
    const span = start >= 0 ? elementSpan(body, start, 'div') : null;
    if (span) {
      if (!postId) postId = Number((/\/goto\/post\?id=(\d+)/.exec(span.inner) || [])[1]) || 0;
      if (!name) {
        const linkText = stripTags(/<a\b[^>]*>([\s\S]*?)<\/a>/.exec(span.inner)?.[1] || '');
        name = linkText.replace(/\s*(?:đã nói|said)\s*:?\s*$/i, '').trim();
      }
      body = body.slice(0, start) + body.slice(span.end);
    }
  }

  const expandCls = body.search(/class="[^"]*bbCodeBlock-expandContent[^"]*"/i);
  if (expandCls >= 0) {
    const start = body.lastIndexOf('<div', expandCls);
    const span = start >= 0 ? elementSpan(body, start, 'div') : null;
    if (span) body = span.inner;
  } else {
    const linkCls = body.search(/class="[^"]*bbCodeBlock-expandLink[^"]*"/i);
    if (linkCls >= 0) {
      const start = body.lastIndexOf('<div', linkCls);
      const span = start >= 0 ? elementSpan(body, start, 'div') : null;
      if (span) body = body.slice(0, start) + body.slice(span.end);
    }
    const contentCls = body.search(/class="[^"]*bbCodeBlock-content[^"]*"/i);
    if (contentCls >= 0) {
      const start = body.lastIndexOf('<div', contentCls);
      const span = start >= 0 ? elementSpan(body, start, 'div') : null;
      if (span) body = span.inner;
    }
  }

  body = normalizeQuotes(body).trim();
  const safeName = escAttr(name);
  if (!postId) return `<blockquote class="xfBb-quote" data-name="${safeName}">${body}</blockquote>`;
  return `<blockquote class="xfBb-quote has-quote-source" data-name="${safeName}"><a class="quote-source" href="/p/${postId}/">${safeName} đã viết: ↑</a>\n${body}</blockquote>`;
}

function normalizeQuotes(html) {
  if (!/bbCodeBlock--quote/i.test(html)) return html;
  let out = '';
  let pos = 0;
  const re = /<blockquote\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const openTag = m[0];
    if (!/bbCodeBlock--quote/i.test(attr(openTag, 'class'))) continue;
    const span = elementSpan(html, m.index, 'blockquote');
    if (!span) continue;
    out += html.slice(pos, m.index) + convertQuoteBlock(openTag, span.inner);
    pos = span.end;
    re.lastIndex = span.end;
  }
  return pos ? out + html.slice(pos) : html;
}

function htmlToText(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|blockquote|li)>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  ).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function parseAttachments(part) {
  const at = part.indexOf('<section class="message-attachments"');
  if (at < 0) return [];
  const section = /<section class="message-attachments"[\s\S]*?<\/section>/.exec(part.slice(at))?.[0] || '';
  const list = [];
  for (const item of section.split(/(?=<li class="file )/).slice(1)) {
    const idm = /id="attachment-(\d+)"/.exec(item) || /\/attachments\/[^"]*?\.(\d+)\//.exec(item);
    if (!idm) continue;
    const attachment_id = Number(idm[1]);
    const href = attr(/<a\b[^>]*class="file-preview[^"]*"[^>]*>/i.exec(item)?.[0] || '', 'href');
    const nameTag = /<span class="file-name"[^>]*>([\s\S]*?)<\/span>/.exec(item)?.[0] || '';
    const filename = attr(nameTag, 'title') || stripTags(/<span class="file-name"[^>]*>([\s\S]*?)<\/span>/.exec(item)?.[1] || '');
    const imgTag = /<img\b[^>]*>/i.exec(item)?.[0] || '';
    const thumb = attr(imgTag, 'src');
    const sizeMatch = /file-meta">\s*([\d.,]+)\s*(B|KB|MB|GB)/i.exec(item);
    let file_size = 0;
    if (sizeMatch) {
      const mult = { b: 1, kb: 1024, mb: 1024 * 1024, gb: 1024 * 1024 * 1024 }[sizeMatch[2].toLowerCase()] || 1;
      file_size = Math.round(parseFloat(sizeMatch[1].replace(',', '.')) * mult) || 0;
    }
    const url = href ? `https://voz.vn${href.startsWith('/') ? '' : '/'}${href.replace(/^\/+/, '/')}` : '';
    list.push({
      attachment_id,
      filename,
      file_size,
      url: href ? new URL(href, 'https://voz.vn').href : '',
      thumbnail_url: thumb && /^https?:\/\//.test(thumb) ? thumb : (url ? '' : ''),
      width: Number(attr(imgTag, 'width')) || 0,
      height: Number(attr(imgTag, 'height')) || 0,
      is_video: false,
      is_audio: false,
    });
  }
  return list;
}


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

function parsePostPart(part) {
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

export function parsePosts(html) {
  const text = String(html);
  const starts = [...text.matchAll(/<article\b[^>]*class="message message--post[^"]*"[^>]*>/gi)];
  const posts = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i].index;
    const end = i + 1 < starts.length ? starts[i + 1].index : text.length;
    const post = parsePostPart(text.slice(start, end));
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
  if (firstPos === null) posts.length && posts.forEach((p, i) => { p.position = (pagination.current_page - 1) * PER_PAGE + i; });
  return { thread, posts, pagination };
}

// ── Parsers: conversations (DM) ──────────────────────────────────────────────

// Username entries inside a container (list row or conversation description).
function parseParticipants(html) {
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

function lastMessageDate(part) {
  const latest = /<time\b[^>]*class="[^"]*structItem-latestDate[^"]*"[^>]*>/.exec(part)?.[0]
    || /class="[^"]*structItem-latestDate[^"]*"[^>]*>\s*<time\b[^>]*>/.exec(part)?.[0];
  if (latest) return timeFromTag(latest);
  const start = /class="structItem-startDate"[\s\S]{0,500}?<time\b[^>]*>/.exec(part)?.[0] || '';
  return timeFromTag(start);
}

function parseConversationItem(part) {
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

function pageTotal(page, count) {
  return page.last_page > 1
    ? (page.current_page === page.last_page ? (page.last_page - 1) * PER_PAGE + count : page.last_page * PER_PAGE)
    : count;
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

function parseConversationMessagePart(part) {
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

function parseAlertItem(part) {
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
const SMILIE_CACHE = { t: 0, payload: null };
const SMILIE_CACHE_TTL = 6 * 60 * 60 * 1000;
function cachedSmilies() {
  return SMILIE_CACHE.payload && Date.now() - SMILIE_CACHE.t < SMILIE_CACHE_TTL ? SMILIE_CACHE.payload : null;
}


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
function memberPageExtras(text, userId = 0) {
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
function profileCommentBlocks(html) {
  const text = String(html);
  const blocks = [];
  for (const m of text.matchAll(/<div\b[^>]*\bclass="comment(?:\s[^"]*)?"[^>]*>/gi)) {
    if (!/data-content="profile-post-comment-\d+"/.test(text.slice(m.index, m.index + 500))) continue;
    const span = elementSpan(text, m.index, 'div');
    if (span) blocks.push(text.slice(m.index, span.end));
  }
  return blocks;
}

function parseProfileCommentPart(block, postId = 0) {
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
function parseProfilePostBlock(block) {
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

// ── Dispatch ─────────────────────────────────────────────────────────────────

function fail(status, code, message, details) {
  const error = { code, message };
  if (details !== undefined) error.details = details;
  return { ok: false, status, payload: { errors: [error] } };
}

function challengeOrFail(res, request) {
  if (isChallenge(res.status, res.text)) {
    if (!hasForumSession(request)) {
      return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để cào dữ liệu này.');
    }
    return fail(403, 'scrape_blocked', 'voz.vn chặn cào trang này (Cloudflare).');
  }
  if (res.status === 404) return fail(404, 'not_found', 'voz.vn trả về 404.');
  if (!res.ok) return fail(res.status || 502, 'scrape_failed', `Không tải được trang voz.vn (HTTP ${res.status}).`);
  return null;
}


// ── Scrape writes: reply, reaction, direct message ───────────────────────────

// Cloudflare's bot check blocks non-GET requests from a plain fetch unless the
// browser's Origin + sec-fetch-* headers are sent; voz then answers 403 text/plain.
const XHR_HEADERS = {
  'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'same-origin',
  'X-Requested-With': 'XMLHttpRequest',
  Accept: 'application/json',
  'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
};

function cookieJarFrom(request) {
  const jar = new Map();
  for (const part of forumCookieHeader(request).split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) jar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return jar;
}

// voz rotates xf_session/xf_csrf on every response; a write must send back the
// pair that came with the page whose _xfToken it uses.
function absorbSetCookies(res, jar) {
  const lines = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const line of lines) {
    const pair = String(line).split(';')[0];
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    if (/^(?:xf_[a-z0-9_]+|voz_m)$/i.test(name)) jar.set(name, pair.slice(eq + 1).trim());
  }
}

function jarHeader(jar) {
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
}

function xfTokenFrom(html) {
  const m = /name="_xfToken"\s+value="([^"]+)"/.exec(html)
    || /csrf:\s*'([^']+)'/.exec(html)
    || /"csrf"\s*:\s*"([^"]+)"/.exec(html);
  return m ? decodeEntities(m[1]) : '';
}

async function writeDoc(site, path, jar) {
  const headers = {
    'User-Agent': BROWSER_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
    Referer: `${site}/`,
    'sec-ch-ua': XHR_HEADERS['sec-ch-ua'],
    'sec-ch-ua-mobile': XHR_HEADERS['sec-ch-ua-mobile'],
    'sec-ch-ua-platform': XHR_HEADERS['sec-ch-ua-platform'],
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'same-origin',
    'Upgrade-Insecure-Requests': '1',
  };
  const cookie = jarHeader(jar);
  if (cookie) headers.Cookie = cookie;
  try {
    const res = await fetch(`${site}${path}`, { headers, redirect: 'follow' });
    const text = await res.text();
    absorbSetCookies(res, jar);
    return { ok: res.ok, status: res.status, text, url: res.url || `${site}${path}` };
  } catch {
    return { ok: false, status: 502, text: '', url: `${site}${path}` };
  }
}

async function writePost(site, path, payload, jar, referer) {
  const headers = {
    'User-Agent': BROWSER_UA,
    // Exactly this: with "application/json; charset=utf-8" XenForo ignores the
    // JSON body (message/_xfToken/_xfResponseType all read as empty) and answers HTML.
    'Content-Type': 'application/json',
    Origin: site,
    Referer: referer || `${site}/`,
    ...XHR_HEADERS,
  };
  const cookie = jarHeader(jar);
  if (cookie) headers.Cookie = cookie;
  try {
    const res = await fetch(`${site}${path}`, { method: 'POST', headers, body: JSON.stringify(payload), redirect: 'manual' });
    const text = await res.text();
    absorbSetCookies(res, jar);
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { ok: res.ok, status: res.status, text, json, location: res.headers.get('location') || '' };
  } catch {
    return { ok: false, status: 502, text: '', json: null, location: '' };
  }
}

// XF's non-ajax error page: last blockMessage outside <noscript>.
function htmlErrorText(text) {
  const clean = String(text || '').replace(/<noscript[\s\S]*?<\/noscript>/gi, '');
  const all = [...clean.matchAll(/class="blockMessage[^"]*"[^>]*>([\s\S]*?)<\/div>/g)]
    .map((m) => stripTags(m[1]).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  return all.length ? all[all.length - 1].slice(0, 200) : '';
}

// XF answers ajax errors as {errors: [...] | {message}} or {errorHtml: {content}}.
function writeError(result) {
  const j = result && result.json;
  if (!j && result && !result.ok) {
    const fromHtml = htmlErrorText(result.text);
    if (fromHtml) return fromHtml;
  }
  if (!j && result && result.ok && /<html/i.test(result.text || '')) {
    const fromHtml = htmlErrorText(result.text);
    if (fromHtml) return fromHtml;
  }
  if (j && typeof j === 'object') {
    const errors = j.errors;
    if (Array.isArray(errors) && errors.length) return stripTags(errors[0]);
    if (errors && typeof errors === 'object') {
      const first = Object.values(errors).find((v) => typeof v === 'string' && v);
      if (first) return stripTags(first);
    }
    if (typeof errors === 'string' && errors) return stripTags(errors);
    if (j.errorHtml && typeof j.errorHtml === 'object') {
      const text = stripTags(j.errorHtml.content || '');
      if (text) return text.slice(0, 200);
    }
  }
  if (!result || result.ok) return '';
  if (result.status === 403) return 'voz.vn từ chối thao tác này (403).';
  return `voz.vn trả về HTTP ${result.status || 502}.`;
}

function writeFailure(result, message) {
  if (/cookies are required|security error|must be logged in/i.test(message)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để thực hiện thao tác này.');
  }
  const status = result && result.status && result.status !== 200 ? result.status : 400;
  return fail(status, 'scrape_write_failed', message);
}

// The quick reply form carries both the slugged action and the CSRF token.
function quickReplyAction(html) {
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
function postIdFromTarget(target) {
  const s = String(target || '');
  const m = /\/(?:posts?|p)\/(\d+)(?:[/?#]|$)/.exec(s) || /#?post-(\d+)/.exec(s);
  return m ? Number(m[1]) : 0;
}

function postIdFromHtml(payload) {
  const html = typeof payload?.html === 'string' ? payload.html : (payload?.html?.content || '');
  if (!html) return 0;
  const ids = [...String(html).matchAll(/data-content="post-(\d+)"/g)].map((mm) => Number(mm[1]));
  return ids.length ? Math.max(...ids) : 0;
}

// POST /posts/ — reply to a thread through its quick reply form.
async function scrapeReply({ site, request, threadId, body }) {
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
async function scrapeReact({ site, request, postId, body, query }) {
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
async function scrapeConversationReply({ site, request, conversationId, body }) {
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
async function scrapeEditPost({ site, request, postId, body }) {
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


// ── Attachments (upload / key / delete) ─────────────────────────────────────

// Opaque attachment key: the client only round-trips it; it carries the voz
// attachment_hash + context so upload and the final add-reply/edit share it.
function b64uEncodeJson(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uDecodeJson(str) {
  try {
    const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
    const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

function encodeAttachmentKey(context, type, hash) {
  return b64uEncodeJson({ v: 1, t: type || 'post', c: context, h: hash });
}

function decodeAttachmentKey(key) {
  const data = b64uDecodeJson(String(key || '').trim());
  if (!data || data.v !== 1 || !data.h || !data.c) return null;
  return data;
}

// Files uploaded during this compose session share the key's attachment_hash; voz
// only links them to the post when the add-reply/edit payload carries it.
function attachUploadFields(payload, attachmentKey, fallbackContext) {
  if (!attachmentKey) return payload;
  const key = decodeAttachmentKey(attachmentKey);
  if (!key) return payload;
  payload.attachment_hash = key.h;
  payload.attachment_hash_combined = JSON.stringify({ type: key.t || 'post', context: key.c || fallbackContext, hash: key.h });
  return payload;
}

function contextValue(body, name) {
  const direct = body?.[`context[${name}]`];
  const nested = body?.context && typeof body.context === 'object' ? body.context[name] : undefined;
  const value = direct !== undefined ? direct : nested;
  return Number(value) > 0 ? Number(value) : 0;
}

async function writeUpload(site, path, formData, jar, referer) {
  const headers = {
    'User-Agent': BROWSER_UA,
    Origin: site,
    Referer: referer || `${site}/`,
    ...XHR_HEADERS,
  };
  const cookie = jarHeader(jar);
  if (cookie) headers.Cookie = cookie;
  try {
    const res = await fetch(`${site}${path}`, { method: 'POST', headers, body: formData, redirect: 'manual' });
    const text = await res.text();
    absorbSetCookies(res, jar);
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { ok: res.ok, status: res.status, text, json, location: res.headers.get('location') || '' };
  } catch {
    return { ok: false, status: 502, text: '', json: null, location: '' };
  }
}

// POST /attachments/new-key — mint a scrape attachment key for the context.
async function scrapeAttachmentKey({ site, request, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để đính kèm tệp.');
  }
  const type = String(body?.type || 'post');
  const threadId = contextValue(body, 'thread_id');
  const postId = contextValue(body, 'post_id');
  const nodeId = contextValue(body, 'node_id');
  if (!threadId && !postId && !nodeId) {
    return fail(501, 'scrape_unsupported', 'Chế độ cào HTML chưa hỗ trợ đính kèm cho ngữ cảnh này.');
  }
  const jar = cookieJarFrom(request);
  const pagePath = postId ? `/posts/${postId}/edit` : nodeId ? `/forums/${nodeId}/post-thread` : `/t/${threadId}/`;
  const page = await writeDoc(site, pagePath, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  if (/\/login(\/|\?|$)/.test(page.url || '')) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để đính kèm tệp.');
  }
  const hash = /name="attachment_hash"\s+value="([^"]+)"/.exec(page.text)?.[1] || '';
  if (!hash) return fail(403, 'scrape_write_denied', 'Không mở được biểu mẫu đính kèm của voz.');
  const context = postId ? { post_id: postId } : nodeId ? { node_id: nodeId } : { thread_id: threadId };
  return { ok: true, status: 200, payload: { key: encodeAttachmentKey(context, type, hash) } };
}

// POST /attachments (multipart: key + attachment) — relay to voz's upload endpoint.
async function scrapeAttachmentUpload({ site, request, rawBody, contentType }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để đính kèm tệp.');
  }
  if (!rawBody || !/multipart\/form-data/i.test(String(contentType || ''))) {
    return fail(400, 'invalid_content_type', 'Cần multipart/form-data (key + attachment).');
  }
  let form;
  try {
    const parsable = new Request('https://upload.local/', {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: rawBody,
    });
    form = await parsable.formData();
  } catch {
    return fail(400, 'invalid_body', 'Không đọc được dữ liệu multipart.');
  }
  const key = decodeAttachmentKey(form.get('key'));
  const file = form.get('attachment') || form.get('upload') || form.get('file');
  if (!key) return fail(400, 'invalid_key', 'Thiếu hoặc sai attachment key.');
  if (!file || typeof file === 'string') return fail(400, 'missing_file', 'Thiếu tệp đính kèm.');
  const threadId = Number(key.c?.thread_id) || 0;
  const postId = Number(key.c?.post_id) || 0;
  const nodeId = Number(key.c?.node_id) || 0;
  const jar = cookieJarFrom(request);
  const pagePath = postId ? `/posts/${postId}/edit` : nodeId ? `/forums/${nodeId}/post-thread` : `/t/${threadId}/`;
  const page = await writeDoc(site, pagePath, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const token = xfTokenFrom(page.text);
  if (!token) return fail(403, 'scrape_write_denied', 'Không lấy được mã CSRF của voz.vn.');
  const contextQuery = postId ? `context[post_id]=${postId}` : nodeId ? `context[node_id]=${nodeId}` : `context[thread_id]=${threadId}`;
  const uploadPath = `/attachments/upload?type=${encodeURIComponent(key.t || 'post')}&${contextQuery}`
    + `&hash=${encodeURIComponent(key.h)}&_xfToken=${encodeURIComponent(token)}&_xfResponseType=json&_xfWithData=1`;
  const uploadForm = new FormData();
  const filename = typeof file.name === 'string' && file.name ? file.name : 'attachment';
  uploadForm.append('upload', file, filename);
  const res = await writeUpload(site, uploadPath, uploadForm, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  if (!res.json || !res.json.attachment) {
    return fail(502, 'scrape_write_failed', 'voz.vn không trả về thông tin tệp đã tải lên.');
  }
  return { ok: true, status: 200, payload: res.json };
}

// DELETE /attachments/{id}?key= — remove an upload (key gives hash + context).
async function scrapeAttachmentDelete({ site, request, attachmentId, query, body }) {
  if (!hasForumSession(request)) {
    return fail(401, 'scrape_login_required', 'Cần đăng nhập voz qua /forum/login/ để xoá tệp đính kèm.');
  }
  const key = decodeAttachmentKey(query?.key ?? body?.key);
  if (!key) return fail(400, 'invalid_key', 'Thiếu hoặc sai attachment key.');
  const threadId = Number(key.c?.thread_id) || 0;
  const postId = Number(key.c?.post_id) || 0;
  const nodeId = Number(key.c?.node_id) || 0;
  const jar = cookieJarFrom(request);
  const pagePath = postId ? `/posts/${postId}/edit` : nodeId ? `/forums/${nodeId}/post-thread` : `/t/${threadId}/`;
  const page = await writeDoc(site, pagePath, jar);
  const bad = challengeOrFail(page, request);
  if (bad) return bad;
  const token = xfTokenFrom(page.text);
  if (!token) return fail(403, 'scrape_write_denied', 'Không lấy được mã CSRF của voz.vn.');
  const contextQuery = postId ? `context[post_id]=${postId}` : nodeId ? `context[node_id]=${nodeId}` : `context[thread_id]=${threadId}`;
  const uploadPath = `/attachments/upload?type=${encodeURIComponent(key.t || 'post')}&${contextQuery}`
    + `&hash=${encodeURIComponent(key.h)}&_xfToken=${encodeURIComponent(token)}&_xfResponseType=json&_xfWithData=1`;
  const res = await writePost(site, uploadPath, {
    delete: attachmentId,
    _xfToken: token,
    _xfResponseType: 'json',
    _xfWithData: 1,
    _xfRequestUri: new URL(page.url).pathname,
  }, jar, page.url);
  const err = writeError(res);
  if (err) return writeFailure(res, err);
  return { ok: true, status: 200, payload: { success: true, deleted: true, attachment_id: attachmentId } };
}

// ── Post delete + DM message edit ───────────────────────────────────────────

// DELETE /posts/{id} — voz deletes via POST /p/{id}/delete + that page's token.
async function scrapeDeletePost({ site, request, postId }) {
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
async function scrapeEditConversationMessage({ site, request, messageId, body }) {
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


// POST /threads/ — create a thread through voz's "Đăng chủ đề" form.
async function scrapeCreateThread({ site, request, body }) {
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

function watchButton(html) {
  const m = /<a\b[^>]*href="(\/t\/[^"]+\/watch)"[^>]*>[\s\S]{0,160}?<span[^>]*>\s*([^<]+)</.exec(html)
    || /<a\b[^>]*href="(\/t\/[^"]+\/watch)"[^>]*>([^<]+)</.exec(html);
  if (!m) return { href: '', watching: false };
  return { href: decodeEntities(m[1]), watching: /ngừng/i.test(decodeEntities(m[2])) };
}

function threadSlugPath(html) {
  return /\/t\/([^"\/\s]+\.\d+)\//.exec(String(html))?.[1] || '';
}

// POST /voz/threads/{id}/watch {state: 'watch'|'unwatch'} — voz toggles /t/<slug>/watch
// (stop=1 to unwatch, plain POST to watch) and answers {status:'ok', switchKey}.
async function scrapeWatchThread({ site, request, threadId, body }) {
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
async function scrapeBookmarkPost({ site, request, postId, body }) {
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
async function scrapeMarkThreadRead({ site, request, threadId, body }) {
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
async function scrapeMarkConversationRead({ site, request, conversationId }) {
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
async function scrapeMarkAlert({ site, request, alertId }) {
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
async function scrapeCreateConversation({ site, request, body }) {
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
async function scrapeLeaveConversation({ site, request, conversationId }) {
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
async function scrapeReportPost({ site, request, postId, body }) {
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
async function scrapeEditThread({ site, request, threadId, body }) {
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
async function scrapeDeleteThread({ site, request, threadId }) {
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
async function scrapeMoveThread({ site, request, threadId, body }) {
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
async function scrapeWarnPost({ site, request, postId, body }) {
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

// ── Profile wall: reads (wall post view + comments) ──────────────────────────

// fetchPage/loadProfileWallPost run on a request-shaped object; after a write the
// cookie jar has fresh xf_* values, so wrap it as a request for the follow-up reads.
function jarRequest(jar) {
  return { headers: new Headers({ cookie: jarHeader(jar) }) };
}

// Older comments of a wall post come from voz's load-previous fragment (plain HTML, no token).
async function profileOlderComments(site, request, postId, before) {
  if (!before) return [];
  const frag = await fetchPage(site, request, `/profile-posts/${postId}/load-previous?before=${before}`);
  if (!frag.ok || isChallenge(frag.status, frag.text)) return [];
  return parseProfileComments(frag.text, postId);
}

async function loadProfileWallPost(site, request, postId) {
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

async function profilePostView({ site, request, postId, page = 1, commentsOnly = false }) {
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
async function profileCommentView({ site, request, commentId }) {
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
function profileWallAction(html) {
  for (const m of String(html).matchAll(/<form\b[^>]*action="([^"]+)"[^>]*>/gi)) {
    if (!/js-quickReply|quick-reply/.test(m[0])) continue;
    if (/\/post$/.test(m[1]) || /\/profile-posts\/add$/.test(m[1])) return decodeEntities(m[1]);
  }
  return '';
}

function profileCommentAction(html, postId) {
  const re = new RegExp(`<form\\b[^>]*action="([^"]*\\/profile-posts\\/${postId}\\/add-comment)"[^>]*>`, 'i');
  return decodeEntities(re.exec(String(html))?.[1] || '');
}

function profilePostIdFromJson(json) {
  const html = typeof json?.html === 'string' ? json.html : (json?.html?.content || '');
  const target = String(json?.redirect || json?._redirect || json?.location || '');
  return Number(/(?:profile-posts[/-]|profile-post-)(\d+)/.exec(target)?.[1])
    || Number(/data-content="profile-post-(\d+)"/.exec(html)?.[1])
    || 0;
}

// POST /profile-posts/ {user_id, message} — status on a member's wall.
async function scrapeCreateProfilePost({ site, request, body }) {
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
async function scrapeCreateProfileComment({ site, request, body }) {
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
  const commentId = Number(/profile-post-comment-(\d+)/.exec(target)?.[1]) || Number(/profile-post-comment-(\d+)/.exec(resHtml)?.[1]) || 0;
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
async function scrapeDeleteProfilePost({ site, request, postId }) {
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
async function scrapeDeleteProfileComment({ site, request, commentId }) {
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
async function scrapeReactProfileItem({ site, request, reactPath, body, query, itemId }) {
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

function scrapeWrite({ request, site, path, body, query, verb = 'POST', rawBody = null, contentType = '' }) {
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
    const parsed = parseThread(res.text, Number(m[1]));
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
    const parsed = parseThread(res.text, threadId);
    const post = parsed.posts.find((p) => p.post_id === postId) || null;
    if (!post) return fail(404, 'not_found', 'Không tìm thấy bài viết.');
    post.Thread = parsed.thread;
    post.thread_id = threadId;
    return { ok: true, status: 200, payload: { post } };
  }

  return fail(501, 'scrape_unsupported', `Chế độ cào HTML chưa hỗ trợ: ${verb} ${xfPath}`);
}
