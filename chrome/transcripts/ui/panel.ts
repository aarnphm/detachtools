import type { Note } from "../server/notes"
import type { Artifact, Snapshot } from "../server/types"
import { h } from "./dom"
import { note as renderNote } from "./render"
import { rel, stamp } from "./tools"
import { type Host, Transcript } from "./transcript"

export type View = { kind: "note"; target: string; anchor?: string; from?: string } | { kind: "agent"; agent: string; title: string } | { kind: "session"; source: string; id: string; title: string } | { kind: "artifact"; source: string; id: string; artifact: Artifact } | { kind: "raw"; turn: number } | { kind: "search" }

export interface PanelHost extends Host {
  base: string
  copy(button: HTMLButtonElement, text: string, rest: string): void
  search: { el: HTMLElement; hidden(): void }
  raw(turn: number): { id: string; who: "prompt" | "reply"; text: string }[]
}

export function setupPanel(host: PanelHost) {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
  const side = $("side")
  const title = $("side-title")
  const sub = $("side-sub")
  const body = $("side-body")
  const back = $<HTMLButtonElement>("side-back")
  const copy = $<HTMLButtonElement>("side-copy")
  const stack: View[] = []
  let current: View | undefined
  let copyText = ""
  let stream: EventSource | undefined
  let seq = 0

  function head(name: string, detail: string, text: string) {
    title.textContent = name
    title.title = name
    sub.textContent = detail
    sub.title = detail
    copyText = text
    back.disabled = !stack.length
  }

  function message(heading: string, ...lines: string[]) {
    body.replaceChildren(h("div", { class: "side-state" }, h("p", { class: "side-lead" }, heading), ...lines.map((line) => h("p", { class: "quiet" }, line))))
  }

  async function showNote(view: Extract<View, { kind: "note" }>) {
    const mine = ++seq
    head(view.target, "", view.target)
    const waiting = setTimeout(() => mine === seq && message("reading the note"), 300)
    const query = new URLSearchParams({ target: view.target, cwd: host.cwd() ?? "", from: view.from ?? "" })
    let found: { note: Note | null; tried: string[] }
    try {
      found = await host.get(`note?${query}`)
    } catch {
      clearTimeout(waiting)
      if (mine === seq) message("the server did not answer", "the note could not be read. try again when the server is running.")
      return
    }
    clearTimeout(waiting)
    if (mine !== seq) return
    if (!found.note) {
      head(view.target, "not found", view.target)
      return message(`no note named “${view.target}”`, "looked for:", ...found.tried.map((path) => rel(path, host.cwd())))
    }
    const file = found.note
    const { body: content, props } = renderNote(file.text)
    head(file.title, `${rel(file.path, host.cwd())} · ${stamp(file.updatedAt)}`, file.path)
    const article = h("article", { class: "prose", "data-path": file.path })
    if (props.length) article.append(h("dl", { class: "props" }, ...props.flatMap(([key, value]) => [h("dt", null, key), h("dd", null, value)])))
    const lead = content.firstElementChild
    if (lead?.tagName === "H3" && lead.textContent?.trim() === file.title) lead.remove()
    article.append(content)
    body.replaceChildren(article)
    const wanted = view.anchor?.toLowerCase()
    const heading = wanted ? [...article.querySelectorAll<HTMLElement>("h3, h4, h5, h6")].find((el) => el.textContent?.trim().toLowerCase() === wanted) : undefined
    if (heading) heading.scrollIntoView({ block: "start" })
    else body.scrollTop = 0
  }

  function showAgent(view: Extract<View, { kind: "agent" | "session" }>) {
    const mine = ++seq
    const whole = view.kind === "session"
    const ref = whole ? { source: view.source, id: view.id } : host.ref()
    const label = whole ? `${view.source} thread ${view.id.slice(0, 8)}` : `subagent ${view.agent}`
    const text = whole ? view.id : view.agent
    head(view.title || "subagent", label, text)
    if (!ref) return message("no session is open")
    const tx = whole ? new Transcript({ ...host, ref: () => ref }) : new Transcript(host, view.agent)
    const es = new EventSource(`${host.base}/api/stream/${ref.source}/${encodeURIComponent(ref.id)}${whole ? "" : `?agent=${encodeURIComponent(view.agent)}`}`)
    stream = es
    message(whole ? "reading the thread" : "reading the subagent transcript")
    es.addEventListener("snapshot", (event) => {
      if (mine !== seq) return
      const snap: Snapshot = JSON.parse((event as MessageEvent).data)
      tx.reset(snap.items)
      body.replaceChildren(tx.el)
      head(view.title || "subagent", [label, snap.meta.model, `${tx.turns} ${tx.turns === 1 ? "turn" : "turns"}`, `${tx.steps} tool calls`].filter(Boolean).join(" · "), text)
    })
    es.addEventListener("upsert", (event) => {
      if (mine !== seq) return
      const near = body.scrollHeight - body.scrollTop - body.clientHeight < 96
      tx.upsert(JSON.parse((event as MessageEvent).data).items)
      if (near) body.scrollTop = body.scrollHeight
    })
    es.addEventListener("error", () => {
      if (mine !== seq || es.readyState !== EventSource.CLOSED) return
      if (whole) message("the thread is not on disk", "its transcript was not found in the session stores.")
      else message("the subagent transcript is not on disk", "the step ran, but its transcript file was not found beside the session.")
    })
  }

  async function showArtifact(view: Extract<View, { kind: "artifact" }>) {
    const mine = ++seq
    const a = view.artifact
    const page = a.kind === "page"
    const where = page ? "chatgpt.com" : "claude.ai"
    const detail = page ? "codex page" : `artifact · version ${a.version}`
    const open = () => h("p", { class: "side-open" }, h("a", { href: a.url, target: "_blank", rel: "noopener" }, `open on ${where}`))
    head(a.title, detail, a.url)
    const waiting = setTimeout(() => mine === seq && message(page ? "reading the page" : "reading the artifact"), 300)
    let found: { kind: "html"; src: string } | { kind: "markdown"; title: string; text: string } | { kind: "none"; reason: string }
    try {
      found = await host.get(`artifact?${new URLSearchParams({ source: view.source, id: view.id, artifact: a.id })}`)
    } catch {
      found = { kind: "none", reason: "the server did not answer" }
    }
    clearTimeout(waiting)
    if (mine !== seq) return
    if (found.kind === "html") {
      head(a.title, `${detail} · local copy of the published file`, a.url)
      body.replaceChildren(open(), h("iframe", { class: "side-frame", src: `${host.base}${found.src}`, sandbox: "allow-scripts allow-popups", title: a.title, referrerpolicy: "no-referrer" }))
      body.classList.add("framed")
    } else if (found.kind === "markdown") {
      head(a.title, `${detail} · as this session created it`, a.url)
      const article = h("article", { class: "prose" })
      article.append(renderNote(found.text).body)
      body.replaceChildren(open(), article)
      body.scrollTop = 0
    } else {
      body.replaceChildren(h("div", { class: "side-state" }, h("p", { class: "side-lead" }, page ? "the page cannot be shown here" : "the artifact cannot be shown here"), h("p", { class: "quiet" }, found.reason), open()))
    }
  }

  function showRaw(view: Extract<View, { kind: "raw" }>) {
    seq++
    const parts = host.raw(view.turn)
    const name = `turn ${String(view.turn).padStart(2, "0")}`
    const all = parts.map((part) => part.text.trim()).join("\n\n")
    const replies = parts.filter((part) => part.who === "reply").length
    const detail = ["markdown source", parts.length > replies ? "prompt" : "", replies ? `${replies} ${replies === 1 ? "reply" : "replies"}` : "", `${all.length.toLocaleString()} characters`]
    head(name, detail.filter(Boolean).join(" · "), all)
    copy.disabled = !parts.length
    if (!parts.length) return message("this turn has no text", "it holds tool steps only.")
    let reply = 0
    body.replaceChildren(
      h(
        "div",
        { class: "raw" },
        ...parts.map((part) => {
          const one = h("button", { type: "button", class: "lone w-copy" }, "copy")
          one.addEventListener("click", () => host.copy(one, part.text.trim(), "copy"))
          const label = part.who === "prompt" ? "prompt" : replies > 1 ? `reply ${++reply}` : "reply"
          return h("section", { class: "raw-part", "data-id": part.id }, h("div", { class: "raw-head" }, h("span", null, label), one), h("pre", { class: "pre", tabindex: 0 }, part.text.trim()))
        }),
      ),
    )
    body.scrollTop = 0
  }

  function show(view: View) {
    stream?.close()
    stream = undefined
    if (current?.kind === "search" && view.kind !== "search") host.search.hidden()
    current = view
    body.classList.remove("framed")
    side.hidden = false
    copy.disabled = view.kind === "search"
    if (view.kind === "note") void showNote(view)
    else if (view.kind === "agent" || view.kind === "session") showAgent(view)
    else if (view.kind === "artifact") void showArtifact(view)
    else if (view.kind === "raw") showRaw(view)
    else {
      seq++
      head("search", "", "")
      body.replaceChildren(host.search.el)
    }
  }

  function open(view: View) {
    if (view.kind === "search" && current?.kind === "search" && !side.hidden) return
    if (current && !side.hidden) stack.push(current)
    show(view)
    if (view.kind !== "search") body.focus({ preventScroll: true })
  }

  function close() {
    if (side.hidden) return
    if (current?.kind === "search") host.search.hidden()
    seq++
    stream?.close()
    stream = undefined
    stack.length = 0
    current = undefined
    side.hidden = true
    body.replaceChildren()
  }

  back.addEventListener("click", () => {
    const previous = stack.pop()
    if (previous) show(previous)
  })
  copy.addEventListener("click", () => host.copy(copy, copyText, "copy"))
  $("side-close").addEventListener("click", close)

  return {
    open,
    close,
    isOpen: () => !side.hidden,
    detail(text: string) {
      if (current?.kind === "search") sub.textContent = text
    },
    sessionChanged() {
      stack.length = 0
      back.disabled = true
      if (current?.kind !== "search") close()
    },
  }
}
