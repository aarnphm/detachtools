import { type Row, StoreError, bad, db, docId, replicate, srcUrl, str } from "./store"
import {
  DEFAULT_RELAY,
  type RoomKeys,
  SYNC_PATH,
  type Signer,
  type SyncFile,
  b64,
  ownRoomSecret,
  random,
  readSyncFile,
  relayOf,
  relaySig,
  roomForRead,
  roomFromSecret,
  seal,
  sha256,
  signer,
  unb64,
  unseal,
  writeSyncFile,
} from "./crypto"
import * as Y from "./ydoc"

const LEASE_MS = 10_000
const TICK_MS = 1_000
const POLL_MS = 250
const PUSH_DELAY_MS = 300
const COMPACT_AFTER = 256
const PAGE = 500
const MAX_BODY = 512 * 1024
const BATCH = 256 * 1024
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000]

type State = "live" | "offline" | "read-only"
type Peer = {
  doc: string
  keys?: RoomKeys
  holder: boolean
  ws?: WebSocket
  state: State
  emitted?: State
  chain: Promise<void>
  pushTimer?: ReturnType<typeof setTimeout>
  retryAt: number
  failures: number
}

class RelayError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex")

export async function startSync(file: SyncFile, emit: (event: object) => void) {
  const relay = relayOf(file)
  const space = unb64(file.space)
  const device: Signer = await signer(unb64(file.device))
  const deviceId = b64(device.pub)
  const owner = `${process.pid}.${b64(random(6))}`
  const peers = new Map<string, Peer>()
  const d = db()
  let lastSeen = (d.query("SELECT coalesce(max(seq), 0) AS s FROM yupdates").get() as Row).s as number
  let dataVersion = (d.query("PRAGMA data_version").get() as Row).data_version as number
  let closing = false

  const syncDoc = (doc: string) => d.query("SELECT * FROM sync_docs WHERE doc = ?").get(doc) as Row | null
  const pendingRows = (doc: string, after: number) =>
    d.query("SELECT seq, data FROM yupdates WHERE doc = ? AND origin = 'local' AND seq > ? ORDER BY seq").all(doc, after) as Row[]

  async function keysFor(doc: string): Promise<RoomKeys> {
    const joined = d.query("SELECT * FROM rooms WHERE doc = ?").get(doc) as Row | null
    if (joined?.mode === "write") return roomFromSecret(new Uint8Array(joined.secret), "write")
    if (joined?.mode === "read") return roomForRead(joined.room, new Uint8Array(joined.content_key))
    return roomFromSecret(await ownRoomSecret(space, doc), "own")
  }

  async function http(method: string, path: string, body?: object) {
    const res = await fetch(`${relay}/pdf-sync/${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    })
    const json = (await res.json().catch(() => ({}))) as Row
    if (!res.ok) throw new RelayError(res.status, `${method} ${path}: ${res.status} ${json.error ?? ""}`)
    return json
  }

  function setState(p: Peer, state: State) {
    p.state = state
    if (p.holder) d.query("UPDATE leases SET state = ? WHERE doc = ? AND owner = ?").run(state, p.doc, owner)
    if (p.emitted !== state) {
      p.emitted = state
      emit({ event: "sync.state", doc: p.doc, state })
    }
  }

  function run(p: Peer, fn: () => Promise<void>) {
    p.chain = p.chain.then(fn).catch((e) => {
      if (closing) return
      console.error(`vim-pdf: sync ${p.doc.slice(0, 12)}: ${(e as Error).message}`)
      disconnect(p)
      p.failures++
      p.retryAt = Date.now() + RETRY_MS[Math.min(p.failures - 1, RETRY_MS.length - 1)]
      if (p.holder) setState(p, "offline")
    })
    return p.chain
  }

  function disconnect(p: Peer) {
    const ws = p.ws
    p.ws = undefined
    if (ws) {
      ws.onclose = null
      ws.close()
    }
  }

  // the room in sync_docs is the truth: share.join in another process can move it
  async function prepare(p: Peer) {
    const keys = await keysFor(p.doc)
    p.keys = keys
    d.transaction(() => {
      const sd = syncDoc(p.doc)
      if (!sd) d.query("INSERT INTO sync_docs(doc, room) VALUES (?, ?)").run(p.doc, keys.room)
      else if (sd.room !== keys.room) resetRoom(p.doc, keys)
    }).immediate()
    return keys
  }

  function resetRoom(doc: string, keys: RoomKeys) {
    const max = (d.query("SELECT coalesce(max(seq), 0) AS s FROM yupdates WHERE doc = ?").get(doc) as Row).s as number
    let pushed = max
    if (keys.mode !== "read") {
      const r = Y.ensure(doc)
      if (r.ydoc.getMap("marks").size) {
        // one local row with the whole state stands in for every earlier row in the new room
        const seq = Number(
          d.query("INSERT INTO yupdates(doc, origin, data, author, at) VALUES (?, 'local', ?, ?, ?)").run(doc, Y.stateOf(doc), deviceId, Date.now())
            .lastInsertRowid,
        )
        Y.mine.add(seq)
        pushed = seq - 1
      }
    }
    d.query(
      `INSERT INTO sync_docs(doc, room, pushed) VALUES (?, ?, ?) ON CONFLICT(doc) DO UPDATE SET room = excluded.room,
         pulled = 0, pushed = excluded.pushed, head = 0, compacted = 0, inflight_hash = '', inflight_upto = 0`,
    ).run(doc, keys.room, pushed)
  }

  async function ingest(p: Peer, keys: RoomKeys, entries: { seq: number; body: string }[], head: number) {
    const opened = await Promise.all(
      entries.map(async (e) => {
        let bytes: Uint8Array | null = null
        try {
          bytes = unb64(e.body)
        } catch {}
        return { seq: e.seq, open: bytes ? await unseal(keys, bytes) : null }
      }),
    )
    const changed = d
      .transaction(() => {
        const sd = syncDoc(p.doc)
        if (!sd || sd.room !== keys.room) return false
        let pulled = sd.pulled as number
        const fresh: Y.Incoming[] = []
        const known = d.query("SELECT 1 FROM yupdates WHERE doc = ? AND room = ? AND relay_seq = ? LIMIT 1")
        for (const e of opened.sort((a, b) => a.seq - b.seq)) {
          if (e.seq <= pulled) continue
          pulled = e.seq
          if (!e.open) {
            console.error(`vim-pdf: dropped relay entry ${e.seq} of ${p.doc.slice(0, 12)}: failed decryption or device signature`)
            continue
          }
          if (known.get(p.doc, keys.room, e.seq)) continue
          // a push whose answer was lost: the entry is ours, so the rows it carried are pushed
          if (sd.inflight_hash && e.open.author === deviceId && hex(sha256(e.open.update)) === sd.inflight_hash) {
            markPushed(p.doc, keys.room, sd.pushed, sd.inflight_upto, e.seq)
            sd.inflight_hash = ""
            continue
          }
          fresh.push({ room: keys.room, relaySeq: e.seq, author: e.open.author, update: e.open.update })
        }
        const changed = Y.applyRemote(p.doc, fresh)
        d.query("UPDATE sync_docs SET pulled = max(pulled, ?), head = max(head, ?, ?) WHERE doc = ?").run(pulled, head, pulled, p.doc)
        return changed
      })
      .immediate()
    if (changed) emit({ event: "marks.changed", doc: p.doc })
  }

  function markPushed(doc: string, room: string, from: number, upto: number, relaySeq: number) {
    d.query("UPDATE yupdates SET room = ?, relay_seq = ? WHERE doc = ? AND origin = 'local' AND seq > ? AND seq <= ?").run(room, relaySeq, doc, from, upto)
    d.query("UPDATE sync_docs SET pushed = max(pushed, ?), inflight_hash = '', inflight_upto = 0, head = max(head, ?) WHERE doc = ?").run(upto, relaySeq, doc)
  }

  async function pull(p: Peer, keys: RoomKeys) {
    for (;;) {
      const sd = syncDoc(p.doc)!
      const res = await http("GET", `${keys.room}/log?after=${sd.pulled}&limit=${PAGE}`)
      const entries = Array.isArray(res.entries) ? res.entries : []
      await ingest(p, keys, entries, Number(res.head) || 0)
      if (!entries.length || entries[entries.length - 1].seq >= res.head) break
    }
  }

  async function push(p: Peer, keys: RoomKeys) {
    if (keys.mode === "read" || !keys.write) return
    for (;;) {
      const sd = syncDoc(p.doc)
      if (!sd || sd.room !== keys.room) return
      const rows = pendingRows(p.doc, sd.pushed)
      if (!rows.length) return
      const batch: Row[] = []
      let size = 0
      for (const row of rows) {
        if (batch.length && size + row.data.length > BATCH) break
        batch.push(row)
        size += row.data.length
      }
      const update = Y.mergeUpdates(batch.map((r) => r.data))
      const upto = batch[batch.length - 1].seq as number
      const body = await seal(keys, device, update)
      if (body.length > MAX_BODY) throw new Error(`update of ${body.length} bytes is over the relay's 512 KiB cap`)
      d.query("UPDATE sync_docs SET inflight_hash = ?, inflight_upto = ? WHERE doc = ?").run(hex(sha256(update)), upto, p.doc)
      const sig = await relaySig(keys, `vim-pdf/append\n${keys.room}\n`, body)
      let res: Row
      try {
        res = await http("POST", `${keys.room}/log`, { body: b64(body), pub: b64(keys.write.pub), sig })
      } catch (e) {
        if (e instanceof RelayError) d.query("UPDATE sync_docs SET inflight_hash = '', inflight_upto = 0 WHERE doc = ?").run(p.doc)
        if (e instanceof RelayError && e.status === 413) await compact(p, keys, true)
        throw e
      }
      d.transaction(() => markPushed(p.doc, keys.room, sd.pushed, upto, res.seq)).immediate()
    }
  }

  async function compact(p: Peer, keys: RoomKeys, force = false) {
    if (keys.mode === "read" || !keys.write) return
    const sd = syncDoc(p.doc)
    if (!sd || sd.room !== keys.room || sd.pulled < sd.head || sd.pulled < 1) return
    if (!force && sd.head - sd.compacted <= COMPACT_AFTER) return
    const upto = sd.pulled as number
    // the state must hold nothing the relay lacks, or a later push would carry it twice
    const state = d.transaction(() => (pendingRows(p.doc, sd.pushed).length ? null : Y.stateOf(p.doc))).immediate()
    if (!state) return
    const body = await seal(keys, device, state)
    if (body.length > MAX_BODY) return
    const sig = await relaySig(keys, `vim-pdf/compact\n${keys.room}\n${upto}\n`, body)
    try {
      await http("POST", `${keys.room}/compact`, { upto, body: b64(body), pub: b64(keys.write.pub), sig })
    } catch (e) {
      // another writer compacted past `upto` first
      if (e instanceof RelayError && e.status === 400) return console.error(`vim-pdf: compaction of ${p.doc.slice(0, 12)} skipped: ${e.message}`)
      throw e
    }
    d.query("UPDATE sync_docs SET compacted = max(compacted, ?) WHERE doc = ?").run(upto, p.doc)
  }

  async function connect(p: Peer) {
    const keys = await prepare(p)
    await pull(p, keys)
    // an inflight push the log does not hold never landed
    d.query("UPDATE sync_docs SET inflight_hash = '', inflight_upto = 0 WHERE doc = ?").run(p.doc)
    await push(p, keys)
    await compact(p, keys)
    if (!p.holder || closing) return
    await openSocket(p, keys)
    p.failures = 0
    setState(p, keys.mode === "read" ? "read-only" : "live")
  }

  function openSocket(p: Peer, keys: RoomKeys) {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${relay.replace(/^http/, "ws")}/pdf-sync/${keys.room}/ws`)
      const timer = setTimeout(() => reject(new Error("websocket did not open")), 15_000)
      ws.onopen = () => {
        clearTimeout(timer)
        p.ws = ws
        // entries appended between the pull and the open
        run(p, () => pull(p, keys))
        resolve()
      }
      ws.onerror = () => {
        clearTimeout(timer)
        reject(new Error("websocket failed"))
      }
      ws.onclose = () => {
        if (p.ws !== ws) return
        p.ws = undefined
        if (closing || !p.holder) return
        p.retryAt = Date.now() + RETRY_MS[0]
        setState(p, "offline")
      }
      ws.onmessage = (m) => {
        let frame: Row
        try {
          frame = JSON.parse(String(m.data))
        } catch {
          return
        }
        if (frame.type === "append" && Number.isSafeInteger(frame.seq))
          run(p, async () => {
            if (p.keys?.room !== keys.room) return
            const sd = syncDoc(p.doc)
            if (!sd || frame.seq <= sd.pulled) return
            if (frame.seq === sd.pulled + 1 && typeof frame.body === "string") await ingest(p, keys, [{ seq: frame.seq, body: frame.body }], frame.seq)
            else await pull(p, keys)
            await compact(p, keys)
          })
        else if (frame.type === "compact" && Number.isSafeInteger(frame.seq))
          d.query("UPDATE sync_docs SET compacted = max(compacted, ?) WHERE doc = ? AND room = ?").run(frame.seq, p.doc, keys.room)
      }
    })
  }

  function lease(doc: string) {
    const now = Date.now()
    return (
      d
        .query(
          `INSERT INTO leases(doc, owner, until) VALUES (?, ?, ?)
           ON CONFLICT(doc) DO UPDATE SET owner = excluded.owner, until = excluded.until,
             state = CASE WHEN leases.owner = excluded.owner THEN leases.state ELSE 'offline' END
           WHERE leases.owner = excluded.owner OR leases.until < ?`,
        )
        .run(doc, owner, now + LEASE_MS, now).changes > 0
    )
  }

  function schedulePush(p: Peer) {
    if (!p.holder || p.pushTimer) return
    p.pushTimer = setTimeout(() => {
      p.pushTimer = undefined
      if (!p.holder || !p.ws) return
      run(p, async () => {
        const keys = p.keys ?? (await prepare(p))
        if (syncDoc(p.doc)?.room !== keys.room) return disconnect(p)
        await push(p, keys)
        await compact(p, keys)
      })
    }, PUSH_DELAY_MS)
  }

  function tickPeer(p: Peer) {
    const held = lease(p.doc)
    if (held && !p.holder) {
      p.holder = true
      p.retryAt = 0
      p.failures = 0
      setState(p, "offline")
    } else if (!held && p.holder) {
      p.holder = false
      disconnect(p)
    }
    if (p.holder) {
      const sd = syncDoc(p.doc)
      if (p.ws && p.keys && sd && sd.room !== p.keys.room) disconnect(p)
      if (!p.ws && Date.now() >= p.retryAt) {
        p.retryAt = Number.MAX_SAFE_INTEGER
        run(p, () => connect(p))
      }
      return
    }
    const row = d.query("SELECT state, until FROM leases WHERE doc = ?").get(p.doc) as Row | null
    const state: State = row && row.until >= Date.now() ? row.state : "offline"
    if (state !== p.emitted) {
      p.emitted = state
      p.state = state
      emit({ event: "sync.state", doc: p.doc, state })
    }
  }

  function activate(doc: string) {
    let p = peers.get(doc)
    if (!p) {
      p = { doc, holder: false, state: "offline", chain: Promise.resolve(), retryAt: 0, failures: 0 }
      peers.set(doc, p)
      tickPeer(p)
    }
    return p
  }

  function scan() {
    const rows = d.query("SELECT seq, doc FROM yupdates WHERE seq > ? ORDER BY seq").all(lastSeen) as Row[]
    const docs = new Set<string>()
    for (const r of rows) {
      if (!Y.mine.delete(r.seq)) docs.add(r.doc)
      lastSeen = r.seq
    }
    for (const doc of docs) {
      emit({ event: "marks.changed", doc })
      const p = peers.get(doc)
      if (p) schedulePush(p)
    }
  }

  Y.configure({
    author: deviceId,
    local: (doc) =>
      queueMicrotask(() => {
        if (closing) return
        schedulePush(activate(doc))
      }),
    opened: (doc) => activate(doc),
  })
  replicate(Y.replication)

  const poll = setInterval(() => {
    const v = (d.query("PRAGMA data_version").get() as Row).data_version as number
    if (v === dataVersion) return
    dataVersion = v
    scan()
  }, POLL_MS)
  const tick = setInterval(() => {
    for (const p of peers.values()) tickPeer(p)
  }, TICK_MS)

  async function status(a: Row) {
    const base = { enabled: true, relay, device: deviceId }
    if (a.doc == null) return base
    const doc = docId(a.doc)
    const keys = await keysFor(doc)
    const sd = syncDoc(doc)
    const live = sd && sd.room === keys.room
    const pending = (d.query("SELECT count(*) AS n FROM yupdates WHERE doc = ? AND origin = 'local' AND seq > ?").get(doc, live ? sd.pushed : 0) as Row).n
    const p = peers.get(doc)
    let state: State = "offline"
    if (p?.holder) state = p.state
    else {
      const row = d.query("SELECT state, until FROM leases WHERE doc = ?").get(doc) as Row | null
      if (row && row.until >= Date.now()) state = row.state
    }
    return { ...base, room: keys.room, mode: keys.mode, head: live ? sd.head : 0, pending, state }
  }

  function docMeta(doc: string) {
    const row = (d.query("SELECT src, title FROM documents WHERE doc = ?").get(doc) ?? d.query("SELECT src, title FROM rooms WHERE doc = ?").get(doc)) as Row | null
    if (!row) throw new StoreError("not-found", `no document ${doc}`)
    return row
  }

  async function link(a: Row) {
    const doc = docId(a.doc)
    if (a.mode !== "write" && a.mode !== "read") bad("mode must be write or read")
    const keys = await keysFor(doc)
    const meta = docMeta(doc)
    const params = new URLSearchParams({ v: "1", doc, src: meta.src, title: meta.title })
    if (a.mode === "write") {
      if (!keys.secret) bad("this document's room is read-only here; a write link needs a room you can write")
      params.set("r", b64(keys.secret!))
    } else {
      params.set("id", keys.room)
      params.set("k", b64(keys.contentRaw))
    }
    return { url: `${relay}/pdf-share#${params}` }
  }

  async function join(a: Row) {
    let url: URL
    try {
      url = new URL(str(a.url, "url", 16_384))
    } catch {
      return bad("url is not a URL")
    }
    const f = new URLSearchParams(url.hash.replace(/^#/, ""))
    if (f.get("v") !== "1") bad("not a v=1 vim-pdf share link")
    const doc = docId(f.get("doc"))
    const src = srcUrl(f.get("src") ?? "")
    const title = str(f.get("title") ?? "", "title", 1024)
    let keys: RoomKeys
    try {
      if (f.has("r")) {
        const secret = unb64(f.get("r")!)
        if (secret.length !== 32) throw new Error()
        keys = await roomFromSecret(secret, "write")
      } else {
        const id = f.get("id") ?? ""
        const k = unb64(f.get("k") ?? "")
        if (!/^[A-Za-z0-9_-]{22}$/.test(id) || k.length !== 32) throw new Error()
        keys = await roomForRead(id, k)
      }
    } catch {
      return bad("the link has no valid room secret (r) or room id and key (id, k)")
    }
    const own = await roomFromSecret(await ownRoomSecret(space, doc), "own")
    const mode = keys.room === own.room && keys.mode === "write" ? "own" : keys.mode
    const now = Date.now()
    d.transaction(() => {
      d.query(
        `INSERT INTO documents(doc, src, title, pages, bytes, first_seen, last_opened) VALUES (?, ?, ?, 0, 0, ?, ?)
         ON CONFLICT(doc) DO NOTHING`,
      ).run(doc, src, title, now, now)
      if (mode === "own") d.query("DELETE FROM rooms WHERE doc = ?").run(doc)
      else
        d.query(
          `INSERT INTO rooms(doc, room, mode, secret, content_key, src, title, joined_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(doc) DO UPDATE SET room = excluded.room, mode = excluded.mode, secret = excluded.secret,
             content_key = excluded.content_key, src = excluded.src, title = excluded.title, joined_at = excluded.joined_at`,
        ).run(doc, keys.room, keys.mode, keys.secret ?? null, keys.contentRaw, src, title, now)
      const sd = syncDoc(doc)
      if (!sd || sd.room !== keys.room) resetRoom(doc, mode === "own" ? own : keys)
    }).immediate()
    const p = activate(doc)
    p.keys = undefined
    disconnect(p)
    if (p.holder) p.retryAt = 0
    return { doc, src, title, mode }
  }

  async function shutdown() {
    closing = true
    clearInterval(poll)
    clearInterval(tick)
    for (const p of peers.values()) {
      clearTimeout(p.pushTimer)
      disconnect(p)
    }
    d.query("DELETE FROM leases WHERE owner = ?").run(owner)
  }

  return {
    commands: { "sync.status": status, "share.link": link, "share.join": join } as Record<string, (a: Row) => Promise<object>>,
    shutdown,
  }
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2)
  const flag = (name: string) => {
    const at = rest.indexOf(name)
    return at >= 0 ? rest[at + 1] : undefined
  }
  const fail = (message: string): never => {
    console.error(message)
    process.exit(1)
  }
  const current = readSyncFile()
  if (cmd === "init") {
    if (current && !rest.includes("--force")) fail(`${SYNC_PATH} exists; pass --force to replace its space and device`)
    writeSyncFile({ relay: flag("--relay") ?? current?.relay ?? DEFAULT_RELAY, space: b64(random(32)), device: b64(random(32)) })
    console.log(`wrote ${SYNC_PATH}`)
  } else if (cmd === "export") {
    if (!current) fail(`no ${SYNC_PATH}; run bun host/sync.ts init`)
    console.log(`vim-pdf-space:${current!.space}`)
  } else if (cmd === "import") {
    const code = rest.find((x) => x.startsWith("vim-pdf-space:")) ?? fail("usage: bun host/sync.ts import vim-pdf-space:<code> [--relay URL]")
    const space = code.slice("vim-pdf-space:".length)
    let bytes: Uint8Array
    try {
      bytes = unb64(space)
    } catch {
      bytes = new Uint8Array(0)
    }
    if (bytes.length !== 32) fail("the code does not hold a 32-byte space secret")
    writeSyncFile({ relay: flag("--relay") ?? current?.relay ?? DEFAULT_RELAY, space, device: b64(random(32)) })
    console.log(`wrote ${SYNC_PATH}`)
  } else if (cmd === "status") {
    if (!current) console.log(`sync off: no ${SYNC_PATH}`)
    else console.log(JSON.stringify({ path: SYNC_PATH, relay: relayOf(current), device: b64((await signer(unb64(current.device))).pub) }, null, 2))
  } else {
    fail("usage: bun host/sync.ts init [--relay URL] [--force] | export | import <code> [--relay URL] | status")
  }
}
