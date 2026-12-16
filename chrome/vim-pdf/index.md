---
name: vim-pdf
description: Chrome extension that opens PDFs in a bundled pdf.js viewer with vim motions, garden-style marks (mark, question, disagree) stored in a local SQLite file, and a notes page over every mark
metadata:
  type: reference
type: tooling
kind: index
status: current
basis: observed
author: claude
created: 2026-12-16
---

# vim-pdf

A content script sends every top-level PDF to `web/viewer.html?src=<url>`, a pdf.js 6.5 viewer with vim keys (`vim.js`), the Garden look (`garden.css`, `vim.css`), marks (`annotate.js`, `annotate.css`) and a notes page (`notes/`).

Marks follow the garden reader (`aarnphm.github.io`, `quartz/util/pdf-marks.ts`, `quartz/components/pdf-reader/`). The store is local: one SQLite file, written by a native messaging host. No server and no port.

## Run it

1. Build into the folder Chrome loads: `./build.sh ~/.local/share/chrome-extensions/vim-pdf`.
2. Register the host once per browser: `bun host/install.ts --browsers chrome,helium`. It writes `~/.local/state/vim-pdf/native-host` and `dev.aarnphm.vimpdf.json` into each browser's `NativeMessagingHosts` folder. The allowed extension id is the hash of the unpacked folder's path, so run it again after the folder moves.
3. Load `~/.local/share/chrome-extensions/vim-pdf` unpacked.
4. Sync (optional): `bun host/sync.ts init` on the first machine, `bun host/sync.ts export` there, `bun host/sync.ts import <code>` on each other machine, then restart the browser. See "Sync".
5. Check it end to end: `uv run e2e.py [out-dir]`. It builds into `out-dir/ext`, registers the host into a throwaway profile with its own database, drives headless Helium (select, `q`, `a`, `A`, region `v`; notes page; `#mark=` link back; reload) and writes screenshots and `result.json`. It never touches the real browsers or the real database.
6. Check sync: `bun host/sync-e2e.ts [out-dir]` (host processes over stdio, 11 scenarios) and `uv run e2e-sync.py [out-dir]` (three Helium profiles: two paired machines and a reader on a read link). Both start the garden relay from `~/workspace/garden` (`GARDEN` moves it) with `wrangler dev --local` on port 8791 and keep its state in the out dir.

The database is `~/.local/state/vim-pdf/marks.sqlite` (`VIM_PDF_DB` moves it; the installer writes it into the launcher).

## Files and owners

| path | what |
| --- | --- |
| `host/store.ts` | schema, migrations, queries (bun:sqlite) |
| `host/host.ts` | native messaging loop: 4-byte little-endian length + JSON, one reply per request |
| `host/install.ts` | launcher + host manifests, `--browsers`, `--dir`, `--ext`, `--uninstall`; installs `yjs` when missing |
| `host/ydoc.ts` | Yjs document per PDF, and the rebuild of `marks` rows from it |
| `host/sync.ts` | sync engine (lease, pull, push, compaction, events) and the `init`, `export`, `import`, `status` CLI |
| `host/crypto.ts` | HKDF, AES-GCM, Ed25519 over WebCrypto |
| `host/sync-e2e.ts` | sync check with real host processes and the dev relay |
| `web/marks-client.js` (source `marks-client.js`) | the one client of the host, shared by the viewer and the notes page |
| `annotate.js`, `annotate.css` | marks in the viewer: selection, highlights, region tool, the marks panel |
| `notes/index.html`, `notes/notes.js`, `notes/notes.css` | the notes page over every mark |
| `e2e.py` | headless Helium check through the real extension and host |
| `e2e-sync.py` | headless Helium sync check across three profiles and the dev relay |

## Identity

- `doc` is the SHA-256 of the PDF bytes, lowercase hex.
- `src` is the URL the viewer opened (`?src=`), without its hash. A `file://` URL counts.
- A mark keeps both. When the bytes at a `src` change, the old marks come back as `stale`; the viewer re-anchors a text mark by its quote near its old page and saves it under the new `doc`.

## Mark

```ts
type Kind = 'mark' | 'question' | 'contra'           // keys a, q, x; labels mark, question, disagree
type Quad = [x1, y1, x2, y2, x3, y3, x4, y4]           // PDF user space, TL TR BL BR (/QuadPoints order)
type Quote = { exact: string; prefix: string; suffix: string }   // prefix/suffix at most 64 chars
type Target =
  | { type: 'text'; page: number; quads: Quad[]; quote: Quote }   // at most 64 quads, exact at most 2048
  | { type: 'region'; page: number; rect: [x1, y1, x2, y2] }      // figure or equation box
  | { type: 'page'; page: number }                                // a note on the page
interface Mark {
  id: string            // /^[a-z2-7]{10}$/, made by the client
  doc: string; src: string
  kind: Kind; target: Target
  body: string          // Markdown, at most 16384 chars
  revision: number      // >= 1 once stored
  createdAt: number; updatedAt: number   // ms since epoch
  reviewedAt: number | null; reviews: number
}
```

## Schema

```sql
documents(doc TEXT PRIMARY KEY, src TEXT NOT NULL, title TEXT NOT NULL, pages INTEGER NOT NULL,
          bytes INTEGER NOT NULL, first_seen INTEGER NOT NULL, last_opened INTEGER NOT NULL)
marks(mark_id TEXT PRIMARY KEY, doc TEXT NOT NULL, src TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('mark','question','contra')),
      page INTEGER NOT NULL, target TEXT NOT NULL,          -- JSON
      quote TEXT NOT NULL DEFAULT '',                       -- target.quote.exact, for search
      body TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL CHECK (revision > 0),
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER,
      reviewed_at INTEGER, reviews INTEGER NOT NULL DEFAULT 0)
marks_fts  -- FTS5 over quote and body, kept in step by triggers
```

`PRAGMA user_version` numbers the migrations. WAL mode.

## Protocol

Request `{ id: number, cmd: string, ...args }`. `id` is the request id, so a command that names a mark outside `mark` takes it as `markId`. Reply `{ id, ok: true, ...result }` or `{ id, ok: false, error: code, message, current? }`. Codes: `invalid`, `conflict`, `not-found`, `internal`. Chrome caps one host reply at 1 MB, so lists page.

| cmd | args | result |
| --- | --- | --- |
| `ping` | | `{ db, version }` |
| `doc.open` | `doc, src, title, pages, bytes` | upserts the document (keeps `first_seen`, sets `last_opened`); `{ marks, stale }`: live marks of `doc`, and live marks with the same `src` and another `doc` |
| `mark.put` | `mark: {id, doc, src, kind, target, body}, revision` | `revision` is the stored revision the client last saw, 0 to create. Mismatch: `conflict` with `current`. Writing a deleted mark restores it (undo). `{ mark }` |
| `mark.delete` | `markId, revision` | tombstone, revision + 1; `{ revision }` |
| `mark.review` | `markId` | `reviewed_at = now`, `reviews + 1`; `{ mark }` |
| `marks.query` | `q?, kind?, doc?, due?, limit? (200), cursor?` | live marks with their document `title`, newest `updated_at` first; `q` is FTS5 over quote and body; `due: true` returns marks whose next review is due (see below), oldest due first; `{ marks, cursor? }` |
| `docs.list` | | `{ docs: [{ doc, src, title, pages, lastOpened, counts: {mark, question, contra} }] }`, newest `lastOpened` first, documents with no live marks included |
| `doc.export` | `doc` | `{ markdown }`: every live mark of the document in page order, each a garden quote (below) followed by its body |

Review: a mark is due when `reviewed_at` is null and it is older than one day, or when `now >= reviewed_at + 2^reviews days`. Matuschak's resurfacing, without grading.

Garden quote, as the garden's `quoteText`:

```text
> <line 1 of quote.exact>
> <line 2>
> [<title>, p. <page>](<src>#page=<page>)
```

A region or page mark has no quote lines. `<src>#page=N` opens the viewer at that page through `redirect.js`. The viewer also reads `#mark=<id>` and scrolls to and opens that mark.

## Sync

Marks sync between machines and to other people through a relay in the garden worker (`aarnphm.github.io`, `worker/pdf-sync*.ts`, path `/pdf-sync/`). The relay stores and forwards sealed blobs. It never sees a key, a mark, a document hash or a URL.

### Model

- One Yjs document per PDF. The SQLite file stays the store: the Yjs updates are its source of truth for synced documents, and `marks` is rebuilt from the Yjs document after every change, so queries, FTS, review and the notes page do not change.
- Yjs layout: root map `marks`: `mark_id → Y.Map { kind, page, target (JSON string), quote (JSON string), src, title, createdAt, updatedAt, deletedAt, reviewedAt, reviews, body: Y.Text }`. Scalar fields are last-writer-wins. `body` merges per character.
- Local revisions stay: every change to a mark, local or remote, adds 1 to its `revision`, so `mark.put` keeps its `conflict` check against the local copy. A review (`reviewedAt`, `reviews`) does not, as without sync. After a remote change the host sends the event below and the client reloads.

### Secrets

All derivations are HKDF-SHA256 with an empty salt; `info` is the quoted string; outputs are 32 bytes unless stated.

| name | derivation | who has it |
| --- | --- | --- |
| space secret `S` | 32 random bytes, in `sync.json` | every machine of one person (pairing) |
| device key | Ed25519 from 32 random bytes, in `sync.json` | one machine |
| room secret `R` | `HKDF(S, "vim-pdf/room/" + doc)` for your own documents; from the link for joined rooms | writers |
| room id | `base64url(HKDF(R, "vim-pdf/id")[0:16])` | everyone; the relay keys on it |
| content key | `HKDF(R, "vim-pdf/enc")`, AES-256-GCM | readers and writers |
| write key | Ed25519 private key from seed `HKDF(R, "vim-pdf/write")` | writers |

`sync.json` (mode 0600) sits beside the database, so `~/.local/state/vim-pdf/sync.json` by default: `{ "relay": "https://aarnphm.xyz", "space": "<b64url>", "device": "<b64url seed>" }`. `VIM_PDF_SYNC` moves it; `VIM_PDF_RELAY` overrides `relay`. No file = sync off: `sync.status` answers `{ enabled: false, relay: "", device: "" }` and the other commands below answer `invalid`. A throwaway `VIM_PDF_DB` (as in `e2e.py`) therefore never syncs.

### Sealed entry

`body = nonce (12 bytes) ‖ AES-GCM(contentKey, plaintext, aad = utf8(roomId))`. `plaintext` is UTF-8 JSON `{ "v": 1, "author": <b64url device public key>, "sig": <b64url>, "update": <b64url Yjs update> }` with `sig = Ed25519(device, utf8("vim-pdf/update\n" + roomId + "\n") ‖ sha256(update))`. A receiver drops an entry that fails decryption or the device signature, and keeps the author on the update row.

### Relay HTTP (one Durable Object per room id)

| request | body | answer |
| --- | --- | --- |
| `GET /pdf-sync/<room>/log?after=<seq>&limit=<n≤500>` | | `{ entries: [{ seq, body }], head }`; `body` base64url; entries with `seq > after`, ascending |
| `POST /pdf-sync/<room>/log` | `{ body, pub, sig }` | `{ seq }`. `sig = Ed25519(write key, utf8("vim-pdf/append\n" + room + "\n") ‖ sha256(body bytes))`. The first accepted write stores `pub`; a later `pub` that differs is `403`. |
| `POST /pdf-sync/<room>/compact` | `{ upto, body, pub, sig }` | `{ seq: upto }`. Replaces every entry with `seq ≤ upto` by one entry at `seq = upto`. `sig` signs `utf8("vim-pdf/compact\n" + room + "\n" + upto + "\n") ‖ sha256(body bytes)`. |
| `GET /pdf-sync/<room>/ws` (upgrade) | | server sends `{ type: "append", seq, body }` text frames for every new entry, and `{ type: "compact", seq }`; client frames are ignored |

Room id: 22 base64url characters. Limits: body ≤ 512 KiB decoded, room ≤ 16 MiB (`413` beyond; compaction frees it). Errors are `{ error }` with 400, 403, 404, 413. Reads need only the room id.

### Host

- On `doc.open` of a synced document the host pulls the log after its last seen seq, applies it, opens the websocket, and pushes local updates that the relay does not have. Local changes push within 300 ms, merged into one update. Above 256 entries since the last compaction, a writer compacts with `Y.encodeStateAsUpdate`.
- Offline: updates wait in SQLite and push on the next connection; the viewer's IndexedDB queue is unchanged.
- Unsolicited message on the port, no `id`: `{ event: "marks.changed", doc }` after a remote update changes marks of `doc`, and after another host process on the same database (another tab, the notes page) writes to `doc`; `{ event: "sync.state", doc, state: "live"|"offline"|"read-only" }`.

| cmd | args | result |
| --- | --- | --- |
| `sync.status` | `doc?` | `{ enabled, relay, device }`, plus `{ room, mode: "own"|"write"|"read", head, pending, state }` with `doc` |
| `share.link` | `doc, mode: "write"|"read"` | `{ url }`; `write` needs a room you can write |
| `share.join` | `url` | `{ doc, src, title, mode }`. Stores the room for `doc` (table `rooms`), replacing your own room for that document: your marks of `doc` are pushed into it when you can write, and stay local when you cannot. |

Link: `<relay>/pdf-share#v=1&doc=<sha256>&src=<url-encoded src>&title=<url-encoded>&r=<b64url R>` for write, `…&id=<room id>&k=<b64url content key>` in place of `r` for read; `<relay>` is `https://aarnphm.xyz` unless `sync.json` or `VIM_PDF_RELAY` says otherwise. The fragment never reaches a server. The garden page at that path comes later; until then the notes page takes a pasted link.

### Pairing

`bun host/sync.ts init [--relay URL]` writes `sync.json`. `bun host/sync.ts export` prints `vim-pdf-space:<b64url S>`; `bun host/sync.ts import <code>` on another machine writes the same `S` with a new device key. Every document then meets in the same room on both machines.

## Keys

`vim.js` exports `sequences`, `HELP` and `keyHooks`. A hook is `(event) => boolean`; vim.js calls the hooks after its typing check and before everything else, and consumes the event when one returns true.

| key | when | does |
| --- | --- | --- |
| `a` `q` `x` | text selected | make a mark, question or disagree; q and x open the note |
| `n` | text selected | make a mark and open its note (else `n` stays find-next) |
| `c` | text selected, or a mark active | copy as a garden quote |
| `a` `q` `x` | a mark active | change its kind |
| delete, backspace | a mark active | delete it; cmd+z restores |
| `[` `]` | | previous, next mark |
| `v` | | toggle the region tool: drag a box around a figure or equation |
| `A` | | note on the current page |
| `M` | | toggle the marks panel |
| `gn` | | open the notes page |
| esc | | clear selection, tool or active mark |
