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

4. Check it end to end: `uv run e2e.py [out-dir]`. It builds into `out-dir/ext`, registers the host into a throwaway profile with its own database, drives headless Helium (select, `q`, `a`, `A`, region `v`; notes page; `#mark=` link back; reload) and writes screenshots and `result.json`. It never touches the real browsers or the real database.

The database is `~/.local/state/vim-pdf/marks.sqlite` (`VIM_PDF_DB` moves it; the installer writes it into the launcher).

## Files and owners

| path | what |
| --- | --- |
| `host/store.ts` | schema, migrations, queries (bun:sqlite) |
| `host/host.ts` | native messaging loop: 4-byte little-endian length + JSON, one reply per request |
| `host/install.ts` | launcher + host manifests, `--browsers`, `--dir`, `--ext`, `--uninstall` |
| `web/marks-client.js` (source `marks-client.js`) | the one client of the host, shared by the viewer and the notes page |
| `annotate.js`, `annotate.css` | marks in the viewer: selection, highlights, region tool, the marks panel |
| `notes/index.html`, `notes/notes.js`, `notes/notes.css` | the notes page over every mark |
| `e2e.py` | headless Helium check through the real extension and host |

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
