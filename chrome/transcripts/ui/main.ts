import type { SessionHit } from "../server/search"
import type { Artifact, Item, SessionMeta, SessionsDelta, Snapshot, Source } from "../server/types"
import { h } from "./dom"
import { setupPanel } from "./panel"
import { setupSearch } from "./search"
import { setupToc } from "./toc"
import { age, dayGroup, rel, stamp } from "./tools"
import { sourceIcon } from "./icons"
import { activityOf, elapsed, planOf, type Activity } from "./plan"
import { Transcript } from "./transcript"

declare const SERVER_COMMAND: string
declare const INSTALL_COMMAND: string
declare const HOST_NAME: string
declare const API_PORT: number
declare const chrome: { runtime?: { sendNativeMessage?: (host: string, message: unknown) => Promise<{ ok: boolean; error?: string }> } } | undefined

const BASE = location.protocol === "chrome-extension:" ? `http://127.0.0.1:${API_PORT}` : ""
const LIVE_MS = 30_000
const TURN_MS = 15 * 60_000
const THEMES = ["auto", "light", "dark"] as const
type Theme = (typeof THEMES)[number]

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const find = $<HTMLInputElement>("find")
const list = $("sessions")
const conn = $("conn")
const bar = $("bar")
const title = $("title")
const readout = $("readout")
const scroll = $("scroll")
const mount = $("mount")
const state = $("state")
const latest = $<HTMLButtonElement>("latest")
const dock = $("dock")
const stage = $("stage")
const followButton = $<HTMLButtonElement>("follow")
const expandButton = $<HTMLButtonElement>("expand")
const thinkButton = $<HTMLButtonElement>("think")
const copyButton = $<HTMLButtonElement>("copy")
const archiveToggle = $<HTMLButtonElement>("archived")
const themeButton = $<HTMLButtonElement>("theme")
const openButton = $<HTMLButtonElement>("open")
const keymap = $("keys")

const store = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(key)
    } catch {
      return null
    }
  },
  set(key: string, value: string) {
    try {
      localStorage.setItem(key, value)
    } catch {}
  },
}

const sessions = new Map<string, SessionMeta>()
const rows = new Map<string, HTMLAnchorElement>()
const SOURCES = ["all", "claude", "argon", "codex"]
let source: Source | "all" = SOURCES.includes(store.get("source") ?? "") ? (store.get("source") as Source | "all") : "all"
let showArchived = store.get("archived") === "on"
let device = store.get("device") ?? "all"
let deviceNames: string[] = []
let deviceNotes = new Map<string, string>()
let online = false
let current: { source: Source; id: string } | undefined
let meta: SessionMeta | undefined
let stream: EventSource | undefined
let streamUp = false
let unseen = 0
let wasLive = false
let follow = store.get("follow") !== "off"
let think = store.get("think") !== "off"
let expanded = store.get("expand") === "on"
let agentsAll = false
let waking = false
let wokeAt = 0
let hostMissing = false
let listStream: EventSource | undefined
let pendingFind: string | undefined
let pendingAgent: { owner: string; agent: string; title: string } | undefined
let picked: HTMLElement | undefined
let count = ""
let leader = 0
let contentQuery = ""
let contentHits = new Map<string, SessionHit>()
let contentBusy = false
let contentTimer: ReturnType<typeof setTimeout> | undefined
let contentAbort: AbortController | undefined
let theme: Theme = (THEMES as readonly string[]).includes(store.get("theme") ?? "") ? (store.get("theme") as Theme) : "auto"

const keyOf = (m: { source: string; id: string }) => `${m.source}/${m.id}`
const hrefOf = (m: { source: string; id: string }) => `#/${m.source}/${encodeURIComponent(m.id)}`
const isLive = () => !!meta && streamUp && Date.now() - meta.updatedAt < LIVE_MS

async function get(path: string, signal?: AbortSignal): Promise<any> {
  const res = await fetch(`${BASE}/api/${path}`, { signal })
  if (!res.ok) throw new Error(String(res.status))
  return res.json()
}

const reader = { get, ref: () => current, cwd: () => meta?.cwd, live: isLive, title: (key: string) => sessions.get(key)?.title }
const tx = new Transcript(reader)
const search = setupSearch({
  ...reader,
  fetch: (path, signal) => fetch(`${BASE}/api/${path}`, { signal }),
  tx,
  scroll,
  showThinking: () => {
    if (!think) toggleThink()
  },
  selection,
  sessions: () => sessions,
  go: (source, id) => {
    location.hash = hrefOf({ source, id })
  },
  detail: (text) => panel.detail(text),
})
const panel = setupPanel({ ...reader, base: BASE, copy: (button, text, rest) => void flash(button, text, rest), search, raw: (turn) => tx.raw(turn) })
const toc = setupToc({ stage: $("stage"), scroll, content: () => tx.el })

function show(heading: string, ...body: (Node | string)[]) {
  mount.replaceChildren()
  tx.reset([])
  toc.refresh()
  bar.hidden = true
  state.replaceChildren(h("h2", null, heading), ...body)
}

function command(text: string): Node[] {
  const copy = h("button", { type: "button", class: "lone w-copy" }, "copy")
  copy.addEventListener("click", () => flash(copy, text, "copy"))
  return [h("pre", { class: "pre" }, text), copy]
}

const canWake = () => typeof chrome !== "undefined" && !!chrome.runtime?.sendNativeMessage

function wake(onFail?: (reason: string) => void) {
  if (!canWake() || hostMissing || waking || Date.now() - wokeAt < 10_000) return
  waking = true
  wokeAt = Date.now()
  chrome!.runtime!.sendNativeMessage!(HOST_NAME, { cmd: "start" })
    .then((res) => {
      waking = false
      if (res.ok) connect()
      else onFail?.(res.error ?? "the native host gave no reason.")
    })
    .catch((error: Error) => {
      waking = false
      hostMissing = /not found|forbidden/i.test(error.message)
      onFail?.(error.message)
    })
}

function showOffline() {
  if (!canWake()) {
    return show("the local server is not running", h("p", null, "transcripts are read from this machine by a small server. start it and this page connects by itself."), ...command(SERVER_COMMAND))
  }
  if (hostMissing) {
    return show(
      "the extension cannot start the server yet",
      h("p", null, "chrome starts the server through a native host, and the host is not registered for this browser. run this once, then reload the page."),
      ...command(INSTALL_COMMAND),
    )
  }
  if (waking || Date.now() - wokeAt < 10_000) return
  show("starting the local server", h("p", null, "the page connects as soon as the server answers."))
  wake((reason) => {
    if (hostMissing) showOffline()
    else show("the server did not start", h("p", null, reason), ...command(SERVER_COMMAND))
  })
}

function showIdle() {
  const open = h("button", { type: "button", class: "lone back" }, "sessions")
  open.addEventListener("click", () => setRail(true))
  show("no session open", h("p", null, "pick a session from the list, or paste a session id or a transcript path into the filter and press enter."), open)
}

async function flash(button: HTMLButtonElement, text: string, rest: string) {
  try {
    await navigator.clipboard.writeText(text)
    button.textContent = "copied"
  } catch {
    button.textContent = "failed"
  }
  setTimeout(() => {
    button.textContent = rest
  }, 1400)
}

function setRail(open: boolean) {
  document.body.dataset.rail = open ? "open" : "closed"
  if (open) find.focus({ preventScroll: true })
}

const contentHit = (m: SessionMeta) => (contentQuery === find.value.trim() ? contentHits.get(keyOf(m)) : undefined)

function visible(): SessionMeta[] {
  const q = find.value.trim().toLowerCase()
  return [...sessions.values()]
    .filter((m) => (showArchived || !m.archived) && (source === "all" || m.source === source) && (device === "all" || (m.device ?? "local") === device) && (!q || `${m.title} ${m.id} ${m.cwd ?? ""} ${m.source} ${m.device ?? ""} ${(m.artifacts ?? []).map((a) => `${a.title} ${a.id} ${a.file}`).join(" ")}`.toLowerCase().includes(q) || contentHit(m)))
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

function searchContent() {
  store.set("find", find.value)
  clearTimeout(contentTimer)
  contentAbort?.abort()
  const q = find.value.trim()
  if (q.length < 3 || /^[~/]/.test(q)) {
    contentBusy = false
    contentQuery = ""
    contentHits = new Map()
    return
  }
  contentBusy = true
  contentTimer = setTimeout(async () => {
    const abort = new AbortController()
    contentAbort = abort
    try {
      const res: { sessions: SessionHit[] } = await get(`search?q=${encodeURIComponent(q)}`, abort.signal)
      if (abort.signal.aborted) return
      contentHits = new Map(res.sessions.map((hit) => [keyOf(hit), hit]))
      contentQuery = q
    } catch {
      if (abort.signal.aborted) return
    }
    contentBusy = false
    renderRail()
  }, 200)
}

function artifactLink(a: Artifact): HTMLElement {
  return h("span", { class: "art", role: "link", "data-href": a.url, title: `${a.kind === "page" ? "codex page" : `${a.file ? `${rel(a.file)} · ` : ""}version ${a.version}`} · opens ${a.url}` }, a.title)
}

function artifactLine(artifacts: Artifact[]): HTMLElement {
  return h("span", { class: "sess-art" }, sourceIcon("artifact", artifacts.length === 1 ? "artifact" : `${artifacts.length} artifacts`), ...artifacts.map(artifactLink))
}

interface Entry {
  m: SessionMeta
  depth: number
  kids: SessionMeta[]
  open: boolean
  at: number
  last: boolean
}

const dayPicks = new Map<string, boolean>()
try {
  for (const [key, open] of Object.entries(JSON.parse(store.get("transcripts:days") ?? "{}"))) dayPicks.set(key, open === true)
} catch {}
const dayHeads = new Map<string, HTMLElement>()
const dayKey = (t: number) => {
  const d = new Date(t)
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}
const dayOpen = (key: string, now: number) => find.value.trim() !== "" || (dayPicks.get(key) ?? key === dayKey(now))

function toggleDay(key: string) {
  const today = dayKey(Date.now())
  const next = !dayOpen(key, Date.now())
  if (next === (key === today)) dayPicks.delete(key)
  else dayPicks.set(key, next)
  store.set("transcripts:days", JSON.stringify(Object.fromEntries(dayPicks)))
  renderRail()
}

function dayHead(key: string, name: string, count: number, open: boolean): HTMLElement {
  let head = dayHeads.get(key)
  if (!head) {
    const button = h("button", { type: "button", class: "day-toggle" }, h("span", { class: "day-name" }), h("span", { class: "day-count" }))
    button.addEventListener("click", () => toggleDay(key))
    head = h("h3", { class: "day" }, button)
    dayHeads.set(key, head)
  }
  const button = head.firstElementChild as HTMLButtonElement
  button.setAttribute("aria-expanded", String(open))
  button.title = `${count} ${count === 1 ? "thread" : "threads"}, ${open ? "click to fold" : "click to show"}`
  button.querySelector(".day-name")!.textContent = name
  button.querySelector(".day-count")!.textContent = open ? "" : String(count)
  return head
}

function fitList() {
  const last = list.lastElementChild
  const full = !!last && last.getBoundingClientRect().bottom - list.getBoundingClientRect().top + list.scrollTop >= list.clientHeight
  list.toggleAttribute("data-full", full)
}
new ResizeObserver(fitList).observe(list)

let listQuiet: ReturnType<typeof setTimeout> | undefined
list.addEventListener(
  "scroll",
  () => {
    list.toggleAttribute("data-scrolling", true)
    clearTimeout(listQuiet)
    listQuiet = setTimeout(() => list.removeAttribute("data-scrolling"), 900)
  },
  { passive: true },
)

const kidsShut = new Set<string>()
try {
  for (const key of JSON.parse(store.get("transcripts:kids-shut") ?? "[]")) kidsShut.add(String(key))
} catch {}
interface Row extends SessionMeta {
  owner?: string
  agent?: string
}
const linkOf = (m: Row) => (m.owner ? hrefOf({ source: m.source, id: m.owner }) : hrefOf(m))
const parentKey = (m: SessionMeta) => (m.parent && m.parent !== m.id ? `${m.source}/${m.parent}` : undefined)

const RANK: Record<string, number> = { claude: 0, codex: 1, argon: 2 }
const dayStart = (t: number) => new Date(t).setHours(0, 0, 0, 0)
const byDayThenSource = (a: { m: SessionMeta; at: number }, b: { m: SessionMeta; at: number }) => dayStart(b.at) - dayStart(a.at) || RANK[a.m.source] - RANK[b.m.source] || b.at - a.at

function arrange(shown: SessionMeta[]): Entry[] {
  if (find.value.trim()) return shown.map((m) => ({ m, depth: 0, kids: [], open: false, at: m.updatedAt, last: false })).sort(byDayThenSource)
  const inView = new Set(shown.map(keyOf))
  const kids = new Map<string, SessionMeta[]>()
  const roots: SessionMeta[] = []
  for (const m of shown) {
    const up = parentKey(m)
    if (up && inView.has(up)) kids.set(up, [...(kids.get(up) ?? []), m])
    else roots.push(m)
  }
  const agentKids = new Map<string, Row[]>()
  for (const m of shown) {
    if (!m.agents?.length) continue
    const key = keyOf(m)
    const rows: Row[] = m.agents.map((a) => ({ source: m.source, id: `${m.id}?agent=${a.id}`, title: a.title, path: "", updatedAt: a.at, cwd: m.cwd, device: m.device, owner: m.id, agent: a.id }))
    agentKids.set(key, rows)
  }
  const latest = new Map<string, number>()
  const span = (m: SessionMeta, seen: Set<string>): number => {
    const key = keyOf(m)
    if (seen.has(key)) return m.updatedAt
    seen.add(key)
    const at = Math.max(m.updatedAt, ...(kids.get(key) ?? []).map((kid) => span(kid, seen)))
    latest.set(key, at)
    return at
  }
  for (const root of roots) span(root, new Set())
  const out: Entry[] = []
  const placed = new Set<string>()
  const place = (m: SessionMeta, depth: number, at: number, last = false) => {
    const key = keyOf(m)
    if (placed.has(key)) return
    placed.add(key)
    const mine = [...(kids.get(key) ?? []), ...(agentKids.get(key) ?? [])]
    const open = mine.length > 0 && !kidsShut.has(key)
    out.push({ m, depth, kids: mine, open, at, last })
    if (open) mine.forEach((kid, i) => place(kid, depth + 1, at, i === mine.length - 1))
  }
  for (const { m, at } of roots.map((m) => ({ m, at: latest.get(keyOf(m))! })).sort(byDayThenSource)) place(m, 0, at)
  const hidden = new Set<string>()
  const hide = (key: string) => {
    for (const kid of kids.get(key) ?? []) {
      if (hidden.has(keyOf(kid))) continue
      hidden.add(keyOf(kid))
      hide(keyOf(kid))
    }
  }
  for (const entry of [...out]) if (!entry.open) hide(keyOf(entry.m))
  for (const m of shown) if (!placed.has(keyOf(m)) && !hidden.has(keyOf(m))) place(m, 0, m.updatedAt)
  return out
}

function hiddenKids(entry: Entry): HTMLElement {
  const n = entry.kids.length
  const agents = entry.kids.filter((kid: Row) => kid.agent).length
  const word = agents === n || entry.m.source !== "claude" ? (n === 1 ? "subagent" : "subagents") : agents ? "threads" : n === 1 ? "side session" : "side sessions"
  return h("span", { class: "sess-more", title: `${n} ${word} hidden. shift-click the row to show ${n === 1 ? "it" : "them"}.` }, `+${n}`)
}

function toggleKids(key: string) {
  if (kidsShut.has(key)) kidsShut.delete(key)
  else kidsShut.add(key)
  store.set("transcripts:kids-shut", JSON.stringify([...kidsShut]))
  renderRail()
}

function renderRail() {
  paintOpen()
  const now = Date.now()
  const shown = arrange(visible())
  const focused = document.activeElement instanceof HTMLAnchorElement ? document.activeElement.dataset.key : undefined
  const nodes: Node[] = []
  let group = ""
  let open = true
  const counts = new Map<string, number>()
  for (const entry of shown) if (entry.depth === 0) counts.set(dayKey(entry.at), (counts.get(dayKey(entry.at)) ?? 0) + 1)
  for (const [at, entry] of shown.entries()) {
    const m = entry.m
    const below = shown[at + 1]?.depth ?? 0
    const day = dayKey(entry.at)
    if (day !== group) {
      group = day
      open = dayOpen(day, now)
      nodes.push(dayHead(day, dayGroup(entry.at, now), counts.get(day) ?? 0, open))
    }
    if (!open) continue
    const key = keyOf(m)
    let row = rows.get(key)
    if (!row) {
      row = h("a", { class: "sess", "data-key": key, href: linkOf(m) }, h("span", { class: "sess-title" }), h("span", { class: "sess-meta" }))
      if ((m as Row).agent) {
        row.dataset.agent = (m as Row).agent
        row.dataset.owner = (m as Row).owner
      }
      rows.set(key, row)
    }
    const live = now - m.updatedAt < LIVE_MS
    const project = m.cwd ? rel(m.cwd) : ""
    const hit = contentHit(m)
    row.href = hit ? `${hrefOf(m)}?find=${encodeURIComponent(contentQuery)}` : linkOf(m)
    row.querySelector(".sess-title")!.textContent = m.title
    row.title = m.title
    row.querySelector(".sess-meta")!.replaceChildren(
      sourceIcon(m.source),
      h("span", { class: "proj", title: project || undefined }, h("bdi", null, project)),
      m.device ? h("span", { class: "dev", title: `on ${m.device}` }, m.device) : "",
      hit
        ? h("span", null, `${hit.hits} ${hit.hits === 1 ? "match" : "matches"}`)
        : live
          ? h("span", { class: "live" }, "live")
          : h("time", { datetime: new Date(m.updatedAt).toISOString(), title: stamp(m.updatedAt) }, age(m.updatedAt, now)),
    )
    row.querySelector(".sess-hit")?.remove()
    row.querySelector(".sess-art")?.remove()
    if (m.artifacts?.length) row.append(artifactLine(m.artifacts))
    if (hit) row.append(h("span", { class: "sess-hit" }, hit.snippet))
    if (current && key === keyOf(current)) row.setAttribute("aria-current", "page")
    else row.removeAttribute("aria-current")
    row.style.setProperty("--depth", String(entry.depth))
    row.toggleAttribute("data-child", entry.depth > 0)
    row.toggleAttribute("data-last", entry.last)
    row.toggleAttribute("data-inset", below > 0)
    row.toggleAttribute("data-archived", !!m.archived)
    if (entry.kids.length) row.setAttribute("aria-expanded", String(entry.open))
    else row.removeAttribute("aria-expanded")
    if (entry.kids.length && !entry.open) row.querySelector(".sess-meta")!.lastElementChild!.before(hiddenKids(entry))
    nodes.push(row)
  }
  if (!shown.length && online) {
    const q = find.value.trim()
    const text = !q ? "no sessions on this machine yet." : contentBusy ? "searching the transcripts" : `no title and no transcript matches “${q}”. press enter to open it as a session id or a transcript path.`
    nodes.push(h("p", { class: "empty" }, text))
  }
  const same = nodes.length === list.childNodes.length && nodes.every((n, i) => n === list.childNodes[i])
  if (!same) {
    list.replaceChildren(...nodes)
    if (focused) rows.get(focused)?.focus({ preventScroll: true })
  }
  fitList()
  let archived = 0
  for (const m of sessions.values()) if (m.archived) archived++
  archiveToggle.hidden = !archived
  archiveToggle.setAttribute("aria-pressed", String(showArchived))
  archiveToggle.title = `${archived} archived, ${showArchived ? "shown" : "hidden"}`
  const searched = contentQuery !== "" && contentQuery === find.value.trim()
  conn.textContent = !online ? "offline" : contentBusy ? "searching" : searched ? `${contentHits.size} with matches` : `${sessions.size - (showArchived ? 0 : archived)} sessions`
  conn.dataset.state = online ? "online" : "offline"
}

const THREADS_SHOWN = 6

function paintSources() {
  for (const b of $("sources").querySelectorAll<HTMLButtonElement>("button[data-source]")) b.setAttribute("aria-pressed", String(b.dataset.source === source))
}

function agentsCell(): HTMLElement | string {
  const agents = meta?.agents ?? []
  if (!agents.length) return ""
  const shown = agentsAll ? agents : agents.slice(0, THREADS_SHOWN)
  const rest = agents.length - shown.length
  return h(
    "div",
    { class: "threads agents" },
    h("dt", { class: "sr" }, "subagents"),
    h(
      "dd",
      null,
      h("span", { class: "thread-label" }, agents.length === 1 ? "subagent" : `${agents.length} subagents`),
      ...shown.map((a) => h("a", { class: "thread", href: "#", "data-agent": a.id, "data-title": a.title, title: `${a.title} · opens beside this thread` }, a.title)),
      rest > 0 ? h("button", { type: "button", class: "thread-more", "data-more": "agents", title: "show every subagent" }, `+${rest}`) : "",
    ),
  )
}

function threadsCell(): HTMLElement | string {
  if (!current) return ""
  const here = sessions.get(keyOf(current))
  const parent = here?.parent ? sessions.get(keyOf({ source: here.source, id: here.parent })) : undefined
  const kids = [...sessions.values()].filter((m) => m.source === current!.source && m.parent === current!.id && (showArchived || !m.archived)).sort((a, b) => a.updatedAt - b.updatedAt)
  if (!parent && !kids.length) return ""
  const link = (m: SessionMeta, side: boolean) => h("a", { class: "thread", href: hrefOf(m), title: side ? `${m.title} · opens beside this thread; cmd-click opens it alone` : `${m.title} · the thread this one came from`, ...(side ? { "data-thread": keyOf(m) } : {}) }, m.title)
  const rest = kids.slice(THREADS_SHOWN)
  return h(
    "div",
    { class: "threads" },
    h("dt", { class: "sr" }, "threads"),
    h(
      "dd",
      null,
      ...(parent ? [h("span", { class: "thread-label" }, "from"), link(parent, false)] : []),
      ...(kids.length ? [h("span", { class: "thread-label" }, kids.length === 1 ? "thread" : `${kids.length} threads`), ...kids.slice(0, THREADS_SHOWN).map((m) => link(m, true))] : []),
      rest.length ? h("span", { class: "thread-label", title: rest.map((m) => m.title).join("\n") }, `+${rest.length}`) : "",
    ),
  )
}

function renderBar() {
  if (!meta || !current) return
  bar.hidden = false
  state.replaceChildren()
  const name = sessions.get(keyOf(current))?.title ?? meta.title
  const arts = sessions.get(keyOf(current))?.artifacts ?? meta.artifacts
  title.textContent = name
  title.title = name
  document.title = `${name} · transcripts`
  const cell = (name: string, value: string | undefined, extra: Record<string, string> = {}) =>
    value ? h("div", extra, h("dt", { class: "sr" }, name), h("dd", { title: value }, value)) : ""
  const live = isLive()
  readout.replaceChildren(
    h("div", null, h("dt", { class: "sr" }, "source"), h("dd", { class: "src-cell" }, sourceIcon(meta.source))),
    cell("directory", meta.cwd ? rel(meta.cwd) : undefined),
    cell("branch", meta.branch && meta.branch !== "HEAD" ? meta.branch : undefined),
    cell("model", meta.model),
    arts?.length
      ? h(
          "div",
          { class: "arts" },
          h("dt", { class: "sr" }, "artifacts"),
          h("dd", null, sourceIcon("artifact", "artifacts"), ...arts.map((a) => h("a", { class: "art", href: a.url, target: "_blank", rel: "noopener", "data-art": a.id, title: `${a.kind === "page" ? "codex page" : `${a.file ? `${rel(a.file)} · ` : ""}version ${a.version}`} · opens beside this thread; cmd-click opens ${a.kind === "page" ? "chatgpt.com" : "claude.ai"}` }, a.title))),
        )
      : "",
    threadsCell(),
    agentsCell(),
    cell("turns", `${tx.turns} ${tx.turns === 1 ? "turn" : "turns"}`),
    cell("tool calls", `${tx.steps} ${tx.steps === 1 ? "tool call" : "tool calls"}`),
    h(
      "div",
      { class: "status", "data-state": streamUp ? (live ? "live" : "idle") : "offline" },
      h("dt", { class: "sr" }, "status"),
      h("dd", { class: live ? "live" : "", title: stamp(meta.updatedAt) }, streamUp ? (live ? "live" : `idle ${age(meta.updatedAt)}`) : "disconnected"),
    ),
  )
  if (wasLive && !live) tx.refresh()
  wasLive = live
  renderDock()
}

let activity: Activity | undefined
let planShut = store.get("plan") === "shut"

function renderDock() {
  const stick = follow && atBottom()
  const items = meta && streamUp ? tx.list() : []
  const now = Date.now()
  const recent = !!meta && now - meta.updatedAt < TURN_MS
  activity = meta && recent ? activityOf(items, meta.updatedAt, meta.cwd) : undefined
  const steps = activity || isLive() ? planOf(items) : []
  const nodes: Node[] = []
  if (steps.length) {
    const done = steps.filter((s) => s.status === "completed").length
    const head = h("button", { type: "button", class: "plan-head", "aria-expanded": String(!planShut), title: planShut ? "show the task list" : "fold the task list" }, h("span", null, "tasks"), h("span", { class: "plan-count" }, `${done}/${steps.length}`))
    head.addEventListener("click", () => {
      planShut = !planShut
      store.set("plan", planShut ? "shut" : "open")
      renderDock()
    })
    nodes.push(head)
    const shown = planShut ? steps.filter((s) => s.status === "in_progress") : steps
    if (shown.length) nodes.push(h("ol", { class: "plan" }, ...shown.map((s) => h("li", { "data-status": s.status }, h("span", { class: "sr" }, `${s.status.replace("_", " ")}: `), s.text))))
  }
  if (activity) nodes.push(h("p", { class: "doing" }, h("span", { class: "live" }, activity.verb), activity.detail ? h("span", { class: "doing-detail" }, activity.detail) : "", h("span", { class: "doing-time", id: "doing-time" }, elapsed(now - activity.since))))
  dock.hidden = !nodes.length
  dock.replaceChildren(h("div", { class: "dock-in" }, ...nodes))
  stage.style.setProperty("--dock", `${dock.hidden ? 0 : dock.offsetHeight}px`)
  if (stick) scroll.scrollTop = scroll.scrollHeight
}

const atBottom = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 96

function toBottom() {
  scroll.scrollTop = scroll.scrollHeight
  unseen = 0
  latest.hidden = true
}

function arrived(items: Item[]) {
  const stick = follow && atBottom()
  tx.upsert(items)
  toc.refresh()
  if (stick) return toBottom()
  if (atBottom()) return
  unseen += items.length
  latest.textContent = `${unseen} new`
  latest.hidden = false
}

function close() {
  pick(undefined)
  panel.sessionChanged()
  stream?.close()
  stream = undefined
  streamUp = false
  meta = undefined
  unseen = 0
  latest.hidden = true
}

function open(next: { source: Source; id: string }, query?: string) {
  if (current && keyOf(current) === keyOf(next) && stream) {
    if (query && meta) openSearch(query)
    return
  }
  close()
  current = next
  pendingFind = query
  tx.openRuns.clear()
  tx.openSteps.clear()
  agentsAll = false
  paintControls()
  setRail(false)
  renderRail()
  mount.replaceChildren()
  state.replaceChildren()
  const waiting = setTimeout(() => {
    if (!meta) state.replaceChildren(h("p", null, "reading the transcript"))
  }, 300)
  const es = new EventSource(`${BASE}/api/stream/${next.source}/${encodeURIComponent(next.id)}`)
  stream = es
  es.addEventListener("open", () => {
    streamUp = true
  })
  es.addEventListener("snapshot", (event) => {
    clearTimeout(waiting)
    const snap: Snapshot = JSON.parse((event as MessageEvent).data)
    const first = !meta
    const top = scroll.scrollTop
    meta = snap.meta
    paintOpen()
    if (meta && current && meta.id !== current.id && meta.source === current.source && !current.id.startsWith("/")) {
      current = { source: current.source, id: meta.id }
      history.replaceState(null, "", hrefOf(current))
      renderRail()
    }
    streamUp = true
    performance.mark("transcripts:reset")
    tx.reset(snap.items)
    if (expanded) tx.expand(true)
    performance.measure("transcripts:render", "transcripts:reset")
    if (!mount.contains(tx.el)) mount.replaceChildren(tx.el)
    toc.refresh()
    renderBar()
    if (first) toBottom()
    else scroll.scrollTop = top
    if (first && pendingFind) openSearch(pendingFind)
    else if (first) search.sessionChanged()
    else search.refresh()
    pendingFind = undefined
    if (first && pendingAgent && current && pendingAgent.owner === current.id) panel.open({ kind: "agent", agent: pendingAgent.agent, title: pendingAgent.title })
    if (first) pendingAgent = undefined
  })
  es.addEventListener("upsert", (event) => {
    arrived(JSON.parse((event as MessageEvent).data).items)
    renderBar()
    search.refresh()
  })
  es.addEventListener("meta", (event) => {
    meta = JSON.parse((event as MessageEvent).data)
    renderBar()
  })
  es.addEventListener("error", () => {
    clearTimeout(waiting)
    streamUp = false
    if (stream !== es) return
    if (es.readyState === EventSource.CLOSED && online) {
      close()
      show("transcript not found", h("p", null, `no ${next.source} session has the id ${next.id}. it may have been deleted, or it lives on another machine.`))
    } else if (meta) renderBar()
    else if (!online) showOffline()
  })
}

async function lookup(q: string) {
  try {
    const { hit }: { hit: { source: Source; id: string } | null } = await get(`resolve?q=${encodeURIComponent(q)}`)
    if (!hit) throw new Error("no match")
    find.value = ""
    searchContent()
    location.hash = hrefOf(hit)
  } catch {
    close()
    current = undefined
    renderRail()
    if (online) show("nothing to open", h("p", null, `“${q}” is not a session id on this machine and not a path to a transcript file. ids match from their first four characters; paths end in .jsonl or .db.`))
    else showOffline()
  }
}

function route() {
  const hash = location.hash
  const session = /^#\/(claude|argon|codex)\/([^?]+)(?:\?find=(.*))?$/.exec(hash)
  if (session) return open({ source: session[1] as Source, id: decodeURIComponent(session[2]) }, session[3] ? decodeURIComponent(session[3]) : undefined)
  if (hash.startsWith("#q=")) return void lookup(decodeURIComponent(hash.slice(3)))
  close()
  current = undefined
  document.title = "transcripts"
  renderRail()
  if (online) showIdle()
  else showOffline()
  setRail(true)
}

function connect() {
  listStream?.close()
  const es = new EventSource(`${BASE}/api/sessions/stream`)
  listStream = es
  es.addEventListener("devices", (event) => {
    const states: { name: string; syncedAt?: number; error?: string }[] = JSON.parse((event as MessageEvent).data)
    deviceNames = states.map((d) => d.name)
    deviceNotes = new Map(states.map((d) => [d.name, d.error ? `last pull failed: ${d.error}` : d.syncedAt ? `pulled ${stamp(d.syncedAt)}` : "not pulled yet"]))
    renderDevices()
    renderRail()
  })
  es.addEventListener("sessions", (event) => {
    const delta: SessionsDelta & { full?: boolean } = JSON.parse((event as MessageEvent).data)
    if (delta.full) sessions.clear()
    for (const m of delta.upsert) sessions.set(keyOf(m), m)
    for (const key of delta.remove) {
      sessions.delete(key)
      rows.delete(key)
    }
    const first = !online
    online = true
    renderRail()
    if (first) route()
  })
  es.addEventListener("error", () => {
    online = false
    renderRail()
    if (!meta) showOffline()
    else wake()
  })
}

function appLink(): { href: string; app: string } | undefined {
  if (!current) return
  const id = current.id.startsWith("/") ? meta?.id : current.id
  if (!id) return
  const known = sessions.get(`${current.source}/${id}`)
  if (known?.device) return
  if (current.source === "claude") return { app: "Claude", href: known?.app ? `claude://code/${known.app}` : `claude://resume?session=${encodeURIComponent(id)}` }
  if (current.source === "codex") return { app: "Codex", href: `codex://threads/${encodeURIComponent(id)}` }
}

function paintOpen() {
  const link = appLink()
  openButton.disabled = !link
  openButton.dataset.href = link?.href ?? ""
  openButton.title = link ? `open this thread in the ${link.app} desktop app` : current ? "this thread has no desktop app on this machine" : "open this thread in its desktop app"
}

function paintControls() {
  followButton.setAttribute("aria-pressed", String(follow))
  expandButton.setAttribute("aria-pressed", String(expanded))
  thinkButton.setAttribute("aria-pressed", String(think))
  themeButton.textContent = theme
  paintOpen()
  document.body.dataset.think = think ? "on" : "off"
  if (theme === "auto") delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = theme
}

function toggleFollow() {
  follow = !follow
  store.set("follow", follow ? "on" : "off")
  paintControls()
  if (follow) toBottom()
}

function toggleExpand() {
  expanded = !expanded
  store.set("expand", expanded ? "on" : "off")
  tx.expand(expanded)
  paintControls()
}

function toggleThink() {
  think = !think
  store.set("think", think ? "on" : "off")
  paintControls()
}

function turn(direction: 1 | -1, times: number) {
  const turns = [...tx.el.querySelectorAll<HTMLElement>(":scope > .turn")]
  const { scrollTop } = scroll
  const top = scroll.getBoundingClientRect().top
  const inset = Number.parseFloat(getComputedStyle(scroll).scrollPaddingTop) || 0
  const limit = scroll.scrollHeight - scroll.clientHeight
  const stops = turns.map((el, i) => i === 0 ? 0 : Math.min(limit, scrollTop + el.getBoundingClientRect().top - top - inset))
  const from = direction > 0 ? stops.findIndex((y) => y > scrollTop + 1) : stops.findLastIndex((y) => y < scrollTop - 1)
  const target = from < 0 ? undefined : stops[Math.min(stops.length - 1, Math.max(0, from + direction * (times - 1)))]
  if (target !== undefined) scroll.scrollTop = target
  else if (direction > 0) toBottom()
}

const blocks = () => [...tx.el.querySelectorAll<HTMLElement>(":scope > .turn > .turn-body > :is(.prompt, .prose, .run, .rule)")]

function selection() {
  if (!picked?.isConnected) return undefined
  const from = picked.dataset.from ?? picked.dataset.id
  if (!from) return undefined
  const steps = Number(picked.dataset.steps ?? 0)
  const kind = picked.matches(".run") ? `${steps} ${steps === 1 ? "step" : "steps"}` : picked.matches(".prompt") ? "prompt" : picked.matches(".prose") ? "reply" : "note"
  return { from, to: picked.dataset.to ?? from, label: `turn ${picked.closest<HTMLElement>(".turn")?.dataset.turn ?? "?"} · ${kind}` }
}

function pick(el: HTMLElement | undefined) {
  if (picked === el) return
  picked?.classList.remove("picked")
  picked = el
  el?.classList.add("picked")
  el?.scrollIntoView({ block: "nearest" })
  search.selectionChanged()
}

function move(direction: 1 | -1, times: number) {
  const all = blocks()
  if (!all.length) return
  let at = picked?.isConnected ? all.indexOf(picked) : -1
  if (at < 0) {
    const view = scroll.getBoundingClientRect()
    at = all.findIndex((el) => el.getBoundingClientRect().bottom > view.top + 8)
    if (at < 0) at = all.length - 1
    times--
  }
  pick(all[Math.min(all.length - 1, Math.max(0, at + direction * times))])
}

function openSearch(query?: string) {
  panel.open({ kind: "search" })
  search.focus(query, query !== undefined ? "session" : selection() ? "block" : undefined)
}

function pane(): HTMLElement {
  const active = document.activeElement
  const side = $("side-body")
  if (active && side.contains(active) && !active.closest(".seek")) return side
  if (active && list.contains(active)) return list
  return scroll
}

followButton.addEventListener("click", toggleFollow)
expandButton.addEventListener("click", toggleExpand)
thinkButton.addEventListener("click", toggleThink)
copyButton.addEventListener("click", () => current && flash(copyButton, current.id, "copy"))
openButton.addEventListener("click", () => {
  const link = appLink()
  if (link) location.href = link.href
})
themeButton.addEventListener("click", () => {
  theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length]
  store.set("theme", theme)
  paintControls()
})
latest.addEventListener("click", toBottom)
$("back").addEventListener("click", () => setRail(true))
scroll.addEventListener("scroll", () => {
  if (atBottom()) {
    unseen = 0
    latest.hidden = true
  }
}, { passive: true })

find.value = store.get("find") ?? ""
find.addEventListener("input", () => {
  searchContent()
  renderRail()
})
find.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    find.value = ""
    searchContent()
    renderRail()
    return
  }
  if (event.key !== "Enter") return
  const q = find.value.trim()
  if (!q) return
  const hits = visible()
  if (hits.length && !/^[~/]/.test(q)) location.hash = rows.get(keyOf(hits[0]))?.getAttribute("href") ?? hrefOf(hits[0])
  else void lookup(q)
})

function renderDevices() {
  const box = $("devices")
  if (device !== "all" && device !== "local" && !deviceNames.includes(device)) device = "all"
  box.hidden = !deviceNames.length
  box.style.setProperty("--cols", String(deviceNames.length + 2))
  box.replaceChildren(
    ...["all", "local", ...deviceNames].map((name) =>
      h("button", { type: "button", "data-device": name, "aria-pressed": String(name === device), title: name === "all" ? "sessions on every device" : name === "local" ? "sessions on this machine" : `sessions on ${name}; ${deviceNotes.get(name) ?? ""}` }, name === "all" ? "any" : name),
    ),
  )
}

$("devices").addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-device]")
  if (!button) return
  device = button.dataset.device ?? "all"
  store.set("device", device)
  renderDevices()
  renderRail()
})

$("sources").addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-source]")
  if (!button) return
  source = button.dataset.source as Source | "all"
  store.set("source", source)
  paintSources()
  renderRail()
})

document.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement
  const typing = !!target.closest("input, textarea, select, [contenteditable]")
  const ready = !!current && !!meta
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f" && ready) {
    event.preventDefault()
    return openSearch()
  }
  if (event.ctrlKey && !event.metaKey && !event.altKey && !typing && ready && (event.key === "d" || event.key === "u")) {
    event.preventDefault()
    const area = pane()
    return area.scrollBy({ top: (event.key === "d" ? 1 : -1) * area.clientHeight * 0.5 })
  }
  if (event.metaKey || event.ctrlKey || event.altKey || typing) return
  if (event.key === "Escape" && !keymap.matches(":popover-open")) {
    if (picked) {
      event.preventDefault()
      return pick(undefined)
    }
    if (panel.isOpen()) {
      event.preventDefault()
      return panel.close()
    }
    return
  }
  if (event.key === "?") {
    event.preventDefault()
    return keymap.togglePopover()
  }
  if (keymap.matches(":popover-open")) return
  if (/^[0-9]$/.test(event.key) && (count || event.key !== "0")) {
    count += event.key
    return
  }
  const times = Math.min(999, Number(count) || 1)
  count = ""
  const twice = event.key === "g" && Date.now() - leader < 700
  leader = event.key === "g" && !twice ? Date.now() : 0
  if (event.key === "s") {
    event.preventDefault()
    setRail(true)
    find.focus()
    return find.select()
  }
  if (!ready) return
  const area = pane()
  const line = 48 * times
  const actions: Record<string, () => void> = {
    j: () => area.scrollBy({ top: line }),
    k: () => area.scrollBy({ top: -line }),
    d: () => area.scrollBy({ top: area.clientHeight * 0.5 * times }),
    u: () => area.scrollBy({ top: -area.clientHeight * 0.5 * times }),
    g: () => {
      if (twice) area.scrollTo({ top: 0 })
    },
    G: () => (area === scroll ? toBottom() : area.scrollTo({ top: area.scrollHeight })),
    "}": () => turn(1, times),
    "{": () => turn(-1, times),
    "]": () => move(1, times),
    "[": () => move(-1, times),
    Enter: () => picked?.querySelector<HTMLButtonElement>(":scope > .run-head, :scope > .tree > .node > button.step-head")?.click(),
    "/": () => openSearch(),
    n: () => search.step(1),
    N: () => search.step(-1),
    e: toggleExpand,
    f: toggleFollow,
    t: toggleThink,
  }
  const action = actions[event.key]
  if (!action || (event.key === "Enter" && (!picked || target.closest("button, a")))) return
  event.preventDefault()
  action()
})

document.addEventListener(
  "click",
  (event) => {
    if (!event.altKey) return
    const block = (event.target as HTMLElement).closest<HTMLElement>(".turn-body > :is(.prompt, .prose, .run, .rule)")
    if (!block || !tx.el.contains(block)) return
    event.preventDefault()
    event.stopPropagation()
    pick(block === picked ? undefined : block)
  },
  true,
)

document.addEventListener("click", (event) => {
  const origin = event.target as HTMLElement
  const noteLink = origin.closest<HTMLElement>(".notelink")
  if (noteLink) {
    return panel.open({ kind: "note", target: noteLink.dataset.note ?? "", anchor: noteLink.dataset.anchor, from: noteLink.closest<HTMLElement>("[data-path]")?.dataset.path })
  }
  const sub = origin.closest<HTMLAnchorElement>("a.sess[data-agent]")
  if (sub && !event.metaKey && !event.ctrlKey) {
    const want = { owner: sub.dataset.owner ?? "", agent: sub.dataset.agent ?? "", title: sub.title }
    if (current && current.id === want.owner && meta) {
      event.preventDefault()
      setRail(false)
      return panel.open({ kind: "agent", agent: want.agent, title: want.title })
    }
    pendingAgent = want
    return
  }
  const parent = event.shiftKey ? origin.closest<HTMLElement>(".sess[aria-expanded]") : null
  if (parent) {
    event.preventDefault()
    return toggleKids(parent.dataset.key ?? "")
  }
  const art = origin.closest<HTMLElement>(".sess-art .art")
  if (art) {
    event.preventDefault()
    window.open(art.dataset.href, "_blank", "noopener")
    return
  }
  const raw = origin.closest<HTMLElement>(".turn-raw")
  if (raw && tx.el.contains(raw)) return panel.open({ kind: "raw", turn: Number(raw.dataset.turn) })
  const agent = origin.closest<HTMLElement>(".agent-open, a[data-agent]")
  const shown = origin.closest<HTMLAnchorElement>(".arts a[data-art]")
  if (shown && current && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
    const artifact = (sessions.get(keyOf(current))?.artifacts ?? meta?.artifacts)?.find((a) => a.id === shown.dataset.art)
    if (artifact) {
      event.preventDefault()
      return panel.open({ kind: "artifact", source: current.source, id: current.id, artifact })
    }
  }
  const thread = origin.closest<HTMLElement>("[data-thread]")
  if (thread && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
    const key = thread.dataset.thread ?? ""
    const m = sessions.get(key)
    const [from, ...rest] = key.split("/")
    if (m || thread.matches("button, .prompt-from")) {
      event.preventDefault()
      return panel.open({ kind: "session", source: m?.source ?? from, id: m?.id ?? rest.join("/"), title: m?.title ?? "thread" })
    }
  }
  if (origin.closest("[data-more=agents]")) {
    agentsAll = true
    return renderBar()
  }
  if (agent) {
    event.preventDefault()
    return panel.open({ kind: "agent", agent: agent.dataset.agent ?? "", title: agent.dataset.title ?? "" })
  }
  const link = origin.closest<HTMLAnchorElement>("a[data-jump]")
  if (!link) return
  event.preventDefault()
  const target = document.getElementById(link.dataset.jump ?? "")
  if (!target) return
  target.scrollIntoView({ block: "center" })
  if (!target.matches("a")) target.tabIndex = -1
  target.focus({ preventScroll: true })
  target.classList.remove("fresh")
  void target.offsetWidth
  target.classList.add("fresh")
})

window.addEventListener("hashchange", route)
setInterval(() => {
  renderRail()
  if (meta) renderBar()
}, 10_000)
setInterval(() => {
  const cell = document.getElementById("doing-time")
  if (cell && activity) cell.textContent = elapsed(Date.now() - activity.since)
}, 1000)

paintControls()
paintSources()
if (find.value) searchContent()
connect()
setTimeout(() => {
  if (!online) {
    renderRail()
    showOffline()
  }
}, 1200)

archiveToggle.addEventListener("click", () => {
  showArchived = !showArchived
  store.set("archived", showArchived ? "on" : "off")
  renderRail()
})
