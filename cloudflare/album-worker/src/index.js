import { UUID, HttpError, checkDate } from "./validation.js";
import { readEntries, writeEntry } from "./journal.js";

const ORIGINS = new Set([
  "https://weitao-xiong.github.io",
  "http://localhost:4321",
  "http://127.0.0.1:4321",
]);
const MAX_FILE_SIZE = 20 * 1024 * 1024;
const FIELDS = "id, caption, date, wide, position, created_at AS createdAt";
const LIST = "SELECT " + FIELDS + " FROM photos ORDER BY position, id";
const PLACES = `
  SELECT id, name, lat, lng, revision, planned, note, (
    SELECT json_group_array(photos.id ORDER BY photos.position, photos.id)
    FROM place_photos JOIN photos ON photos.id = place_photos.photo_id
    WHERE place_photos.place_id = places.id
  ) AS photoIds FROM places`;

const encoder = new TextEncoder();
const SESSION_LIFETIME = 8 * 60 * 60 * 1000;

function sessionKey(env) {
  if (!/^\d{6}$/.test(env.ALBUM_EDIT_PASSWORD) || !(env.ALBUM_SESSION_KEY?.length >= 32)) {
    throw new HttpError(503, "相册编辑暂时不可用。");
  }
  // A separate random secret signs sessions. Rotating either secret invalidates them.
  const key = encoder.encode(env.ALBUM_SESSION_KEY + ":" + env.ALBUM_EDIT_PASSWORD);
  return crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function startSession(request, env) {
  const { success } = await env.EDITOR_LOGINS.limit({ key: "album-edit" });
  if (!success) throw new HttpError(429, "尝试次数太多，请等一分钟再试。");
  const key = await sessionKey(env);
  const { password } = await readBody(request);
  if (typeof password !== "string" || !/^\d{6}$/.test(password) ||
      !crypto.subtle.timingSafeEqual(encoder.encode(password), encoder.encode(env.ALBUM_EDIT_PASSWORD))) {
    throw new HttpError(401, "密码不对，请再试一次。");
  }
  const expires = String(Date.now() + SESSION_LIFETIME);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(expires));
  const signature = Array.from(new Uint8Array(mac), byte => byte.toString(16).padStart(2, "0")).join("");
  return Response.json({ token: expires + "." + signature });
}

async function requireEditor(request, env) {
  const header = request.headers.get("Authorization") || "";
  const session = /^Bearer (\d{13})\.([a-f0-9]{64})$/.exec(header);
  if (session && Number(session[1]) > Date.now()) {
    const signature = Uint8Array.from(session[2].match(/../g), hex => parseInt(hex, 16));
    if (await crypto.subtle.verify("HMAC", await sessionKey(env), signature, encoder.encode(session[1]))) return;
  }
  throw new HttpError(401, "请先输入编辑密码。");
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
  checkDate(date);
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

function readPlace(row) {
  return { ...row, photoIds: JSON.parse(row.photoIds) };
}

async function writePlace(db, id, changes, added = [], checkRevision = false) {
  const result = await db.batch([...changes, db.prepare(PLACES + " WHERE id = ?").bind(id)]);
  const row = result.at(-1).results[0];
  if (!row) throw new HttpError(404, "这个地点已被移除，请刷新地图。");
  const place = readPlace(row);
  if (checkRevision && !result[0].meta.changes) {
    throw new HttpError(409, "地点刚刚有改动，请刷新地图后再试。");
  }
  const linked = new Set(place.photoIds);
  if (added.some(photoId => !linked.has(photoId))) {
    throw new HttpError(409, "有照片已被删除，请刷新相册后重新选择。");
  }
  return Response.json({ place });
}

function changePlacePhotos(db, id, { add = [], remove = [] }) {
  if (!Array.isArray(add) || !Array.isArray(remove)) {
    throw new HttpError(400, "请选择要放入或移出的照片。");
  }
  const ids = [...add, ...remove];
  if (new Set(ids).size !== ids.length || ids.some(value => typeof value !== "string" || !UUID.test(value))) {
    throw new HttpError(400, "照片选择有误，请重新选择。");
  }

  // Apply only the selected links. If any new photo disappeared, skip both
  // changes in this transaction so the existing selection stays intact.
  const allPresent = `NOT EXISTS (
    SELECT 1 FROM json_each(?2) AS requested
    LEFT JOIN photos ON photos.id = requested.value WHERE photos.id IS NULL
  )`;
  const additions = JSON.stringify(add);
  const insert = db.prepare(`
    INSERT INTO place_photos (place_id, photo_id)
    SELECT ?1, value FROM json_each(?2)
    WHERE EXISTS (SELECT 1 FROM places WHERE id = ?1 AND planned = 0) AND ${allPresent}
    ON CONFLICT(place_id, photo_id) DO NOTHING
  `).bind(id, additions);
  const unlink = db.prepare(`
    DELETE FROM place_photos
    WHERE place_id = ?1 AND photo_id IN (SELECT value FROM json_each(?3)) AND ${allPresent}
  `).bind(id, additions, JSON.stringify(remove));
  return writePlace(db, id, [insert, unlink], add);
}

async function savePlace(request, db, placeId) {
  const data = await readBody(request);
  const { name, lat, lng, planned, note, revision } = data;
  if (planned !== undefined && typeof planned !== "boolean") throw new HttpError(400, "请选择地点类型。");
  if (note !== undefined && (typeof note !== "string" || note.length > 500 || note.includes("\0"))) {
    throw new HttpError(400, "便签最多可以写 500 个字符。");
  }
  if (revision !== undefined && !Number.isSafeInteger(revision)) throw new HttpError(400, "地点版本无效。");
  if (data.add !== undefined || data.remove !== undefined) {
    if (!placeId || name !== undefined || lat !== undefined || lng !== undefined || planned !== undefined || note !== undefined) {
      throw new HttpError(400, "请分开保存地点和照片。");
    }
    return changePlacePhotos(db, placeId, data);
  }
  if (!placeId || name !== undefined) {
    if (typeof name !== "string" || !name.trim() || name.trim().length > 80 || name.includes("\0")) {
      throw new HttpError(400, "请填写 1 到 80 个字符的地点名。");
    }
  }
  if (!placeId || lat !== undefined || lng !== undefined) {
    if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lng) || Math.abs(lng) > 180) {
      throw new HttpError(400, "请在地图上选择有效的位置。");
    }
  } else if (name === undefined && planned === undefined && note === undefined) {
    throw new HttpError(400, "请选择要修改的地点信息。");
  }
  if (placeId) {
    const update = db.prepare(`
      UPDATE places SET name = COALESCE(?1, name), lat = COALESCE(?2, lat), lng = COALESCE(?3, lng),
        note = COALESCE(?4, note), planned = COALESCE(?5, planned), revision = revision + 1
      WHERE id = ?6 AND (?7 IS NULL OR revision = ?7)
        AND (?5 IS NOT 1 OR (
          NOT EXISTS (SELECT 1 FROM place_photos WHERE place_id = ?6) AND
          NOT EXISTS (SELECT 1 FROM coffee_visits WHERE place_id = ?6) AND
          NOT EXISTS (SELECT 1 FROM records WHERE place_id = ?6)
        ))
    `).bind(name?.trim() ?? null, lat ?? null, lng ?? null, note?.trim() ?? null,
      planned === undefined ? null : Number(planned), placeId, revision ?? null);
    return writePlace(db, placeId, [update], [], true);
  }
  if (typeof data.id !== "string" || !UUID.test(data.id)) {
    throw new HttpError(400, "地点标识无效。");
  }
  const insert = db.prepare(
    "INSERT INTO places (id, name, lat, lng, planned, note) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING"
  ).bind(data.id, name.trim(), lat, lng, Number(planned ?? false), note?.trim() ?? "");
  return writePlace(db, data.id, [insert]);
}

async function route(request, env) {
  const path = new URL(request.url).pathname;
  const method = request.method;
  if (path === "/api/session" && method === "POST") return startSession(request, env);
  const preview = /^\/api\/photos\/[^/]+\/preview$/.test(path);
  const entry = /^\/api\/(coffee|records)(?:\/([^/]+))?$/.exec(path);
  const publicRead = method === "GET" && (path === "/api/photos" || path === "/api/places" ||
    preview || (entry && !entry[2]));
  if (!publicRead) await requireEditor(request, env);
  if (path === "/api/session" && method === "GET") return Response.json({ ok: true });
  if (entry) {
    if (method === "GET" && !entry[2]) return readEntries(env.DB, entry[1]);
    return writeEntry(env.DB, entry[1], entry[2], method, await readBody(request));
  }
  if (method === "GET" && (path === "/api/places" || path === "/api/places/editor")) {
    const editor = path === "/api/places/editor";
    const filter = editor ? "" : " WHERE planned = 0";
    const { results } = await env.DB.prepare(PLACES + filter + " ORDER BY created_at DESC, id DESC").all();
    const places = results.map(readPlace);
    if (!editor) {
      for (const place of places) {
        delete place.note;
        delete place.planned;
        delete place.revision;
      }
    }
    return Response.json({ places });
  }
  if (path === "/api/places") {
    if (method === "POST") return savePlace(request, env.DB);
    throw new HttpError(405, "不支持这个操作。");
  }
  const placeId = /^\/api\/places\/([^/]+)$/.exec(path)?.[1];
  if (placeId && UUID.test(placeId)) {
    if (method === "PATCH") return savePlace(request, env.DB, placeId);
    if (method === "DELETE") {
      const revision = new URL(request.url).searchParams.get("revision");
      const [removed, remains] = await env.DB.batch([
        env.DB.prepare("DELETE FROM places WHERE id = ?1 AND (?2 IS NULL OR revision = ?2)").bind(placeId, revision),
        env.DB.prepare("SELECT 1 FROM places WHERE id = ?").bind(placeId),
      ]);
      if (!removed.meta.changes && remains.results.length) throw new HttpError(409, "地点有改动，请刷新后再试。");
      return Response.json({ ok: true });
    }
    throw new HttpError(405, "不支持这个操作。");
  }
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
  const match = /^\/api\/photos\/([^/]+)(\/image|\/preview)?$/.exec(path);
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
    if (preview) {
      // Always transcode, even for small inputs. Never fall back to the original.
      const format = metadata.contentType === "image/webp" ? "image/jpeg" : "image/webp";
      const result = await env.IMAGES.input(value)
        .transform({ width: 960, height: 960, fit: "scale-down" })
        .output({ format, quality: 72, anim: false, background: "#fffaf0" });
      if (result.contentType() !== format) throw new HttpError(502, "预览图暂时打不开。");
      return new Response(result.image(), { headers: { "Content-Type": format } });
    }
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
