const ORIGINS = new Set([
  "https://weitao-xiong.github.io",
  "http://localhost:4321",
  "http://127.0.0.1:4321",
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_FILE_SIZE = 20 * 1024 * 1024;
const FIELDS = "id, caption, date, wide, position, created_at AS createdAt";
const LIST = "SELECT " + FIELDS + " FROM photos ORDER BY position, id";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function authorize(request, env) {
  const expected = env.ALBUM_TOKEN_SHA256;
  if (!/^[a-f0-9]{64}$/i.test(expected)) {
    throw new HttpError(503, "共享相册尚未配置好。");
  }

  const header = request.headers.get("Authorization") || "";
  const token = /^Bearer ([A-Za-z0-9_-]{43}|[a-f0-9]{64})$/i.exec(header)?.[1];
  if (token) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    const bytes = Uint8Array.from(expected.match(/../g), hex => parseInt(hex, 16));
    if (crypto.subtle.timingSafeEqual(digest, bytes)) return;
  }
  throw new HttpError(401, "请用你们的专属链接打开相册。");
}

async function readBody(request, form = false) {
  const size = Number(request.headers.get("Content-Length"));
  // Reserve space for multipart headers and the two text fields.
  if (size > (form ? MAX_FILE_SIZE + 65536 : 1024 * 1024)) {
    throw new HttpError(413, form ? "每张照片不能超过 20 MB。" : "请求内容太长。");
  }
  try {
    if (form) return await request.formData();
    const data = await request.json();
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch {
    // A malformed body and a JSON value of the wrong shape get the same response.
  }
  throw new HttpError(400, "请检查提交的内容。");
}

function checkMetadata(caption, date) {
  if (typeof caption !== "string" || caption.length > 500) {
    throw new HttpError(400, "照片说明最多可以写 500 个字符。");
  }
  if (date === "") return;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      date.startsWith("0000") || !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date) {
    throw new HttpError(400, "请选择有效的日期。");
  }
}

async function checkImage(file) {
  if (!(file instanceof File) || !file.size) {
    throw new HttpError(400, "请先选择照片。");
  }
  if (file.size > MAX_FILE_SIZE) throw new HttpError(413, "每张照片不能超过 20 MB。");

  const bytes = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const header = String.fromCharCode(...bytes);
  const valid = {
    "image/jpeg": header.startsWith("\xff\xd8\xff"),
    "image/png": header.startsWith("\x89PNG\r\n\x1a\n"),
    "image/webp": header.startsWith("RIFF") && header.slice(8, 12) === "WEBP",
    "image/gif": /^GIF8[79]a/.test(header),
    "image/avif": /^....ftyp(avif|avis)/s.test(header),
  };
  if (!Object.hasOwn(valid, file.type) || !valid[file.type]) {
    throw new HttpError(415, "请选择 JPG、PNG、WebP、GIF 或 AVIF 照片。");
  }
}

function imageKey(id) {
  return "photos/" + id;
}

async function uploadPhoto(request, env) {
  const form = await readBody(request, true);
  const file = form.get("file");
  const caption = form.get("caption") ?? "";
  const date = form.get("date") ?? "";
  const wide = form.get("wide") ?? "0";
  if (wide !== "0" && wide !== "1") throw new HttpError(400, "照片宽度无效。");
  const requestId = form.get("requestId");
  checkMetadata(caption, date);
  await checkImage(file);

  if (requestId !== null && (typeof requestId !== "string" || !UUID.test(requestId))) {
    throw new HttpError(400, "上传标识无效。");
  }
  const previous = env.DB.prepare("SELECT " + FIELDS + " FROM photos WHERE request_id = ?")
    .bind(requestId);
  if (requestId) {
    const photo = await previous.first();
    if (photo) return Response.json({ photo });
  }

  // Concurrent retries use independent object keys. Only one row wins request_id.
  const id = crypto.randomUUID();
  const key = imageKey(id);
  await env.PHOTOS.put(key, file.stream(), { metadata: { contentType: file.type } });
  let photo;
  try {
    photo = await env.DB.prepare(
      "INSERT INTO photos (id, request_id, caption, date, wide, position) " +
      "VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), -1) + 1 FROM photos)) " +
      "ON CONFLICT(request_id) DO NOTHING RETURNING " + FIELDS
    ).bind(id, requestId, caption, date, Number(wide)).first();
  } catch (error) {
    // If D1 committed before the connection failed, keep the referenced image.
    const saved = await env.DB.prepare("SELECT " + FIELDS + " FROM photos WHERE id = ?")
      .bind(id).first();
    if (saved) return Response.json({ photo: saved });
    await env.PHOTOS.delete(key);
    throw error;
  }
  if (photo) return Response.json({ photo }, { status: 201 });

  await env.PHOTOS.delete(key);
  const existing = await previous.first();
  if (!existing) throw new HttpError(409, "相册刚刚有改动，请刷新后再试。");
  return Response.json({ photo: existing });
}

async function reorderPhotos(request, db) {
  const { ids } = await readBody(request);
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== "string" || !UUID.test(id))) {
    throw new HttpError(400, "照片顺序有误。");
  }

  // Guard the update and return its snapshot in one D1 transaction. A concurrent
  // upload or deletion invalidates the old list before any positions change.
  const update = db.prepare(
    "UPDATE photos SET position = ordered.key FROM json_each(?1) AS ordered " +
    "WHERE photos.id = ordered.value AND (SELECT COUNT(*) FROM photos) = ?2 " +
    "AND NOT EXISTS (SELECT id FROM photos EXCEPT SELECT value FROM json_each(?1))"
  ).bind(JSON.stringify(ids), ids.length);
  const [change, list] = await db.batch([update, db.prepare(LIST)]);
  if (change.meta.changes !== ids.length || list.results.length !== ids.length) {
    throw new HttpError(409, "相册刚刚有改动，请刷新后重新排序。");
  }
  return Response.json({ photos: list.results });
}

async function route(request, env) {
  const path = new URL(request.url).pathname;
  const method = request.method;
  if (path === "/api/photos") {
    if (method === "GET") {
      const { results } = await env.DB.prepare(LIST).all();
      return Response.json({ photos: results });
    }
    if (method === "POST") return uploadPhoto(request, env);
  }
  if (path === "/api/photos/order" && method === "PATCH") {
    return reorderPhotos(request, env.DB);
  }
  const match = /^\/api\/photos\/([^/]+)(\/image)?$/.exec(path);
  if (!match || !UUID.test(match[1])) throw new HttpError(404, "找不到这个地址。");
  const id = match[1];

  if (match[2] && method === "GET") {
    const row = await env.DB.prepare("SELECT id FROM photos WHERE id = ?").bind(id).first();
    if (!row) throw new HttpError(404, "找不到这张照片。");
    // A new image may still be propagating to this region after its D1 row appears.
    const { value, metadata } = await env.PHOTOS.getWithMetadata(imageKey(id), {
      type: "stream", cacheTtl: 30,
    });
    if (!value) throw new HttpError(503, "照片正在同步，请稍后再试。");
    return new Response(value, {
      headers: { "Content-Type": metadata.contentType },
    });
  }
  if (!match[2] && method === "PATCH") {
    const { caption, date, wide } = await readBody(request);
    if (caption === undefined && date === undefined && wide === undefined) {
      throw new HttpError(400, "请选择要修改的照片信息。");
    }
    if (wide !== undefined && typeof wide !== "boolean") {
      throw new HttpError(400, "请选择照片是否占满整行。");
    }
    checkMetadata(caption === undefined ? "" : caption, date === undefined ? "" : date);
    const photo = await env.DB.prepare(
      "UPDATE photos SET caption = COALESCE(?, caption), date = COALESCE(?, date), " +
      "wide = COALESCE(?, wide) " +
      "WHERE id = ? RETURNING " + FIELDS
    ).bind(caption ?? null, date ?? null, wide === undefined ? null : Number(wide), id).first();
    if (!photo) throw new HttpError(404, "找不到这张照片。");
    return Response.json({ photo });
  }
  if (!match[2] && method === "DELETE") {
    await env.DB.prepare("DELETE FROM photos WHERE id = ?").bind(id).run();
    // Retry storage cleanup even when a previous request removed the D1 row.
    await env.PHOTOS.delete(imageKey(id));
    return Response.json({ ok: true });
  }
  throw new HttpError(405, "不支持这个操作。");
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const headers = new Headers({
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      Vary: "Origin",
    });
    if (origin && !ORIGINS.has(origin)) {
      return Response.json({ error: "来源不受支持。" }, { status: 403, headers });
    }
    if (origin) headers.set("Access-Control-Allow-Origin", origin);
    if (request.method === "OPTIONS") {
      headers.set("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
      headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
      headers.set("Access-Control-Max-Age", "86400");
      return new Response(null, { status: 204, headers });
    }
    try {
      await authorize(request, env);
      const response = await route(request, env);
      headers.forEach((value, key) => response.headers.set(key, value));
      return response;
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = status === 500 ? "相册暂时连不上，请稍后再试。" : error.message;
      return Response.json({ error: message }, { status, headers });
    }
  },
};
