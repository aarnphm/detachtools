import {
  call,
  KINDS,
  nextReview,
  onEvent,
  onHostState,
  quoteMarkdown,
  SYNC_INIT,
  SYNC_LABEL,
  srcWithoutHash,
  syncStatus,
  viewerUrl,
} from "../web/marks-client.js";

const PAGE = 50;
const GROUP_PAGE = 200;
const INSTALL = "bun host/install.ts --browsers chrome,helium";
const DAY_MS = 86_400_000;
const VIEWS = ["stream", "questions", "review"];

const $ = (id) => document.getElementById(id);

const fill = (node, ...children) =>
  node.replaceChildren(...children.flat(Infinity).filter((child) => child != null && child !== false));

// h("a", { class: "x", href, text }, ...children): children are nodes or strings, strings become text nodes.
const h = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "data") Object.assign(node.dataset, value);
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) if (child != null && child !== false) node.append(child);
  return node;
};

const state = {
  view: "stream",
  kind: "",
  doc: "",
  q: "",
  docs: [],
  docMap: new Map(),
  marks: [],
  cursor: null,
  done: false,
  loading: false,
  error: null,
  gen: 0,
  selected: null,
  review: { list: [], index: 0, revealed: false, more: false, loading: false },
  due: null,
  host: { state: "idle", detail: "", db: "", version: "" },
  download: null,
  flash: "",
  pending: "",
  sync: null,
  joined: new Map(),
};

/* ---------- time ---------- */

const pad = (n) => String(n).padStart(2, "0");
const day = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const ago = (ms) => {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 60) return `${Math.floor(s / 86400)}d`;
  return day(ms);
};
const inDays = (ms) => {
  const days = Math.round((ms - Date.now()) / DAY_MS);
  return days <= 0 ? "today" : `in ${days} d`;
};

/* ---------- markdown: DOM only, never innerHTML ---------- */

const INLINE =
  /`([^`\n]+)`|\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*(?=\S)([^\n]+?)\*\*|__(?=\S)([^\n]+?)__|\*(?=[^\s*])([^*\n]+?)\*|(?<![\p{L}\p{N}])_(?=[^\s_])([^_\n]+?)_(?![\p{L}\p{N}])|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"])/gu;
const SAFE_HREF = /^(https?:|mailto:|file:)/i;

function inline(text, parent) {
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) parent.append(text.slice(last, m.index));
    last = m.index + m[0].length;
    const [, code, wiki, alias, label, href, strong1, strong2, em1, em2, bare] = m;
    if (code != null) parent.append(h("code", { text: code }));
    else if (wiki != null) {
      parent.append(h("a", { class: "wikilink", role: "link", "aria-disabled": "true", title: `[[${wiki}]]`, text: alias ?? wiki }));
    } else if (label != null) {
      if (SAFE_HREF.test(href)) {
        const a = h("a", { href, target: "_blank", rel: "noopener noreferrer" });
        inline(label, a);
        parent.append(a);
      } else parent.append(m[0]);
    } else if (strong1 != null || strong2 != null) {
      const b = h("strong");
      inline(strong1 ?? strong2, b);
      parent.append(b);
    } else if (em1 != null || em2 != null) {
      const i = h("em");
      inline(em1 ?? em2, i);
      parent.append(i);
    } else if (bare != null) parent.append(h("a", { href: bare, target: "_blank", rel: "noopener noreferrer", text: bare }));
  }
  if (last < text.length) parent.append(text.slice(last));
  return parent;
}

// A paragraph keeps single newlines as line breaks, the way the garden and Obsidian show notes.
const paragraph = (lines, tag = "p") => {
  const node = h(tag);
  lines.forEach((line, i) => {
    if (i) node.append(h("br"));
    inline(line, node);
  });
  return node;
};

const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const QUOTE = /^\s*>\s?(.*)$/;
const HEADING = /^\s*(#{1,6})\s+(.*)$/;
const startsBlock = (line) => FENCE.test(line) || ITEM.test(line) || QUOTE.test(line) || HEADING.test(line);

function list(lines, i) {
  let top = null;
  const stack = [];
  while (i < lines.length) {
    const m = lines[i].match(ITEM);
    if (!m) {
      const last = stack.at(-1)?.li;
      if (last && /^\s+\S/.test(lines[i])) {
        last.append(h("br"));
        inline(lines[i].trim(), last);
        i++;
        continue;
      }
      break;
    }
    const indent = m[1].replace(/\t/g, "  ").length;
    const ordered = /\d/.test(m[2]);
    while (stack.length > 1 && indent < stack.at(-1).indent) stack.pop();
    const sameLevel = stack.length && indent <= stack.at(-1).indent;
    if (sameLevel && ordered !== (stack.at(-1).el.tagName === "OL")) {
      if (stack.length === 1) break;
      stack.pop();
    }
    if (!stack.length || indent > stack.at(-1).indent) {
      const el = h(ordered ? "ol" : "ul");
      if (stack.length) (stack.at(-1).li ?? stack.at(-1).el).append(el);
      else top = el;
      stack.push({ indent, el, li: null });
    }
    const li = inline(m[3], h("li"));
    stack.at(-1).el.append(li);
    stack.at(-1).li = li;
    i++;
  }
  return [top, i];
}

export function markdown(src) {
  const frag = document.createDocumentFragment();
  const lines = String(src ?? "").replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = line.match(FENCE);
    if (fence) {
      const body = [];
      i++;
      while (i < lines.length && !(lines[i].trim().startsWith(fence[1][0].repeat(3)) && FENCE.test(lines[i]))) body.push(lines[i++]);
      i++;
      frag.append(h("pre", {}, h("code", { data: fence[2] ? { lang: fence[2] } : {}, text: body.join("\n") })));
      continue;
    }
    if (ITEM.test(line)) {
      const [node, next] = list(lines, i);
      frag.append(node);
      i = next;
      continue;
    }
    if (QUOTE.test(line)) {
      const inner = [];
      while (i < lines.length && QUOTE.test(lines[i])) inner.push(lines[i++].match(QUOTE)[1]);
      frag.append(h("blockquote", {}, markdown(inner.join("\n"))));
      continue;
    }
    const heading = line.match(HEADING);
    if (heading) {
      frag.append(paragraph([heading[2]], "h4"));
      i++;
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && (!para.length || !startsBlock(lines[i]))) para.push(lines[i++]);
    frag.append(paragraph(para));
  }
  return frag;
}

/* ---------- host ---------- */

const query = (args) => call("marks.query", args);

const filters = () => {
  const args = {};
  if (state.q.trim()) args.q = state.q.trim();
  if (state.doc) args.doc = state.doc;
  if (state.kind) args.kind = state.kind;
  return args;
};

const listArgs = () => {
  const args = filters();
  if (state.view === "questions") args.kind = "question";
  args.limit = state.view === "questions" ? GROUP_PAGE : PAGE;
  if (state.cursor) args.cursor = state.cursor;
  return args;
};

async function loadDocs() {
  try {
    const { docs } = await call("docs.list");
    state.docs = docs;
    state.docMap = new Map(docs.map((d) => [d.doc, d]));
  } catch (error) {
    if (error.code !== "offline") state.error = error;
  }
  renderDocs();
  renderContext();
}

async function loadMore(reset) {
  if (state.view === "review") return loadReview();
  if (reset) {
    state.gen++;
    state.marks = [];
    state.cursor = null;
    state.done = false;
    state.error = null;
    state.loading = false;
  }
  if (state.loading || state.done) return;
  const gen = state.gen;
  state.loading = true;
  renderStatus();
  try {
    const reply = await query(listArgs());
    if (gen !== state.gen) return;
    state.marks.push(...reply.marks);
    state.cursor = reply.cursor ?? null;
    state.done = !reply.cursor;
  } catch (error) {
    if (gen !== state.gen) return;
    state.error = error;
    state.done = true;
  }
  state.loading = false;
  renderList();
  renderContext();
  queueMicrotask(fillViewport);
}

async function refreshDue() {
  const gen = state.gen;
  try {
    const reply = await query({ ...filters(), due: true, limit: GROUP_PAGE });
    if (gen !== state.gen && state.view !== "review") return;
    state.due = { n: reply.marks.length, more: Boolean(reply.cursor) };
  } catch {
    state.due = null;
  }
  renderControls();
}

async function loadReview() {
  const gen = ++state.gen;
  state.review = { list: [], index: 0, revealed: false, more: false, loading: true };
  state.error = null;
  renderList();
  try {
    const reply = await query({ ...filters(), due: true, limit: GROUP_PAGE });
    if (gen !== state.gen) return;
    state.review = { list: reply.marks, index: 0, revealed: false, more: Boolean(reply.cursor), loading: false };
    state.due = { n: reply.marks.length, more: Boolean(reply.cursor) };
  } catch (error) {
    if (gen !== state.gen) return;
    state.error = error;
    state.review.loading = false;
  }
  renderList();
  renderControls();
  renderStatus();
}

async function refreshSync() {
  const doc = state.doc;
  try {
    const status = await syncStatus(doc || undefined);
    if (doc === state.doc) state.sync = status;
  } catch {
    if (doc === state.doc) state.sync = null;
  }
  renderSync();
}

// A remote update changed marks: read the documents and the loaded part of the list again, in place.
async function refresh() {
  loadDocs();
  if (state.view === "review") return refreshDue();
  const gen = ++state.gen;
  const args = listArgs();
  delete args.cursor;
  args.limit = Math.min(500, Math.max(args.limit, state.marks.length));
  try {
    const reply = await query(args);
    if (gen !== state.gen) return;
    state.marks = reply.marks;
    state.cursor = reply.cursor ?? null;
    state.done = !reply.cursor;
    state.error = null;
  } catch (error) {
    if (gen !== state.gen) return;
    state.error = error;
  }
  state.loading = false;
  const top = $("panel").scrollTop;
  renderList();
  $("panel").scrollTop = top;
  refreshDue();
}

let refreshTimer = 0;
const refreshSoon = (doc) => {
  if (state.doc && doc !== state.doc) return loadDocs();
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 250);
};

async function join(url) {
  if (!url) return;
  try {
    const joined = await call("share.join", { url });
    state.joined.set(joined.doc, { doc: joined.doc, src: joined.src, title: joined.title, mode: joined.mode });
    $("joinLink").value = "";
    flash(`joined ${joined.title || "a pdf"}${joined.mode === "read" ? ", read only" : ""}`);
    await loadDocs();
    if (state.doc === joined.doc) reload();
    else setDoc(joined.doc);
  } catch (error) {
    flash(`join failed: ${error.message}`);
  }
}

async function ping() {
  try {
    const { db, version } = await call("ping");
    state.host.db = db ?? "";
    state.host.version = version ?? "";
  } catch {}
  renderStatus();
}

/* ---------- actions ---------- */

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = h("textarea", { class: "visually-hidden" });
    area.value = text;
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

let flashTimer = 0;
const flash = (text) => {
  state.flash = text;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => ((state.flash = ""), renderStatus()), 1800);
  renderStatus();
};

const titleOf = (mark) => mark.title || state.docMap.get(mark.doc)?.title || "untitled";
const docOf = (doc) => state.docMap.get(doc) ?? state.joined.get(doc);
const linkOf = (mark) => `${srcWithoutHash(mark.src)}#page=${mark.target.page}`;
const open = (mark) => mark && window.open(viewerUrl(mark.src, mark.id), "_blank", "noopener");
const copyQuote = async (mark) => mark && flash((await copy(quoteMarkdown(mark, titleOf(mark)))) ? "copied quote" : "copy refused");
const copyLink = async (mark) => mark && flash((await copy(linkOf(mark))) ? "copied link" : "copy refused");

const fileName = (title) =>
  `${
    String(title)
      .toLowerCase()
      .replace(/\.pdf$/, "")
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "marks"
  }.md`;

async function exportDoc(doc) {
  if (!doc) return;
  const title = state.docMap.get(doc)?.title ?? state.marks.find((m) => m.doc === doc)?.title ?? "marks";
  try {
    const { markdown: text } = await call("doc.export", { doc });
    if (state.download) URL.revokeObjectURL(state.download.url);
    state.download = { doc, name: fileName(title), url: URL.createObjectURL(new Blob([text], { type: "text/markdown" })) };
    const copied = await copy(text);
    flash(copied ? `copied ${state.download.name}` : `export ready: ${state.download.name}`);
  } catch (error) {
    flash(`export failed: ${error.message}`);
  }
  renderContext();
  renderList();
}

async function seen() {
  const r = state.review;
  const mark = r.list[r.index];
  if (!mark) return;
  try {
    const { mark: next } = await call("mark.review", { markId: mark.id });
    flash(`seen · back ${inDays(nextReview(next))}`);
  } catch (error) {
    return flash(`review failed: ${error.message}`);
  }
  r.list.splice(r.index, 1);
  r.revealed = false;
  if (state.due) state.due.n = Math.max(0, state.due.n - 1);
  if (!r.list.length && r.more) return loadReview();
  if (r.index >= r.list.length) r.index = Math.max(0, r.list.length - 1);
  renderList();
  renderControls();
}

const reveal = () => {
  if (state.view !== "review" || !state.review.list.length) return;
  state.review.revealed = !state.review.revealed;
  renderList();
};

/* ---------- selection ---------- */

const items = () => [...$("list").querySelectorAll(".mark[data-id]")];
const current = () => {
  if (state.view === "review") return state.review.list[state.review.index];
  return state.marks.find((m) => m.id === state.selected);
};

function select(id, scroll = true) {
  state.selected = id;
  for (const node of items()) node.setAttribute("aria-selected", String(node.dataset.id === id));
  if (scroll && id) items().find((n) => n.dataset.id === id)?.scrollIntoView({ block: "nearest" });
  renderStatus();
}

function move(delta) {
  if (state.view === "review") {
    const r = state.review;
    if (!r.list.length) return;
    r.index = Math.min(Math.max(r.index + delta, 0), r.list.length - 1);
    r.revealed = false;
    return renderList();
  }
  const nodes = items();
  if (!nodes.length) return;
  let i = nodes.findIndex((n) => n.dataset.id === state.selected);
  if (i < 0) i = delta > 0 ? 0 : nodes.length - 1;
  else if (delta === Infinity) i = nodes.length - 1;
  else if (delta === -Infinity) i = 0;
  else i = Math.min(Math.max(i + delta, 0), nodes.length - 1);
  select(nodes[i].dataset.id);
  if (i >= nodes.length - 3) loadMore(false);
}

/* ---------- state changes ---------- */

const saveHash = () => {
  const p = new URLSearchParams();
  if (state.view !== "stream") p.set("view", state.view);
  if (state.doc) p.set("doc", state.doc);
  if (state.kind) p.set("kind", state.kind);
  if (state.q) p.set("q", state.q);
  const hash = p.toString();
  history.replaceState(null, "", hash ? `#${hash}` : location.pathname + location.search);
};

const readHash = () => {
  const p = new URLSearchParams(location.hash.slice(1));
  state.view = VIEWS.includes(p.get("view")) ? p.get("view") : "stream";
  state.doc = p.get("doc") ?? "";
  state.kind = p.get("kind") in KINDS ? p.get("kind") : "";
  state.q = p.get("q") ?? "";
  $("search").value = state.q;
};

function reload() {
  saveHash();
  refreshSync();
  state.selected = null;
  renderControls();
  renderDocs();
  renderContext();
  $("panel").scrollTop = 0;
  loadMore(true);
  if (state.view !== "review") refreshDue();
}

const setView = (view) => view !== state.view && ((state.view = view), reload());
const setDoc = (doc) => doc !== state.doc && ((state.doc = doc), reload());
const setKind = (kind) => kind !== state.kind && ((state.kind = kind), reload());

function stepDoc(delta) {
  const order = ["", ...state.docs.map((d) => d.doc)];
  const i = order.indexOf(state.doc);
  setDoc(order[Math.min(Math.max(i + delta, 0), order.length - 1)]);
  $("docs").querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
}

/* ---------- render ---------- */

const glyph = (kind, extra = "") =>
  h("span", { class: `glyph ${extra}`.trim(), data: { kind }, title: KINDS[kind]?.label ?? kind }, h("span", { text: KINDS[kind]?.glyph ?? "·" }));

const countsLine = (counts) =>
  Object.keys(KINDS)
    .filter((k) => counts?.[k])
    .map((k) => h("span", { class: "count", data: { kind: k } }, h("span", { class: "k-glyph", data: { kind: k } }, h("span", { text: KINDS[k].glyph })), String(counts[k])));

function renderDocs() {
  const nav = $("docList");
  const total = { mark: 0, question: 0, contra: 0 };
  for (const d of state.docs) for (const k in total) total[k] += d.counts?.[k] ?? 0;
  const row = (doc, title, meta, counts) =>
    h(
      "button",
      { type: "button", class: "doc", "aria-current": String(state.doc === doc), data: { doc }, onclick: () => setDoc(doc) },
      h("span", { class: "doc-title", text: title }),
      h("span", { class: "doc-meta" }, h("span", { text: meta }), h("span", { class: "counts" }, countsLine(counts))),
    );
  fill(nav, 
    h("div", { class: "side-label", text: "documents" }),
    row("", "all", `${state.docs.length} ${state.docs.length === 1 ? "doc" : "docs"}`, total),
    ...state.docs.map((d) => row(d.doc, d.title || "untitled", `${d.pages} p · ${ago(d.lastOpened)}`, d.counts)),
  );
}

function renderContext() {
  const ctx = $("context");
  const doc = docOf(state.doc);
  const title = state.doc ? (doc?.title || state.marks[0]?.title || "document") : "all documents";
  const n = state.view === "review" ? state.review.list.length : state.marks.length;
  const more = state.view === "review" ? state.review.more : !state.done;
  const noun = { stream: "marks", questions: "open questions", review: "due" }[state.view];
  const bits = [state.host.state === "offline" ? `– ${noun}` : `${n}${more && n ? "+" : ""} ${noun}`];
  if (state.kind && state.view !== "questions") bits.push(KINDS[state.kind].label);
  if (state.q.trim()) bits.push(`“${state.q.trim()}”`);
  const actions = [];
  if (doc?.src) {
    actions.push(h("a", { class: "btn", href: viewerUrl(doc.src), target: "_blank", rel: "noopener", text: "open pdf" }));
    actions.push(h("button", { type: "button", class: "btn", onclick: () => exportDoc(doc.doc), text: "export" }));
  }
  if (state.download && state.download.doc === state.doc) {
    actions.push(h("a", { class: "btn download", href: state.download.url, download: state.download.name, title: state.download.name, text: "↓ download .md" }));
  }
  fill(ctx, 
    h("div", { class: "ctx-main" }, h("h1", { text: title }), h("span", { class: "ctx-meta", text: [doc?.pages ? `${doc.pages} p` : null, ...bits].filter(Boolean).join(" · ") })),
    ...(actions.length ? [h("div", { class: "instrument actions" }, actions)] : []),
  );
}

function renderControls() {
  for (const b of $("kinds").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.kind === state.kind));
  $("kinds").toggleAttribute("data-disabled", state.view === "questions");
  for (const b of $("views").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.view === state.view));
  const due = state.due;
  $("dueCount").textContent = due && due.n ? ` ${due.n}${due.more ? "+" : ""}` : "";
}

// Sync state of the selected document, or "sync off" for every document when there is no sync.json.
function renderSync() {
  const el = $("syncState");
  const sync = state.host.state === "offline" ? null : state.sync;
  const shown = sync && (state.doc || sync.state === "off") ? sync.state : null;
  el.hidden = !shown;
  el.dataset.sync = shown ?? "";
  el.textContent = shown ? SYNC_LABEL[shown] : "";
  el.title =
    shown === "off"
      ? `sync is off; run ${SYNC_INIT} to turn it on`
      : shown
        ? `this pdf: ${SYNC_LABEL[shown]}${sync.pending ? `, ${sync.pending} pending` : ""}`
        : "";
}

function renderStatus() {
  $("hostDot").dataset.state = state.host.state;
  const left = state.flash || state.pending || (state.view === "review" ? "REVIEW" : "NORMAL");
  $("statusLeft").textContent = left;
  const parts = [];
  if (state.view === "review") {
    const r = state.review;
    if (r.list.length) parts.push(`${r.index + 1}/${r.list.length}${r.more ? "+" : ""}`);
  } else {
    const i = state.marks.findIndex((m) => m.id === state.selected);
    if (state.marks.length) parts.push(`${i < 0 ? "–" : i + 1}/${state.marks.length}${state.done ? "" : "+"}`);
  }
  if (state.loading) parts.push("loading");
  parts.push(state.host.state === "offline" ? "host offline" : state.host.db ? `${state.host.db.split("/").pop()}${state.host.version ? ` v${state.host.version}` : ""}` : `host ${state.host.state}`);
  $("statusRight").textContent = parts.join("  ");
}

function quoteNode(mark, big = false) {
  const t = mark.target;
  const href = viewerUrl(mark.src, mark.id);
  if (t.type === "text") {
    return h(
      "a",
      { class: `quote${big ? " big" : ""}`, href, target: "_blank", rel: "noopener", title: "open at this mark" },
      h("blockquote", {}, h("span", { class: "hl", data: { kind: mark.kind }, text: t.quote?.exact ?? "" })),
    );
  }
  const label = t.type === "region" ? `figure region on p. ${t.page}` : `note on p. ${t.page}`;
  return h("a", { class: "quote place", href, target: "_blank", rel: "noopener", data: { type: t.type } }, h("span", { class: "place-tag", text: t.type }), label);
}

function metaNode(mark, { showDoc = true, review = false } = {}) {
  const bits = [];
  if (showDoc) {
    bits.push(
      h("button", { type: "button", class: "doclink", title: "filter to this document", text: titleOf(mark), onclick: (e) => (e.stopPropagation(), setDoc(mark.doc)) }),
    );
  }
  bits.push(h("a", { class: "page", href: viewerUrl(mark.src, mark.id), target: "_blank", rel: "noopener", text: `p. ${mark.target.page}` }));
  bits.push(h("time", { datetime: new Date(mark.createdAt).toISOString(), title: new Date(mark.createdAt).toLocaleString(), text: day(mark.createdAt) }));
  if (mark.updatedAt - mark.createdAt > 60_000) bits.push(h("span", { text: `edited ${ago(mark.updatedAt)}` }));
  if (mark.reviews) bits.push(h("span", { text: `seen ${mark.reviews}×` }));
  if (review) bits.push(h("span", { text: `next ${inDays(nextReview({ ...mark, reviewedAt: Date.now(), reviews: mark.reviews + 1 }))} after seen` }));
  return h("div", { class: "meta" }, ...bits.flatMap((b, i) => (i ? [h("span", { class: "sep", text: "·" }), b] : [b])));
}

const actionsNode = (mark) =>
  h(
    "div",
    { class: "row-actions" },
    h("button", { type: "button", title: "copy as garden quote (c)", text: "quote", onclick: (e) => (e.stopPropagation(), copyQuote(mark)) }),
    h("button", { type: "button", title: "copy link (y)", text: "link", onclick: (e) => (e.stopPropagation(), copyLink(mark)) }),
    h("button", { type: "button", title: "open (o)", text: "open", onclick: (e) => (e.stopPropagation(), open(mark)) }),
  );

function markNode(mark, opts = {}) {
  const body = mark.body?.trim() ? h("div", { class: "body" }, markdown(mark.body)) : null;
  const node = h(
    "article",
    {
      class: "mark",
      data: { id: mark.id, kind: mark.kind },
      "aria-selected": String(state.selected === mark.id),
      onclick: (e) => !e.target.closest("a, button") && select(mark.id, false),
    },
    glyph(mark.kind),
    h("div", { class: "content" }, quoteNode(mark), body, h("div", { class: "foot" }, metaNode(mark, opts), actionsNode(mark))),
  );
  return node;
}

function line(text, ...extra) {
  return h("p", { class: "empty" }, text, ...extra);
}

function renderOffline() {
  const box = $("offline");
  const off = state.host.state === "offline";
  box.hidden = !off;
  if (!off) return;
  fill(box, 
    h("span", { text: "the host does not answer" }),
    h("span", { class: "detail", text: state.host.detail ? ` (${state.host.detail})` : "" }),
    h("span", { text: ". install it with " }),
    h("code", { text: INSTALL }),
    h("span", { text: ", then " }),
    h("button", { type: "button", class: "link", onclick: () => init(), text: "retry" }),
  );
}

function renderList() {
  const list = $("list");
  renderOffline();
  renderContext();
  if (state.view === "review") {
    fill(list, reviewNode());
    renderStatus();
    return;
  }
  const nodes = [];
  if (state.error && state.error.code !== "offline") nodes.push(line(`the host refused: ${state.error.message}`));
  if (!state.marks.length && state.done && !state.error) nodes.push(emptyNode());
  if (state.view === "questions") nodes.push(...questionGroups());
  else nodes.push(...state.marks.map((m) => markNode(m, { showDoc: !state.doc })));
  if (state.loading && !state.marks.length) nodes.push(line("loading"));
  fill(list, ...nodes.filter(Boolean));
  $("sentinel").hidden = state.done;
  renderStatus();
}

function emptyNode() {
  if (state.host.state === "offline") return null;
  const filtered = state.q.trim() || state.kind || state.doc;
  if (state.view === "questions") return line(filtered ? "no open questions match." : "no open questions. press q on a selection in the viewer to ask one.");
  if (filtered) return line("no marks match.");
  return line("no marks yet. open a PDF, select text, and press a, q or x.");
}

function questionGroups() {
  const groups = new Map();
  for (const m of state.marks) {
    if (!groups.has(m.doc)) groups.set(m.doc, []);
    groups.get(m.doc).push(m);
  }
  return [...groups].map(([doc, marks]) => {
    marks.sort((a, b) => a.target.page - b.target.page || a.createdAt - b.createdAt);
    const title = titleOf(marks[0]);
    return h(
      "section",
      { class: "group" },
      h(
        "header",
        {},
        h("button", { type: "button", class: "group-title", title: "filter to this document", text: title, onclick: () => setDoc(doc) }),
        h("span", { class: "group-count", text: `${marks.length}` }),
        h("button", { type: "button", class: "btn small", text: "export", onclick: () => exportDoc(doc) }),
        state.download?.doc === doc ? h("a", { class: "btn small download", href: state.download.url, download: state.download.name, title: state.download.name, text: "↓ download .md" }) : null,
      ),
      ...marks.map((m) => markNode(m, { showDoc: false })),
    );
  });
}

function reviewNode() {
  const r = state.review;
  if (r.loading) return line("loading");
  if (state.error && state.error.code !== "offline") return line(`the host refused: ${state.error.message}`);
  if (state.host.state === "offline") return h("div");
  const mark = r.list[r.index];
  if (!mark) {
    return h(
      "div",
      { class: "review-empty" },
      line("nothing due."),
      line("a mark comes back one day after you make it, then 2, 4, 8 days after each time you see it."),
    );
  }
  const card = h(
    "article",
    { class: "mark review-card", data: { id: mark.id, kind: mark.kind }, "aria-selected": "true" },
    glyph(mark.kind),
    h(
      "div",
      { class: "content" },
      quoteNode(mark, true),
      h("div", { class: "foot" }, metaNode(mark, { showDoc: true, review: r.revealed }), actionsNode(mark)),
      r.revealed ? (mark.body?.trim() ? h("div", { class: "body revealed" }, markdown(mark.body)) : line("no note on this mark.")) : null,
    ),
  );
  const button = (label, key, fn, extra = {}) => h("button", { type: "button", onclick: fn, ...extra }, label, h("kbd", { text: key }));
  return h(
    "section",
    { class: "review" },
    h("div", { class: "review-head" }, h("span", { text: `${r.index + 1} of ${r.list.length}${r.more ? "+" : ""} due` }), h("span", { class: "ctx-meta", text: `made ${ago(mark.createdAt)} ago` })),
    card,
    h(
      "div",
      { class: "instrument review-actions" },
      button(r.revealed ? "hide" : "reveal", "space", reveal, { "aria-pressed": String(r.revealed) }),
      button("seen", "s", seen),
      button("open", "o", () => open(mark)),
      button("skip", "j", () => move(1), { disabled: r.index >= r.list.length - 1 }),
    ),
  );
}

/* ---------- paging ---------- */

function fillViewport() {
  if (state.view === "review" || state.done || state.loading) return;
  const panel = $("panel").getBoundingClientRect();
  const s = $("sentinel").getBoundingClientRect();
  if (s.top < panel.bottom + 600) loadMore(false);
}

/* ---------- keys ---------- */

const HELP = [
  ["j k", "next / previous mark (review: next / previous due)"],
  ["gg G", "first / last mark"],
  ["o enter", "open the PDF at the mark"],
  ["c", "copy as a garden quote"],
  ["y", "copy the page link"],
  ["J K", "next / previous document"],
  ["e", "export the selected document"],
  ["/", "search"],
  ["1 2 3", "stream / questions / review"],
  ["space", "review: reveal the note"],
  ["s", "review: seen, come back later"],
  ["?  esc", "this list, clear"],
];

const typing = (t) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

function onKey(e) {
  if (typing(e.target)) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.target.blur();
    } else if (e.key === "Enter" && e.target === $("search")) {
      e.preventDefault();
      e.target.blur();
      move(1);
    }
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const help = $("help");
  const seq = state.pending + e.key;
  state.pending = "";
  const act = (fn) => (e.preventDefault(), fn(), renderStatus());
  if (seq === "gg") return act(() => move(-Infinity));
  if (e.key === "g") {
    e.preventDefault();
    state.pending = "g";
    return renderStatus();
  }
  switch (e.key) {
    case "?":
      return act(() => (help.hidden = !help.hidden));
    case "Escape":
      return act(() => {
        if (!help.hidden) help.hidden = true;
        else if (state.selected && state.view !== "review") select(null);
        else if (state.q) {
          state.q = $("search").value = "";
          reload();
        }
      });
    case "/":
      return act(() => $("search").select());
    case "1":
    case "2":
    case "3":
      return act(() => setView(VIEWS[Number(e.key) - 1]));
    case "j":
    case "ArrowDown":
      return act(() => move(1));
    case "k":
    case "ArrowUp":
      return act(() => move(-1));
    case "G":
      return act(() => move(Infinity));
    case "J":
      return act(() => stepDoc(1));
    case "K":
      return act(() => stepDoc(-1));
    case "o":
    case "Enter":
      return act(() => open(current()));
    case "c":
      return act(() => copyQuote(current()));
    case "y":
      return act(() => copyLink(current()));
    case "e":
      return act(() => exportDoc(state.doc || current()?.doc));
    case " ":
      if (state.view === "review") return act(reveal);
      return;
    case "s":
      if (state.view === "review") return act(seen);
      return;
  }
}

/* ---------- boot ---------- */

function wire() {
  const help = $("help");
  fill(help, ...HELP.map(([keys, text]) => h("div", {}, h("kbd", { text: keys }), h("span", { text }))));
  $("helpButton").addEventListener("click", () => (help.hidden = !help.hidden));
  for (const b of $("kinds").querySelectorAll("button")) b.addEventListener("click", () => setKind(b.dataset.kind));
  for (const b of $("views").querySelectorAll("button")) b.addEventListener("click", () => setView(b.dataset.view));
  let timer = 0;
  $("search").addEventListener("input", (e) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (e.target.value === state.q) return;
      state.q = e.target.value;
      reload();
    }, 220);
  });
  new IntersectionObserver((entries) => entries.some((x) => x.isIntersecting) && loadMore(false), {
    root: $("panel"),
    rootMargin: "0px 0px 600px 0px",
  }).observe($("sentinel"));
  window.addEventListener("keydown", onKey);
  window.addEventListener("hashchange", () => {
    readHash();
    reload();
  });
  onHostState((next, detail) => {
    state.host.state = next;
    state.host.detail = next === "offline" ? (detail ?? "") : "";
    renderOffline();
    renderStatus();
    renderSync();
    if (next === "offline") renderList();
  });
  onEvent((message) => {
    if (message.event === "marks.changed") refreshSoon(message.doc);
    else if (message.event === "sync.state" && message.doc === state.doc && message.state in SYNC_LABEL) {
      state.sync = { ...state.sync, enabled: true, state: message.state };
      renderSync();
    }
  });
  $("join").addEventListener("submit", (e) => {
    e.preventDefault();
    join($("joinLink").value.trim());
  });
  setInterval(() => state.view !== "review" && document.visibilityState === "visible" && renderDocs(), 60_000);
}

function init() {
  state.error = null;
  ping();
  loadDocs();
  reload();
}

readHash();
wire();
init();
