// End-to-end check of vim-pdf sync: real host.ts processes over stdio against the real dev relay.
//   bun host/sync-e2e.ts [out-dir]   (default ~/workspace/output/vim-pdf-sync)
// It starts the relay from GARDEN (default ~/workspace/garden) on RELAY_PORT (8791) with its own persist dir,
// and never touches ~/.local/state/vim-pdf.
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import * as Y from "yjs"
import { b64, ownRoomSecret, random, readSyncFile, relaySig, roomFromSecret, seal, signer, unb64, unseal } from "./crypto"

const HERE = import.meta.dir
const OUT = process.argv[2] ?? join(homedir(), "workspace", "output", "vim-pdf-sync")
const GARDEN = process.env.GARDEN ?? join(homedir(), "workspace", "garden")
const PORT = Number(process.env.RELAY_PORT ?? 8791)
const RELAY = `http://127.0.0.1:${PORT}`
const ROOT = mkdtempSync(join(tmpdir(), "vim-pdf-sync-e2e-"))
mkdirSync(OUT, { recursive: true })

const results: { name: string; ok: boolean; ms: number; detail: string }[] = []
const log: string[] = []
const say = (line: string) => {
  log.push(line)
  console.log(line)
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const hexDoc = () => Buffer.from(random(32)).toString("hex")
const markId = () => [...random(10)].map((x) => "abcdefghijklmnopqrstuvwxyz234567"[x % 32]).join("")

class Fail extends Error {}
function check(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Fail(message)
}
async function until<T>(what: string, fn: () => Promise<T | undefined | false | null>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Fail(`timed out after ${ms} ms waiting for ${what}`)
    await sleep(100)
  }
}

type Reply = Record<string, any>
class Host {
  proc: ReturnType<typeof Bun.spawn>
  events: Reply[] = []
  stderr = ""
  private waiting = new Map<number, (r: Reply) => void>()
  private next = 1
  constructor(public name: string, env: Record<string, string>, script = join(HERE, "host.ts")) {
    this.proc = Bun.spawn(["bun", script], { env: { ...process.env, ...env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
    this.read()
    this.readErr()
  }
  private async read() {
    let buf = new Uint8Array(0)
    for await (const chunk of this.proc.stdout as ReadableStream<Uint8Array>) {
      const joined = new Uint8Array(buf.length + chunk.length)
      joined.set(buf)
      joined.set(chunk, buf.length)
      buf = joined
      while (buf.length >= 4) {
        const n = new DataView(buf.buffer, buf.byteOffset).getUint32(0, true)
        if (buf.length < 4 + n) break
        const msg = JSON.parse(new TextDecoder().decode(buf.subarray(4, 4 + n)))
        buf = buf.subarray(4 + n)
        if (msg.id == null) this.events.push({ ...msg, at: Date.now() })
        else this.waiting.get(msg.id)?.(msg)
      }
    }
  }
  private async readErr() {
    for await (const chunk of this.proc.stderr as ReadableStream<Uint8Array>) this.stderr += new TextDecoder().decode(chunk)
  }
  call(cmd: string, args: Reply = {}): Promise<Reply> {
    const id = this.next++
    const body = new TextEncoder().encode(JSON.stringify({ id, cmd, ...args }))
    const frame = new Uint8Array(4 + body.length)
    new DataView(frame.buffer).setUint32(0, body.length, true)
    frame.set(body, 4)
    ;(this.proc.stdin as any).write(frame)
    ;(this.proc.stdin as any).flush()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Fail(`${this.name} ${cmd}: no reply in 20 s`)), 20_000)
      this.waiting.set(id, (r) => {
        clearTimeout(timer)
        resolve(r)
      })
    })
  }
  async ok(cmd: string, args: Reply = {}) {
    const r = await this.call(cmd, args)
    check(r.ok, `${this.name} ${cmd} failed: ${JSON.stringify(r)}`)
    return r
  }
  async close() {
    ;(this.proc.stdin as any).end()
    await Promise.race([this.proc.exited, sleep(5_000)])
    this.proc.kill()
  }
  kill() {
    this.proc.kill("SIGKILL")
  }
  eventsFor(doc: string, event: string, since = 0) {
    return this.events.filter((e) => e.doc === doc && e.event === event && e.at >= since)
  }
}

const machine = (name: string) => {
  const dir = join(ROOT, name)
  mkdirSync(dir, { recursive: true })
  return { dir, env: { VIM_PDF_DB: join(dir, "marks.sqlite"), VIM_PDF_SYNC: join(dir, "sync.json"), VIM_PDF_STATE: dir, VIM_PDF_RELAY: RELAY } }
}
const syncCli = async (env: Record<string, string>, ...args: string[]) => {
  const p = Bun.spawn(["bun", join(HERE, "sync.ts"), ...args], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" })
  const out = await new Response(p.stdout).text()
  check((await p.exited) === 0, `sync.ts ${args[0]} failed: ${await new Response(p.stderr).text()}`)
  return out.trim()
}

let relayProc: ReturnType<typeof Bun.spawn> | undefined
const persist = join(ROOT, "relay-state")
async function relayUp() {
  try {
    const r = await fetch(`${RELAY}/pdf-sync/${"A".repeat(22)}/log`, { signal: AbortSignal.timeout(1_000) })
    return r.status === 200
  } catch {
    return false
  }
}
async function startRelay() {
  check(!(await relayUp()), `something already serves port ${PORT}`)
  relayProc = Bun.spawn(
    ["pnpm", "exec", "wrangler", "dev", "-c", "worker/pdf-sync.dev.toml", "--port", String(PORT), "--local", "--persist-to", persist, "--ip", "127.0.0.1"],
    { cwd: GARDEN, stdout: Bun.file(join(ROOT, "relay.log")), stderr: Bun.file(join(ROOT, "relay.err")), env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
  )
  await until("the relay", relayUp, 60_000)
}
function descendants(pid: number): number[] {
  const out = Bun.spawnSync(["pgrep", "-P", String(pid)]).stdout.toString().trim()
  const kids = out ? out.split("\n").map(Number) : []
  return kids.flatMap((k) => [k, ...descendants(k)])
}
async function stopRelay() {
  if (!relayProc) return
  const pids = [relayProc.pid, ...descendants(relayProc.pid)]
  for (const pid of pids.reverse()) {
    try {
      process.kill(pid, "SIGTERM")
    } catch {}
  }
  await Promise.race([relayProc.exited, sleep(5_000)])
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {}
  }
  relayProc = undefined
  await until("the relay to stop", async () => !(await relayUp()), 15_000)
}

const relayLog = async (room: string, after = 0) => {
  const r = await fetch(`${RELAY}/pdf-sync/${room}/log?after=${after}&limit=500`)
  return (await r.json()) as { entries: { seq: number; body: string }[]; head: number }
}
async function relayAll(room: string) {
  const all: { seq: number; body: string }[] = []
  let after = 0
  for (;;) {
    const page = await relayLog(room, after)
    all.push(...page.entries)
    if (!page.entries.length || page.entries[page.entries.length - 1].seq >= page.head) return { entries: all, head: page.head }
    after = page.entries[page.entries.length - 1].seq
  }
}
const ownKeys = async (env: Record<string, string>, doc: string) => roomFromSecret(await ownRoomSecret(unb64(readSyncFile(env.VIM_PDF_SYNC)!.space), doc), "own")

const pageMark = (id: string, doc: string, body: string, page = 1) => ({ id, doc, src: `https://example.test/${doc.slice(0, 8)}.pdf`, kind: "mark", target: { type: "page", page }, body })
const textMark = (id: string, doc: string, exact: string, body = "") => ({
  id,
  doc,
  src: `https://example.test/${doc.slice(0, 8)}.pdf`,
  kind: "question",
  target: { type: "text", page: 2, quads: [[10, 20, 30, 20, 10, 10, 30, 10]], quote: { exact, prefix: "", suffix: "" } },
  body,
})
const openArgs = (doc: string) => ({ doc, src: `https://example.test/${doc.slice(0, 8)}.pdf`, title: `Doc ${doc.slice(0, 6)}`, pages: 9, bytes: 1234 })
const marksOf = async (h: Host, doc: string) => ((await h.ok("marks.query", { doc })).marks as Reply[]).reduce((m, x) => m.set(x.id, x), new Map<string, Reply>())
const markOn = (h: Host, doc: string, id: string, pred: (m: Reply) => boolean = () => true, ms = 30_000) =>
  until(
    `${id} on ${h.name}`,
    async () => {
      const m = (await marksOf(h, doc)).get(id)
      return m && pred(m) ? m : undefined
    },
    ms,
  )

async function scenario(name: string, fn: () => Promise<string>) {
  const t = Date.now()
  try {
    const detail = await fn()
    results.push({ name, ok: true, ms: Date.now() - t, detail })
    say(`PASS ${name} (${Date.now() - t} ms) ${detail}`)
  } catch (e) {
    results.push({ name, ok: false, ms: Date.now() - t, detail: String((e as Error).stack ?? e) })
    say(`FAIL ${name}: ${(e as Error).message}`)
  }
}

const hosts: Host[] = []
const spawn = (name: string, env: Record<string, string>, script?: string) => {
  const h = new Host(name, env, script)
  hosts.push(h)
  return h
}

const A = machine("a")
const B = machine("b")
const C = machine("c")
const D = machine("d")
const doc = hexDoc()
let room = ""
let a: Host, b: Host, c: Host

async function main() {
  say(`root ${ROOT}`)
  await startRelay()
  say(`relay up at ${RELAY} (persist ${persist})`)

  await scenario("sync off answers like the committed host", async () => {
    const old = join(ROOT, "head-host")
    mkdirSync(old, { recursive: true })
    for (const f of ["host.ts", "store.ts"]) {
      const p = Bun.spawnSync(["git", "show", `HEAD:chrome/vim-pdf/host/${f}`], { cwd: HERE })
      check(p.exitCode === 0, `git show ${f}`)
      writeFileSync(join(old, f), p.stdout)
    }
    const run = async (name: string, script: string) => {
      const m = machine(name)
      const h = spawn(name, { VIM_PDF_DB: m.env.VIM_PDF_DB, VIM_PDF_SYNC: join(m.dir, "none.json") }, script)
      const d = "a".repeat(64)
      const id = "abcdefghij"
      const out: Reply[] = []
      const steps: [string, Reply][] = [
        ["ping", {}],
        ["doc.open", openArgs(d)],
        ["mark.put", { mark: textMark(id, d, "a quoted line", "first"), revision: 0 }],
        ["mark.put", { mark: textMark(id, d, "a quoted line", "stale"), revision: 0 }],
        ["mark.put", { mark: textMark(id, d, "a quoted line", "second"), revision: 1 }],
        ["mark.review", { markId: id }],
        ["marks.query", { q: "quoted" }],
        ["docs.list", {}],
        ["doc.export", { doc: d }],
        ["mark.delete", { markId: id, revision: 2 }],
        ["mark.delete", { markId: id, revision: 3 }],
        ["mark.put", { mark: textMark(id, d, "a quoted line", "restored"), revision: 3 }],
        ["marks.query", { due: true }],
        ["doc.open", { ...openArgs("b".repeat(64)), src: `https://example.test/${d.slice(0, 8)}.pdf` }],
        ["mark.put", { mark: { ...pageMark("bcdefghijk", d, "x"), kind: "nope" }, revision: 0 }],
      ]
      for (const [cmd, args] of steps) out.push(await h.call(cmd, args))
      await sleep(300)
      const events = h.events.length
      await h.close()
      return { out, events }
    }
    const norm = (v: unknown): unknown =>
      JSON.parse(JSON.stringify(v), (k, x) => (["createdAt", "updatedAt", "reviewedAt", "lastOpened", "db", "version"].includes(k) && x != null ? "*" : x))
    const before = await run("parity-head", join(old, "host.ts"))
    const after = await run("parity-new", join(HERE, "host.ts"))
    check(after.events === 0, `the sync-off host sent ${after.events} events`)
    const x = JSON.stringify(norm(before.out))
    const y = JSON.stringify(norm(after.out))
    check(x === y, `replies differ:\nHEAD ${x}\nnew  ${y}`)
    const off = spawn("off", { VIM_PDF_DB: join(ROOT, "off.sqlite"), VIM_PDF_SYNC: join(ROOT, "none.json") })
    const st = await off.ok("sync.status")
    check(st.enabled === false && st.relay === "" && st.device === "", `sync.status off: ${JSON.stringify(st)}`)
    const sl = await off.call("share.link", { doc: "a".repeat(64), mode: "read" })
    check(!sl.ok && sl.error === "invalid", "share.link must be invalid with sync off")
    await off.close()
    return `${before.out.length} replies equal after timestamp normalisation; no events; sync.* off answers`
  })

  const pre = markId()
  await scenario("pairing and import of pre-sync marks", async () => {
    const offA = spawn("a-off", { VIM_PDF_DB: A.env.VIM_PDF_DB, VIM_PDF_SYNC: A.env.VIM_PDF_SYNC })
    await offA.ok("doc.open", openArgs(doc))
    await offA.ok("mark.put", { mark: textMark(pre, doc, "written before sync", "pre-sync body"), revision: 0 })
    await offA.close()
    await syncCli(A.env, "init", "--relay", RELAY)
    const code = await syncCli(A.env, "export")
    check(/^vim-pdf-space:[A-Za-z0-9_-]{43}$/.test(code), `export printed ${code}`)
    await syncCli(B.env, "import", code, "--relay", RELAY)
    await syncCli(D.env, "import", code, "--relay", RELAY)
    await syncCli(C.env, "init", "--relay", RELAY)
    const fa = readSyncFile(A.env.VIM_PDF_SYNC)!
    const fb = readSyncFile(B.env.VIM_PDF_SYNC)!
    check(fa.space === fb.space && fa.device !== fb.device, "B must share A's space with its own device")
    a = spawn("A", A.env)
    b = spawn("B", B.env)
    await a.ok("doc.open", openArgs(doc))
    await b.ok("doc.open", openArgs(doc))
    room = (await ownKeys(A.env, doc)).room
    const sa = await a.ok("sync.status", { doc })
    const sb = await b.ok("sync.status", { doc })
    check(sa.room === room && sb.room === room && sa.mode === "own", `rooms ${sa.room} ${sb.room} ${room}`)
    await until("A live", async () => a.eventsFor(doc, "sync.state").some((e) => e.state === "live"))
    const m = await markOn(b, doc, pre)
    check(m.body === "pre-sync body" && m.target.quote.exact === "written before sync", "imported mark content")
    return `room ${room}; B sees the mark A wrote with sync off`
  })

  const shared = markId()
  await scenario("a mark on A appears on B with marks.changed", async () => {
    const t = Date.now()
    await a.ok("mark.put", { mark: pageMark(shared, doc, "hello world"), revision: 0 })
    const m = await markOn(b, doc, shared)
    check(m.body === "hello world" && m.revision === 1, `B copy ${JSON.stringify(m)}`)
    await until("marks.changed on B", async () => b.eventsFor(doc, "marks.changed", t).length > 0)
    check(a.eventsFor(doc, "marks.changed", t).length === 0, "A must not get marks.changed for its own write")
    return `B got it in ${Date.now() - t} ms`
  })

  await scenario("concurrent body edits on A and B merge", async () => {
    const ra = (await marksOf(a, doc)).get(shared)!.revision
    const rb = (await marksOf(b, doc)).get(shared)!.revision
    await Promise.all([
      a.ok("mark.put", { mark: pageMark(shared, doc, "hello brave world"), revision: ra }),
      b.ok("mark.put", { mark: pageMark(shared, doc, "hello world, again"), revision: rb }),
    ])
    const want = "hello brave world, again"
    const ma = await markOn(a, doc, shared, (m) => m.body === want)
    const mb = await markOn(b, doc, shared, (m) => m.body === want)
    const stale = await a.call("mark.put", { mark: pageMark(shared, doc, "lost"), revision: ra + 1 })
    check(!stale.ok && stale.error === "conflict" && stale.current.body === want, `stale put after merge: ${JSON.stringify(stale)}`)
    return `both read "${want}" (A rev ${ma.revision}, B rev ${mb.revision}); a stale revision still conflicts`
  })

  await scenario("two processes on one DB: one lease, one push", async () => {
    const a2 = spawn("A2", A.env)
    await a2.ok("doc.open", openArgs(doc))
    await sleep(1_500)
    const db = new Database(A.env.VIM_PDF_DB, { readonly: true })
    const leases = db.query("SELECT owner, until FROM leases WHERE doc = ? AND until > ?").all(doc, Date.now()) as Reply[]
    check(leases.length === 1, `leases ${JSON.stringify(leases)}`)
    const headBefore = (await relayLog(room)).head
    const id = markId()
    const t = Date.now()
    await a2.ok("mark.put", { mark: pageMark(id, doc, "from the second process"), revision: 0 })
    await markOn(b, doc, id)
    await until("A sees A2's write", async () => a.eventsFor(doc, "marks.changed", t).length > 0)
    await sleep(1_000)
    const headAfter = (await relayLog(room)).head
    check(headAfter === headBefore + 1, `relay head went ${headBefore} -> ${headAfter}; one write must be one entry`)
    const rows = db.query("SELECT seq, relay_seq FROM yupdates WHERE doc = ? AND origin = 'local' ORDER BY seq DESC LIMIT 1").all(doc) as Reply[]
    check(rows[0].relay_seq === headAfter, `the row's relay_seq ${rows[0].relay_seq}`)
    // the holder dies: the other process takes the lease and pushes
    const holder = (db.query("SELECT owner FROM leases WHERE doc = ?").get(doc) as Reply).owner as string
    const victim = holder.startsWith(`${a.proc.pid}.`) ? a : a2
    const survivor = victim === a ? a2 : a
    victim.kill()
    const id2 = markId()
    const t2 = Date.now()
    await survivor.ok("mark.put", { mark: pageMark(id2, doc, "after takeover"), revision: 0 })
    await markOn(b, doc, id2)
    const took = Date.now() - t2
    if (victim === a) a = survivor
    db.close()
    // every local row went out once: no relay entry repeats an update
    const keys = await ownKeys(A.env, doc)
    const seen = new Set<string>()
    for (const e of (await relayAll(room)).entries) {
      const o = await unseal(keys, unb64(e.body))
      check(o, `entry ${e.seq} does not open`)
      const h = Buffer.from(new Bun.CryptoHasher("sha256").update(o.update).digest()).toString("hex")
      check(!seen.has(h), `entry ${e.seq} repeats an update`)
      seen.add(h)
    }
    return `one live lease; head +1 for one write; takeover pushed in ${took} ms; ${seen.size} distinct entries`
  })

  await scenario("offline A queues and pushes after the relay returns", async () => {
    await stopRelay()
    await until("A offline", async () => a.eventsFor(doc, "sync.state").at(-1)?.state === "offline", 15_000)
    const id = markId()
    await a.ok("mark.put", { mark: pageMark(id, doc, "written offline"), revision: 0 })
    await sleep(800)
    const st = await a.ok("sync.status", { doc })
    check(st.pending >= 1 && st.state === "offline", `status while offline ${JSON.stringify(st)}`)
    await until("A to retry and fail", async () => a.stderr.includes("ECONNREFUSED"), 15_000)
    await startRelay()
    const t = Date.now()
    await markOn(b, doc, id, undefined, 60_000)
    const st2 = await until(
      "A pending 0",
      async () => {
        const s = await a.ok("sync.status", { doc })
        return s.pending === 0 && s.state === "live" ? s : undefined
      },
      60_000,
    )
    return `queued ${st.pending}; B had it ${Date.now() - t} ms after the relay came back; A head ${st2.head}`
  })

  await scenario("a read link joined on C sees the marks and cannot push", async () => {
    const write = await a.call("share.link", { doc, mode: "write" })
    check(write.ok && write.url.includes("#v=1&") && write.url.includes("&r="), `write link ${JSON.stringify(write)}`)
    const { url } = await a.ok("share.link", { doc, mode: "read" })
    check(!url.includes("&r=") && url.includes(`&id=${room}`) && url.includes("&k="), `read link ${url}`)
    c = spawn("C", C.env)
    const t = Date.now()
    const j = await c.ok("share.join", { url })
    check(j.doc === doc && j.mode === "read" && j.title === `Doc ${doc.slice(0, 6)}`, `join ${JSON.stringify(j)}`)
    await markOn(c, doc, shared)
    await markOn(c, doc, pre)
    await until("marks.changed on C", async () => c.eventsFor(doc, "marks.changed", t).length > 0)
    await until("C read-only", async () => c.eventsFor(doc, "sync.state").some((e) => e.state === "read-only"))
    const docs = (await c.ok("docs.list")).docs as Reply[]
    check(docs.some((x) => x.doc === doc && x.counts.mark + x.counts.question >= 2), "C lists the joined document")
    const head = (await relayLog(room)).head
    const id = markId()
    await c.ok("mark.put", { mark: pageMark(id, doc, "C's private note"), revision: 0 })
    await sleep(1_500)
    const st = await c.ok("sync.status", { doc })
    check(st.mode === "read" && st.state === "read-only" && st.pending >= 1, `C status ${JSON.stringify(st)}`)
    check((await relayLog(room)).head === head, "C's write reached the relay")
    check(!(await marksOf(a, doc)).has(id), "A got C's write")
    const rl = await c.call("share.link", { doc, mode: "write" })
    check(!rl.ok && rl.error === "invalid", "C must not mint a write link")
    const stranger = await roomFromSecret(random(32), "write")
    const body = random(64)
    const forged = await fetch(`${RELAY}/pdf-sync/${room}/log`, {
      method: "POST",
      body: JSON.stringify({ body: b64(body), pub: b64(stranger.write!.pub), sig: await relaySig(stranger, `vim-pdf/append\n${room}\n`, body) }),
    })
    check(forged.status === 403, `a foreign write key got ${forged.status}`)
    return `C read ${(await marksOf(c, doc)).size} marks; its write stayed local; a foreign write key gets 403`
  })

  await scenario("tampered entries are dropped", async () => {
    const keys = await ownKeys(A.env, doc)
    const device = await signer(random(32))
    const post = async (body: Uint8Array) => {
      const r = await fetch(`${RELAY}/pdf-sync/${room}/log`, {
        method: "POST",
        body: JSON.stringify({ body: b64(body), pub: b64(keys.write!.pub), sig: await relaySig(keys, `vim-pdf/append\n${room}\n`, body) }),
      })
      check(r.ok, `post ${r.status}`)
      return ((await r.json()) as Reply).seq as number
    }
    // 1: random bytes; 2: valid seal with one ciphertext byte flipped; 3: valid seal of a forged device signature
    const noise = new Y.Doc()
    noise.getMap("marks").set(markId(), "not a mark map")
    const update = Y.encodeStateAsUpdate(noise)
    const flipped = await seal(keys, device, update)
    flipped[20] ^= 1
    const other = await signer(random(32))
    const pt = { v: 1, author: b64(other.pub), sig: b64(await device.sign(new TextEncoder().encode("wrong"))), update: b64(update) }
    const nonce = random(12)
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: new TextEncoder().encode(room) }, keys.content, new TextEncoder().encode(JSON.stringify(pt)))
    const badSig = new Uint8Array([...nonce, ...new Uint8Array(ct)])
    const seqs = [await post(random(200)), await post(flipped), await post(badSig)]
    const id = markId()
    await a.ok("mark.put", { mark: pageMark(id, doc, "after the tampered entries"), revision: 0 })
    await markOn(b, doc, id)
    await markOn(c, doc, id)
    for (const s of seqs) {
      check(b.stderr.includes(`dropped relay entry ${s} `), `B did not drop entry ${s}: ${b.stderr}`)
      check(c.stderr.includes(`dropped relay entry ${s} `), `C did not drop entry ${s}`)
    }
    const db = new Database(B.env.VIM_PDF_DB, { readonly: true })
    const stored = db.query(`SELECT count(*) AS n FROM yupdates WHERE doc = ? AND relay_seq IN (${seqs.join(",")})`).get(doc) as Reply
    db.close()
    check(stored.n === 0, "B stored a tampered entry")
    return `entries ${seqs.join(", ")} dropped on B and C; the next real entry applied`
  })

  await scenario("compaction past 256 entries", async () => {
    const keys = await ownKeys(A.env, doc)
    const device = await signer(random(32))
    const before = await relayLog(room)
    const filler = new Y.Doc()
    for (let i = 0; i < 270; i++) {
      filler.getMap("noise").set(String(i), i)
      const body = await seal(keys, device, Y.encodeStateAsUpdate(filler))
      const r = await fetch(`${RELAY}/pdf-sync/${room}/log`, {
        method: "POST",
        body: JSON.stringify({ body: b64(body), pub: b64(keys.write!.pub), sig: await relaySig(keys, `vim-pdf/append\n${room}\n`, body) }),
      })
      check(r.ok, `filler ${i}: ${r.status}`)
    }
    const compacted = await until(
      "a compaction",
      async () => {
        const all = await relayAll(room)
        return all.entries[0]?.seq > 1 && all.entries.length < all.head - 100 ? all : undefined
      },
      60_000,
    )
    const first = compacted.entries[0].seq
    const id = markId()
    await b.ok("mark.put", { mark: pageMark(id, doc, "after compaction"), revision: 0 })
    await markOn(a, doc, id)
    const d = spawn("D", D.env)
    await d.ok("doc.open", openArgs(doc))
    const want = [...(await marksOf(a, doc)).keys()].sort()
    const got = await until("D converges", async () => {
      const ids = [...(await marksOf(d, doc)).keys()].sort()
      return JSON.stringify(ids) === JSON.stringify(want) ? ids : undefined
    })
    const ad = await marksOf(a, doc)
    const dd = await marksOf(d, doc)
    for (const k of got) check(ad.get(k)!.body === dd.get(k)!.body, `${k} body differs on D`)
    await d.close()
    return `head ${before.head} -> ${compacted.head}; log starts at ${first} with ${compacted.entries.length} entries; fresh replica D read ${got.length} marks`
  })

  await scenario("re-anchoring moves a mark to the new bytes' document", async () => {
    const doc2 = hexDoc()
    const src = `https://example.test/${doc.slice(0, 8)}.pdf`
    await a.ok("doc.open", { ...openArgs(doc2), src })
    const opened = await b.ok("doc.open", { ...openArgs(doc2), src })
    check(opened.stale.some((m: Reply) => m.id === pre), "B lists the old mark as stale")
    const old = (await marksOf(a, doc)).get(pre)!
    await a.ok("mark.put", { mark: { ...textMark(pre, doc2, "written before sync", old.body), src }, revision: old.revision })
    await markOn(b, doc2, pre)
    await until("B drops it from the old document", async () => !(await marksOf(b, doc)).has(pre))
    const again = await b.ok("doc.open", { ...openArgs(doc2), src })
    check(!again.stale.some((m: Reply) => m.id === pre) && again.marks.some((m: Reply) => m.id === pre), "B still lists it stale")
    return "B moved the mark from the old doc to the new one and no longer lists it stale"
  })

  await scenario("delete, review and restore travel", async () => {
    const m = (await marksOf(a, doc)).get(shared)!
    await a.ok("mark.review", { markId: shared })
    await markOn(b, doc, shared, (x) => x.reviews === m.reviews + 1)
    const cur = (await marksOf(a, doc)).get(shared)!
    await a.ok("mark.delete", { markId: shared, revision: cur.revision })
    await until("B drops the deleted mark", async () => !(await marksOf(b, doc)).has(shared))
    const rb = (await b.ok("doc.export", { doc })).markdown as string
    check(!rb.includes("hello brave world, again"), "export on B still has the deleted mark")
    const del = await a.call("mark.put", { mark: pageMark(shared, doc, "back again"), revision: cur.revision + 1 })
    check(del.ok, `restore ${JSON.stringify(del)}`)
    await markOn(b, doc, shared, (x) => x.body === "back again")
    return "review count, tombstone and restore reached B"
  })
}

try {
  await main()
} catch (e) {
  say(`ABORT ${(e as Error).stack}`)
} finally {
  for (const h of hosts) h.kill()
  await stopRelay().catch(() => {})
  const passed = results.filter((r) => r.ok).length
  const summary = { at: new Date().toISOString(), relay: RELAY, root: ROOT, passed, failed: results.length - passed, results }
  writeFileSync(join(OUT, "result.json"), `${JSON.stringify(summary, null, 2)}\n`)
  writeFileSync(join(OUT, "result.txt"), `${log.join("\n")}\n\n${passed}/${results.length} passed\n`)
  for (const h of hosts) if (h.stderr.trim()) writeFileSync(join(OUT, `stderr-${h.name}.txt`), h.stderr)
  say(`${passed}/${results.length} passed; results in ${OUT}`)
  process.exit(passed === results.length && results.length > 0 ? 0 : 1)
}
