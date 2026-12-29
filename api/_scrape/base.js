/** Scrape helpers: constants, entity/text helpers, count/time parsing, pagination and avatar URLs. */

export const PER_PAGE = 20;

export const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const PREFIX_CLASS = {
  primary: 12, accent: 13, red: 14, green: 15, orange: 16, royalBlue: 17, gray: 18, olive: 19,
};

// voz.vn only has two reactions (Ưng / Gạch); the catalogue is normally /voz/reactions.
export const REACTION_CATALOGUE = [
  { reaction_id: 1, title: 'Ưng', image_url: 'https://statics.voz.tech/styles/next/xenforo/reactions/popo/sweet_kiss.png', active: true },
  { reaction_id: 2, title: 'Gạch', image_url: 'https://statics.voz.tech/styles/next/xenforo/reactions/popo/beat_brick.png', active: true },
];

// ── Generic helpers ──────────────────────────────────────────────────────────

export function decodeEntities(value) {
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

export function stripTags(html) {
  return decodeEntities(String(html || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export function attr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i');
  const single = new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`, 'i');
  const m = re.exec(tag) || single.exec(tag);
  return m ? decodeEntities(m[1]) : '';
}

export function escAttr(value) {
  return String(value || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// XenForo abbreviates big counts per locale: "3,4K" (vi) / "74.5K" (en) / "118.502" (vi raw).
export function parseCount(raw) {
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

export function timeFromTag(tag) {
  const stamp = /\bdata-timestamp="(\d+)"/.exec(tag || '');
  if (stamp) return Number(stamp[1]);
  const iso = /\bdatetime="([^"]+)"/.exec(tag || '');
  if (!iso) return 0;
  const ms = Date.parse(iso[1]);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

// REST avatar_urls shape; all-empty means "no avatar" (skips avatar.js's guessed URL).
export function avatarUrls(src) {
  const url = String(src || '').trim();
  return { s: url, m: url, l: url };
}

// Inner HTML of a <div> whose opening tag starts at `start`.
export function balancedDiv(html, start) {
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

// { inner, end } of the element whose opening tag begins at `start`.
export function elementSpan(html, start, tag) {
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

export function findPagination(html) {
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

export function withTotal(pagination, total) {
  return { ...pagination, per_page: PER_PAGE, total: Math.max(Number(total) || 0, 0) };
}

export function pageTotal(page, count) {
  return page.last_page > 1
    ? (page.current_page === page.last_page ? (page.last_page - 1) * PER_PAGE + count : page.last_page * PER_PAGE)
    : count;
}

export function htmlToText(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|blockquote|li)>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  ).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
