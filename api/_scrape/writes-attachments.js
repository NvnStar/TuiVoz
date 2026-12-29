/** Scrape writes: attachment keys, multipart upload and delete through voz upload endpoint. */

import { challengeOrFail, cookieJarFrom, fail, hasForumSession, writeDoc, writeError, writeFailure, writePost, writeUpload, xfTokenFrom } from './http.js';

// ── Attachments (upload / key / delete) ─────────────────────────────────────

// Opaque attachment key: the client only round-trips it; it carries the voz
// attachment_hash + context so upload and the final add-reply/edit share it.
export function b64uEncodeJson(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64uDecodeJson(str) {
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

export function encodeAttachmentKey(context, type, hash) {
  return b64uEncodeJson({ v: 1, t: type || 'post', c: context, h: hash });
}

export function decodeAttachmentKey(key) {
  const data = b64uDecodeJson(String(key || '').trim());
  if (!data || data.v !== 1 || !data.h || !data.c) return null;
  return data;
}

// Files uploaded during this compose session share the key's attachment_hash; voz
// only links them to the post when the add-reply/edit payload carries it.
export function attachUploadFields(payload, attachmentKey, fallbackContext) {
  if (!attachmentKey) return payload;
  const key = decodeAttachmentKey(attachmentKey);
  if (!key) return payload;
  payload.attachment_hash = key.h;
  payload.attachment_hash_combined = JSON.stringify({ type: key.t || 'post', context: key.c || fallbackContext, hash: key.h });
  return payload;
}

export function contextValue(body, name) {
  const direct = body?.[`context[${name}]`];
  const nested = body?.context && typeof body.context === 'object' ? body.context[name] : undefined;
  const value = direct !== undefined ? direct : nested;
  return Number(value) > 0 ? Number(value) : 0;
}

// POST /attachments/new-key — mint a scrape attachment key for the context.
export async function scrapeAttachmentKey({ site, request, body }) {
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
export async function scrapeAttachmentUpload({ site, request, rawBody, contentType }) {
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
export async function scrapeAttachmentDelete({ site, request, attachmentId, query, body }) {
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
