export const HOST = "dev.aarnphm.vimpdf";
export const TIMEOUT_MS = 10_000;

export const KINDS = {
  mark: { key: "a", glyph: "●", label: "mark" },
  question: { key: "q", glyph: "?", label: "question" },
  contra: { key: "x", glyph: "≠", label: "disagree" },
};

export class HostError extends Error {
  constructor(code, message, current) {
    super(message);
    this.code = code;
    this.current = current;
  }
}

let port = null;
let nextId = 1;
const waiting = new Map();
const listeners = new Set();
const subscribers = new Set();
let state = "idle";

const setState = (next, detail) => {
  state = next;
  for (const fn of listeners) fn(next, detail);
};

export const hostState = () => state;
export const onHostState = (fn) => (listeners.add(fn), () => listeners.delete(fn));

/** Unsolicited host messages (no `id`): `{ event: "marks.changed", doc }`, `{ event: "sync.state", doc, state }`. */
export const onEvent = (fn) => (subscribers.add(fn), () => subscribers.delete(fn));

const fail = (error) => {
  for (const { reject, timer } of waiting.values()) {
    clearTimeout(timer);
    reject(error);
  }
  waiting.clear();
};

const connect = () => {
  if (port) return port;
  port = chrome.runtime.connectNative(HOST);
  setState("connected");
  port.onMessage.addListener((reply) => {
    if (reply?.id == null && typeof reply?.event === "string") {
      for (const fn of subscribers) fn(reply);
      return;
    }
    const entry = waiting.get(reply?.id);
    if (!entry) return;
    waiting.delete(reply.id);
    clearTimeout(entry.timer);
    if (reply.ok) entry.resolve(reply);
    else entry.reject(new HostError(reply.error ?? "internal", reply.message ?? "the host refused", reply.current));
  });
  port.onDisconnect.addListener(() => {
    const message = chrome.runtime.lastError?.message ?? "the host closed";
    port = null;
    setState("offline", message);
    fail(new HostError("offline", message));
  });
  return port;
};

export function call(cmd, args = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = connect();
    } catch (error) {
      setState("offline", String(error));
      return reject(new HostError("offline", String(error)));
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new HostError("offline", `no reply to ${cmd} after ${TIMEOUT_MS} ms`));
    }, TIMEOUT_MS);
    waiting.set(id, { resolve, reject, timer });
    target.postMessage({ id, cmd, ...args });
  });
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
export const markId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => ALPHABET[b & 31]).join("");

export async function sha256(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export const srcWithoutHash = (src) => src.replace(/#.*$/, "");

export const viewerUrl = (src, id) =>
  `${chrome.runtime.getURL("web/viewer.html")}?src=${encodeURIComponent(srcWithoutHash(src))}${id ? `#mark=${id}` : ""}`;

export function quoteMarkdown(mark, title) {
  const page = mark.target.page;
  const link = `[${title}, p. ${page}](${srcWithoutHash(mark.src)}#page=${page})`;
  if (mark.target.type !== "text") return `> ${link}`;
  const lines = mark.target.quote.exact.split("\n").map((line) => `> ${line}`);
  return `${lines.join("\n")}\n> ${link}`;
}

const DAY_MS = 86_400_000;
export const nextReview = (mark) =>
  mark.reviewedAt == null ? mark.createdAt + DAY_MS : mark.reviewedAt + 2 ** mark.reviews * DAY_MS;

export const SYNC_INIT = "bun host/sync.ts init";
export const SYNC_LABEL = { live: "live", offline: "offline", "read-only": "read-only", off: "sync off" };

/** `sync.status` for one document as `{ state: live|offline|read-only|off, mode, room, ... }`. A host
 * that predates sync answers `invalid` for the command; that reads as sync off. */
export async function syncStatus(doc) {
  try {
    const reply = await call("sync.status", doc ? { doc } : {});
    if (!reply.enabled) return { ...reply, state: "off" };
    if (!doc || !reply.room) return { ...reply, state: reply.state ?? "offline" };
    return { ...reply, state: reply.mode === "read" ? "read-only" : (reply.state ?? "offline") };
  } catch (error) {
    if (error instanceof HostError && error.code === "invalid") return { enabled: false, state: "off" };
    throw error;
  }
}
