// Garden-style marks for the pdf.js viewer: selection bubble, highlights, region tool, the marks
// panel, optimistic saves through the native host with an IndexedDB queue. Port of the garden
// reader (quartz/components/pdf-reader); index.md is the contract.
import { HELP, keyHooks, sequences } from "./vim.js";
import {
  HostError,
  KINDS,
  SYNC_INIT,
  SYNC_LABEL,
  call,
  markId,
  onEvent,
  onHostState,
  quoteMarkdown,
  sha256,
  srcWithoutHash,
  syncStatus,
  viewerUrl,
} from "./marks-client.js";

const app = window.PDFViewerApplication;
const container = document.getElementById("viewerContainer");
const viewerEl = document.getElementById("viewer");

const SAVE_DELAY_MS = 600;
const UNDO_WINDOW_MS = 6000;
const UNDO_DEPTH = 20;
const QUOTE_CONTEXT = 32;
const MAX_QUADS = 64;
const MAX_QUOTE = 2048;
const MAX_BODY = 16384;
const KIND_KEYS = { a: "mark", q: "question", x: "contra" };
const kinds = Object.keys(KINDS);

const S = {
  doc: null,
  src: "",
  title: "",
  pages: 0,
  bytes: 0,
  opened: false,
  online: null,
  offlineReason: "",
  activeId: null,
  focusId: null,
  scrolledId: null,
  selection: null,
  tool: "select",
  panelOpen: false,
  filter: "",
  kindFilter: "all",
  orphans: [],
  hashId: null,
  sync: null,
  shareOpen: false,
  reloadWanted: false,
};

// DOM

const fill = (node, ...children) =>
  node.replaceChildren(...children.flat(Infinity).filter((child) => child != null && child !== false));

function h(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child != null && child !== false) node.append(child);
  }
  return node;
}

const glyph = (kind) =>
  h("span", { class: "an-glyph", "data-kind": kind, "aria-hidden": "true" }, h("span", {}, KINDS[kind].glyph));
const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);
const compact = (text) => text.replace(/\s/gu, "");
const round2 = (v) => Math.round(v * 100) / 100;
const hintsActive = () => (document.getElementById("vimHints")?.childElementCount ?? 0) > 0;
const pageView = (n) => app.pdfViewer?.getPageView(n - 1);

// Pending writes survive a closed tab or a missing host; keyed by mark id, so a delete replaces a put.

let dbPromise;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("vim-pdf-annotate", 1);
    request.onupgradeneeded = () =>
      request.result.createObjectStore("pending", { keyPath: "id" }).createIndex("src", "src");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  dbPromise.catch(() => (dbPromise = undefined));
  return dbPromise;
}

const txDone = (tx) =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  });

async function loadPending(src) {
  const database = await db();
  return new Promise((resolve, reject) => {
    const request = database.transaction("pending").objectStore("pending").index("src").getAll(src);
    request.onsuccess = () => resolve(request.result.sort((a, b) => a.queuedAt - b.queuedAt));
    request.onerror = () => reject(request.error);
  });
}

async function savePending(op) {
  const database = await db();
  const tx = database.transaction("pending", "readwrite");
  tx.objectStore("pending").put(op);
  return txDone(tx);
}

async function removePending(id) {
  const database = await db();
  const tx = database.transaction("pending", "readwrite");
  tx.objectStore("pending").delete(id);
  return txDone(tx);
}

// Host replies: `offline` (no host, closed port, timeout) and `internal` are worth retrying.
const retryable = (error) =>
  !(error instanceof HostError) || error.code === "offline" || error.code === "internal";

const sameContent = (mark, sent) =>
  mark.body === sent.body &&
  mark.kind === sent.kind &&
  JSON.stringify(mark.target) === JSON.stringify(sent.target);

const saveLabel = {
  saved: "saved",
  saving: "saving…",
  pending: "offline, will sync",
  conflict: "changed elsewhere",
  error: "not saved",
};

// Client copy of one document's marks: optimistic edits, saves serialized per mark, an offline queue.
class MarkBook {
  entries = new Map();
  deletions = [];
  #timers = new Map();
  #inflight = new Map();
  #dirty = new Set();

  constructor(onChange) {
    this.onChange = onChange;
  }

  emit() {
    this.onChange();
  }

  reset() {
    this.flush();
    this.entries.clear();
    this.deletions = [];
    this.emit();
  }

  /** Marks queued while the host was away, shown before the host answers. */
  loadLocal(ops) {
    for (const op of ops) {
      if (op.type !== "put" || op.doc !== S.doc || this.entries.has(op.id)) continue;
      this.entries.set(op.id, { mark: this.#fromOp(op), revision: op.revision, status: "pending" });
    }
    this.emit();
  }

  /** The host's marks, then every queued write on top; queued writes go out again. */
  load(marks, ops) {
    const hidden = new Set(this.deletions.filter((d) => !d.committed).map((d) => d.entry.mark.id));
    const stored = new Set(marks.map((mark) => mark.id));
    const queued = new Set(ops.map((op) => op.id));
    for (const [id, entry] of this.entries) {
      if (entry.status === "saved" && entry.revision > 0 && !stored.has(id) && !queued.has(id) && !this.busy(id))
        this.entries.delete(id);
    }
    for (const mark of marks) {
      const local = this.entries.get(mark.id);
      if (hidden.has(mark.id) || (local && (local.status !== "saved" || this.busy(mark.id)))) continue;
      this.entries.set(mark.id, { mark, revision: mark.revision, status: "saved" });
    }
    for (const op of ops) {
      if (op.type === "delete") {
        this.entries.delete(op.id);
        continue;
      }
      if (op.doc !== S.doc) continue;
      const known = this.entries.get(op.id);
      if (known && (this.busy(op.id) || (known.status !== "saved" && known.status !== "pending"))) continue;
      this.entries.set(op.id, {
        mark: this.#fromOp(op, known?.mark),
        revision: op.revision,
        status: "pending",
      });
    }
    this.emit();
    this.retry();
  }

  #fromOp(op, known) {
    return {
      reviewedAt: null,
      reviews: 0,
      ...known,
      ...op.mark,
      revision: op.revision,
      createdAt: known?.createdAt ?? op.createdAt ?? op.queuedAt,
      updatedAt: op.queuedAt,
    };
  }

  #op(entry) {
    const { id, doc, src, kind, target, body, createdAt } = entry.mark;
    return {
      id,
      src: S.src,
      doc,
      type: "put",
      mark: { id, doc, src, kind, target, body },
      revision: entry.revision,
      createdAt,
      queuedAt: Date.now(),
    };
  }

  /** An edit inside the debounce or a save on the wire. */
  busy(id) {
    return this.#timers.has(id) || this.#inflight.has(id) || this.#dirty.has(id);
  }

  get hasPending() {
    return [...this.entries.values()].some((e) => e.status === "pending" || e.status === "saving");
  }

  create(kind, target) {
    const now = Date.now();
    const id = markId();
    const entry = {
      mark: {
        id,
        doc: S.doc,
        src: S.src,
        kind,
        target,
        body: "",
        revision: 0,
        createdAt: now,
        updatedAt: now,
        reviewedAt: null,
        reviews: 0,
      },
      revision: 0,
      status: "saving",
    };
    this.entries.set(id, entry);
    this.emit();
    void this.save(entry);
    return entry;
  }

  /** Carries a mark from an older copy of the PDF onto this one, keeping its id and revision. */
  adopt(mark, target) {
    const entry = {
      mark: { ...mark, doc: S.doc, src: S.src, target },
      revision: mark.revision,
      status: "saving",
    };
    this.entries.set(mark.id, entry);
    this.emit();
    void this.save(entry);
    return entry;
  }

  update(id, patch, immediate = false) {
    const entry = this.entries.get(id);
    if (!entry || entry.status === "conflict") return;
    entry.mark = { ...entry.mark, ...patch, updatedAt: Date.now() };
    // Queue at once, so a tab closed inside the debounce keeps the words.
    void savePending(this.#op(entry)).catch(() => {});
    this.emit();
    clearTimeout(this.#timers.get(id));
    if (immediate) {
      this.#timers.delete(id);
      void this.save(entry);
      return;
    }
    this.#timers.set(
      id,
      setTimeout(() => {
        this.#timers.delete(id);
        void this.save(entry);
      }, SAVE_DELAY_MS),
    );
  }

  async save(entry) {
    const id = entry.mark.id;
    if (this.#inflight.has(id)) {
      this.#dirty.add(id);
      return;
    }
    const op = this.#op(entry);
    entry.status = "saving";
    entry.error = undefined;
    this.emit();
    const run = (async () => {
      await savePending(op).catch(() => {});
      try {
        const { mark: saved } = await call("mark.put", { mark: op.mark, revision: op.revision });
        hostAnswered();
        entry.revision = saved.revision;
        // Edits typed while the request was out stay local; their own save is queued.
        if (sameContent(entry.mark, op.mark)) {
          entry.mark = { ...entry.mark, ...saved };
          entry.status = "saved";
        }
        if (!this.#timers.has(id) && !this.#dirty.has(id)) await removePending(id).catch(() => {});
      } catch (error) {
        if (retryable(error)) {
          entry.status = "pending";
          hostLost(error);
        } else {
          await removePending(id).catch(() => {});
          if (error.code === "conflict") {
            entry.status = "conflict";
            entry.conflict = error.current ?? null;
          } else {
            entry.status = "error";
            entry.error = error.message;
          }
        }
      }
    })();
    this.#inflight.set(id, run);
    try {
      await run;
    } finally {
      this.#inflight.delete(id);
      this.emit();
      if (this.#dirty.delete(id) && this.entries.get(id) === entry && entry.status !== "conflict") {
        void this.save(entry);
      }
    }
  }

  resolve(id, choice) {
    const entry = this.entries.get(id);
    if (!entry || entry.status !== "conflict") return;
    const theirs = entry.conflict;
    entry.conflict = undefined;
    if (choice === "theirs") {
      if (theirs && !theirs.deletedAt)
        this.entries.set(id, { mark: theirs, revision: theirs.revision, status: "saved" });
      else this.entries.delete(id);
      void removePending(id).catch(() => {});
      this.emit();
      return;
    }
    // A tombstone is written back by a put at its revision (index.md: put restores).
    if (theirs) {
      entry.revision = theirs.revision;
      void this.save(entry);
      return;
    }
    // The stored copy is gone; keep the words under a fresh id.
    this.entries.delete(id);
    const copy = this.create(entry.mark.kind, entry.mark.target);
    this.update(copy.mark.id, { body: entry.mark.body }, true);
    return copy;
  }

  /** Hides the mark now and deletes it after the undo window. */
  remove(id) {
    const entry = this.entries.get(id);
    if (!entry) return;
    clearTimeout(this.#timers.get(id));
    this.#timers.delete(id);
    this.entries.delete(id);
    const deletion = { entry, committed: false, sending: null, timer: 0 };
    deletion.timer = setTimeout(() => this.#commit(deletion), UNDO_WINDOW_MS);
    this.deletions.push(deletion);
    while (this.deletions.length > UNDO_DEPTH) {
      const old = this.deletions.shift();
      if (!old.committed) {
        clearTimeout(old.timer);
        this.#commit(old);
      }
    }
    this.emit();
  }

  get canUndo() {
    return this.deletions.length > 0;
  }

  /** Restores the last deleted mark; one already deleted in the store is written back (index.md: put restores). */
  undo() {
    const deletion = this.deletions.pop();
    if (!deletion) return null;
    clearTimeout(deletion.timer);
    const { entry } = deletion;
    this.entries.set(entry.mark.id, entry);
    this.emit();
    if (deletion.committed) {
      entry.status = "saving";
      void Promise.resolve(deletion.sending).then(() => this.save(entry));
    }
    return entry;
  }

  #commit(deletion) {
    if (deletion.committed) return;
    deletion.committed = true;
    deletion.sending = (async () => {
      const { entry } = deletion;
      await this.#inflight.get(entry.mark.id)?.catch(() => {});
      if (entry.revision === 0) {
        await removePending(entry.mark.id).catch(() => {});
        return;
      }
      const revision = await this.#sendDelete(entry.mark.id, entry.revision);
      if (revision) entry.revision = revision;
    })();
  }

  async #sendDelete(id, revision) {
    await savePending({ id, src: S.src, type: "delete", revision, queuedAt: Date.now() }).catch(() => {});
    try {
      const reply = await call("mark.delete", { markId: id, revision });
      hostAnswered();
      await removePending(id).catch(() => {});
      return reply.revision;
    } catch (error) {
      if (retryable(error)) {
        hostLost(error);
        return;
      }
      await removePending(id).catch(() => {});
      if (error.code === "conflict" && error.current && !error.current.deletedAt) {
        this.entries.set(id, {
          mark: error.current,
          revision: error.current.revision,
          status: "error",
          error: "changed elsewhere, so it was kept",
        });
        this.emit();
      }
    }
  }

  /** Sends deletions still inside the undo window and edits still inside the debounce. */
  flush() {
    for (const deletion of this.deletions) {
      clearTimeout(deletion.timer);
      this.#commit(deletion);
    }
    for (const [id, timer] of this.#timers) {
      clearTimeout(timer);
      const entry = this.entries.get(id);
      if (entry) void this.save(entry);
    }
    this.#timers.clear();
  }

  retry() {
    for (const entry of this.entries.values()) if (entry.status === "pending") void this.save(entry);
    void loadPending(S.src)
      .then((ops) => {
        for (const op of ops) if (op.type === "delete") void this.#sendDelete(op.id, op.revision);
      })
      .catch(() => {});
  }
}

const book = new MarkBook(() => {
  schedule();
  void maybeReload();
});

// Host reachability. A failed write starts a backoff loop of pings; the first answer reopens the
// document (when it never opened) and resends the queue.

let retryTimer = 0;
let retryDelay = 2000;

function hostAnswered() {
  S.online = true;
  S.offlineReason = "";
  retryDelay = 2000;
  schedule();
}

function hostLost(error) {
  S.online = false;
  S.offlineReason = error?.message ?? String(error);
  scheduleRetry();
  schedule();
}

function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(async () => {
    retryTimer = 0;
    retryDelay = Math.min(retryDelay * 2, 30_000);
    try {
      await call("ping");
    } catch {
      return scheduleRetry();
    }
    S.online = true;
    schedule();
    if (!S.opened) await openDoc();
    else {
      book.retry();
      void refreshSync();
      void maybeReload();
    }
  }, retryDelay);
}

onHostState((state, detail) => {
  if (state === "offline") {
    S.online = false;
    S.offlineReason = detail ?? "";
    schedule();
  }
});

// Sync (index.md, Sync). The host says when a remote update changed this document's marks; the
// viewer then reads them again, unless a note is being typed: that waits for blur or the save.

onEvent((message) => {
  if (!S.doc || message.doc !== S.doc) return;
  if (message.event === "marks.changed") {
    S.reloadWanted = true;
    void maybeReload();
  } else if (message.event === "sync.state" && message.state in SYNC_LABEL) {
    S.sync = { ...S.sync, enabled: true, state: message.state };
    schedule();
  }
});

async function refreshSync() {
  const doc = S.doc;
  if (!doc) return;
  try {
    const status = await syncStatus(doc);
    if (doc === S.doc) S.sync = status;
  } catch (error) {
    if (retryable(error)) hostLost(error);
  }
  schedule();
}

/** The active card's note has focus and words the store does not have yet. */
function typingNote() {
  const card = S.activeId && rows.get(S.activeId)?.card;
  if (!card || document.activeElement !== card.input) return false;
  const entry = book.entries.get(S.activeId);
  return !entry || book.busy(S.activeId) || entry.status !== "saved" || card.input.value !== entry.mark.body;
}

let reloading = false;
async function maybeReload() {
  if (!S.reloadWanted || reloading || !S.opened || typingNote()) return;
  S.reloadWanted = false;
  reloading = true;
  const doc = S.doc;
  let failed = false;
  try {
    const marks = [];
    let cursor;
    do {
      const reply = await call("marks.query", { doc, limit: 200, ...(cursor ? { cursor } : {}) });
      marks.push(...reply.marks);
      cursor = reply.cursor;
    } while (cursor);
    hostAnswered();
    if (doc !== S.doc) return;
    if (typingNote()) {
      S.reloadWanted = true;
      return;
    }
    const ops = await loadPending(S.src).catch(() => []);
    if (doc !== S.doc) return;
    book.load(marks, ops);
    if (S.activeId && !book.entries.has(S.activeId)) S.activeId = null;
  } catch (error) {
    failed = true;
    S.reloadWanted = true;
    if (retryable(error)) hostLost(error);
  } finally {
    reloading = false;
    schedule();
  }
  if (!failed && S.reloadWanted) void maybeReload();
}

// Geometry. Boxes are fractions of the page, so painted marks survive zoom without repainting;
// quads are PDF user space (index.md), converted with the page's viewport.

const rectQuad = ([x0, y0, x1, y1]) => [x0, y1, x1, y1, x0, y0, x1, y0];

function quadBox(quad, vp) {
  const xs = [];
  const ys = [];
  for (let i = 0; i < 8; i += 2) {
    const [x, y] = vp.convertToViewportPoint(quad[i], quad[i + 1]);
    xs.push(x);
    ys.push(y);
  }
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return {
    left: left / vp.width,
    top: top / vp.height,
    width: (Math.max(...xs) - left) / vp.width,
    height: (Math.max(...ys) - top) / vp.height,
  };
}

function targetBoxes(target, vp) {
  if (target.type === "page") return [];
  const quads = target.type === "region" ? [rectQuad(target.rect)] : target.quads;
  return quads.map((quad) => quadBox(quad, vp));
}

function boxQuad(box, vp) {
  const left = box.left * vp.width;
  const right = (box.left + box.width) * vp.width;
  const top = box.top * vp.height;
  const bottom = (box.top + box.height) * vp.height;
  return [
    ...vp.convertToPdfPoint(left, top),
    ...vp.convertToPdfPoint(right, top),
    ...vp.convertToPdfPoint(left, bottom),
    ...vp.convertToPdfPoint(right, bottom),
  ].map(round2);
}

function boxRect(box, vp) {
  const q = boxQuad(box, vp);
  const xs = [q[0], q[2], q[4], q[6]];
  const ys = [q[1], q[3], q[5], q[7]];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** The page's content box on screen: pdf.js pages carry a transparent border. */
function pageBox(div) {
  const rect = div.getBoundingClientRect();
  return {
    left: rect.left + div.clientLeft,
    top: rect.top + div.clientTop,
    width: div.clientWidth,
    height: div.clientHeight,
  };
}

function textNodesIn(range) {
  const root = range.commonAncestorContainer;
  if (root instanceof Text) return [root];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.data.trim() && range.intersectsNode(node)) nodes.push(node);
  }
  return nodes;
}

/** Client rects of the selected glyphs only; Range.getClientRects() also returns span boxes. */
function selectedTextRects(range) {
  const rects = [];
  for (const node of textNodesIn(range)) {
    const part = document.createRange();
    part.selectNodeContents(node);
    if (node === range.startContainer) part.setStart(node, range.startOffset);
    if (node === range.endContainer) part.setEnd(node, range.endOffset);
    for (const rect of part.getClientRects()) if (rect.width > 0.5 && rect.height > 0.5) rects.push(rect);
  }
  return rects;
}

/** Glyph rects into line boxes: one line when they overlap vertically by half the shorter. */
function mergeLines(rects) {
  const sorted = [...rects].sort((a, b) => a.top - b.top || a.left - b.left);
  const lines = [];
  for (const rect of sorted) {
    const line = lines.find((candidate) => {
      const head = candidate[0];
      const overlap = Math.min(head.top + head.height, rect.top + rect.height) - Math.max(head.top, rect.top);
      return overlap >= Math.min(head.height, rect.height) * 0.5;
    });
    if (line) line.push(rect);
    else lines.push([rect]);
  }
  const boxes = [];
  for (const line of lines) {
    line.sort((a, b) => a.left - b.left);
    let current = { ...line[0] };
    for (const rect of line.slice(1)) {
      const gap = rect.left - (current.left + current.width);
      if (gap <= Math.max(current.height, rect.height) * 0.6) {
        const top = Math.min(current.top, rect.top);
        const bottom = Math.max(current.top + current.height, rect.top + rect.height);
        const right = Math.max(current.left + current.width, rect.left + rect.width);
        current = { left: current.left, top, width: right - current.left, height: bottom - top };
      } else {
        boxes.push(current);
        current = { ...rect };
      }
    }
    boxes.push(current);
  }
  return boxes;
}

/** Range text with pdf.js's line-end <br> read as a space, so wrapped words stay apart. */
function rangeText(range) {
  const fragment = range.cloneContents();
  for (const br of fragment.querySelectorAll("br")) br.replaceWith(" ");
  return fragment.textContent;
}

/** One page's line boxes and quote for a range that starts in its text layer; a range that runs on is clipped. */
function selectionOnPage(range, pageDiv, textLayer, page) {
  const clipped = !textLayer.contains(range.endContainer);
  const part = range.cloneRange();
  if (clipped) part.setEnd(textLayer, textLayer.childNodes.length);
  const exact = rangeText(part).replace(/\s+/g, " ").trim();
  if (!exact || exact.length > MAX_QUOTE) return null;
  const box = pageBox(pageDiv);
  if (box.width <= 0 || box.height <= 0) return null;
  const fractions = selectedTextRects(part)
    .filter((r) => r.bottom > box.top && r.top < box.top + box.height)
    .map((r) => ({
      left: (r.left - box.left) / box.width,
      top: (r.top - box.top) / box.height,
      width: r.width / box.width,
      height: r.height / box.height,
    }));
  const boxes = mergeLines(fractions);
  if (!boxes.length || boxes.length > MAX_QUADS) return null;
  const before = document.createRange();
  before.setStart(textLayer, 0);
  before.setEnd(part.startContainer, part.startOffset);
  const after = document.createRange();
  after.setStart(part.endContainer, part.endOffset);
  after.setEnd(textLayer, textLayer.childNodes.length);
  return {
    page,
    boxes,
    clipped,
    quote: {
      exact,
      prefix: compact(before.toString()).slice(-QUOTE_CONTEXT),
      suffix: compact(after.toString()).slice(0, QUOTE_CONTEXT),
    },
  };
}

// Quote search over a text layer with whitespace removed (garden's quote-highlights).

function findQuote(text, quote) {
  const exact = compact(quote.exact);
  if (!exact) return null;
  const matches = [];
  for (let at = text.indexOf(exact); at >= 0; at = text.indexOf(exact, at + 1)) matches.push(at);
  if (matches.length === 1) return matches[0];
  const prefix = compact(quote.prefix);
  const suffix = compact(quote.suffix);
  const fits = matches.filter(
    (at) =>
      (!prefix || text.slice(Math.max(0, at - prefix.length), at) === prefix) &&
      (!suffix || text.slice(at + exact.length, at + exact.length + suffix.length) === suffix),
  );
  return fits.length === 1 ? fits[0] : null;
}

function rangeForQuote(root, quote) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const segments = [];
  let text = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const piece = compact(node.data);
    if (!piece) continue;
    segments.push({ node, start: text.length, end: text.length + piece.length });
    text += piece;
  }
  const start = findQuote(text, quote);
  if (start == null) return null;
  const point = (character, after) => {
    const segment = segments.find((s) => s.start <= character && character < s.end);
    if (!segment) return null;
    let position = segment.start;
    for (let offset = 0; offset < segment.node.length; offset++) {
      if (/\s/u.test(segment.node.data[offset])) continue;
      if (position === character) return { node: segment.node, offset: offset + Number(after) };
      position += 1;
    }
    return null;
  };
  const a = point(start, false);
  const b = point(start + compact(quote.exact).length - 1, true);
  if (!a || !b) return null;
  const range = document.createRange();
  range.setStart(a.node, a.offset);
  range.setEnd(b.node, b.offset);
  return range;
}

/** Builds page n's text layer off screen (pdf.js only renders visible ones) and looks for the quote. */
async function findOnPage(n, quote) {
  const { TextLayer } = globalThis.pdfjsLib ?? {};
  if (!TextLayer) return null;
  const pdfPage = await app.pdfDocument.getPage(n);
  const viewport = pdfPage.getViewport({ scale: 2 });
  const ghost = h("div", { class: "an-ghost", "aria-hidden": "true" });
  ghost.style.cssText = `width:${viewport.width}px;height:${viewport.height}px;--scale-factor:2;--user-unit:1;--total-scale-factor:2;--scale-round-x:1px;--scale-round-y:1px`;
  const textDiv = h("div", { class: "textLayer" });
  ghost.append(textDiv);
  document.body.append(ghost);
  try {
    const layer = new TextLayer({
      textContentSource: pdfPage.streamTextContent({
        includeMarkedContent: true,
        disableNormalization: true,
      }),
      container: textDiv,
      viewport,
    });
    await layer.render();
    const range = rangeForQuote(textDiv, quote);
    const found = range && selectionOnPage(range, ghost, textDiv, n);
    if (!found) return null;
    return { type: "text", page: n, quads: found.boxes.map((b) => boxQuad(b, viewport)), quote: found.quote };
  } finally {
    ghost.remove();
  }
}

async function reanchor(target) {
  if (target.type !== "text") return target.page <= S.pages ? target : null;
  for (const offset of [0, -1, 1, -2, 2]) {
    const n = target.page + offset;
    if (n < 1 || n > S.pages) continue;
    const found = await findOnPage(n, target.quote).catch(() => null);
    if (found) return found;
  }
  return null;
}

async function reanchorStale(stale) {
  const lost = [];
  for (const mark of stale) {
    if (book.entries.has(mark.id)) continue;
    const target = await reanchor(mark.target);
    if (target) book.adopt(mark, target);
    else lost.push(mark);
  }
  S.orphans = lost;
  schedule();
  const moved = stale.length - lost.length;
  if (moved > 0) toast(`moved ${moved} ${moved === 1 ? "mark" : "marks"} onto this copy of the pdf`);
  if (lost.length)
    toast(`${lost.length} ${lost.length === 1 ? "mark" : "marks"} lost in the new copy, see the marks panel`);
}

// Order and lookup

const topOf = (t) => (t.type === "text" ? -t.quads[0][1] : t.type === "region" ? -t.rect[3] : -Infinity);

function sortedEntries() {
  return [...book.entries.values()].sort(
    (a, b) =>
      a.mark.target.page - b.mark.target.page ||
      topOf(a.mark.target) - topOf(b.mark.target) ||
      a.mark.createdAt - b.mark.createdAt,
  );
}

function excerpt(mark) {
  if (mark.target.type === "text") return mark.target.quote.exact;
  const body = mark.body.trim().split("\n")[0];
  return body || (mark.target.type === "region" ? "region" : "page note");
}

// Actions

function activate(id, { scroll = false, focus = false, open = false } = {}) {
  S.activeId = id && book.entries.has(id) ? id : null;
  S.focusId = focus && S.activeId ? S.activeId : null;
  const opened = S.activeId && (focus || open) && setPanel(true);
  // Opening the panel resizes the viewer in the next frame, and pdf.js then restores its old
  // location; scroll after that.
  const shown = S.activeId;
  if (shown && scroll) opened ? requestAnimationFrame(() => scrollToMark(shown)) : scrollToMark(shown);
  schedule();
}

function scrollToMark(id) {
  const entry = book.entries.get(id);
  const view = entry && pageView(entry.mark.target.page);
  if (!view?.div || !view.viewport) return;
  const top = targetBoxes(entry.mark.target, view.viewport)[0]?.top ?? 0;
  const box = pageBox(view.div);
  const outer = container.getBoundingClientRect();
  const y = box.top + top * box.height - outer.top;
  container.scrollTo({ top: container.scrollTop + y - container.clientHeight * 0.3, behavior: "instant" });
}

function ready() {
  if (S.doc) return true;
  toast("still reading the pdf, try again in a moment");
  return false;
}

function markFromSelection(kind, focus) {
  const sel = S.selection ?? readSelection();
  if (!sel || !ready()) return;
  const view = pageView(sel.page);
  if (!view?.viewport) return;
  const target = {
    type: "text",
    page: sel.page,
    quads: sel.boxes.map((box) => boxQuad(box, view.viewport)),
    quote: sel.quote,
  };
  const entry = book.create(kind, target);
  document.getSelection()?.removeAllRanges();
  S.selection = null;
  activate(entry.mark.id, { focus });
  if (sel.clipped) toast(`marks stay on one page, so this one covers p. ${sel.page}`);
}

function pageNote() {
  if (!ready()) return;
  const entry = book.create("mark", { type: "page", page: app.page });
  activate(entry.mark.id, { focus: true });
}

function removeMark(id) {
  book.remove(id);
  if (S.activeId === id) S.activeId = null;
  toast("mark deleted", { label: "undo", run: undo }, UNDO_WINDOW_MS);
}

function undo() {
  const restored = book.undo();
  if (!restored) return false;
  activate(restored.mark.id);
  toast("mark restored");
  return true;
}

function step(direction) {
  const list = sortedEntries();
  if (!list.length) return;
  const index = list.findIndex((e) => e.mark.id === S.activeId);
  let next;
  if (index >= 0) next = list[clamp(index + direction, 0, list.length - 1)];
  else if (direction > 0) next = list.find((e) => e.mark.target.page >= app.page) ?? list.at(-1);
  else next = list.findLast((e) => e.mark.target.page <= app.page) ?? list[0];
  if (next) activate(next.mark.id, { scroll: true });
}

async function copyText(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
    return true;
  } catch {
    toast("copy failed, the clipboard is unavailable here");
    return false;
  }
}

const copyMarkQuote = (mark) => copyText(quoteMarkdown(mark, S.title), "quote copied as a garden quote");
const copyMarkLink = (mark) => copyText(viewerUrl(S.src, mark.id), "link copied");

function copySelection() {
  const sel = S.selection ?? readSelection();
  if (!sel) return;
  void copyMarkQuote({ src: S.src, target: { type: "text", page: sel.page, quote: sel.quote } });
}

function setTool(tool) {
  S.tool = tool;
  container.classList.toggle("an-region", tool === "region");
  if (tool === "region") {
    document.getSelection()?.removeAllRanges();
    S.selection = null;
  }
  schedule();
}

const marksButton = h("button", {
  id: "anMarksButton",
  class: "toolbarButton",
  type: "button",
  title: "marks (M)",
  "aria-pressed": "false",
  onclick: () => setPanel(!S.panelOpen),
}, h("span", {}, "marks"));
document.getElementById("downloadButton")?.before(marksButton);

const shareButton = h("button", {
  id: "anShareButton",
  class: "toolbarButton",
  type: "button",
  title: "share and sync",
  "aria-haspopup": "dialog",
  "aria-expanded": "false",
  "aria-controls": "anShare",
  onclick: () => setShare(!S.shareOpen),
}, h("span", {}, "share"));
marksButton.before(shareButton);

const shareState = h("span", { id: "anShareState", class: "an-share-state" });
const shareMeta = h("span", { class: "an-share-meta" });
const copyWrite = h(
  "button",
  { id: "anCopyWrite", type: "button", onclick: () => copyShareLink("write") },
  "copy write link",
);
const copyRead = h(
  "button",
  { id: "anCopyRead", type: "button", title: "anyone with this link can read the marks", onclick: () => copyShareLink("read") },
  "copy read link",
);
const shareHint = h("p", { id: "anShareHint", class: "an-share-hint", hidden: true });
const sharePopover = h(
  "div",
  { id: "anShare", class: "an-share", role: "dialog", "aria-label": "share this pdf", tabindex: "-1", hidden: true },
  h("div", { class: "an-share-head" }, h("span", { class: "an-share-label" }, "sync"), shareState, shareMeta),
  h("div", { class: "an-buttons" }, copyWrite, copyRead),
  shareHint,
);

const MODE_LABEL = { own: "your room", write: "joined, can write", read: "joined, read only" };

function renderShare() {
  const sync = S.sync;
  const state = !S.doc ? null : S.online === false ? "host" : (sync?.state ?? null);
  shareState.dataset.sync = state ?? "unknown";
  fill(
    shareState,
    h("span", { class: "an-sync-dot", "aria-hidden": "true" }),
    state === "host" ? "host offline" : state ? SYNC_LABEL[state] : "checking…",
  );
  const on = state != null && state !== "off" && state !== "host";
  const meta = [];
  if (on && sync.mode) meta.push(MODE_LABEL[sync.mode] ?? sync.mode);
  if (on && sync.pending) meta.push(`${sync.pending} pending`);
  shareMeta.textContent = meta.join(" · ");
  shareMeta.hidden = !meta.length;
  const readOnly = state === "read-only" || sync?.mode === "read";
  copyWrite.disabled = !on || readOnly;
  copyRead.disabled = !on;
  copyWrite.title = on && readOnly ? "you can only read this pdf's marks" : "anyone with this link can add and edit marks";
  shareHint.hidden = state !== "off";
  if (state === "off") fill(shareHint, h("span", null, "sync is off; to turn it on, run"), h("code", null, SYNC_INIT));
}

function placeShare() {
  const rect = shareButton.getBoundingClientRect();
  const width = sharePopover.offsetWidth;
  sharePopover.style.top = `${Math.round(rect.bottom + 4)}px`;
  sharePopover.style.left = `${Math.round(clamp(rect.right - width, 8, Math.max(8, window.innerWidth - width - 8)))}px`;
}

function setShare(open) {
  if (S.shareOpen === open) return;
  const hadFocus = sharePopover.contains(document.activeElement);
  S.shareOpen = open;
  sharePopover.hidden = !open;
  shareButton.setAttribute("aria-expanded", String(open));
  if (open) {
    renderShare();
    placeShare();
    void refreshSync();
    (sharePopover.querySelector("button:not(:disabled)") ?? sharePopover).focus();
  } else if (hadFocus) shareButton.focus();
}

async function copyShareLink(mode) {
  if (!ready()) return;
  try {
    const { url } = await call("share.link", { doc: S.doc, mode });
    hostAnswered();
    if (await copyText(url, `${mode} link copied`)) setShare(false);
  } catch (error) {
    if (retryable(error)) hostLost(error);
    toast(`no ${mode} link: ${error.message}`);
  }
}

document.addEventListener(
  "pointerdown",
  (event) => {
    if (S.shareOpen && !sharePopover.contains(event.target) && !shareButton.contains(event.target)) setShare(false);
  },
  true,
);
window.addEventListener("resize", () => S.shareOpen && placeShare());

function setPanel(open) {
  if (S.panelOpen === open) return false;
  S.panelOpen = open;
  panel.hidden = !open;
  document.documentElement.classList.toggle("an-panel-open", open);
  marksButton.classList.toggle("toggled", open);
  marksButton.setAttribute("aria-pressed", String(open));
  // pdf.js refits "auto" and "page-width" zoom on window resize only.
  requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  if (!open && panel.contains(document.activeElement)) container.focus();
  schedule();
  return true;
}

function openNotes() {
  window.open(`${chrome.runtime.getURL("notes/index.html")}${S.doc ? `#doc=${S.doc}` : ""}`, "_blank");
}

function dropOrphan(mark) {
  S.orphans = S.orphans.filter((m) => m.id !== mark.id);
  book.entries.set(mark.id, { mark, revision: mark.revision, status: "saved" });
  removeMark(mark.id);
}

// Selection bubble

const bubble = h(
  "div",
  { id: "anBubble", class: "an-bubble", role: "toolbar", "aria-label": "mark the selection", hidden: true },
  kinds.map((kind) =>
    h(
      "button",
      {
        type: "button",
        title: `${KINDS[kind].label} (${KINDS[kind].key})`,
        onclick: () => markFromSelection(kind, kind !== "mark"),
      },
      glyph(kind),
      KINDS[kind].label,
    ),
  ),
  h(
    "button",
    { type: "button", title: "mark with a note (n)", onclick: () => markFromSelection("mark", true) },
    "note",
  ),
  h("button", { type: "button", title: "copy as a garden quote (c)", onclick: copySelection }, "copy"),
);
bubble.addEventListener("pointerdown", (e) => e.preventDefault());

function readSelection() {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount || S.tool === "region") return null;
  const range = sel.getRangeAt(0);
  if (!viewerEl.contains(range.commonAncestorContainer)) return null;
  const start =
    range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  const textLayer = start?.closest(".textLayer");
  const pageDiv = textLayer?.closest(".page");
  if (!pageDiv) return null;
  const found = selectionOnPage(range, pageDiv, textLayer, Number(pageDiv.dataset.pageNumber));
  return found && { ...found, range: range.cloneRange() };
}

function placeBubble() {
  const sel = S.selection;
  const rects = sel ? [...sel.range.getClientRects()].filter((r) => r.width > 0) : [];
  if (!rects.length) {
    bubble.hidden = true;
    return;
  }
  const outer = container.getBoundingClientRect();
  const top = Math.min(...rects.map((r) => r.top));
  const bottom = Math.max(...rects.map((r) => r.bottom));
  const right = Math.max(...rects.map((r) => r.right));
  if (bottom < outer.top || top > outer.bottom) {
    bubble.hidden = true;
    return;
  }
  bubble.hidden = false;
  const width = bubble.offsetWidth;
  const height = bubble.offsetHeight;
  let y = bottom + 6;
  if (y + height > outer.bottom - 4) y = top - height - 6;
  const x = clamp(right - width, outer.left + 8, Math.max(outer.left + 8, outer.right - width - 8));
  bubble.style.left = `${Math.round(x)}px`;
  bubble.style.top = `${Math.round(clamp(y, outer.top + 4, outer.bottom - height - 4))}px`;
}

let selectionTimer = 0;
document.addEventListener("selectionchange", () => {
  clearTimeout(selectionTimer);
  selectionTimer = setTimeout(() => {
    S.selection = readSelection();
    placeBubble();
  }, 90);
});
container.addEventListener("scroll", () => S.selection && placeBubble(), { passive: true });

// Painting marks on pages

function layersOf(div) {
  let layer = div.querySelector(":scope > .an-layer");
  let pins = div.querySelector(":scope > .an-pins");
  if (!layer) div.append((layer = h("div", { class: "an-layer", "aria-hidden": "true" })));
  if (!pins) div.append((pins = h("div", { class: "an-pins" })));
  return { layer, pins };
}

function byPage() {
  const pages = new Map();
  for (const entry of book.entries.values()) {
    const n = entry.mark.target.page;
    if (!pages.has(n)) pages.set(n, []);
    pages.get(n).push(entry);
  }
  return pages;
}

function paintPage(view, entries = []) {
  const vp = view.viewport;
  if (!view.div || !vp) return;
  if (!entries.length && !view.div.querySelector(":scope > .an-layer")) return;
  const { layer, pins } = layersOf(view.div);
  const boxes = [];
  const glyphs = [];
  for (const { mark, status } of entries) {
    const active = mark.id === S.activeId;
    if (mark.target.type === "page") {
      glyphs.push(
        h(
          "button",
          {
            type: "button",
            class: "an-pin",
            "data-kind": mark.kind,
            "data-active": active,
            "data-id": mark.id,
            title: `${KINDS[mark.kind].label}: page note`,
            onclick: () => activate(mark.id, { open: true }),
          },
          h("span", {}, KINDS[mark.kind].glyph),
        ),
      );
      continue;
    }
    for (const box of targetBoxes(mark.target, vp)) {
      const node = h("div", {
        class: "an-mark",
        "data-kind": mark.kind,
        "data-id": mark.id,
        "data-region": mark.target.type === "region",
        "data-active": active,
        "data-status": status,
      });
      node.style.cssText = `left:${box.left * 100}%;top:${box.top * 100}%;width:${box.width * 100}%;height:${box.height * 100}%`;
      boxes.push(node);
    }
  }
  fill(layer, ...boxes);
  fill(pins, ...glyphs);
}

function paintAll() {
  if (!app.pdfViewer || !app.pagesCount) return;
  const pages = byPage();
  for (let i = 0; i < app.pagesCount; i++) {
    const view = app.pdfViewer.getPageView(i);
    if (view) paintPage(view, pages.get(i + 1));
  }
}

/** pdf.js empties a page div when it re-renders it; put the layers back where they went missing. */
function ensureLayers() {
  if (!app.pdfViewer || !app.pagesCount) return;
  const pages = byPage();
  for (const [n, entries] of pages) {
    const view = pageView(n);
    if (view?.div && !view.div.querySelector(":scope > .an-layer")) paintPage(view, entries);
  }
}

// Pointer: activate a mark by clicking it, draw a region with the region tool.

function pageAt(target) {
  const div = target instanceof Element ? target.closest("#viewer .page") : null;
  return div ? { div, n: Number(div.dataset.pageNumber) } : null;
}

container.addEventListener("pointerdown", (event) => {
  if (S.tool !== "region" || event.button !== 0) return;
  const hit = pageAt(event.target);
  const view = hit && pageView(hit.n);
  if (!view?.viewport) return;
  event.preventDefault();
  const box0 = pageBox(hit.div);
  const fx = (x) => clamp((x - box0.left) / box0.width, 0, 1);
  const fy = (y) => clamp((y - box0.top) / box0.height, 0, 1);
  const start = { x: fx(event.clientX), y: fy(event.clientY) };
  const draft = h("div", { class: "an-draft" });
  hit.div.append(draft);
  let box = { left: start.x, top: start.y, width: 0, height: 0 };
  const move = (e) => {
    const x = fx(e.clientX);
    const y = fy(e.clientY);
    box = {
      left: Math.min(start.x, x),
      top: Math.min(start.y, y),
      width: Math.abs(x - start.x),
      height: Math.abs(y - start.y),
    };
    draft.style.cssText = `left:${box.left * 100}%;top:${box.top * 100}%;width:${box.width * 100}%;height:${box.height * 100}%`;
  };
  const finish = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", finish);
    window.removeEventListener("pointercancel", finish);
    draft.remove();
    setTool("select");
    if (box.width < 0.01 || box.height < 0.005 || !ready()) return;
    const entry = book.create("mark", { type: "region", page: hit.n, rect: boxRect(box, view.viewport) });
    activate(entry.mark.id, { focus: true });
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", finish);
  window.addEventListener("pointercancel", finish);
});

container.addEventListener("pointerup", (event) => {
  if (S.tool === "region" || event.button !== 0) return;
  const current = document.getSelection();
  if (current && !current.isCollapsed) return;
  if (event.target instanceof Element && event.target.closest("a, button, .an-pin")) return;
  const hit = pageAt(event.target);
  const view = hit && pageView(hit.n);
  if (!view?.viewport) return;
  const box = pageBox(hit.div);
  const x = (event.clientX - box.left) / box.width;
  const y = (event.clientY - box.top) / box.height;
  const slop = 0.004;
  let found = null;
  for (const { mark } of book.entries.values()) {
    if (mark.target.page !== hit.n) continue;
    const inside = targetBoxes(mark.target, view.viewport).some(
      (b) =>
        x >= b.left - slop &&
        x <= b.left + b.width + slop &&
        y >= b.top - slop &&
        y <= b.top + b.height + slop,
    );
    if (inside) found = mark.id;
  }
  if (found) activate(found, { open: true });
  else if (S.activeId) activate(null);
});

// Marks panel

const filterInput = h("input", {
  type: "search",
  class: "an-filter",
  placeholder: "filter quotes and notes",
  "aria-label": "filter marks",
  spellcheck: "false",
});
filterInput.addEventListener("input", () => {
  S.filter = filterInput.value;
  schedule();
});
filterInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.stopPropagation();
    filterInput.blur();
    container.focus();
  }
});

const segmented = h("div", { class: "an-seg", role: "group", "aria-label": "show kinds" });
const countEl = h("span", { class: "an-count" });
const listEl = h("ol", { class: "an-list" });
const emptyEl = h("p", { class: "an-empty" });
const orphanSection = h("section", { class: "an-orphans", hidden: true });
const panel = h(
  "aside",
  { id: "anPanel", class: "an-panel", "aria-label": "marks", hidden: true },
  h(
    "header",
    { class: "an-head" },
    h("h2", null, "marks"),
    countEl,
    h(
      "button",
      { type: "button", class: "an-close", title: "close (M)", onclick: () => setPanel(false) },
      "close",
    ),
  ),
  filterInput,
  segmented,
  listEl,
  emptyEl,
  orphanSection,
);

function renderSegmented() {
  fill(segmented, 
    ...["all", ...kinds].map((kind) =>
      h(
        "button",
        {
          type: "button",
          "aria-pressed": S.kindFilter === kind,
          onclick: () => {
            S.kindFilter = kind;
            schedule();
          },
        },
        kind === "all" ? "all" : [glyph(kind), KINDS[kind].label],
      ),
    ),
  );
}

function buildRow(entry) {
  const { mark } = entry;
  return h(
    "button",
    {
      type: "button",
      class: "an-row",
      "data-kind": mark.kind,
      onclick: () => activate(mark.id, { scroll: true }),
    },
    glyph(mark.kind),
    h("span", { class: "an-page" }, `p. ${mark.target.page}`),
    h("span", { class: "an-row-text" }, excerpt(mark)),
    entry.status !== "saved"
      ? h("span", { class: "an-row-status", title: saveLabel[entry.status] }, "•")
      : null,
  );
}

function buildCard(id) {
  const input = h("textarea", {
    class: "an-input",
    "aria-label": "note",
    placeholder: "write a note, markdown works",
    maxlength: MAX_BODY,
    spellcheck: "true",
  });
  input.addEventListener("input", () => book.update(id, { body: input.value }));
  input.addEventListener("blur", () => {
    schedule();
    void maybeReload();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      input.blur();
      container.focus();
    }
  });
  const card = {
    id,
    el: h("article", { class: "an-card" }),
    meta: h("div", { class: "an-meta" }),
    quote: h("blockquote", { class: "an-quote" }),
    input,
    error: h("p", { class: "an-error" }),
    conflict: h("section", { class: "an-conflict", "aria-label": "conflicting versions" }),
    footer: h("footer", { class: "an-actions" }),
  };
  card.el.append(card.meta, card.quote, card.input, card.error, card.conflict, card.footer);
  return card;
}

function updateCard(card, entry) {
  const { mark, status } = entry;
  card.el.dataset.kind = mark.kind;
  card.el.dataset.status = status;
  const what = mark.target.type === "region" ? "region" : mark.target.type === "page" ? "page note" : null;
  fill(card.meta, 
    h(
      "button",
      { type: "button", class: "an-jump", title: "scroll to the mark", onclick: () => scrollToMark(mark.id) },
      glyph(mark.kind),
      h("span", null, KINDS[mark.kind].label),
      h("span", { class: "an-page" }, `p. ${mark.target.page}`),
      what && h("span", { class: "an-what" }, what),
    ),
    status !== "saved" ? h("span", { class: "an-status", role: "status" }, saveLabel[status]) : null,
  );
  card.quote.hidden = mark.target.type !== "text";
  card.quote.textContent = mark.target.type === "text" ? mark.target.quote.exact : "";
  card.input.hidden = status === "conflict";
  if (document.activeElement !== card.input && card.input.value !== mark.body) card.input.value = mark.body;
  card.error.hidden = !entry.error;
  card.error.textContent = entry.error ?? "";
  card.conflict.hidden = status !== "conflict";
  if (status === "conflict") {
    const theirs = entry.conflict?.deletedAt ? null : entry.conflict;
    fill(card.conflict, 
      h("p", null, theirs ? "the store has a newer version of this mark" : "this mark was deleted elsewhere"),
      theirs?.body
        ? h("details", null, h("summary", null, "stored note"), h("p", { class: "an-theirs" }, theirs.body))
        : null,
      h(
        "div",
        { class: "an-buttons" },
        h("button", { type: "button", onclick: () => book.resolve(mark.id, "mine") }, "keep mine"),
        h(
          "button",
          {
            type: "button",
            onclick: () => {
              book.resolve(mark.id, "theirs");
              if (!book.entries.has(mark.id)) S.activeId = null;
            },
          },
          theirs ? "take stored" : "let it go",
        ),
      ),
    );
  }
  fill(card.footer, 
    h(
      "div",
      { class: "an-kinds", role: "group", "aria-label": "kind" },
      kinds.map((kind) =>
        h(
          "button",
          {
            type: "button",
            "aria-pressed": mark.kind === kind,
            "aria-label": KINDS[kind].label,
            title: `${KINDS[kind].label} (${KINDS[kind].key})`,
            onclick: () => book.update(mark.id, { kind }, true),
          },
          glyph(kind),
        ),
      ),
    ),
    h(
      "button",
      { type: "button", title: "copy as a garden quote (c)", onclick: () => copyMarkQuote(mark) },
      "quote",
    ),
    h(
      "button",
      { type: "button", title: "copy a link to this mark", onclick: () => copyMarkLink(mark) },
      "link",
    ),
    h(
      "button",
      { type: "button", class: "an-delete", title: "delete (backspace)", onclick: () => removeMark(mark.id) },
      "delete",
    ),
  );
}

const rows = new Map();

function renderPanel() {
  const all = sortedEntries();
  countEl.textContent = String(all.length);
  if (!S.panelOpen) return;
  renderSegmented();
  const query = S.filter.trim().toLowerCase();
  const visible = all.filter(({ mark }) => {
    if (S.kindFilter !== "all" && mark.kind !== S.kindFilter) return false;
    if (!query) return true;
    const quote = mark.target.type === "text" ? mark.target.quote.exact : "";
    return `${quote}\n${mark.body}`.toLowerCase().includes(query);
  });
  const desired = [];
  for (const entry of visible) {
    const id = entry.mark.id;
    let row = rows.get(id);
    if (!row) rows.set(id, (row = { li: h("li", { "data-id": id }), sig: null, card: null }));
    if (id === S.activeId) {
      if (!row.card) {
        row.card = buildCard(id);
        fill(row.li, row.card.el);
        row.sig = null;
      }
      updateCard(row.card, entry);
    } else {
      const sig = `${entry.mark.kind}|${entry.mark.target.page}|${excerpt(entry.mark)}|${entry.status}`;
      if (row.card || row.sig !== sig) {
        row.card = null;
        row.sig = sig;
        fill(row.li, buildRow(entry));
      }
    }
    desired.push(row.li);
  }
  const keep = new Set(desired);
  for (const [id, row] of rows) {
    if (!keep.has(row.li)) {
      row.li.remove();
      rows.delete(id);
    }
  }
  desired.forEach((li, i) => {
    if (listEl.children[i] !== li) listEl.insertBefore(li, listEl.children[i] ?? null);
  });
  emptyEl.hidden = visible.length > 0;
  emptyEl.textContent = all.length
    ? "no marks match"
    : S.doc
      ? "select text and press a, q or x to mark it; v draws a region, A notes the page"
      : "reading the pdf…";

  orphanSection.hidden = S.orphans.length === 0;
  if (S.orphans.length) {
    fill(orphanSection, 
      h("h2", null, "lost in the new copy"),
      h("p", { class: "an-empty" }, "the pdf changed and these quotes no longer appear near their old pages"),
      h(
        "ol",
        { class: "an-list" },
        S.orphans.map((mark) =>
          h(
            "li",
            null,
            h(
              "article",
              { class: "an-card", "data-kind": mark.kind },
              h(
                "div",
                { class: "an-meta" },
                glyph(mark.kind),
                h("span", { class: "an-page" }, `was p. ${mark.target.page}`),
              ),
              mark.target.type === "text"
                ? h("blockquote", { class: "an-quote" }, mark.target.quote.exact)
                : null,
              mark.body ? h("p", { class: "an-theirs" }, mark.body) : null,
              h(
                "div",
                { class: "an-buttons" },
                h("button", { type: "button", class: "an-delete", onclick: () => dropOrphan(mark) }, "drop"),
              ),
            ),
          ),
        ),
      ),
    );
  }

  const activeRow = S.activeId && rows.get(S.activeId);
  if (activeRow && S.scrolledId !== S.activeId) {
    activeRow.li.scrollIntoView({ block: "nearest" });
  }
  S.scrolledId = S.activeId;
  if (activeRow?.card && S.focusId === S.activeId) {
    activeRow.card.input.focus({ preventScroll: true });
    S.focusId = null;
  }
}

// Status bar: save state next to vim.js's page/zoom readout.

const statusEl = h("span", { id: "anStatus", "aria-live": "polite" });
const vimStatusRight = document.getElementById("vimStatusRight");
vimStatusRight?.before(statusEl);

function renderStatus() {
  const entries = [...book.entries.values()];
  const n = entries.length;
  const count = (status) => entries.filter((e) => e.status === status).length;
  const parts = [];
  if (S.tool === "region") parts.push("region: drag a box");
  if (S.doc) {
    parts.push(`${n} ${n === 1 ? "mark" : "marks"}`);
    const pending = count("pending");
    if (count("conflict")) parts.push("conflict");
    else if (count("error")) parts.push("not saved");
    else if (count("saving")) parts.push("saving…");
    else if (S.online === false) parts.push(pending ? `offline, ${pending} pending` : "offline");
    else if (pending) parts.push(`${pending} pending`);
    else if (S.opened) parts.push("saved");
    if (S.online !== false && S.sync) parts.push(SYNC_LABEL[S.sync.state]);
  }
  statusEl.textContent = parts.join(" · ");
  statusEl.dataset.sync = S.sync?.state ?? "";
  statusEl.dataset.state =
    S.online === false || count("pending") ? "offline" : count("conflict") || count("error") ? "error" : "ok";
  statusEl.title = S.online === false ? `store unreachable: ${S.offlineReason}` : "";
}

// Toast

const toastEl = h("div", { id: "anToast", class: "an-toast", role: "status", hidden: true });
let toastTimer = 0;

function toast(message, action, ms = 2400) {
  fill(toastEl, 
    ...[
      h("span", null, message),
      action
        ? h(
            "button",
            {
              type: "button",
              onclick: () => {
                toastEl.hidden = true;
                action.run();
              },
            },
            action.label,
          )
        : null,
    ].filter(Boolean),
  );
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.hidden = true), ms);
}

// Render loop

let frame = 0;
function schedule() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    paintAll();
    renderPanel();
    renderStatus();
    placeBubble();
    if (S.shareOpen) renderShare();
  });
}

// Keys (index.md). Unconditional keys go into vim.js's sequences, so counts and prefixes work;
// keys that depend on a selection or an active mark go through keyHooks.

Object.assign(sequences, {
  M: () => setPanel(!S.panelOpen),
  v: () => setTool(S.tool === "region" ? "select" : "region"),
  A: pageNote,
  "[": (n) => step(-n),
  "]": (n) => step(n),
  gn: openNotes,
});

keyHooks.push((e) => {
  if (hintsActive()) return false;
  const mod = e.metaKey || e.ctrlKey;
  if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") return book.canUndo && undo();
  if (mod || e.altKey) return false;
  if (e.key === "Escape") {
    if (S.shareOpen) setShare(false);
    else if (S.tool === "region") setTool("select");
    else if (S.selection) {
      document.getSelection()?.removeAllRanges();
      S.selection = null;
      placeBubble();
    } else if (S.activeId) activate(null);
    else return false;
    return true;
  }
  const sel = S.selection ?? readSelection();
  if (sel) {
    S.selection = sel;
    if (e.key in KIND_KEYS) {
      const kind = KIND_KEYS[e.key];
      markFromSelection(kind, kind !== "mark");
    } else if (e.key === "n") markFromSelection("mark", true);
    else if (e.key === "c") copySelection();
    else return false;
    return true;
  }
  const entry = S.activeId && book.entries.get(S.activeId);
  if (!entry) return false;
  if (e.key in KIND_KEYS) book.update(entry.mark.id, { kind: KIND_KEYS[e.key] }, true);
  else if (e.key === "c") void copyMarkQuote(entry.mark);
  else if (e.key === "Delete" || e.key === "Backspace") removeMark(entry.mark.id);
  else return false;
  return true;
});

const HELP_ROWS = [
  ["a q x", "with text selected: mark, question, disagree"],
  ["n  c", "with text selected: mark with a note, copy as a quote"],
  ["a q x  c", "with a mark active: change its kind, copy it"],
  ["del  cmd-z", "delete the active mark, restore it"],
  ["[  ]", "previous / next mark"],
  ["v", "region tool: drag a box around a figure"],
  ["A", "note on the current page"],
  ["M", "toggle the marks panel"],
  ["gn", "open the notes page"],
];

{
  const last = HELP.findIndex(([keys]) => keys.startsWith("?"));
  HELP.splice(last < 0 ? HELP.length : last, 0, ...HELP_ROWS);
  const help = document.getElementById("vimHelp");
  const anchor =
    [...(help?.children ?? [])].find((row) => row.firstChild?.textContent.startsWith("?")) ?? null;
  for (const [keys, text] of HELP_ROWS)
    help?.insertBefore(h("div", null, h("kbd", null, keys), h("span", null, text)), anchor);
}

// Document identity and loading

function titleOf(meta) {
  const fromMeta = (meta?.metadata?.get?.("dc:title") || meta?.info?.Title || "").trim();
  if (fromMeta) return fromMeta;
  try {
    const name = decodeURIComponent(new URL(S.src).pathname.split("/").pop() ?? "");
    if (name) return name.replace(/\.pdf$/i, "");
  } catch {}
  return S.src || "untitled";
}

async function openDoc() {
  try {
    const reply = await call("doc.open", {
      doc: S.doc,
      src: S.src,
      title: S.title,
      pages: S.pages,
      bytes: S.bytes,
    });
    hostAnswered();
    S.opened = true;
    const ops = await loadPending(S.src).catch(() => []);
    book.load(reply.marks ?? [], ops);
    void reanchorStale(reply.stale ?? []);
    void refreshSync();
  } catch (error) {
    if (retryable(error)) hostLost(error);
    else toast(`marks unavailable: ${error.message}`);
  }
  applyHash();
}

function applyHash() {
  const id = /(?:^#|&)mark=([a-z2-7]{10})/.exec(location.hash)?.[1];
  if (!id) return;
  if (!book.entries.has(id)) {
    S.hashId = id;
    return;
  }
  S.hashId = null;
  activate(id, { scroll: true, open: true });
}

let loading = 0;
async function start() {
  const pdf = app.pdfDocument;
  if (!pdf) return;
  const run = ++loading;
  book.reset();
  Object.assign(S, { doc: null, opened: false, activeId: null, orphans: [], selection: null, sync: null, reloadWanted: false });
  S.src = srcWithoutHash(new URLSearchParams(location.search).get("src") ?? app.url ?? "");
  S.pages = pdf.numPages;
  schedule();
  const [bytes, meta] = await Promise.all([pdf.getData(), pdf.getMetadata().catch(() => null)]);
  if (run !== loading) return;
  S.bytes = bytes.byteLength;
  S.doc = await sha256(bytes);
  S.title = titleOf(meta);
  if (run !== loading) return;
  const ops = await loadPending(S.src).catch(() => []);
  book.loadLocal(ops);
  // pdf.js sets its initial view once pages are in; #mark= scrolls after that.
  await Promise.race([app.pdfViewer.pagesPromise, new Promise((r) => setTimeout(r, 1500))]);
  if (run !== loading) return;
  await openDoc();
}

window.addEventListener("hashchange", applyHash);
window.addEventListener("pagehide", () => book.flush());
document.body.append(panel, bubble, sharePopover, toastEl);
renderSegmented();
schedule();

(async () => {
  await app.initializedPromise;
  const bus = app.eventBus;
  bus.on("documentloaded", start);
  for (const name of ["pagerendered", "textlayerrendered", "updateviewarea"]) {
    bus.on(name, () => requestAnimationFrame(ensureLayers));
  }
  for (const name of ["pagesinit", "rotationchanging", "scalechanging"])
    bus.on(name, () => setTimeout(schedule));
  bus.on("presentationmodechanged", () => setPanel(false));
  if (app.pdfDocument) start();
})();
