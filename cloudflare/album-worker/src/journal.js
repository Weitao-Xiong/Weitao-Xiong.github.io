import { UUID, HttpError, checkDate } from "./validation.js";

const coffee = {
  table: "coffee_visits",
  columns: ["drink", "seat", "revisit", "motif"],
  fields: "e.drink, e.seat, e.revisit, e.motif",
};
const records = {
  table: "records",
  columns: ["title", "artist", "url"],
  fields: `e.title, e.artist, e.url, (
    SELECT json_group_array(p.id ORDER BY p.position, p.id)
    FROM record_photos rp JOIN photos p ON p.id = rp.photo_id
    WHERE rp.record_id = e.id
  ) AS photoIds`,
};
const conflict = () => new HttpError(409, "这页刚刚有改动，请刷新后再试。");

function selectEntries({ table, fields }) {
  return `SELECT e.id, e.revision, e.date, e.note, e.place_id AS placeId,
      COALESCE(places.name, e.location) AS location, ${fields}
    FROM ${table} e LEFT JOIN places ON places.id = e.place_id`;
}

function unpack(entry) {
  if (entry.photoIds !== undefined) entry.photoIds = JSON.parse(entry.photoIds);
  return entry;
}

export async function readEntries(db, section) {
  const config = section === "coffee" ? coffee : records;
  const { results } = await db.prepare(selectEntries(config) +
    " ORDER BY COALESCE(NULLIF(e.date, ''), substr(e.created_at, 1, 10)) DESC, e.created_at DESC, e.id").all();
  return Response.json({ entries: results.map(unpack) });
}

function field(value = "", max, label, required = false) {
  if (typeof value !== "string" || value.includes("\0") || value.length > max) {
    throw new HttpError(400, label + "最多可以写 " + max + " 个字符。");
  }
  if (required && !value.trim()) throw new HttpError(400, "请填写" + label + "。");
  return value.trim();
}

function musicLink(value) {
  const url = field(value, 2048, "音乐链接");
  if (!url) return "";
  const parsed = URL.canParse(url) ? new URL(url) : null;
  const platforms = ["music.apple.com", "open.spotify.com", "spotify.link", "spotify.app.link",
    "music.youtube.com", "youtube.com", "www.youtube.com", "youtu.be", "music.163.com",
    "y.music.163.com", "163cn.tv", "y.qq.com", "c.y.qq.com", "i.y.qq.com", "kugou.com",
    "www.kugou.com", "soundcloud.com", "on.soundcloud.com", "tidal.com", "deezer.com", "www.deezer.com"];
  if (parsed?.protocol !== "https:" || parsed.username || parsed.password || parsed.port ||
      !platforms.includes(parsed.hostname)) {
    throw new HttpError(400, "请粘贴音乐平台的 https 链接，或留空用歌名搜索。");
  }
  return parsed.href;
}

function details(config, data) {
  if (config === coffee) {
    const { revisit = "", motif = "cup" } = data;
    if (!["", "yes", "no", "maybe"].includes(revisit) ||
        !["cup", "flower", "lake", "cat", "pot", "pastry"].includes(motif)) {
      throw new HttpError(400, "请重新选择印章和回访意愿。");
    }
    return [field(data.drink, 100, "饮品"), field(data.seat, 120, "座位"), revisit, motif];
  }
  return [field(data.title, 120, "歌名", true), field(data.artist, 120, "歌手"), musicLink(data.url)];
}

// The new revision guards both link statements. A stale edit or a retried
// creation cannot replace another writer's photo selection in the batch.
function linkPhotos(db, id, revision, ids) {
  if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !UUID.test(id)) ||
      new Set(ids).size !== ids.length) throw new HttpError(400, "请重新选择照片。");
  const owner = "EXISTS (SELECT 1 FROM records WHERE id = ?1 AND revision = ?2)";
  return [
    db.prepare(`DELETE FROM record_photos WHERE record_id = ?1 AND ${owner}`).bind(id, revision),
    db.prepare(`INSERT INTO record_photos (record_id, photo_id)
      SELECT ?1, value FROM json_each(?3) WHERE ${owner}`).bind(id, revision, JSON.stringify(ids)),
  ];
}

export async function writeEntry(db, section, entryId, method, data) {
  const config = section === "coffee" ? coffee : records;
  const { table, columns } = config;
  if (entryId ? !["PATCH", "DELETE"].includes(method) : method !== "POST") {
    throw new HttpError(405, "不支持这个操作。");
  }
  const id = entryId || data.id;
  if (typeof id !== "string" || !UUID.test(id) ||
      (entryId && (typeof data.revision !== "string" || !UUID.test(data.revision)))) {
    throw new HttpError(400, "记录标识无效，请刷新后再试。");
  }
  if (method === "DELETE") {
    const [, remaining] = await db.batch([
      db.prepare(`DELETE FROM ${table} WHERE id = ? AND revision = ?`).bind(id, data.revision),
      db.prepare(`SELECT id FROM ${table} WHERE id = ?`).bind(id),
    ]);
    if (remaining.results.length) throw conflict();
    return Response.json({ ok: true });
  }

  const placeId = data.placeId || null;
  if (placeId !== null && (typeof placeId !== "string" || !UUID.test(placeId))) {
    throw new HttpError(400, "请选择有效地点。");
  }
  const location = field(data.location, 100, "店名或地点", config === coffee);
  const date = data.date ?? "";
  checkDate(date);
  if (config === coffee && !date) throw new HttpError(400, "请选择到店日期。");
  const revision = crypto.randomUUID();
  const names = ["revision", "place_id", "location", "date", "note", ...columns];
  const values = [revision, placeId, location, date, field(data.note, 500, "手记"), ...details(config, data)];
  const locationExists = "(?2 IS NULL OR EXISTS (SELECT 1 FROM places WHERE id = ?2 AND planned = 0))";
  const save = entryId
    ? db.prepare(`UPDATE ${table} SET ${names.map(name => name + " = ?").join(", ")}
        WHERE id = ? AND revision = ? AND ${locationExists}`).bind(...values, id, data.revision)
    : db.prepare(`INSERT INTO ${table} (${names.join(", ")}, id)
        SELECT ${names.map(() => "?").join(", ")}, ? WHERE ${locationExists}
        ON CONFLICT(id) DO NOTHING`).bind(...values, id);
  const changes = [save];
  if (config === records && data.photoIds !== undefined) {
    changes.push(...linkPhotos(db, id, revision, data.photoIds));
  }
  changes.push(db.prepare(selectEntries(config) + " WHERE e.id = ?").bind(id));
  let result;
  try {
    result = await db.batch(changes);
  } catch (reason) {
    if (/FOREIGN KEY constraint failed/i.test(reason.message)) throw conflict();
    throw reason;
  }
  const row = result.at(-1).results[0];
  if (!row || (entryId && row.revision !== revision)) throw conflict();
  return Response.json({ entry: unpack(row) }, { status: !entryId && row.revision === revision ? 201 : 200 });
}
