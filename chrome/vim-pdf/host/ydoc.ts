import * as Y from "yjs"
import { KINDS, MARK_ID, type MarkFields, type Replication, type Row, byId, db, target as parseTarget } from "./store"

const LOCAL = "local"
const REMOTE = "remote"
const MAX_BODY = 16_384
const HEAL_BATCH = 192 * 1024
const CONTENT = ["doc", "src", "kind", "page", "target", "quote", "body", "created_at", "updated_at", "deleted_at"] as const

type Replica = { ydoc: Y.Doc; applied: number; captured: Uint8Array[] }
const replicas = new Map<string, Replica>()

// yupdates rows this process wrote or applied itself; the event scan skips them
export const mine = new Set<number>()
let author = ""
let onLocal: (doc: string) => void = () => {}
let onOpened: (doc: string) => void = () => {}
export function configure(a: { author: string; local: (doc: string) => void; opened: (doc: string) => void }) {
  author = a.author
  onLocal = a.local
  onOpened = a.opened
}

// catch the in-memory document up with every row another process appended; call inside a transaction
export function replica(doc: string): Replica {
  let r = replicas.get(doc)
  if (!r) {
    const fresh: Replica = { ydoc: new Y.Doc(), applied: 0, captured: [] }
    fresh.ydoc.on("update", (u: Uint8Array, origin: unknown) => {
      if (origin === LOCAL) fresh.captured.push(u)
    })
    replicas.set(doc, fresh)
    r = fresh
  }
  const rows = db().query("SELECT seq, data FROM yupdates WHERE doc = ? AND seq > ? ORDER BY seq").all(doc, r.applied) as Row[]
  if (rows.length) {
    Y.applyUpdate(r.ydoc, rows.length === 1 ? rows[0].data : Y.mergeUpdates(rows.map((x) => x.data)), REMOTE)
    r.applied = rows[rows.length - 1].seq
  }
  return r
}

export const forget = (doc: string) => replicas.delete(doc)

function commit(doc: string, r: Replica) {
  if (!r.captured.length) return
  const data = r.captured.length === 1 ? r.captured[0] : Y.mergeUpdates(r.captured)
  r.captured = []
  const seq = Number(
    db().query("INSERT INTO yupdates(doc, origin, data, author, at) VALUES (?, 'local', ?, ?, ?)").run(doc, data, author, Date.now()).lastInsertRowid,
  )
  r.applied = seq
  mine.add(seq)
  onLocal(doc)
}

const marksOf = (r: Replica) => r.ydoc.getMap("marks") as Y.Map<Y.Map<any>>

function set(e: Y.Map<any>, key: string, value: unknown) {
  if (e.get(key) !== value) e.set(key, value)
}

function setText(t: Y.Text, next: string) {
  const prev = t.toString()
  if (prev === next) return
  let a = 0
  while (a < prev.length && a < next.length && prev[a] === next[a]) a++
  let b = 0
  while (b < prev.length - a && b < next.length - a && prev[prev.length - 1 - b] === next[next.length - 1 - b]) b++
  if (prev.length - a - b > 0) t.delete(a, prev.length - a - b)
  if (next.length - a - b > 0) t.insert(a, next.slice(a, next.length - b))
}

const titleOf = (doc: string) => ((db().query("SELECT title FROM documents WHERE doc = ?").get(doc) as Row | null)?.title as string) ?? ""

function fill(e: Y.Map<any>, f: { kind: string; target: Row; src: string; body: string }, title: string) {
  set(e, "kind", f.kind)
  set(e, "page", f.target.page)
  set(e, "target", JSON.stringify(f.target))
  set(e, "quote", f.target.type === "text" ? JSON.stringify(f.target.quote) : "")
  set(e, "src", f.src)
  set(e, "title", title)
  let body = e.get("body")
  if (!(body instanceof Y.Text)) {
    body = new Y.Text()
    e.set("body", body)
  }
  setText(body, f.body)
}

function entry(map: Y.Map<Y.Map<any>>, id: string, row: Row | null, now: number) {
  const e = map.get(id)
  if (e instanceof Y.Map) return e
  const fresh = new Y.Map<any>()
  map.set(id, fresh)
  fresh.set("createdAt", row?.created_at ?? now)
  fresh.set("updatedAt", row?.updated_at ?? now)
  fresh.set("deletedAt", row?.deleted_at ?? null)
  fresh.set("reviewedAt", row?.reviewed_at ?? null)
  fresh.set("reviews", row?.reviews ?? 0)
  return fresh
}

// marks rows of `doc` that its Yjs document lacks: the first sync, or writes made while sync was off
function heal(doc: string, r: Replica) {
  const map = marksOf(r)
  const missing = (db().query("SELECT * FROM marks WHERE doc = ? ORDER BY seq").all(doc) as Row[]).filter((x) => !(map.get(x.mark_id) instanceof Y.Map))
  if (!missing.length) return
  const title = titleOf(doc)
  let size = 0
  let batch: Row[] = []
  const flush = () => {
    r.ydoc.transact(() => {
      for (const row of batch) fill(entry(map, row.mark_id, row, 0), { kind: row.kind, target: JSON.parse(row.target), src: row.src, body: row.body }, title)
    }, LOCAL)
    commit(doc, r)
    batch = []
    size = 0
  }
  for (const row of missing) {
    batch.push(row)
    size += row.body.length + row.target.length
    if (size > HEAL_BATCH) flush()
  }
  if (batch.length) flush()
}

export function ensure(doc: string) {
  const r = replica(doc)
  heal(doc, r)
  return r
}

const int = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) ? v : null)

function rowOf(doc: string, e: Y.Map<any>) {
  try {
    const kind = e.get("kind")
    if (!KINDS.includes(kind)) return null
    const t = parseTarget(JSON.parse(e.get("target"))) as Row
    const text = e.get("body")
    const body = text instanceof Y.Text ? text.toString() : ""
    const src = e.get("src")
    const created = int(e.get("createdAt"))
    const updated = int(e.get("updatedAt"))
    if (body.length > MAX_BODY || typeof src !== "string" || !src || src.length > 4096 || created == null || updated == null) return null
    return {
      doc,
      src,
      kind,
      page: t.page,
      target: JSON.stringify(t),
      quote: t.type === "text" ? t.quote.exact : "",
      body,
      created_at: created,
      updated_at: updated,
      deleted_at: int(e.get("deletedAt")),
      reviewed_at: int(e.get("reviewedAt")),
      reviews: Math.max(0, int(e.get("reviews")) ?? 0),
    }
  } catch {
    return null
  }
}

// write the marks rows of `doc` from its Yjs document; `touched` marks always take a new revision
export function rebuild(doc: string, r: Replica, touched: Set<string> = new Set()) {
  const d = db()
  let changed = false
  for (const [id, e] of marksOf(r).entries()) {
    if (!MARK_ID.test(id) || !(e instanceof Y.Map)) continue
    const next = rowOf(doc, e)
    if (!next) continue
    const row = byId(id)
    if (row && row.doc !== doc) {
      // a tombstone left behind by a move must not pull the row back
      if (next.deleted_at != null) continue
      if (row.deleted_at == null && row.updated_at > next.updated_at) continue
    }
    if (!row) {
      d.query(
        `INSERT INTO marks(mark_id, doc, src, kind, page, target, quote, body, revision, created_at, updated_at, deleted_at, reviewed_at, reviews)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      ).run(id, doc, next.src, next.kind, next.page, next.target, next.quote, next.body, next.created_at, next.updated_at, next.deleted_at, next.reviewed_at, next.reviews)
    } else if (touched.has(id) || CONTENT.some((k) => row[k] !== next[k])) {
      d.query(
        `UPDATE marks SET doc = ?, src = ?, kind = ?, page = ?, target = ?, quote = ?, body = ?, revision = revision + 1,
           created_at = ?, updated_at = ?, deleted_at = ?, reviewed_at = ?, reviews = ? WHERE mark_id = ?`,
      ).run(doc, next.src, next.kind, next.page, next.target, next.quote, next.body, next.created_at, next.updated_at, next.deleted_at, next.reviewed_at, next.reviews, id)
    } else if (row.reviewed_at !== next.reviewed_at || row.reviews !== next.reviews) {
      d.query("UPDATE marks SET reviewed_at = ?, reviews = ? WHERE mark_id = ?").run(next.reviewed_at, next.reviews, id)
    } else continue
    changed = true
  }
  return changed
}

// a failed transaction rolls back SQLite but not the in-memory document
function guarded<T>(docs: string[], fn: () => T): T {
  try {
    return fn()
  } catch (e) {
    for (const doc of docs) replicas.delete(doc)
    throw e
  }
}

export const replication: Replication = {
  opened(doc) {
    guarded([doc], () => db().transaction(() => ensure(doc)).immediate())
    onOpened(doc)
  },
  put(m: MarkFields, row, now) {
    const moved = row && row.doc !== m.doc ? (row.doc as string) : null
    guarded(moved ? [m.doc, moved] : [m.doc], () => {
      const r = ensure(m.doc)
      const old = moved ? ensure(moved) : null
      r.ydoc.transact(() => {
        const e = entry(marksOf(r), m.id, row, now)
        fill(e, m, titleOf(m.doc))
        set(e, "updatedAt", now)
        set(e, "deletedAt", null)
      }, LOCAL)
      commit(m.doc, r)
      if (old) {
        const e = marksOf(old).get(m.id)
        if (e instanceof Y.Map)
          old.ydoc.transact(() => {
            set(e, "deletedAt", now)
            set(e, "updatedAt", now)
          }, LOCAL)
        commit(moved!, old)
      }
      rebuild(m.doc, r, new Set([m.id]))
      if (old) rebuild(moved!, old)
    })
  },
  remove(row, now) {
    guarded([row.doc], () => {
      const r = ensure(row.doc)
      r.ydoc.transact(() => {
        const e = entry(marksOf(r), row.mark_id, row, now)
        set(e, "deletedAt", now)
        set(e, "updatedAt", now)
      }, LOCAL)
      commit(row.doc, r)
      rebuild(row.doc, r, new Set([row.mark_id]))
    })
  },
  review(row, now) {
    guarded([row.doc], () => {
      const r = ensure(row.doc)
      r.ydoc.transact(() => {
        const e = entry(marksOf(r), row.mark_id, row, now)
        set(e, "reviewedAt", now)
        set(e, "reviews", row.reviews + 1)
      }, LOCAL)
      commit(row.doc, r)
      rebuild(row.doc, r)
    })
  },
}

export type Incoming = { room: string; relaySeq: number; author: string; update: Uint8Array }

// store and apply relay entries; call inside a transaction. Returns whether any marks row changed.
export function applyRemote(doc: string, entries: Incoming[]) {
  if (!entries.length) return false
  return guarded([doc], () => {
    let r = replica(doc)
    const insert = db().query("INSERT INTO yupdates(doc, origin, room, relay_seq, data, author, at) VALUES (?, 'remote', ?, ?, ?, ?, ?)")
    for (const x of entries) {
      try {
        Y.applyUpdate(r.ydoc, x.update, REMOTE)
      } catch (e) {
        console.error(`vim-pdf: dropped relay entry ${x.relaySeq} of ${doc}: not a Yjs update (${(e as Error).message})`)
        replicas.delete(doc)
        r = replica(doc)
        continue
      }
      const seq = Number(insert.run(doc, x.room, x.relaySeq, x.update, x.author, Date.now()).lastInsertRowid)
      r.applied = seq
      mine.add(seq)
    }
    return rebuild(doc, r)
  })
}

export const stateOf = (doc: string) => Y.encodeStateAsUpdate(replica(doc).ydoc)
export const mergeUpdates = (updates: Uint8Array[]) => (updates.length === 1 ? updates[0] : Y.mergeUpdates(updates))
