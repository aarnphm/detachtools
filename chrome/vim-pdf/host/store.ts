import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const DB_PATH = process.env.VIM_PDF_DB ?? join(homedir(), ".local", "state", "vim-pdf", "marks.sqlite")

const DAY = 86_400_000
export const KINDS = ["mark", "question", "contra"] as const
export const MARK_ID = /^[a-z2-7]{10}$/
export const DOC_ID = /^[0-9a-f]{64}$/
const LIMIT = 14_400
const MAX_PAGE = 100_000
const REPLY_BUDGET = 768 * 1024
const DUE = "(CASE WHEN m.reviewed_at IS NULL THEN m.created_at + 86400000 ELSE m.reviewed_at + (1 << min(m.reviews, 40)) * 86400000 END)"

export class StoreError extends Error {
  constructor(public code: string, message: string, public current?: unknown) {
    super(message)
  }
}

// marks.seq is an explicit INTEGER PRIMARY KEY: FTS5 external content needs a rowid that VACUUM cannot renumber
const MIGRATIONS = [
  `CREATE TABLE documents(doc TEXT PRIMARY KEY, src TEXT NOT NULL, title TEXT NOT NULL, pages INTEGER NOT NULL,
     bytes INTEGER NOT NULL, first_seen INTEGER NOT NULL, last_opened INTEGER NOT NULL);
   CREATE TABLE marks(seq INTEGER PRIMARY KEY, mark_id TEXT NOT NULL UNIQUE, doc TEXT NOT NULL, src TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('mark','question','contra')),
     page INTEGER NOT NULL, target TEXT NOT NULL,
     quote TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL CHECK (revision > 0),
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER,
     reviewed_at INTEGER, reviews INTEGER NOT NULL DEFAULT 0);
   CREATE INDEX marks_updated ON marks(updated_at, mark_id);
   CREATE INDEX marks_doc ON marks(doc, page);
   CREATE INDEX marks_src ON marks(src);
   CREATE VIRTUAL TABLE marks_fts USING fts5(quote, body, content='marks', content_rowid='seq', tokenize='unicode61 remove_diacritics 2');
   CREATE TRIGGER marks_ai AFTER INSERT ON marks BEGIN
     INSERT INTO marks_fts(rowid, quote, body) VALUES (new.seq, new.quote, new.body);
   END;
   CREATE TRIGGER marks_ad AFTER DELETE ON marks BEGIN
     INSERT INTO marks_fts(marks_fts, rowid, quote, body) VALUES ('delete', old.seq, old.quote, old.body);
   END;
   CREATE TRIGGER marks_au AFTER UPDATE ON marks BEGIN
     INSERT INTO marks_fts(marks_fts, rowid, quote, body) VALUES ('delete', old.seq, old.quote, old.body);
     INSERT INTO marks_fts(rowid, quote, body) VALUES (new.seq, new.quote, new.body);
   END;`,
  // sync: Yjs updates are append-only; seq orders them for every process sharing the file
  `CREATE TABLE yupdates(seq INTEGER PRIMARY KEY AUTOINCREMENT, doc TEXT NOT NULL,
     origin TEXT NOT NULL CHECK (origin IN ('local','remote')), room TEXT NOT NULL DEFAULT '', relay_seq INTEGER,
     data BLOB NOT NULL, author TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL);
   CREATE INDEX yupdates_doc ON yupdates(doc, seq);
   CREATE INDEX yupdates_relay ON yupdates(doc, room, relay_seq);
   CREATE TABLE sync_docs(doc TEXT PRIMARY KEY, room TEXT NOT NULL, pulled INTEGER NOT NULL DEFAULT 0,
     pushed INTEGER NOT NULL DEFAULT 0, head INTEGER NOT NULL DEFAULT 0, compacted INTEGER NOT NULL DEFAULT 0,
     inflight_hash TEXT NOT NULL DEFAULT '', inflight_upto INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE rooms(doc TEXT PRIMARY KEY, room TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('write','read')),
     secret BLOB, content_key BLOB NOT NULL, src TEXT NOT NULL, title TEXT NOT NULL, joined_at INTEGER NOT NULL);
   CREATE TABLE leases(doc TEXT PRIMARY KEY, owner TEXT NOT NULL, until INTEGER NOT NULL,
     state TEXT NOT NULL DEFAULT 'offline');`,
]

let handle: Database | undefined
export function db(): Database {
  if (handle) return handle
  mkdirSync(dirname(DB_PATH), { recursive: true })
  const d = new Database(DB_PATH, { create: true, strict: true })
  d.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON")
  const at = (d.query("PRAGMA user_version").get() as { user_version: number }).user_version
  for (let v = at; v < MIGRATIONS.length; v++) {
    d.transaction(() => {
      d.exec(MIGRATIONS[v])
      d.exec(`PRAGMA user_version = ${v + 1}`)
    }).immediate()
  }
  handle = d
  return d
}

export type Row = Record<string, any>
const SELECT = "SELECT m.*, coalesce(d.title, '') AS title FROM marks m LEFT JOIN documents d ON d.doc = m.doc"

const toMark = (r: Row) => ({
  id: r.mark_id,
  doc: r.doc,
  src: r.src,
  kind: r.kind,
  target: JSON.parse(r.target),
  body: r.body,
  revision: r.revision,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  reviewedAt: r.reviewed_at,
  reviews: r.reviews,
  title: r.title,
  ...(r.deleted_at != null && { deletedAt: r.deleted_at }),
})

export const bad = (message: string): never => {
  throw new StoreError("invalid", message)
}
const isRecord = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v)
export const str = (v: unknown, name: string, max: number) =>
  typeof v === "string" && v.length <= max ? v : bad(`${name} must be a string of at most ${max} chars`)
const int = (v: unknown, name: string, min: number, max = Number.MAX_SAFE_INTEGER) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max ? v : bad(`${name} must be an integer in [${min}, ${max}]`)
const coords = (v: unknown, n: number, name: string) =>
  Array.isArray(v) && v.length === n && v.every((x) => typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= LIMIT)
    ? v.map((x: number) => Math.round(x * 100) / 100)
    : bad(`${name} must be ${n} finite numbers with |v| <= ${LIMIT}`)
export const docId = (v: unknown) => (typeof v === "string" && DOC_ID.test(v) ? v : bad("doc must be 64 lowercase hex digits"))
const markId = (v: unknown) => (typeof v === "string" && MARK_ID.test(v) ? v : bad("a mark id must match /^[a-z2-7]{10}$/"))
export const srcUrl = (v: unknown) => {
  const src = str(v, "src", 4096).replace(/#.*$/, "")
  return src ? src : bad("src must not be empty")
}

export function target(v: unknown) {
  if (!isRecord(v)) return bad("target must be an object")
  const page = int(v.page, "target.page", 1, MAX_PAGE)
  if (v.type === "page") return { type: "page", page }
  if (v.type === "region") {
    const rect = coords(v.rect, 4, "target.rect")
    if (rect[2] <= rect[0] || rect[3] <= rect[1]) bad("target.rect must have x2 > x1 and y2 > y1")
    return { type: "region", page, rect }
  }
  if (v.type === "text") {
    if (!Array.isArray(v.quads) || v.quads.length < 1 || v.quads.length > 64) bad("target.quads must hold 1 to 64 quads")
    const quads = v.quads.map((q: unknown) => coords(q, 8, "a quad"))
    const q = isRecord(v.quote) ? v.quote : bad("target.quote must be an object")
    const quote = { exact: str(q.exact, "quote.exact", 2048), prefix: str(q.prefix ?? "", "quote.prefix", 64), suffix: str(q.suffix ?? "", "quote.suffix", 64) }
    if (!quote.exact.trim()) bad("quote.exact must not be blank")
    return { type: "text", page, quads, quote }
  }
  return bad("target.type must be text, region or page")
}

export const byId = (id: string) => db().query(`${SELECT} WHERE m.mark_id = ?`).get(id) as Row | null
const live = (id: string) => {
  const row = byId(id)
  if (!row || row.deleted_at != null) throw new StoreError("not-found", `no mark ${id}`)
  return row
}

export type MarkFields = { id: string; doc: string; src: string; kind: string; target: Row; body: string }

// with sync on, local writes go into the Yjs document and the marks row is rebuilt from it
export interface Replication {
  opened(doc: string): void
  put(mark: MarkFields, row: Row | null, now: number): void
  remove(row: Row, now: number): void
  review(row: Row, now: number): void
}
let replication: Replication | undefined
export const replicate = (r: Replication) => {
  replication = r
}

export function ping() {
  return { db: DB_PATH, version: (db().query("PRAGMA user_version").get() as Row).user_version }
}

export function openDoc(a: Row) {
  const doc = docId(a.doc)
  const src = srcUrl(a.src)
  const title = str(a.title ?? "", "title", 1024)
  const pages = int(a.pages, "pages", 0)
  const bytes = int(a.bytes, "bytes", 0)
  const now = Date.now()
  db()
    .query(
      `INSERT INTO documents(doc, src, title, pages, bytes, first_seen, last_opened) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(doc) DO UPDATE SET src = excluded.src, title = excluded.title, pages = excluded.pages,
         bytes = excluded.bytes, last_opened = excluded.last_opened`,
    )
    .run(doc, src, title, pages, bytes, now, now)
  replication?.opened(doc)
  const order = "ORDER BY m.page, m.created_at, m.mark_id"
  const marks = db().query(`${SELECT} WHERE m.doc = ? AND m.deleted_at IS NULL ${order}`).all(doc) as Row[]
  const stale = db().query(`${SELECT} WHERE m.src = ? AND m.doc != ? AND m.deleted_at IS NULL ${order}`).all(src, doc) as Row[]
  return { marks: marks.map(toMark), stale: stale.map(toMark) }
}

export function putMark(a: Row) {
  const m = isRecord(a.mark) ? a.mark : bad("mark must be an object")
  const revision = int(a.revision, "revision", 0)
  const id = markId(m.id)
  const doc = docId(m.doc)
  const src = srcUrl(m.src)
  const kind = KINDS.includes(m.kind) ? m.kind : bad("kind must be mark, question or contra")
  const t = target(m.target)
  const body = str(m.body ?? "", "body", 16_384)
  const quote = t.type === "text" ? (t as { quote: { exact: string } }).quote.exact : ""
  const d = db()
  return d
    .transaction(() => {
      const row = byId(id)
      const stored = row?.revision ?? 0
      if (!row && revision !== 0) throw new StoreError("not-found", `no mark ${id}`)
      if (revision !== stored) throw new StoreError("conflict", `mark ${id} is at revision ${stored}, not ${revision}`, toMark(row!))
      const now = Date.now()
      if (replication) replication.put({ id, doc, src, kind, target: t, body }, row, now)
      else if (row)
        d.query(
          `UPDATE marks SET doc = ?, src = ?, kind = ?, page = ?, target = ?, quote = ?, body = ?, revision = ?,
             updated_at = ?, deleted_at = NULL WHERE mark_id = ?`,
        ).run(doc, src, kind, t.page, JSON.stringify(t), quote, body, stored + 1, now, id)
      else
        d.query(
          `INSERT INTO marks(mark_id, doc, src, kind, page, target, quote, body, revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        ).run(id, doc, src, kind, t.page, JSON.stringify(t), quote, body, now, now)
      return { mark: toMark(byId(id)!) }
    })
    .immediate()
}

// the request id owns the key `id`, so delete and review name the mark `markId`
export function deleteMark(a: Row) {
  const id = markId(a.markId)
  const revision = int(a.revision, "revision", 1)
  const d = db()
  return d
    .transaction(() => {
      const row = live(id)
      if (row.revision !== revision) throw new StoreError("conflict", `mark ${id} is at revision ${row.revision}, not ${revision}`, toMark(row))
      const now = Date.now()
      if (replication) replication.remove(row, now)
      else d.query("UPDATE marks SET deleted_at = ?, updated_at = ?, revision = ? WHERE mark_id = ?").run(now, now, revision + 1, id)
      return { revision: revision + 1 }
    })
    .immediate()
}

export function reviewMark(a: Row) {
  const id = markId(a.markId)
  const d = db()
  return d
    .transaction(() => {
      const row = live(id)
      if (replication) replication.review(row, Date.now())
      else d.query("UPDATE marks SET reviewed_at = ?, reviews = reviews + 1 WHERE mark_id = ?").run(Date.now(), id)
      return { mark: toMark(byId(id)!) }
    })
    .immediate()
}

function ftsQuery(q: string) {
  const words = q.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w))
  return words.map((w, i) => `"${w.replaceAll('"', '""')}"${i === words.length - 1 ? "*" : ""}`).join(" ")
}

const encodeCursor = (mode: string, key: number, id: string) => Buffer.from(JSON.stringify([mode, key, id])).toString("base64url")
function decodeCursor(cursor: unknown, mode: string): [number, string] {
  try {
    const [m, key, id] = JSON.parse(Buffer.from(String(cursor), "base64url").toString())
    if (m === mode && Number.isSafeInteger(key) && typeof id === "string") return [key, id]
  } catch {}
  return bad("cursor is not one this query returned")
}

export function queryMarks(a: Row) {
  const limit = a.limit == null ? 200 : Math.min(int(a.limit, "limit", 1), 500)
  const due = a.due === true
  const mode = due ? "due" : "updated"
  const key = due ? DUE : "m.updated_at"
  const where = ["m.deleted_at IS NULL"]
  const params: (string | number)[] = []
  if (a.q != null) {
    const match = ftsQuery(str(a.q, "q", 1024))
    if (match) {
      where.push("m.seq IN (SELECT rowid FROM marks_fts WHERE marks_fts MATCH ?)")
      params.push(match)
    }
  }
  if (a.kind != null) {
    const kinds = [a.kind].flat()
    if (!kinds.length || !kinds.every((k) => KINDS.includes(k))) bad("kind must be mark, question or contra, or a list of them")
    where.push(`m.kind IN (${kinds.map(() => "?").join(", ")})`)
    params.push(...kinds)
  }
  if (a.doc != null) {
    where.push("m.doc = ?")
    params.push(docId(a.doc))
  }
  if (due) {
    where.push(`${DUE} <= ?`)
    params.push(Date.now())
  }
  if (a.cursor != null) {
    const [k, id] = decodeCursor(a.cursor, mode)
    where.push(due ? `(${key} > ? OR (${key} = ? AND m.mark_id > ?))` : `(${key} < ? OR (${key} = ? AND m.mark_id < ?))`)
    params.push(k, k, id)
  }
  const dir = due ? "ASC" : "DESC"
  const rows = db()
    .query(`SELECT m.*, coalesce(d.title, '') AS title, ${key} AS sort_key FROM marks m LEFT JOIN documents d ON d.doc = m.doc
            WHERE ${where.join(" AND ")} ORDER BY sort_key ${dir}, m.mark_id ${dir} LIMIT ?`)
    .all(...params, limit + 1) as Row[]
  const marks = []
  let size = 0
  for (const row of rows.slice(0, limit)) {
    const mark = toMark(row)
    size += Buffer.byteLength(JSON.stringify(mark)) + 1
    if (marks.length && size > REPLY_BUDGET) break
    marks.push(mark)
  }
  if (marks.length === rows.length) return { marks }
  const last = rows[marks.length - 1]
  return { marks, cursor: encodeCursor(mode, last.sort_key, last.mark_id) }
}

export function listDocs() {
  const rows = db()
    .query(
      `SELECT d.doc, d.src, d.title, d.pages, d.last_opened,
         count(m.seq) FILTER (WHERE m.kind = 'mark') AS mark,
         count(m.seq) FILTER (WHERE m.kind = 'question') AS question,
         count(m.seq) FILTER (WHERE m.kind = 'contra') AS contra
       FROM documents d LEFT JOIN marks m ON m.doc = d.doc AND m.deleted_at IS NULL
       GROUP BY d.doc ORDER BY d.last_opened DESC, d.doc`,
    )
    .all() as Row[]
  return {
    docs: rows.map((r) => ({
      doc: r.doc,
      src: r.src,
      title: r.title,
      pages: r.pages,
      lastOpened: r.last_opened,
      counts: { mark: r.mark, question: r.question, contra: r.contra },
    })),
  }
}

export function quoteMarkdown(mark: { src: string; target: Row }, title: string) {
  const page = mark.target.page
  const link = `> [${title}, p. ${page}](${mark.src}#page=${page})`
  if (mark.target.type !== "text") return link
  return `${mark.target.quote.exact.split("\n").map((line: string) => `> ${line}`).join("\n")}\n${link}`
}

export function exportDoc(a: Row) {
  const doc = docId(a.doc)
  const row = db().query("SELECT title FROM documents WHERE doc = ?").get(doc) as Row | null
  if (!row) throw new StoreError("not-found", `no document ${doc}`)
  const marks = (db().query(`${SELECT} WHERE m.doc = ? AND m.deleted_at IS NULL ORDER BY m.page, m.created_at, m.mark_id`).all(doc) as Row[]).map(toMark)
  const blocks = marks.map((m) => (m.body.trim() ? `${quoteMarkdown(m, row.title)}\n\n${m.body.trim()}` : quoteMarkdown(m, row.title)))
  return { markdown: blocks.length ? `${blocks.join("\n\n")}\n` : "" }
}

export const COMMANDS: Record<string, (a: Row) => object | Promise<object>> = {
  ping,
  "doc.open": openDoc,
  "mark.put": putMark,
  "mark.delete": deleteMark,
  "mark.review": reviewMark,
  "marks.query": queryMarks,
  "docs.list": listDocs,
  "doc.export": exportDoc,
}
