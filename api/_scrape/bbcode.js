/** Scrape BBCode layer: post image/attachment rewriting and HTML→BBCode conversion used for message, signature and quotes. */

import { attr, decodeEntities, elementSpan, escAttr, stripTags } from './base.js';

// Real URL behind voz's /proxy.php?image=<encoded external url>&hash=… wrapper.
export function resolveImageSrc(raw) {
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
export function rewritePostImages(html) {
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

// BBCode derived from the rendered signature HTML so clients that read the REST
// `user.signature` field (Android, MCP) render signatures too.
// /attachments/<name>.<id>/ (voz) or /attachments/<dir>/<file>?hash= (data.voz.vn) → id.
export function attachmentIdFromUrl(url) {
  const m = /\/attachments\/(?:[^/?#]*\.)?(\d+)\/?(?:[?#]|$)/.exec(String(url || ''));
  return m ? Number(m[1]) : 0;
}

export function rgbToHex(value) {
  const m = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(String(value || ''));
  if (!m) return '';
  const hex = (n) => Number(n).toString(16).padStart(2, '0');
  return `#${hex(m[1])}${hex(m[2])}${hex(m[3])}`;
}

export function signatureBbcode(html) {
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
export function convertQuoteBlock(openTag, inner) {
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

export function normalizeQuotes(html) {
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

// Author avatar <img> inside the first .message-avatar wrapper only. Dynamic avatars
// (users without a picture) render a letter <span>, no <img> — an unbounded regex would
// walk into post images or the quick-reply block below and grab the viewer's avatar.
export function parseAuthorAvatar(part) {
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
export function parseAuthorSignature(part) {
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

export function parseAttachments(part) {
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
