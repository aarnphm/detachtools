import { type FSWatcher, watch } from "node:fs"
import { stat } from "node:fs/promises"
import { dirname, join, normalize } from "node:path"
import * as argon from "./argon"
import { build } from "./build"
import { pageMarkdown } from "./artifacts"
import { deviceStates, devices, fetchFile, mirror, sync } from "./devices"
import { findNote, warmNotes } from "./notes"
import { EXT, PORT, ROOT } from "./paths"
import * as claude from "./claude"
import * as codex from "./codex"
import { type SessionHit, compile, filesWith, isEmpty, recall, remember, searchLines } from "./search"
import type { Item, Reader, SessionMeta, SessionsDelta, Snapshot, Source } from "./types"
import { slim } from "./util"

const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`])
const LIST_LIMIT = 400
const IDLE_CLOSE_MS = 60_000
const TICK_MS = 2000
const SEARCH_LIMIT = 80

const adapters = { claude, argon, codex } satisfies Record<Source, { list(): Promise<SessionMeta[]>; ROOT: string }>
const isSource = (s: string): s is Source => s in adapters

type Send = (event: string, data: unknown) => void

let sessions = new Map<string, SessionMeta>()
const key = (m: { source: string; id: string }) => `${m.source}/${m.id}`
const listeners = new Set<Send>()
let scanning: Promise<void> | undefined
let rescan = false

async function scan() {
  if (scanning) {
    rescan = true
    return scanning
  }
  scanning = (async () => {
    do {
      rescan = false
      const lists = await Promise.all(Object.values(adapters).map((a) => a.list().catch(() => [] as SessionMeta[])))
      const next = new Map(
        lists
          .flat()
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, LIST_LIMIT)
          .map((m) => [key(m), m]),
      )
      const delta: SessionsDelta = { upsert: [], remove: [] }
      for (const [k, m] of next) {
        const old = sessions.get(k)
        if (!old || old.updatedAt !== m.updatedAt || old.title !== m.title || old.parent !== m.parent || old.archived !== m.archived || old.app !== m.app || old.device !== m.device || old.artifacts?.length !== m.artifacts?.length || old.agents?.length !== m.agents?.length) delta.upsert.push(m)
      }
      for (const k of sessions.keys()) if (!next.has(k)) delta.remove.push(k)
      sessions = next
      if (delta.upsert.length || delta.remove.length) for (const send of listeners) send("sessions", delta)
    } while (rescan)
  })().finally(() => {
    scanning = undefined
  })
  return scanning
}

let scanTimer: ReturnType<typeof setTimeout> | undefined
function scheduleScan() {
  if (scanTimer) return
  scanTimer = setTimeout(() => {
    scanTimer = undefined
    void scan()
  }, 400)
}

for (const adapter of Object.values(adapters)) {
  try {
    watch(adapter.ROOT, { recursive: true }, (_event, name) => {
      if (name && /\.(jsonl|db|db-wal)$/.test(name)) scheduleScan()
    })
  } catch {}
}
setInterval(scheduleScan, 15_000)

const SYNC_MS = 60_000
async function pull() {
  if (!(await sync())) return
  for (const send of listeners) send("devices", deviceStates())
  await scan()
}
setInterval(() => {
  if (listeners.size || lives.size) void pull()
}, SYNC_MS)

const served = new Map<string, string>()

async function entryOf(session: SessionMeta, artifact: { id: string; file: string; version: number }): Promise<string | undefined> {
  if (!artifact.file.startsWith("/")) return undefined
  if (!session.device) return (await stat(artifact.file).catch(() => undefined))?.isFile() ? artifact.file : undefined
  const name = artifact.file.slice(artifact.file.lastIndexOf("/") + 1)
  if (!/^[\w.-]+$/.test(name) || !/^[\w-]+$/.test(artifact.id)) return undefined
  const copy = join(mirror(session.device), "files", `${artifact.id}-v${artifact.version}`, name)
  if ((await stat(copy).catch(() => undefined))?.isFile()) return copy
  return (await fetchFile(session.device, artifact.file, copy)) ? copy : undefined
}

async function sniff(path: string): Promise<Source | undefined> {
  if (path.endsWith(".db")) return "argon"
  if (!path.endsWith(".jsonl")) return undefined
  const head = await Bun.file(path).slice(0, 4096).text().catch(() => "")
  if (!head) return undefined
  return head.includes('"session_meta"') || head.includes('"payload"') ? "codex" : "claude"
}

async function locate(source: Source, id: string): Promise<string | undefined> {
  if (id.startsWith("/")) return (await sniff(id)) === source && (await stat(id).catch(() => undefined)) ? id : undefined
  if (!sessions.size) await scan()
  return sessions.get(`${source}/${source === "claude" ? claude.follow(id) : id}`)?.path
}

async function resolve(q: string): Promise<{ source: Source; id: string } | undefined> {
  const text = q.trim().replace(/^~(?=\/)/, process.env.HOME ?? "~")
  if (text.startsWith("/")) {
    const source = await sniff(text)
    if (!source || !(await stat(text).catch(() => undefined))) return undefined
    const known = [...sessions.values()].find((m) => m.path === text)
    return known ? { source: known.source, id: known.id } : { source, id: text }
  }
  await scan()
  const needle = text.toLowerCase()
  if (needle.length < 4) return undefined
  const hits = [...sessions.values()].filter((m) => m.id.toLowerCase().startsWith(needle))
  return hits.length ? { source: hits[0].source, id: hits[0].id } : undefined
}

class Live {
  subs = new Set<Send>()
  watchers: FSWatcher[] = []
  timer: ReturnType<typeof setInterval>
  closing: ReturnType<typeof setTimeout> | undefined
  busy: Promise<void> | undefined
  again = false

  constructor(readonly name: string, readonly reader: Reader) {
    for (const path of reader.watch) {
      try {
        this.watchers.push(watch(path, () => void this.tick()))
      } catch {}
    }
    this.timer = setInterval(() => void this.tick(), TICK_MS)
  }

  snapshot(): Snapshot {
    return { meta: this.reader.meta, items: [...this.reader.items.values()].map(slim) }
  }

  tick(): Promise<void> {
    if (this.busy) {
      this.again = true
      return this.busy
    }
    this.busy = (async () => {
      do {
        this.again = false
        const change = await this.reader.poll().catch(() => undefined)
        if (!change) continue
        if (change.reset) this.emit("snapshot", this.snapshot())
        else {
          if (change.items.length) this.emit("upsert", { items: change.items.map(slim) })
          if (change.meta) this.emit("meta", this.reader.meta)
        }
      } while (this.again)
    })().finally(() => {
      this.busy = undefined
    })
    return this.busy
  }

  emit(event: string, data: unknown) {
    for (const send of this.subs) send(event, data)
  }

  release(send: Send) {
    this.subs.delete(send)
    if (this.subs.size) return
    this.closing = setTimeout(() => {
      if (this.subs.size) return
      clearInterval(this.timer)
      for (const w of this.watchers) w.close()
      lives.delete(this.name)
    }, IDLE_CLOSE_MS)
  }
}

const lives = new Map<string, Live>()

async function live(source: Source, id: string, agent: string | null): Promise<Live | undefined> {
  const name = `${source}/${id}${agent ? `#${agent}` : ""}`
  const hit = lives.get(name)
  if (hit) {
    clearTimeout(hit.closing)
    await hit.tick()
    return hit
  }
  const path = await locate(source, id)
  if (!path) return undefined
  let reader: Reader
  if (source === "claude") {
    const file = agent ? await claude.agentPath(path, agent) : path
    if (!file || !(await stat(file).catch(() => undefined))) return undefined
    reader = claude.open(file, claude.follow(id), path)
  } else if (agent) return undefined
  else reader = adapters[source].open(path, id)
  const created = new Live(name, reader)
  lives.set(name, created)
  await created.tick()
  warmNotes(reader.meta.cwd)
  created.release(() => {})
  return created
}

async function itemsOf(meta: SessionMeta): Promise<Item[]> {
  const open = lives.get(key(meta))
  if (open) {
    await open.tick()
    return [...open.reader.items.values()]
  }
  const stamp = String(meta.updatedAt)
  const kept = recall(meta.path, stamp)
  if (kept) return kept
  const reader = adapters[meta.source].open(meta.path, meta.id)
  await reader.poll().catch(() => undefined)
  const items = [...reader.items.values()]
  remember(meta.path, stamp, items)
  return items
}

type SearchEvent =
  | { t: "start"; candidates: number; total: number }
  | { t: "hit"; hit: SessionHit; scanned: number }
  | { t: "progress"; scanned: number }
  | { t: "done"; scanned: number; ms: number; error?: string }

async function* searchSessions(params: URLSearchParams, signal: AbortSignal): AsyncGenerator<SearchEvent> {
  const started = performance.now()
  const done = (scanned: number, error?: string): SearchEvent => ({ t: "done", scanned, ms: Math.round(performance.now() - started), error })
  const query = compile(params)
  if ("error" in query) return yield done(0, query.error)
  if (isEmpty(query)) return yield done(0)
  const detail = Math.min(8, Number(params.get("detail") ?? 0) || 0)
  await scan()
  const all = [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  const files = query.literal ? await filesWith(query.terms, [{ dir: claude.ROOT, depth: 2 }, { dir: join(codex.ROOT, "sessions") }, ...(await devices()).flatMap((d) => [{ dir: join(mirror(d.name), ".claude", "projects"), depth: 2 }, { dir: join(mirror(d.name), ".codex", "sessions") }])]) : undefined
  const candidates = (files ? all.filter((m) => m.source === "argon" || files.has(m.path)) : all).slice(0, SEARCH_LIMIT)
  yield { t: "start", candidates: candidates.length, total: all.length }
  let scanned = 0
  for (const meta of candidates) {
    if (signal.aborted) break
    const result = searchLines(await itemsOf(meta), query, 2, Math.max(1, detail))
    scanned++
    if (result.total) {
      const lines = result.groups.flatMap((g) => g.lines.map((line) => ({ ...line, id: g.id, k: g.k }))).slice(0, Math.max(1, detail))
      yield { t: "hit", scanned, hit: { source: meta.source, id: meta.id, hits: result.items, total: result.total, snippet: lines[0]?.text ?? "", lines: detail ? lines : undefined } }
    } else yield { t: "progress", scanned }
    await new Promise((resume) => setImmediate(resume))
  }
  yield done(scanned)
}

async function searchAll(params: URLSearchParams, signal: AbortSignal) {
  const found: SessionHit[] = []
  let scanned = 0
  let error: string | undefined
  for await (const event of searchSessions(params, signal)) {
    if (event.t === "hit") found.push(event.hit)
    else if (event.t === "done") {
      scanned = event.scanned
      error = event.error
    }
  }
  return { sessions: found, scanned, total: sessions.size, error }
}

function searchStream(params: URLSearchParams, signal: AbortSignal, headers: Record<string, string>): Response {
  const events = searchSessions(params, signal)
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await events.next().catch(() => ({ done: true as const, value: undefined }))
      if (next.done) return controller.close()
      controller.enqueue(encoder.encode(`${JSON.stringify(next.value)}\n`))
    },
    cancel() {
      void events.return(undefined)
    },
  })
  return new Response(body, { headers: { ...headers, "content-type": "application/x-ndjson", "cache-control": "no-store" } })
}

function scoped(items: Item[], from: string | null, to: string | null): Item[] {
  if (!from) return items
  const start = items.findIndex((item) => item.id === from)
  const end = items.findIndex((item) => item.id === (to ?? from))
  return start < 0 || end < start ? [] : items.slice(start, end + 1)
}

const encoder = new TextEncoder()

function sse(req: Request, headers: HeadersInit, start: (send: Send) => (() => void) | void): Response {
  let stop: (() => void) | void
  let beat: ReturnType<typeof setInterval>
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (chunk: string) => {
        try {
          controller.enqueue(encoder.encode(chunk))
        } catch {}
      }
      stop = start((event, data) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
      beat = setInterval(() => write(": beat\n\n"), 15_000)
      req.signal.addEventListener("abort", () => {
        clearInterval(beat)
        stop?.()
      })
    },
    cancel() {
      clearInterval(beat)
      stop?.()
    },
  })
  return new Response(stream, { headers: { ...headers, "content-type": "text/event-stream", "cache-control": "no-store" } })
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json",
}

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url)
  const origin = req.headers.get("origin")
  const extension = origin?.startsWith("chrome-extension://") ?? false
  if (!HOSTS.has(req.headers.get("host") ?? "")) return new Response("forbidden host", { status: 403 })
  if (origin && !extension && !HOSTS.has(origin.replace(/^http:\/\//, ""))) return new Response("forbidden origin", { status: 403 })
  const cors: Record<string, string> = extension ? { "access-control-allow-origin": origin!, vary: "origin" } : {}
  const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { ...cors, "cache-control": "no-store" } })

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...cors, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type" } })
  }

  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent)
  if (parts[0] === "api") {
    if (parts[1] === "notify" && req.method === "POST") {
      await scan()
      await Promise.all([...lives.values()].map((l) => l.tick()))
      return json({ ok: true })
    }
    if (req.method !== "GET") return json({ error: "method not allowed" }, 405)
    if (parts[1] === "health") return json({ ok: true, pid: process.pid })
    if (parts[1] === "artifact-file") {
      const entry = served.get(parts[2] ?? "")
      if (!entry) return new Response("not found", { status: 404 })
      const root = dirname(entry)
      const wanted = normalize(join(root, ...parts.slice(3)))
      if (wanted !== root && !wanted.startsWith(`${root}/`)) return new Response("forbidden", { status: 403 })
      const file = Bun.file(wanted)
      if (!(await file.exists())) return new Response("not found", { status: 404 })
      return new Response(file, { headers: { "content-security-policy": "sandbox allow-scripts allow-popups", "cache-control": "no-store", "x-content-type-options": "nosniff" } })
    }
    if (parts[1] === "artifact") {
      const source = url.searchParams.get("source") ?? ""
      const id = url.searchParams.get("id") ?? ""
      if (!isSource(source)) return json({ error: "not found" }, 404)
      await scan()
      const listed = sessions.get(`${source}/${id}`)
      const opened = listed?.artifacts ? undefined : await live(source, id, null)
      const session = listed ?? opened?.reader.meta
      const artifact = (listed?.artifacts ?? opened?.reader.meta.artifacts)?.find((a) => a.id === url.searchParams.get("artifact"))
      if (!session || !artifact) return json({ error: "not found" }, 404)
      if (artifact.kind === "page") {
        const page = await pageMarkdown(session.path, artifact.id)
        return json(page ? { kind: "markdown", ...page } : { kind: "none", reason: "this session did not create the page, so its text is not in the transcript" })
      }
      const entry = await entryOf(session, artifact)
      if (!entry) return json({ kind: "none", reason: artifact.file ? `the published file is not on disk: ${artifact.file}` : "the transcript does not name the published file" })
      const token = Bun.hash(`${source}/${id}/${artifact.id}`).toString(36)
      served.set(token, entry)
      return json({ kind: "html", src: `/api/artifact-file/${token}/${encodeURIComponent(entry.slice(entry.lastIndexOf("/") + 1))}` })
    }
    if (parts[1] === "sessions" && parts[2] === "stream") {
      await scan()
      return sse(req, cors, (send) => {
        send("sessions", { upsert: [...sessions.values()], remove: [], full: true })
        send("devices", deviceStates())
        listeners.add(send)
        return () => listeners.delete(send)
      })
    }
    if (parts[1] === "sessions") {
      await scan()
      return json({ sessions: [...sessions.values()] })
    }
    if (parts[1] === "search" && parts.length === 2) {
      return url.searchParams.get("stream") === "1" ? searchStream(url.searchParams, req.signal, cors) : json(await searchAll(url.searchParams, req.signal))
    }
    if (parts[1] === "note") {
      const found = await findNote(url.searchParams.get("target") ?? "", url.searchParams.get("cwd") || undefined, url.searchParams.get("from") || undefined)
      return json({ note: found.note ?? null, tried: found.tried })
    }
    if (parts[1] === "resolve") {
      const hit = await resolve(url.searchParams.get("q") ?? "")
      return json({ hit: hit ?? null })
    }
    const [, verb, source, id, itemId] = parts
    if (!source || !id || !isSource(source)) return json({ error: "bad request" }, 400)
    const session = await live(source, id, url.searchParams.get("agent"))
    if (!session) return json({ error: "not found" }, 404)
    if (verb === "stream") {
      return sse(req, cors, (send) => {
        clearTimeout(session.closing)
        send("snapshot", session.snapshot())
        session.subs.add(send)
        return () => session.release(send)
      })
    }
    if (verb === "items") return json(session.snapshot())
    if (verb === "search") {
      const query = compile(url.searchParams)
      if ("error" in query) return json({ error: query.error })
      return json(searchLines(scoped([...session.reader.items.values()], url.searchParams.get("from"), url.searchParams.get("to")), query))
    }
    if (verb === "item") {
      const item = session.reader.items.get(itemId ?? "")
      return item ? json(item) : json({ error: "not found" }, 404)
    }
    return json({ error: "not found" }, 404)
  }

  const name = url.pathname === "/" ? "/view.html" : url.pathname
  const ext = name.slice(name.lastIndexOf("."))
  if (name.includes("..") || !TYPES[ext]) return new Response("not found", { status: 404 })
  const file = Bun.file(join(EXT, name))
  if (!(await file.exists())) return new Response("not found", { status: 404 })
  return new Response(file, { headers: { "content-type": TYPES[ext], "cache-control": "no-store" } })
}

await build().catch(async (error) => {
  console.error("page build failed; serving the last build", error)
  if (!(await Bun.file(join(EXT, "view.js")).exists())) throw error
})
if (process.argv.includes("--build")) process.exit(0)
if (process.argv.includes("--watch")) {
  watch(join(ROOT, "ui"), { recursive: true }, () => void build().catch((e) => console.error(e)))
}

Bun.serve({ hostname: "127.0.0.1", port: PORT, idleTimeout: 255, fetch: (req) => handle(req).catch((e) => new Response(String(e), { status: 500 })) })
console.log(`transcripts: http://127.0.0.1:${PORT}`)
void scan()
void pull()
