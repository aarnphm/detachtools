---
name: transcripts
description: Chrome extension plus local bun server that renders Claude Code, Argon (agy) and Codex transcripts as a live tree of turns and collapsed tool steps; Garden look; port 4517
metadata:
  type: reference
type: tooling
kind: index
status: current
basis: observed
author: claude
session: bdecb69b-c4ca-4862-90bb-8dd5edb7635b
created: 2026-11-19
---

# Transcripts

A reader for agent sessions on this machine. A bun server reads the stores and tails them. The extension page draws each session: one block per prompt, prose as markdown, and each group of tool calls folded into one row that opens into a tree.

## Run it

1. Register the native host once. It installs the page's packages with `pnpm install --frozen-lockfile` when needed, builds the page bundle, diff chunks, icons and KaTeX files, writes the launcher `~/.local/state/transcripts/native-host`, and writes `dev.aarnphm.transcripts.json` into the `NativeMessagingHosts` folder of each browser.

   ```bash
   bun server/install.ts --browsers chrome,helium
   ```

2. Load `ext/` in Chrome or Helium: `chrome://extensions`, developer mode, "Load unpacked".
3. Click the toolbar button, or type `tr`, a space, then a session id or a transcript path in the address bar.

The extension starts the server. The same page is served at `http://127.0.0.1:4517/` for a browser without the extension.

## The daemon

An extension cannot start a process. Chrome can: it runs a registered native host when the extension sends it a message. The host is `server/host.ts`.

- The extension sends `{cmd: "start"}` when the browser starts, when the extension is installed or reloaded, when the toolbar button is clicked, and when the page finds no server.
- `start` asks `GET /api/health`. With no answer it starts `server/main.ts` in its own session, with output in `~/.local/state/transcripts/server.log`, and waits up to 8 s for the port. A lock folder stops two hosts from starting two servers.
- The server keeps running after the browser quits. `{cmd: "stop"}` ends it; so does `pkill -f transcripts/server/main.ts`.
- The manifest allows one extension id. An unpacked extension gets its id from the path of its folder, and the installer computes it from `ext/`. Run the installer again after you move the repo.
- With no flag the installer writes to every Chromium browser that has a profile folder here. `--uninstall` removes the files. `--dir <folder>` writes to one folder (the test uses it).

`?` opens the one page that lists every shortcut.

To run the server by hand: `bun server/main.ts`. `--watch` rebuilds the page when a file in `ui/` changes. `TRANSCRIPTS_PORT` moves the server, but the extension expects 4517.

## What it reads

| source | store | format |
| --- | --- | --- |
| claude | `~/.claude/projects/*/<id>.jsonl`, subagents in `<id>/subagents/` | JSONL, one record per content block |
| argon | `~/.gemini/antigravity-cli/conversations/<id>.db` | SQLite `steps` table, protobuf payloads, decoded without a schema in `server/argon.ts` |
| codex | `~/.codex/sessions/**/rollout-*-<id>.jsonl` | JSONL, `item_completed` events; a guardian review session (model `codex-auto-review`) is left out of the list |

In the session list each row shows the mark of its source (Claude, OpenAI for Codex, Gemini for Argon; the paths are in `ui/icons.ts`, from simple-icons 13.21.0) and the session's directory as a path from `~`. A path too long for the row loses its start, so the last folders stay readable.

A Claude session that published an artifact shows it under its row and in the header of the open session, named by the `<title>` of the published file (the folder name when the file is gone). A click opens it on claude.ai in a new tab, and the list filter matches the artifact's title, id and file path. The server finds these in `server/artifacts.ts` from the `Published <file> at https://claude.ai/artifact/<id>` tool results, and reads only the bytes added since its last look. It also reads the result of a publish through the claude-artifacts connector (a JSON result with `seq`, `title` and `url`), which is how sessions on a device publish; such an artifact takes the title from that result. A file path from a device does not exist here, so an artifact published there by path is named by its folder. A file named `<id>.orphaned-<n>.jsonl` holds a title and no conversation, and is left out of the list. A Claude session that a scheduled task started (its first record holds `<scheduled-task`) is left out too.

A session started from another one sits under its parent in the list. The children are drawn as a tree with the same connectors as the steps of a turn, and they show by default. A shift-click on the parent row hides its children and leaves their count on the row (`+2`); a second shift-click shows them again. The hidden state is kept in the browser, the parent of the open session always shows its children, and a parent is placed by the newest activity in its group. With text in the filter the list is flat, so a child is found by itself. The parent comes from `parent_thread_id` in a Codex thread's first record, from `parent_conversation_id` in Argon's summaries, and for Claude from the desktop app's records in `~/Library/Application Support/Claude/claude-code-sessions/` (`forkedFromSessionId`, `spawnedFrom`), read in `server/desktop.ts`. Those records also give a Claude session the title it has in the desktop sidebar. A Codex subagent thread with no title is named by its agent nickname, and a scheduled Claude run by its task name.

The list leaves out three kinds of Claude session. A scheduled run (its first record holds a `<scheduled-task` prompt) is never listed. A session the desktop app archived (`isArchived` in the same records) is hidden until you press `archived` on the line with the session count; the word is underlined while they show, its tooltip gives the count, the choice is kept in the browser, and an archived row has a gray title. A session that Claude Code moved to another id (a `continued-in` record, written when a CLI session goes to the background) is treated by its content: with a prompt and no reply it is not listed and its link opens the session it continued in, and with replies it sits under that session as its earlier part.

Inside a group there is no line between rows; the line under the last child closes the group.

### Artifacts and pages beside the thread

A click on an artifact in the header of an open session shows it in the side panel; cmd-click opens it on its site. claude.ai and chatgpt.com refuse to be framed by this extension, so the panel shows the local source:

- A Claude artifact shows the published file from disk in a frame with `sandbox="allow-scripts allow-popups"`. The frame has no origin, so the page cannot call this server's API. The file's folder is served under a token (`/api/artifact-file/<token>/…`) so relative assets load. For a session from a device the server copies the file once per version with `ssh <host> cat` into the mirror's `files/` folder. When the file is gone the panel says so and gives the link.
- A Codex Page (made with the `chatgpt_space.create_page` tool) is listed like an artifact, from the `openai/resourceActivities` record of the tool result. The panel renders the markdown blocks the session created the page with. Later edits made on chatgpt.com, or through other page tools, are not in the transcript and do not show.

A publish through the claude-artifacts connector names its file in the tool call (`publish_files`), and the collector pairs that call with the result that follows it.

### Threads of one chat

The header of an open session links it to the sessions around it, for every source (Claude desktop forks and spawned sessions, Codex subagent threads, Argon subagent threads, and the earlier part of a continued Claude session). A session that came from another shows `from <parent>`, a plain link. A session with children shows `N threads` and up to six of them by title, oldest first. A click on a child opens its whole transcript in the side panel, so the main thread stays in place; cmd-click opens it alone. The links come from the same `parent` field as the tree in the list.

A Codex side chat names the chat it was forked from in its first record (`forked_from_id`), so it hangs under that chat in the list and its header links back. A message a side chat sends to another chat (`send_message_to_thread`) shows in the receiving chat as a prompt with `sent from <title>` above it; a click opens the sender beside the thread. The side chat's own `read_thread`, `wait_threads` and `send_message_to_thread` steps hold a button that opens the thread they name.

### Argon

Argon sessions are agy's SQLite files in `~/.gemini/antigravity-cli/`. `argon --tui` keeps its threads there too: its Codex renderer runs with `--remote` and stores no rollouts of its own, so a TUI thread and its subagent threads are ordinary agy conversations. The reader opens a database with `immutable=1` when it has no write-ahead log, and read-only when it has one. When the read-only open fails (agy left a log it never applied, or the server cannot write beside the file), the reader copies the database and its log to `~/.local/state/transcripts/argon-snapshots/` and reads the copy. A failed read is logged to `server.log`. A subagent thread is titled by its role and the first line of its task, and the task shows as its prompt. Threads with no steps and the title-helper runs (a workspace named `argon-title-*`) are left out.

### Other devices

The list can hold Claude and Codex sessions from other machines. Name them in `~/.config/transcripts/devices.json` (or the file in `TRANSCRIPTS_DEVICES`), which stays out of this repo:

```json
[{ "name": "box", "ssh": "box" }]
```

`ssh` is a host alias from `~/.ssh/config` that logs in with no prompt (the server runs `ssh -o BatchMode=yes`). At start, and every 60 s while a page is open, `server/devices.ts` asks the host for the size and time of each session file, then copies the ones this machine lacks, or holds an older copy of, into `~/.local/state/transcripts/devices/<name>/` with `tar` over ssh. Subagent files come with their session. A session that also exists here (same id, a compressed or archived Codex thread included) is not copied, so a host that receives this machine's history shows only its own work. The readers, search and live tail then work on the mirror as on local files; a session that is running on the device is at most 60 s behind.

To add a device: give it an alias in `~/.ssh/config` that logs in with no prompt, add `{ "name": "<label>", "ssh": "<alias>" }` to the list in the file, and reload the page. The server reads the file on each pull, so no restart is needed. The shared note `research/notes/transcripts-add-a-device.md` in the workspace has the same steps.

A second row of toggles appears under the sources: `any`, `local`, and one per device. A row from a device shows the device name before its age, and the filter matches the name. The tooltip of a device toggle gives the time of the last pull, or the error when the host could not be reached; the sessions already in the mirror stay listed. Argon sessions and the desktop app's records of a device are not read.

A path to any `.jsonl` or `.db` transcript opens the same way as an id. Ids match from their first four characters.

## Session buttons

The header of an open thread has three buttons: `copy`, the theme mode, and `open`.

- `copy` puts the session id on the clipboard.
- The theme button shows the mode in use (`auto`, `light` or `dark`) and each click moves to the next one.
- `open` hands the thread to its desktop app. A Claude session with a desktop record opens as `claude://code/<desktop session id>`. A Claude session with no record opens as `claude://resume?session=<id>`, and the app asks before it imports the CLI session. A Codex thread opens as `codex://threads/<id>`. The button is off for Argon threads and for sessions that live on another device.

## Subagents of a Claude session

The header of a Claude session lists its subagents: the count, the first six by start time, and a `+N` button that shows the rest. A click opens the subagent's transcript beside the thread. The list comes from the `agent-*.meta.json` files beside the session, which also covers the agents a workflow ran (`subagents/workflows/<run>/`). It works the same for a session pulled from another device, since the pull brings those files.

The list also hangs each subagent under its session as a child row, open by default like other child threads; shift-click the session row to fold them. A click on a subagent row opens its session with the subagent beside it. A subagent row does not change which date its session sits in.

Fork and side-session links come only from the Claude desktop app's records on this machine. A device with no desktop app has no such records, so its sessions link only through `continued-in`.

## Saved view state

The page keeps these in the browser's local storage, so a restart brings them back: the filter text, the source filter, the device filter, the archived toggle, follow, expand, thinking, the theme, the folded dates, the folded side sessions and the folded task list.

## Date groups

The list groups threads by the date of their newest change. A click on a date folds or shows its threads. Only today starts open. A folded date shows its thread count on the right. The page remembers each date you open or fold. While the filter holds text, every date is open, so a match in a folded date still shows.

Inside a date, threads keep one order of sources: Claude, then Codex, then Argon. The newest change sorts threads only within a source, so a live thread does not jump past another source's threads. Child threads stay under their parent.

The list's scrollbar stays hidden at rest. It shows while the list scrolls or the pointer is on it, and hides 0.9 s after the last scroll. Its 8 px gutter stays reserved, so no row moves.

## Progress of a live thread

A thread whose turn is still open shows a dock under the transcript.

- The task list comes from the session's own task tools: `update_plan` (Claude desktop and Codex), `TodoWrite`, and `TaskCreate` with `TaskUpdate`. Each step shows as pending, in progress or completed, and the head shows `done/total`. A click on the head folds the list to the step in progress.
- The status line shows the tool that runs, with its summary and the time since it started. With no tool running it shows `thinking` and the time since the last record.
- The dock shows while the last record is a prompt, a tool call or a thinking step and the file changed in the last 15 minutes. A reply as the last record means the turn ended, and the dock goes away 30 seconds later.

## Live updates

- `GET /api/stream/<source>/<id>` is a server-sent event stream: one `snapshot`, then `upsert` for each new or changed item. The server watches the file and also checks it every 2 s.
- `GET /api/sessions/stream` sends the session list, then one delta for each new or changed session.
- `POST /api/notify` makes the server scan and tail now. Call it from a hook when 2 s is too slow.

The server refuses a request whose `Host` is not `127.0.0.1:4517` or `localhost:4517`, and a request from a web origin other than itself or a `chrome-extension://` page.

## Markdown

Replies and notes go through one remark and rehype pipeline in `ui/render.ts`: GFM (tables, task lists, strikethrough, footnotes), math with KaTeX, code colour with highlight.js, and the Obsidian forms `[[wikilink]]`, `[[note#heading|alias]]`, `==highlight==`, `%%comment%%` and `> [!note]` callouts. The tree becomes DOM nodes with `hast-util-to-dom`; nothing is set through `innerHTML`.

- Math: `$x$`, `$$x$$`, `\(x\)` and `\[x\]`. A `$` that does not open or close math by pandoc's rules (`$5 and $10`) is kept as text.
- Raw HTML in a reply is shown as its source text. A remote image is shown as its alt text and is not fetched.
- Rendering the largest session here (250 replies, 120,000 characters) takes 106 ms.

## Tool patches

Open a tool step to see its recorded patches. Each file has a unified diff with line numbers, addition and deletion signs, and syntax colours inferred from the filename. Pierre Diffs and its grammars ship with the extension and load when a patch opens. Patches that cannot be rendered with syntax colours stay readable as plain text.

## The side panel

A wikilink, or a link to a `.md` file, opens that note in a panel on the right. The server finds the file (`GET /api/note`): a path is tried against the note that holds the link, the session's directory and the vault; a bare name is matched by file name anywhere in the vault, then in the Claude memory folder of that directory. When several files have the name, the one nearest the note that holds the link wins, then the one nearest the session's directory. On macOS a name is first asked of Spotlight (`mdfind`), which answers in about 0.2 s; the full list of the vault's markdown files is built in the background when a session opens and is kept for two minutes, because listing a vault with many worktrees takes seconds. The vault is the nearest parent folder with `.obsidian`. Only `.md` files under the home folder are read, up to 2 MB.

The panel shows the frontmatter as a table, then the note. Links inside it open in the same panel and `back` returns. An `agent` step has `open the subagent transcript`, which shows that transcript in the panel and follows it while the subagent runs. `esc` closes the panel.

A click on a turn's number (`02`, beside the time) shows the markdown source of that turn in the panel: the prompt and each reply as written, before rendering. Each part has its own `copy`; the `copy` in the panel header takes the whole turn, parts joined by a blank line. Tool steps are left out.

## The rail of bars

The left edge of the transcript has the table of contents from aarnphm.xyz (`quartz/components/TableOfContents.tsx`, minimal layout), ported in `ui/toc.ts`. It has one bar for each turn and a half-width bar for each heading in a reply. Bars for what is on screen are darker. Under the pointer the bars widen, one label names the nearest turn, and the page behind is veiled. A click scrolls to that turn. The rail is hidden when the pane is narrower than 56rem and on a device with no hover; `{` and `}` do the same job from the keyboard.

## Keys

The page scrolls like vim. `j` and `k` scroll the pane that has focus (the transcript, the side panel or the session list), `d` and `u` move half a page (`ctrl d`, `ctrl u` too), `gg` goes to the top and `G` to the latest item. A count works: `5j`. `{` and `}` go to the previous and next turn. `[` and `]` select the previous and next block (a prompt, a reply or a group of steps); option-click selects one with the mouse, `enter` opens or folds a selected group, and `esc` clears the selection. `?` lists every key.

## Search

`/` or `⌘F` opens search in the side panel. It has four fields, after spectre in neovim:

- `search`: a list of terms. Every term must occur in the same item, in any order. A term with a capital letter is matched with its case; `"two words"` in quotes is one term.
- `filter`: which items to read. `reply`, `prompt`, `thinking`, `tool` and `note` name a kind; any other word names a tool (`bash`, `edit`). A leading `-` drops it: `-read`.
- `flags`: `case` matches capitals exactly, `word` matches whole words, `regex` reads the search as a regular expression, `fuzzy` matches letters in order with gaps (`glbmtch` finds `glob matched`) and lists the best lines first.
- `scope`: `block` is the selected block, `session` is the open session, `all sessions` is every session on this machine.

The line above the results says what was found and how long it took (`133 matches in 25 items · 8 ms`). A search that takes longer than 150 ms shows a running time while it waits, and `all sessions` shows how many sessions it has searched so far and adds each session to the list as it is found.

Results are lines, grouped under the item that holds them, with the line number and the match marked. `enter` in the field, or a click on a line, opens the step that holds it, scrolls there and marks the text. `n` and `N` step through the lines from the transcript; `j` and `k` move through them when the list has focus. A line from another session opens that session and goes to the line.

- The server searches the parsed items in memory, so a match inside a folded group or a clamped output is found. `GET /api/search/<source>/<id>` takes `q`, `mode` (`terms`, `regex`, `fuzzy`), `case`, `word`, `filter`, and `from` and `to` item ids for a block. It returns up to 500 lines, 6 for each item.
- `GET /api/search` takes the same query and returns the sessions that match, newest first, from at most 80 candidates. With `stream=1` the answer is one JSON object on each line: `start`, a `hit` or `progress` for each session, then `done` with the time in ms. For plain terms `rg` first lists the session files that contain every term, and only those are parsed.
- The rail filter still searches titles at once and, from three characters, what was said.
- The daemon gets the path of `rg` from `TRANSCRIPTS_RG`, which the installer writes into the launcher, because Chrome starts it with a bare `PATH`. With no `rg` the server parses every session instead.

## Files

| path | holds |
| --- | --- |
| `server/main.ts` | routes, event streams, session scan, origin check |
| `server/claude.ts`, `codex.ts`, `argon.ts` | one adapter per store; each turns records into the items in `server/types.ts` |
| `server/pb.ts` | protobuf wire decoder for the Argon steps |
| `server/notes.ts` | finds a note by path or by name in the vault |
| `server/search.ts` | query terms, item text, the `rg` file filter and a parsed-session cache |
| `server/build.ts` | bundles `ui/` and draws the icons |
| `server/host.ts`, `install.ts` | the native host (`start`, `stop`, `status`) and the script that registers it |
| `ui/` | the page: `render.ts` (the remark and rehype pipeline), `panel.ts` (the side panel for notes and subagent transcripts), `ansi.ts` (terminal escapes to styled spans), `search.ts` (the search view in the side panel, reveal and marks), `toc.ts` (the rail of bars), `transcript.ts` (turns, groups, step tree), `main.ts` (list, routing, keys) |
| `ext/` | the unpacked extension; `view.js`, `chunks/`, `icon-*.png` and `katex/` are build output |
| `package.json`, `pnpm-lock.yaml` | the page's pinned packages (unified, remark, rehype, KaTeX, Pierre Diffs) |
| `e2e.py` | headless check of the extension against a fixture transcript that grows during the run |

## Check it

```bash
uv run e2e.py
```

The run copies `ext/` to a temporary folder and uses port 4599 with its own state folder (`TRANSCRIPTS_PORT`, `TRANSCRIPTS_EXT`, `TRANSCRIPTS_STATE`), so a server on 4517 keeps running. It registers the host inside a temporary browser profile, loads the copy in headless Helium (`BROWSER_PATH` picks another Chromium), and waits for the extension to start the server. It then opens a fixture by path, appends records, waits for the page to show them, and stops the server through the host. It writes screenshots and `result.json` to `evidence/`, or to the folder given as the first argument. The run on 2026-11-19 passed 44 of 44 checks; its record is in `~/workspace/output/transcripts-viewer/`.

## Known limits

- A code block is coloured only when its fence names a language.
- The side panel reads markdown only. A link to a code file stays inert.
- An embed (`![[note]]`) is a link to the note; the note is not drawn in place.
- Terminal output keeps bold, dim, italic, underline, strike, inverse and the 16 basic colours. 256-colour and true-colour text keeps the default ink, and background colours are dropped, so text stays readable on paper.
- Claude thinking blocks are stored empty in most sessions, so they do not show. Argon and Codex reasoning shows when the store has its text.
- A footnote is matched to its definition inside one reply block. A reference whose definition is in another block stays as written.
- With `node_modules` missing the page cannot be built. The server then serves the last build, or fails to start when there is none; run the installer.
- Search does not read subagent transcripts. A mark does not span markup, so a phrase that crosses bold or a link is found but not marked.
- An Argon step type other than 14, 15, 101 or 132 shows as a `system` row with its longest string.
- The host files are written by `install.ts`, outside nix. A home-manager module in `hm/` would make them part of a rebuild.
- Nothing stops the server when it is idle.
