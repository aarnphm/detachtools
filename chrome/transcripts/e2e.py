# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright==1.56.0"]
# ///
"""End-to-end check of the Transcripts extension against a live local server.

Run: uv run e2e.py [OUT_DIR]      (from chrome/transcripts; OUT_DIR defaults to ./evidence)

Copies ext/ to a temporary folder and runs on port 4599 with its own state
folder, so it leaves a running server on 4517 alone. Loads the copy as an
unpacked extension in headless Chromium, waits for the
extension to start the server through its native host, opens a fixture
transcript by path, appends records to it and waits for the page to show them.
Writes screenshots and result.json to OUT_DIR. Exit 1 on any failed check.
"""
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

from playwright.sync_api import sync_playwright

HERE = pathlib.Path(__file__).resolve().parent
EXT = HERE / "ext"
OUT = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else HERE / "evidence").resolve()
PORT = int(os.environ.get("TRANSCRIPTS_E2E_PORT", "4599"))
BASE = f"http://127.0.0.1:{PORT}"
VAULT = OUT / "fixture" / "vault"
BROWSER = os.environ.get("BROWSER_PATH", "/Applications/Helium.app/Contents/MacOS/Helium")
results: list[dict] = []


def check(name: str, ok: bool, detail: object = "") -> None:
    results.append({"check": name, "ok": bool(ok), "detail": detail})
    print(("pass" if ok else "FAIL"), name, detail if not ok else "", flush=True)


def up() -> bool:
    try:
        urllib.request.urlopen(f"{BASE}/api/sessions", timeout=2).read()
        return True
    except OSError:
        return False


def stamp() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"


def record(kind: str, uuid: str, content: object, **extra: object) -> str:
    role = "assistant" if kind == "assistant" else "user"
    rec = {"type": kind, "uuid": uuid, "timestamp": stamp(), "cwd": str(VAULT), "message": {"role": role, "content": content}, **extra}
    return json.dumps(rec) + "\n"


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    if up():
        print(f"a server already answers on 127.0.0.1:{PORT}. stop it first: this run checks that the extension starts one.")
        return 2
    work = pathlib.Path(os.path.realpath(tempfile.mkdtemp(prefix="transcripts-e2e-")))
    ext = work / "ext"
    shutil.copytree(EXT, ext, ignore=shutil.ignore_patterns("view.js", "chunks", "icon-*.png", "katex"))
    env = {**os.environ, "TRANSCRIPTS_PORT": str(PORT), "TRANSCRIPTS_EXT": str(ext), "TRANSCRIPTS_STATE": str(work / "state"), "TRANSCRIPTS_DEVICES": str(work / "no-devices.json")}

    fixture = OUT / "fixture" / "live.jsonl"
    (VAULT / "sub").mkdir(parents=True, exist_ok=True)
    (VAULT / "docs").mkdir(exist_ok=True)
    (VAULT / "note-one.md").write_text(
        "---\nname: note-one\ndescription: a fixture note\nmetadata:\n  type: reference\n---\n\n# Note one\n\n"
        "The area is $\\pi r^2$. See [[second note#Details|the second note]].\n\n"
        "> [!note] remember\n> callouts keep their title.\n\n```python\nprint('hi')\n```\n"
    )
    (VAULT / "sub" / "second note.md").write_text("# Second note\n\nintro\n\n## Details\n\nthe details live here.\n")
    (VAULT / "docs" / "log.md").write_text("# The log\n\nan entry.\n")
    fixture.write_text(
        record("user", "u1", "count the markdown files, then report the total", origin={"kind": "human"})
        + record("assistant", "a1", [{"type": "text", "text": "*two commands answer this.*[^why] it costs $5 and $10, and $E = mc^2$ holds.\n\nsee [[note-one]], [[missing-note]] and [the log](docs/log.md).\n\n- list the files\n- count them with `wc -l`\n\n[^why]: `ls` lists the files.\n    A second line of the same note."}])
        + record("assistant", "a2", [{"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {"command": "ls *.md", "description": "List markdown files"}}])
    )

    with sync_playwright() as pw:
        profile = str(work / "profile")
        hosts = pathlib.Path(profile) / "NativeMessagingHosts"
        installed = subprocess.run(["bun", str(HERE / "server" / "install.ts"), "--dir", str(hosts)], capture_output=True, text=True, env=env)
        host = json.loads((hosts / "dev.aarnphm.transcripts.json").read_text()) if installed.returncode == 0 else {"allowed_origins": []}
        check("the installer writes the native host manifest", installed.returncode == 0, installed.stderr or installed.stdout)
        context = pw.chromium.launch_persistent_context(
            profile,
            executable_path=BROWSER,
            headless=True,
            ignore_default_args=["--disable-extensions"],
            args=[f"--load-extension={ext}", f"--disable-extensions-except={ext}"],
            viewport={"width": 1280, "height": 860},
        )
        worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker", timeout=15000)
        ext_id = worker.url.split("/")[2]
        check("extension service worker started", worker.url.startswith("chrome-extension://"), worker.url)
        check("the installer computed the id chrome gave the unpacked extension", host["allowed_origins"] == [f"chrome-extension://{ext_id}/"], [host["allowed_origins"], ext_id])

        for _ in range(100):
            if up():
                break
            time.sleep(0.1)
        check("the extension started the server through the native host", up())
        request = urllib.request.Request(f"{BASE}/api/sessions", headers={"Origin": "https://example.com"})
        try:
            urllib.request.urlopen(request, timeout=2)
            check("a foreign web origin is refused", False, "request succeeded")
        except urllib.error.HTTPError as err:
            check("a foreign web origin is refused", err.code == 403, err.code)

        page = context.new_page()
        errors: list[str] = []
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(f"chrome-extension://{ext_id}/view.html")
        page.wait_for_function("() => document.getElementById('conn').dataset.state === 'online'", timeout=10000)
        check("extension page reaches the server", True)
        check("session list is filled from the local stores", page.locator(".sess").count() >= 1, page.inner_text("#conn"))

        page.fill("#find", str(fixture))
        page.press("#find", "Enter")
        page.wait_for_selector(".turn .prompt", timeout=5000)
        check("a transcript opens from its path", "count the markdown files" in page.inner_text(".prompt"), page.inner_text(".prompt"))
        check("markdown renders as elements", page.locator(".prose em").count() == 1 and page.locator(".prose > ul li code").count() == 1)
        note = page.evaluate("(() => { const p = document.querySelector('.prose'); return [p.querySelector('a[data-footnote-ref]')?.textContent, p.querySelectorAll('.footnotes li').length, p.querySelector('.footnotes li')?.textContent.replace(/\\s+/g, ' ').trim(), p.textContent.includes('[^why]')] })()")
        check("a footnote becomes a numbered reference and a note under the reply", note == ["1", 1, "ls lists the files. A second line of the same note. ↩", False], note)
        before = page.evaluate("location.hash")
        page.click("a[data-footnote-ref]")
        jumped = page.evaluate("[document.activeElement?.closest('.footnotes') !== null, location.hash]")
        page.click("a[data-footnote-backref]")
        check("the reference jumps to its note and back without leaving the session", jumped == [True, before] and page.evaluate("document.activeElement?.matches('a[data-footnote-ref]')"), jumped)
        maths = page.evaluate("[document.querySelectorAll('.turn .prose .katex').length, document.querySelector('.turn .prose').textContent.includes('$5 and $10')]")
        check("latex renders with katex and plain dollar amounts stay text", maths == [1, True], maths)

        page.click(".notelink[data-note='note-one']")
        page.wait_for_function("() => document.getElementById('side-title').textContent === 'Note one'", timeout=5000)
        shown = page.evaluate("(() => { const b = document.getElementById('side-body'); return [b.querySelectorAll('.props dt').length, b.querySelectorAll('.katex').length, b.querySelector('.callout-title')?.textContent, b.querySelectorAll('[class*=hljs-]').length > 0, b.querySelector('h3')?.textContent] })()")
        check("a wikilink opens the note in the side panel with properties, math, a callout and code colour", shown == [3, 1, "remember", True, None], shown)
        page.screenshot(path=str(OUT / "11-note-panel.png"))
        page.click("#side-body .notelink")
        page.wait_for_function("() => document.getElementById('side-title').textContent === 'Second note'", timeout=5000)
        page.click("#side-back")
        page.wait_for_function("() => document.getElementById('side-title').textContent === 'Note one'", timeout=5000)
        check("a wikilink inside a note is found by name in a subfolder, and back returns", True)
        page.click(".turn .notelink[data-note='docs/log.md']")
        page.wait_for_function("() => document.getElementById('side-title').textContent === 'The log'", timeout=5000)
        page.click(".turn .notelink[data-note='missing-note']")
        page.wait_for_function("() => /no note named/.test(document.getElementById('side-body').textContent)", timeout=5000)
        check("a link to a markdown file opens too, and a missing note says where it looked", "missing-note.md" in page.inner_text("#side-body"), page.inner_text("#side-body"))
        page.keyboard.press("Escape")
        check("escape closes the side panel", page.locator("#side").is_hidden())
        check("a pending step shows as running", page.locator(".node .flag[data-flag=run]").count() == 1)
        page.screenshot(path=str(OUT / "01-opened-light.png"))

        with fixture.open("a") as f:
            f.write(record("user", "r1", [{"type": "tool_result", "tool_use_id": "toolu_1", "content": "\x1b[1ma.md\x1b[22m\n\x1b[31mb.md\x1b[0m\nc.md"}]))
            f.write(record("assistant", "a3", [{"type": "tool_use", "id": "toolu_2", "name": "Bash", "input": {"command": "ls *.md | wc -l", "description": "Count them"}}]))
        page.wait_for_function("() => document.querySelectorAll('.run .node').length === 2 || /2 steps/.test(document.querySelector('.run-head')?.textContent ?? '')", timeout=6000)
        check("appended records arrive without a reload", "2 steps" in page.inner_text(".run-head"), page.inner_text(".run-head"))
        check("the collapsed group names the running step", "running" in page.inner_text(".run-head"), page.inner_text(".run-head"))

        with fixture.open("a") as f:
            f.write(record("user", "r2", [{"type": "tool_result", "tool_use_id": "toolu_2", "content": "zsh: no matches found: *.md", "is_error": True}]))
            f.write(record("assistant", "a4", [{"type": "text", "text": "## result\n\nthe glob matched nothing."}]))
            f.write(record("user", "u2", "try again in docs/", origin={"kind": "human"}))
        page.wait_for_function("() => document.querySelectorAll('.turn').length === 2", timeout=6000)
        check("a failed step is counted in the group", "1 failed" in page.inner_text(".run-head"), page.inner_text(".run-head"))
        check("a new prompt starts a second turn", page.locator(".turn").count() == 2)

        page.click(".run-head")
        check("the group opens into a tree of steps", page.locator(".run[data-open] .node").count() == 2)
        page.click(".run[data-open] .node:first-child button.step-head")
        listing = page.locator(".run[data-open] .node:first-child .step-body")
        styled = listing.locator(".a-bold").inner_text() == "a.md" and listing.locator(".a-fg1").inner_text() == "b.md"
        check("terminal escapes become styles, not text", styled and "[1m" not in listing.inner_text(), listing.inner_text())
        page.click(".node:has(.flag[data-flag=err]) button.step-head")
        body = page.inner_text(".node:has(.flag[data-flag=err]) .step-body")
        check("a step opens to its command and error", "ls *.md | wc -l" in body and "no matches found" in body, body)
        page.screenshot(path=str(OUT / "02-live-tree-light.png"))

        page.click(".run-head")
        page.keyboard.press("/")
        page.wait_for_selector("#seek-q:focus", timeout=3000)

        def sums(text: str) -> None:
            page.wait_for_function("want => document.querySelector('.seek-sum').textContent.split(' · ')[0] === want", arg=text, timeout=5000)

        page.fill("#seek-q", '"matches found"')
        sums("1 match in 1 item")
        page.press("#seek-q", "Enter")
        page.wait_for_function("() => CSS.highlights.has('find')", timeout=3000)
        marked = page.evaluate("(() => { const r = [...CSS.highlights.get('find') ?? []]; return [r.length, r[0]?.toString(), !!r[0]?.startContainer.parentElement.closest('.run[data-open]')] })()")
        check("search in the side panel opens the folded step that holds the match and marks it", marked == [1, "matches found", True], marked)
        page.screenshot(path=str(OUT / "07-search.png"))

        timed = page.inner_text(".seek-sum")
        check("the summary ends with how long the search took", bool(__import__("re").fullmatch(r"1 match in 1 item · \d+(\.\d)? (ms|s)", timed)), timed)
        page.fill("#seek-q", "DOCS try")
        sums("no matches")
        page.fill("#seek-q", "docs try")
        sums("1 match in 1 item")
        check("terms match in any order, and capitals make a term exact", True)
        page.click(".seek [data-flag=regex]")
        page.fill("#seek-q", "^[ac]\\.md$")
        sums("2 matches in 1 item")
        page.fill("#seek-q", "(")
        page.wait_for_function("() => document.querySelector('.seek-sum').textContent.startsWith('not a valid regular expression')", timeout=5000)
        check("the regex flag matches by pattern and a bad pattern is explained", True)
        page.click(".seek [data-flag=fuzzy]")
        page.fill("#seek-q", "glbmtch")
        page.wait_for_function("() => document.querySelector('.seek-line .tx')?.textContent.includes('glob matched')", timeout=5000)
        check("the fuzzy flag finds letters in order with gaps", page.get_attribute(".seek [data-flag=regex]", "aria-pressed") == "false")
        page.click(".seek [data-flag=fuzzy]")
        page.fill("#seek-q", "md")
        page.fill("#seek-filter", "reply")
        page.wait_for_function("() => { const w = [...document.querySelectorAll('.seek-file .where')]; return w.length > 0 && w.every(e => e.textContent.endsWith('reply')) }", timeout=5000)
        page.fill("#seek-filter", "-reply -prompt")
        page.wait_for_function("() => { const w = [...document.querySelectorAll('.seek-file .where')]; return w.length > 0 && w.every(e => !/reply|prompt/.test(e.textContent)) }", timeout=5000)
        check("the filter keeps or drops kinds of item", True)
        page.fill("#seek-filter", "")

        page.press("#seek-q", "Escape")
        for _ in range(8):
            page.keyboard.press("]")
            if page.locator(".run.picked").count():
                break
        page.keyboard.press("/")
        page.fill("#seek-q", "md")
        page.wait_for_function("() => { const w = [...document.querySelectorAll('.seek-file .where')]; return w.length > 0 && w.every(e => e.textContent.endsWith('bash')) }", timeout=5000)
        scope = page.evaluate("[document.querySelector('.seek [data-scope=block]').getAttribute('aria-pressed'), document.querySelector('.seek-where').textContent, document.getElementById('side-sub').textContent]")
        check("a block picked with ] narrows the search to its steps", scope == ["true", "turn 1 · 2 steps", "in turn 1 · 2 steps"], scope)
        page.screenshot(path=str(OUT / "16-search-block.png"))
        page.click(".seek [data-scope=all]")
        page.fill("#seek-q", "glob matched nothing")
        page.wait_for_function("() => /^\\d+ match(es)? in \\d+ sessions?, \\d+ searched · \\d+(\\.\\d)? (ms|s)$/.test(document.querySelector('.seek-sum').textContent)", timeout=10000)
        check("the all sessions scope streams sessions with their lines, a count searched and the time", page.locator(".seek-group").count() >= 1, page.inner_text(".seek-sum"))
        page.press("#seek-q", "Escape")
        page.keyboard.press("Escape")
        cleared = page.locator(".picked").count() == 0 and page.locator("#side").is_visible()
        page.keyboard.press("Escape")
        check("escape clears the selection, then closes the panel and the marks", cleared and page.locator("#side").is_hidden() and page.evaluate("!CSS.highlights.has('find')"))

        page.set_viewport_size({"width": 1280, "height": 420})
        page.evaluate("document.getElementById('scroll').scrollTop = 0")
        page.focus("#scroll")
        tops = []
        for keys in (["j"], ["3", "j"], ["G"], ["g", "g"], ["d"]):
            for key in keys:
                page.keyboard.press(key)
            tops.append(page.evaluate("Math.round(document.getElementById('scroll').scrollTop)"))
        half = page.evaluate("Math.round(document.getElementById('scroll').clientHeight / 2)")
        check("vim keys scroll: j, a count, G, gg and d", tops[0] == 48 and tops[1] == 192 and tops[2] > 192 and tops[3] == 0 and tops[4] == half, [tops, half])
        page.evaluate("document.getElementById('scroll').scrollTop = 0")

        def turn_position() -> dict:
            return page.evaluate("""() => {
                const scroll = document.getElementById('scroll')
                const next = scroll.querySelectorAll('.turn')[1]
                return {
                    page: document.scrollingElement.scrollTop,
                    header: document.getElementById('bar').getBoundingClientRect().top,
                    rail: document.querySelector('.rail-head').getBoundingClientRect().top,
                    top: scroll.scrollTop,
                    next: next.getBoundingClientRect().top - scroll.getBoundingClientRect().top - parseFloat(getComputedStyle(scroll).scrollPaddingTop),
                    max: scroll.scrollHeight - scroll.clientHeight,
                }
            }""")

        start = turn_position()
        page.keyboard.press("}")
        forward = turn_position()
        page.screenshot(path=str(OUT / "17-turn-jump.png"))
        page.keyboard.press("{")
        back = turn_position()
        outer = ("page", "header", "rail")
        check(
            "braces jump to the next turn and back inside the transcript pane",
            abs(forward["top"] - min(start["next"], start["max"])) <= 1
            and back["top"] == 0
            and all(start[key] == forward[key] == back[key] for key in outer),
            [start, forward, back],
        )
        page.set_viewport_size({"width": 1280, "height": 860})

        page.fill("#find", "glob matched nothing")
        page.wait_for_function("() => /with matches/.test(document.getElementById('conn').textContent)", timeout=8000)
        check("the rail filter searches what was said, not only titles", True, page.inner_text("#conn"))
        page.fill("#find", "")

        bars = page.evaluate("[...document.querySelectorAll('.toc-item')].map(b => b.dataset.depth).join('')")
        check("the rail has one bar per turn and a short bar per heading", bars == "010", bars)
        page.set_viewport_size({"width": 1280, "height": 420})
        page.evaluate("document.getElementById('scroll').scrollTop = 1e6")
        page.hover(".toc-item >> nth=0")
        page.wait_for_function("() => document.querySelector('.toc-label.is-visible')?.textContent.includes('count the markdown files')", timeout=3000)
        wide = page.evaluate("document.querySelector('.toc-item .fill').getBoundingClientRect().width > 60")
        check("hovering the rail widens the bars and names the turn", wide and page.locator(".stage.toc-hovering").count() == 1)
        page.screenshot(path=str(OUT / "08-toc.png"))
        page.click(".toc-item >> nth=0")
        page.wait_for_function("() => document.getElementById('scroll').scrollTop < 20", timeout=4000)
        check("a click on a bar scrolls to its turn", page.locator(".toc.is-hovering").count() == 0)
        page.mouse.move(700, 300)
        page.set_viewport_size({"width": 1280, "height": 860})

        page.emulate_media(color_scheme="dark")
        page.screenshot(path=str(OUT / "03-live-tree-dark.png"))
        check("dark theme paints the dark ground", page.evaluate("getComputedStyle(document.body).backgroundColor") == "rgb(16, 15, 15)")
        page.emulate_media(color_scheme="light")

        page.set_viewport_size({"width": 320, "height": 700})
        page.wait_for_timeout(200)
        widths = page.evaluate("[document.documentElement.scrollWidth, innerWidth]")
        check("no sideways scroll at 320px", widths[0] <= widths[1], widths)
        page.screenshot(path=str(OUT / "04-phone-320.png"))
        page.set_viewport_size({"width": 1280, "height": 860})

        page.focus("#find")
        page.keyboard.press("Tab")
        ring = page.evaluate("(() => { const el = document.activeElement, s = getComputedStyle(el); return [el.tagName, s.outlineStyle, s.outlineWidth] })()")
        check("keyboard focus draws a 2px ring", ring == ["BUTTON", "solid", "2px"], ring)

        page.keyboard.press("Escape")
        page.locator("body").press("?")
        rows = page.locator("#keys:popover-open dl div").count()
        check("? opens one page with every shortcut", rows == 13, rows)
        page.wait_for_timeout(300)
        solid = page.evaluate("(() => { const s = getComputedStyle(document.getElementById('keys')); return [s.opacity, s.backgroundColor] })()")
        check("the shortcuts page is opaque paper", solid == ["1", "rgb(255, 252, 240)"], solid)
        page.screenshot(path=str(OUT / "06-shortcuts.png"))
        page.keyboard.press("Escape")
        check("escape closes the shortcuts page", page.locator("#keys:popover-open").count() == 0)
        bar = page.evaluate("getComputedStyle(document.getElementById('sessions'), '::-webkit-scrollbar').width")
        check("scrollbars are 8px and styled by the page", bar == "8px", bar)

        places = "['copy', 'theme', 'open'].map(id => { const r = document.getElementById(id).getBoundingClientRect(); return [r.left, r.width] })"
        still = page.evaluate(places)
        page.click("#copy")
        page.wait_for_function("() => document.getElementById('copy').textContent !== 'copy'", timeout=3000)
        check("copy id keeps every control in place", page.evaluate(places) == still, [still, page.evaluate(places)])

        agents = fixture.with_suffix("") / "subagents"
        agents.mkdir(parents=True, exist_ok=True)
        (agents / "agent-abc123.meta.json").write_text(json.dumps({"agentType": "general-purpose", "toolUseId": "toolu_agent"}))
        (agents / "agent-abc123.jsonl").write_text(record("user", "s1", "count files under docs/") + record("assistant", "s2", [{"type": "text", "text": "looking in docs/."}]))
        flow = agents / "workflows" / "wf_e2e"
        flow.mkdir(parents=True, exist_ok=True)
        (flow / "agent-wf777.meta.json").write_text(json.dumps({"agentType": "workflow-subagent", "description": "search:Allocator bounds", "inWorkflowRun": True}))
        (flow / "agent-wf777.jsonl").write_text(record("user", "w1", "find the allocator bounds") + record("assistant", "w2", [{"type": "text", "text": "reading the papers."}]))
        with fixture.open("a") as f:
            f.write(record("assistant", "a5", [{"type": "tool_use", "id": "toolu_agent", "name": "Agent", "input": {"description": "Count files in docs", "prompt": "count files under docs/", "subagent_type": "general-purpose"}}]))
            f.write(record("user", "r3", [{"type": "tool_result", "tool_use_id": "toolu_agent", "content": "3 files"}], toolUseResult={"agentId": "abc123"}))
        page.wait_for_selector(".turn:nth-child(2) .node[data-k=tool]", timeout=6000)
        page.click(".turn:nth-child(2) .node button.step-head")
        page.click(".agent-open")
        page.wait_for_function("() => document.querySelector('#side-body .prompt')?.textContent.includes('count files under docs/')", timeout=5000)
        with (agents / "agent-abc123.jsonl").open("a") as f:
            f.write(record("assistant", "s3", [{"type": "text", "text": "found 3 files."}]))
        page.wait_for_function("() => document.getElementById('side-body').textContent.includes('found 3 files.')", timeout=6000)
        check("a subagent transcript opens in the side panel and follows new records", page.inner_text("#side-title") == "Count files in docs", page.inner_text("#side-title"))
        page.screenshot(path=str(OUT / "12-subagent-panel.png"))
        page.keyboard.press("Escape")
        page.wait_for_selector("#readout .agents a[data-agent]", timeout=6000)
        listed = page.evaluate("() => [document.querySelector('#readout .agents .thread-label').textContent, [...document.querySelectorAll('#readout .agents a[data-agent]')].map((a) => [a.dataset.agent, a.textContent]).sort()]")
        check("the header lists the session's subagents, with the ones a workflow ran", listed == ["2 subagents", [["abc123", "general-purpose"], ["wf777", "search:Allocator bounds"]]], listed)
        here = page.evaluate("() => location.hash")
        page.click("#readout .agents a[data-agent=wf777]")
        page.wait_for_function("() => document.querySelector('#side-body .prompt')?.textContent.includes('find the allocator bounds')", timeout=5000)
        check("a workflow subagent opens beside the thread from the header", page.inner_text("#side-title") == "search:Allocator bounds" and page.evaluate("() => location.hash") == here, [page.inner_text("#side-title"), page.evaluate("() => location.hash")])
        page.keyboard.press("Escape")

        # A click on a turn number shows that turn's markdown source.
        before = page.evaluate("() => { const r = document.querySelector('.turn .turn-mark').getBoundingClientRect(); return [r.x, r.y, r.width, r.height] }")
        page.click(".turn:nth-child(1) .turn-raw")
        page.wait_for_selector("#side-body .raw-part", timeout=3000)
        raw = page.evaluate("""() => ({
          title: document.getElementById('side-title').textContent,
          sub: document.getElementById('side-sub').textContent,
          labels: [...document.querySelectorAll('#side-body .raw-head span')].map((el) => el.textContent),
          texts: [...document.querySelectorAll('#side-body .raw-part .pre')].map((el) => el.textContent),
          shown: document.querySelector('.turn:nth-child(1) .turn-body').innerText,
        })""")
        source = "\n\n".join(raw["texts"])
        check("a turn number opens the markdown source of its prompt and replies", raw["title"] == "turn 01" and raw["labels"][0] == "prompt" and len(raw["texts"]) >= 2, f"{raw['labels']} · {raw['sub']}")
        check("the source keeps markdown syntax that the page renders away", any(mark in source and mark not in raw["shown"] for mark in ("**", "`", "[[", "$")), source[:120])
        after = page.evaluate("() => { const r = document.querySelector('.turn .turn-mark').getBoundingClientRect(); return [r.x, r.y, r.width, r.height] }")
        check("the turn mark keeps its box when the source opens", before[2:] == after[2:], f"{before} -> {after}")
        page.context.grant_permissions(["clipboard-read", "clipboard-write"])
        page.click("#side-copy")
        page.wait_for_function("() => document.getElementById('side-copy').textContent === 'copied'", timeout=3000)
        check("copy puts the whole turn's source on the clipboard", page.evaluate("() => navigator.clipboard.readText()") == source, "")
        page.screenshot(path=str(OUT / "17-turn-source.png"))
        page.keyboard.press("Escape")

        # A published artifact is linked from the header, and the source shows as a mark without its word.
        published = OUT / "fixture" / "pages" / "index.html"
        published.parent.mkdir(parents=True, exist_ok=True)
        published.write_text("<!doctype html><title>File count study</title><p>3 files</p>")
        with fixture.open("a") as f:
            f.write(record("assistant", "a6", [{"type": "tool_use", "id": "toolu_art", "name": "Artifact", "input": {"file_path": str(published)}}]))
            f.write(record("user", "r4", [{"type": "tool_result", "tool_use_id": "toolu_art", "content": f"Published {published} at https://claude.ai/artifact/E2Efixture0000000000000 (Version 2, version id 1-a)"}]))
        page.wait_for_selector("#readout .arts a", timeout=6000)
        link = page.evaluate("() => { const a = document.querySelector('#readout .arts a'); return [a.textContent, a.href, a.target] }")
        check("a published artifact is linked from the header by its page title", link == ["File count study", "https://claude.ai/artifact/E2Efixture0000000000000", "_blank"], str(link))
        cell = page.evaluate("() => { const c = document.querySelector('#readout .src-cell'); return [c.textContent.trim(), c.querySelector('svg')?.getAttribute('aria-label')] }")
        check("the header names the source by its mark alone", cell == ["claude", "claude"], str(cell))
        page.screenshot(path=str(OUT / "18-artifacts.png"))
        page.click("#readout .arts a")
        page.wait_for_selector("#side-body iframe.side-frame", timeout=6000)
        framed = page.frame_locator("#side-body iframe.side-frame").locator("p").inner_text(timeout=6000)
        frame = page.evaluate("() => { const f = document.querySelector('#side-body iframe.side-frame'); return [f.getAttribute('sandbox'), document.getElementById('side-title').textContent, document.querySelector('#side-body .side-open a').href] }")
        check("a click on the artifact shows the published file in a sandboxed frame beside the thread", framed == "3 files" and frame == ["allow-scripts allow-popups", "File count study", "https://claude.ai/artifact/E2Efixture0000000000000"], [framed, frame])
        page.screenshot(path=str(OUT / "23-artifact-panel.png"))
        page.keyboard.press("Escape")

        # Open an older-style structured edit in its own transcript.
        edit = OUT / "fixture" / "edit.jsonl"
        file = str(VAULT / "code sample.ts")
        long_value = "x" * 160
        edit.write_text(
            record("user", "du", "update the count", origin={"kind": "human"})
            + record("assistant", "da", [{"type": "tool_use", "id": "toolu_edit", "name": "Edit", "input": {"file_path": file}}])
            + record(
                "user", "dr", [{"type": "tool_result", "tool_use_id": "toolu_edit", "content": "updated"}],
                toolUseResult={"filePath": file, "structuredPatch": [
                    {"oldStart": 37, "newStart": 37, "lines": ["-const count = 1", "+const count = 2", " // retained context"]},
                    {"oldStart": 91, "newStart": 91, "lines": [f'+const text = "<script>{long_value}</script>"']},
                ]},
            )
        )
        # The literal script is source text in the patch, including its angle brackets.
        page.goto(f"chrome-extension://{ext_id}/view.html#q=" + urllib.parse.quote(str(edit), safe=""))
        page.wait_for_selector('[data-id="toolu_edit"] > .step-head', timeout=6000)
        page.keyboard.press("ControlOrMeta+f")
        page.locator('.seek [data-scope="session"]').click()
        page.fill("#seek-q", "retained")
        page.locator(".seek-line").filter(has_text="retained").click(timeout=6000)
        page.wait_for_function("""() => [...CSS.highlights.get('find') ?? []].some(
            r => r.startContainer.parentElement.closest('[data-id="toolu_edit"] .diff code') && r.toString() === 'retained'
        )""", timeout=6000)
        check("search opens a recorded edit and marks its syntax-highlighted code", True)
        page.keyboard.press("Escape")
        patch_view = page.locator('[data-id="toolu_edit"] .diff')
        added = patch_view.locator('[data-line-type="change-addition"]').first
        removed = patch_view.locator('[data-line-type="change-deletion"]')
        added.wait_for(timeout=8000)
        check(
            "Pierre renders the recorded hunk positions and explicit add and remove markers",
            added.locator(".diff-number").inner_text() == "37"
            and removed.locator(".diff-sign").inner_text() == "−"
            and added.locator(".diff-sign").inner_text() == "+"
            and patch_view.locator('[data-line="91"] code').inner_text().endswith(f'{long_value}</script>"'),
        )
        token = added.locator("code span").first
        light_token = token.evaluate("(el) => getComputedStyle(el).color")
        check(
            "TypeScript tokens are highlighted and markup in source stays text",
            light_token != added.locator("code").evaluate("(el) => getComputedStyle(el).color")
            and patch_view.locator("script").count() == 0,
            light_token,
        )
        patch_block = page.locator('[data-id="toolu_edit"] .blk').filter(has=page.locator(".diff"))
        patch_block.screenshot(path=str(OUT / "13-diff-light.png"))
        page.emulate_media(color_scheme="dark")
        dark_token = token.evaluate("(el) => getComputedStyle(el).color")
        check("diff code follows the dark Garden palette", dark_token != light_token, [light_token, dark_token])
        patch_block.screenshot(path=str(OUT / "14-diff-dark.png"))
        page.set_viewport_size({"width": 320, "height": 700})
        diff_width = patch_view.evaluate("(el) => [el.scrollWidth, el.clientWidth, document.documentElement.scrollWidth, innerWidth]")
        check("long diff lines wrap inside the 320px viewport", diff_width[0] <= diff_width[1] and diff_width[2] <= diff_width[3], diff_width)
        patch_block.screenshot(path=str(OUT / "15-diff-phone.png"))
        page.emulate_media(color_scheme="light")
        page.set_viewport_size({"width": 1280, "height": 860})

        # A second server with its own home folder: a Codex thread with two subagent threads.
        home = work / "home"
        day = home / ".codex" / "sessions" / "2026" / "01" / "02"
        day.mkdir(parents=True)
        root_id, kid_a, kid_b = "01a00000-0000-7000-8000-000000000001", "01a00000-0000-7000-8000-00000000000a", "01a00000-0000-7000-8000-00000000000b"
        def thread(tid: str, parent: str | None, nick: str | None) -> None:
            payload = {"id": tid, "cwd": str(VAULT)}
            if parent:
                payload |= {"parent_thread_id": parent, "agent_nickname": nick, "thread_source": "subagent"}
            (day / f"rollout-2026-01-02T00-00-00-{tid}.jsonl").write_text(json.dumps({"timestamp": stamp(), "type": "session_meta", "payload": payload}, separators=(",", ":")) + "\n")
        thread(root_id, None, None)
        with (day / f"rollout-2026-01-02T00-00-00-{root_id}.jsonl").open("a") as f:
            made = {"content": [{"type": "text", "text": "{}"}], "_meta": {"openai/resourceActivities": {"version": 1, "resources": [{"id": "page_" + "ab" * 16, "url": "https://chatgpt.com/space/page_" + "ab" * 16, "activities": ["created"], "title": "Simulator plan"}]}}}
            item = {"type": "McpToolCall", "id": "exec-1", "server": "codex_apps", "tool": "chatgpt_space.create_page", "arguments": {"title": "Simulator plan", "initial_blocks": ["## Goal", "Count **scheduled positions** per task."]}, "status": "completed", "result": {"content": [{"type": "text", "text": json.dumps(made, separators=(",", ":"))}], "isError": False}}
            f.write(json.dumps({"timestamp": stamp(), "type": "event_msg", "payload": {"type": "item_completed", "item": item}}, separators=(",", ":")) + "\n")
        thread(kid_a, root_id, "Socrates")
        thread(kid_b, root_id, "Hypatia")
        main_id, side_id = "01a00000-0000-7000-8000-0000000000c1", "01a00000-0000-7000-8000-0000000000c2"
        event = lambda item: json.dumps({"timestamp": stamp(), "type": "event_msg", "payload": {"type": "item_completed", "item": item}}, separators=(",", ":")) + "\n"
        main_file, side_file = day / f"rollout-2026-01-02T00-00-00-{main_id}.jsonl", day / f"rollout-2026-01-02T00-00-01-{side_id}.jsonl"
        main_file.write_text(json.dumps({"timestamp": stamp(), "type": "session_meta", "payload": {"id": main_id, "cwd": str(VAULT)}}, separators=(",", ":")) + "\n" + event({"type": "UserMessage", "id": "m1", "content": [{"type": "text", "text": "Plan the parity work"}]}) + event({"type": "FunctionCallOutput", "id": "fco_1", "name": "send_message_to_thread", "namespace": "codex_app", "output": f"<codex_delegation>\n  <source_thread_id>{side_id}</source_thread_id>\n  <input>Parity fixtures come first &amp; scope waits.</input>\n</codex_delegation>"}))
        side_file.write_text(json.dumps({"timestamp": stamp(), "type": "session_meta", "payload": {"id": side_id, "forked_from_id": main_id, "attached_thread": True, "cwd": str(VAULT)}}, separators=(",", ":")) + "\n" + event({"type": "UserMessage", "id": "s1", "content": [{"type": "text", "text": "Relay this to the main thread"}]}))
        for old in (main_file, side_file):
            os.utime(old, (time.time() - 2 * 86400,) * 2)
        (home / ".codex" / "session_index.jsonl").write_text(json.dumps({"id": root_id, "thread_name": "Design the simulator"}) + "\n" + json.dumps({"id": main_id, "thread_name": "Main chat"}) + "\n" + json.dumps({"id": side_id, "thread_name": "Side chat"}) + "\n")
        # Claude sessions in the same home: one the desktop app archived, and a prompt-only session that continued in another.
        proj = home / ".claude" / "projects" / "-fixture"
        proj.mkdir(parents=True)
        stub_id, cont_id, arch_id = "02b00000-0000-4000-8000-000000000001", "02b00000-0000-4000-8000-000000000002", "02b00000-0000-4000-8000-000000000003"
        tight = lambda *a, **k: json.dumps(json.loads(record(*a, **k)), separators=(",", ":")) + "\n"
        (proj / f"{stub_id}.jsonl").write_text(tight("user", "s1", "Continue this elsewhere") + json.dumps({"type": "continued-in", "sessionId": stub_id, "continuedInSessionId": cont_id}, separators=(",", ":")) + "\n")
        (proj / f"{cont_id}.jsonl").write_text(tight("user", "c1", "Continue this elsewhere") + tight("assistant", "c2", [{"type": "text", "text": "The continued reply. " + "pad " * 1200}]) + tight("user", "c3", [{"type": "tool_result", "tool_use_id": "t1", "content": [{"type": "text", "text": json.dumps({"read": "owner", "seq": 2, "slug": "00000000-0000-4000-8000-00000000abcd", "title": "Slab \"page\" study", "updated_at": "2026-01-02T00:00:00Z", "url": "https://claude.ai/artifact/ConnectorFixture01", "version": "1-a"}, separators=(",", ":"))}]}]))
        (proj / f"{arch_id}.jsonl").write_text(tight("user", "a1", "Archived prompt") + tight("assistant", "a2", [{"type": "text", "text": "Archived reply."}]))
        plan_id, old_id = "02b00000-0000-4000-8000-000000000004", "02b00000-0000-4000-8000-000000000005"
        use = lambda uid, tid, name, inp: tight("assistant", uid, [{"type": "tool_use", "id": tid, "name": name, "input": inp}])
        done = lambda uid, tid, text: tight("user", uid, [{"type": "tool_result", "tool_use_id": tid, "content": text}])
        steps = [{"content": "Read the pool code", "status": "in_progress"}, {"content": "Write the slab arm", "status": "pending"}, {"content": "Run the replay", "status": "pending"}]
        (proj / f"{plan_id}.jsonl").write_text(tight("user", "p1", "Plan the slab work") + use("p2", "tp1", "mcp__ccd_turn__update_plan", {"items": steps, "scope": "first_task"}) + done("p3", "tp1", "Plan shown (3 steps).") + use("p4", "tp2", "mcp__ccd_turn__update_plan", {"advance": True}) + done("p5", "tp2", "Plan updated") + use("p6", "tp3", "Bash", {"command": "sleep 600", "description": "Replay the trace"}))
        (proj / f"{old_id}.jsonl").write_text(tight("user", "o1", "Thread from last week") + tight("assistant", "o2", [{"type": "text", "text": "An old reply."}]))
        old_agents = proj / old_id / "subagents"
        old_agents.mkdir(parents=True)
        (old_agents / "agent-old111.meta.json").write_text(json.dumps({"agentType": "general-purpose", "description": "Audit the slab pool"}))
        (old_agents / "agent-old111.jsonl").write_text(tight("user", "oa1", "audit the slab pool code") + tight("assistant", "oa2", [{"type": "text", "text": "reading it."}]))
        os.utime(proj / f"{old_id}.jsonl", (time.time() - 5 * 86400,) * 2)
        app = home / "Library" / "Application Support" / "Claude" / "claude-code-sessions" / "acct" / "org"
        app.mkdir(parents=True)
        (app / "local_arch.json").write_text(json.dumps({"sessionId": "local_arch", "cliSessionId": arch_id, "title": "Shelved work", "isArchived": True}))
        # A device whose host cannot be reached, with one Codex thread already in its mirror.
        box_id = "03c00000-0000-7000-8000-000000000001"
        box = work / "side-state" / "devices" / "box" / ".codex"
        (box / "sessions" / "2026" / "01" / "02").mkdir(parents=True)
        (box / "sessions" / "2026" / "01" / "02" / f"rollout-2026-01-02T00-00-00-{box_id}.jsonl").write_text(json.dumps({"timestamp": stamp(), "type": "session_meta", "payload": {"id": box_id, "cwd": "/home/someone/work"}}, separators=(",", ":")) + "\n")
        (box / "session_index.jsonl").write_text(json.dumps({"id": box_id, "thread_name": "Thread on the box"}) + "\n")
        (work / "devices.json").write_text(json.dumps([{"name": "box", "ssh": "transcripts-e2e.invalid"}]))
        side_port = PORT - 1
        side = subprocess.Popen(["bun", str(HERE / "server" / "main.ts")], env={**env, "HOME": str(home), "TRANSCRIPTS_PORT": str(side_port), "TRANSCRIPTS_STATE": str(work / "side-state"), "TRANSCRIPTS_DEVICES": str(work / "devices.json")}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            tree = context.new_page()
            pages_before = len(context.pages)
            for _ in range(60):
                try:
                    tree.goto(f"http://127.0.0.1:{side_port}/", timeout=2000)
                    break
                except Exception:
                    time.sleep(0.25)
            tree.wait_for_selector(".sess[data-child]", timeout=8000)
            every = lambda: tree.evaluate("() => [...document.querySelectorAll('#sessions .sess')].map((a) => [a.querySelector('.sess-title').textContent, a.hasAttribute('data-child')])")
            tree.wait_for_selector("#devices button[data-device=box]", timeout=8000)
            remote = tree.evaluate("() => [...document.querySelectorAll('#sessions .sess')].filter((a) => a.querySelector('.dev')).map((a) => [a.querySelector('.sess-title').textContent, a.querySelector('.dev').textContent, a.querySelector('.proj').textContent])")
            check("a session from a device mirror is listed with the device name", remote == [["Thread on the box", "box", "~/work"]], remote)
            tree.click("#devices button[data-device=box]")
            tree.wait_for_function("() => document.querySelectorAll('#sessions .sess').length === 1", timeout=3000)
            check("the device toggle narrows the list to that device", [t for t, _ in every()] == ["Thread on the box"], every())
            tree.screenshot(path=str(OUT / "21-devices.png"))
            tree.click("#sessions .sess")
            tree.wait_for_function("() => document.getElementById('bar') && !document.getElementById('bar').hidden", timeout=8000)
            check("a mirrored session opens", "Thread on the box" in tree.inner_text("#bar"), tree.inner_text("#bar"))
            tree.goto(f"http://127.0.0.1:{side_port}/")
            tree.wait_for_selector("#devices button[data-device=local]", timeout=8000)
            tree.click("#devices button[data-device=local]")
            tree.wait_for_selector(".sess[data-child]", timeout=8000)
            names = [t for t, _ in every()]
            check("the local toggle leaves the device's sessions out", "Thread on the box" not in names, names)
            check("archived sessions are hidden and the toggle counts them", "Shelved work" not in names and tree.inner_text("#archived") == "archived" and tree.get_attribute("#archived", "title") == "1 archived, hidden" and tree.get_attribute("#archived", "aria-pressed") == "false" and tree.evaluate("() => document.getElementById('archived').parentElement.contains(document.getElementById('conn'))"), [names, tree.inner_text("#archived")])
            linked = tree.evaluate("() => [...document.querySelectorAll('#sessions .sess-art .art')].map((a) => [a.textContent, a.dataset.href, a.title])")
            check("an artifact published through the connector shows under its session with its own title", linked[0] == ['Slab "page" study', "https://claude.ai/artifact/ConnectorFixture01", "version 2 · opens https://claude.ai/artifact/ConnectorFixture01"] and [a[0] for a in linked[1:]] == ["Simulator plan"], linked)
            check("a prompt-only session that continued elsewhere is listed once", names.count("Continue this elsewhere") == 1, names)
            tree.click("#archived")
            tree.wait_for_selector(".sess[data-archived]", timeout=3000)
            check("the toggle shows archived sessions", "Shelved work" in [t for t, _ in every()] and tree.get_attribute("#archived", "aria-pressed") == "true", tree.inner_text("#archived"))
            tree.screenshot(path=str(OUT / "20-archived.png"))
            tree.click("#archived")
            tree.wait_for_function("() => !document.querySelector('.sess[data-archived]')", timeout=3000)
            tree.goto(f"http://127.0.0.1:{side_port}/#/claude/{stub_id}")
            tree.wait_for_function("(id) => location.hash === '#/claude/' + id", arg=cont_id, timeout=8000)
            tree.wait_for_function("() => /The continued reply/.test(document.body.textContent)", timeout=8000)
            check("a link to the prompt-only session opens the session it continued in", tree.locator(".sess[aria-current]").count() == 1, tree.evaluate("() => location.hash"))
            tree.goto(f"http://127.0.0.1:{side_port}/")
            tree.wait_for_selector(".sess[data-child]", timeout=8000)
            titles = lambda: [r for r in every() if r[0] not in ("Continue this elsewhere", "Plan the slab work")]
            opened = titles()
            check("subagent threads hang under their parent, named by their nicknames", opened[0] == ["Design the simulator", False] and sorted(opened[1:]) == [["Hypatia", True], ["Socrates", True]], opened)
            check("the parent row has no fold button", tree.locator("#sessions .sess button").count() == 0, tree.locator("#sessions .sess button").count())
            tree.screenshot(path=str(OUT / "19-subagent-threads.png"))
            tree.click(".sess[aria-expanded]", modifiers=["Shift"])
            tree.wait_for_function("() => document.querySelectorAll('#sessions .sess').length === 3", timeout=3000)
            more = tree.inner_text(".sess-more")
            check("shift-click hides the subagent threads and leaves a count, with no session opened", titles() == [["Design the simulator", False]] and more == "+2" and tree.evaluate("() => location.hash") in ("", "#") and len(context.pages) == pages_before, [titles(), more])
            tree.reload()
            tree.wait_for_selector(".sess-more", timeout=5000)
            check("hidden subagent threads stay hidden after a reload", len(titles()) == 1, titles())
            tree.click(".sess[aria-expanded]", modifiers=["Shift"])
            tree.wait_for_selector(".sess[data-child]", timeout=3000)
            check("a second shift-click shows them again", len(titles()) == 3, titles())
            tree.click(".sess:not([data-child])[aria-expanded]")
            tree.wait_for_selector(".threads a[data-thread]", timeout=8000)
            links = tree.evaluate("() => [...document.querySelectorAll('.threads a[data-thread]')].map((a) => a.textContent).sort()")
            check("the open thread links to its subagent threads in the header", links == ["Hypatia", "Socrates"] and "2 threads" in tree.inner_text(".threads"), [links, tree.inner_text(".threads")])
            pages = tree.evaluate("() => [...document.querySelectorAll('#readout .arts a')].map((a) => [a.textContent, a.href])")
            check("a Codex page made in the thread is linked from the header", pages == [["Simulator plan", "https://chatgpt.com/space/page_" + "ab" * 16]], pages)
            tree.click("#readout .arts a")
            tree.wait_for_selector("#side-body article.prose strong", timeout=6000)
            shown = [tree.inner_text("#side-title"), tree.inner_text("#side-body article.prose strong"), tree.inner_text("#side-sub")]
            check("a click on the page shows its text beside the thread", shown[:2] == ["Simulator plan", "scheduled positions"] and "codex page" in shown[2], shown)
            tree.screenshot(path=str(OUT / "24-codex-page.png"))
            tree.click(".threads a[data-thread] >> text=Hypatia")
            tree.wait_for_function("() => !document.getElementById('side').hidden && document.getElementById('side-title').textContent === 'Hypatia'", timeout=5000)
            check("a click on a subagent thread opens it beside the main thread", tree.evaluate("(id) => location.hash === '#/codex/' + id", root_id) and "codex thread" in tree.inner_text("#side-sub"), [tree.evaluate("() => location.hash"), tree.inner_text("#side-sub")])
            tree.screenshot(path=str(OUT / "22-thread-links.png"))
            tree.goto(f"http://127.0.0.1:{side_port}/#/codex/{kid_b}")
            tree.wait_for_selector(".threads a.thread:not([data-thread])", timeout=8000)
            back = tree.locator(".threads a.thread:not([data-thread])")
            check("a subagent thread links back to the thread it came from", back.inner_text() == "Design the simulator" and back.get_attribute("href") == f"#/codex/{root_id}", [back.inner_text(), back.get_attribute("href")])
            target = "() => { const b = document.getElementById('open'); return [b.dataset.href, b.disabled] }"
            labels = tree.evaluate("() => ['copy', 'theme', 'open'].map(id => document.getElementById(id).textContent)")
            check("the session buttons read copy, the theme mode and open", labels == ["copy", "auto", "open"], labels)
            check("open points a Codex thread at the Codex app", tree.evaluate(target) == [f"codex://threads/{kid_b}", False], tree.evaluate(target))
            tree.goto(f"http://127.0.0.1:{side_port}/#/claude/{arch_id}")
            tree.wait_for_function("() => document.getElementById('open').dataset.href.startsWith('claude://code/')", timeout=8000)
            check("open points a Claude session with a desktop record at that record", tree.evaluate(target) == ["claude://code/local_arch", False], tree.evaluate(target))
            tree.goto(f"http://127.0.0.1:{side_port}/#/claude/{cont_id}")
            tree.wait_for_function("() => document.getElementById('open').dataset.href.startsWith('claude://resume')", timeout=8000)
            check("open resumes a Claude session the desktop app has no record of", tree.evaluate(target) == [f"claude://resume?session={cont_id}", False], tree.evaluate(target))
            tree.goto(f"http://127.0.0.1:{side_port}/#/codex/{box_id}")
            tree.wait_for_function("() => document.getElementById('open').disabled && location.hash.startsWith('#/codex/')", timeout=8000)
            check("open is off for a session that lives on another device", tree.evaluate(target) == ["", True], tree.evaluate(target))
            tree.goto(f"http://127.0.0.1:{side_port}/#/claude/{plan_id}")
            tree.wait_for_selector("#dock .plan li", timeout=8000)
            plan = tree.evaluate("() => [...document.querySelectorAll('#dock .plan li')].map(li => [li.lastChild.textContent, li.dataset.status])")
            check("a live thread shows its task list with each step's state", plan == [["Read the pool code", "completed"], ["Write the slab arm", "in_progress"], ["Run the replay", "pending"]] and tree.inner_text("#dock .plan-count") == "1/3", [plan, tree.inner_text("#dock .plan-count")])
            doing = tree.inner_text("#dock .doing")
            check("a live thread says which step runs and for how long", "bash" in doing and "Replay the trace" in doing and re.search(r"\d+s$", doing.strip()) is not None, doing)
            before = tree.inner_text("#doing-time")
            tree.wait_for_function("(t) => document.getElementById('doing-time').textContent !== t", arg=before, timeout=4000)
            check("the timer counts while the step runs", tree.inner_text("#doing-time") != before, [before, tree.inner_text("#doing-time")])
            tree.click("#dock .plan-head")
            folded = tree.evaluate("() => [...document.querySelectorAll('#dock .plan li')].map(li => li.lastChild.textContent)")
            check("a click on the task count folds the list to the step in progress", folded == ["Write the slab arm"], folded)
            tree.click("#dock .plan-head")
            tree.screenshot(path=str(OUT / "25-live-dock.png"))
            tree.goto(f"http://127.0.0.1:{side_port}/#/claude/{arch_id}")
            tree.wait_for_function("() => document.getElementById('bar') && !document.getElementById('bar').hidden && /Shelved/.test(document.getElementById('title').textContent)", timeout=8000)
            check("a thread whose turn ended shows no dock", tree.evaluate("() => document.getElementById('dock').hidden"))
            tree.goto(f"http://127.0.0.1:{side_port}/")
            tree.wait_for_selector(".day-toggle[aria-expanded=false]", timeout=8000)
            days = lambda: tree.evaluate("() => [...document.querySelectorAll('.day-toggle')].map(b => [b.querySelector('.day-name').textContent, b.getAttribute('aria-expanded'), b.querySelector('.day-count').textContent])")
            names = [t for t, _ in every()]
            check("only today's group starts open", days()[0][:2] == ["today", "true"] and all(d[1] == "false" for d in days()[1:]) and "Thread from last week" not in names, [days(), names])
            check("a folded date shows how many threads it holds", days()[-1][2] == "1", days())
            tree.locator(".day-toggle").last.click()
            tree.wait_for_function("() => [...document.querySelectorAll('.sess-title')].some(t => t.textContent === 'Thread from last week')", timeout=3000)
            nested = tree.evaluate("() => [...document.querySelectorAll('#sessions a.sess[data-agent]')].map((a) => [a.dataset.agent, a.querySelector('.sess-title').textContent, a.hasAttribute('data-child')])")
            check("the list hangs a Claude session's subagents under it", nested == [["old111", "Audit the slab pool", True]], nested)
            tree.click("#sessions a.sess[data-agent=old111]")
            tree.wait_for_function("() => document.querySelector('#side-body .prompt')?.textContent.includes('audit the slab pool code')", timeout=8000)
            check("a click on a subagent row opens its session with the subagent beside it", tree.evaluate("(id) => location.hash === '#/claude/' + id", old_id) and "Thread from last week" in tree.inner_text("#title"), [tree.evaluate("() => location.hash"), tree.inner_text("#title")])
            tree.screenshot(path=str(OUT / "30-subagent-rows.png"))
            tree.keyboard.press("Escape")
            tree.reload()
            tree.wait_for_selector(".day-toggle", timeout=8000)
            tree.wait_for_function("() => [...document.querySelectorAll('.sess-title')].some(t => t.textContent === 'Thread from last week')", timeout=8000)
            check("an opened date stays open after a reload", days()[-1][1] == "true", days())
            tree.locator(".day-toggle").first.click()
            tree.wait_for_function("() => document.querySelector('.day-toggle').getAttribute('aria-expanded') === 'false'", timeout=3000)
            check("a click on today folds it", days()[0][1] == "false" and days()[0][2] != "", days())
            tree.fill("#find", "last week")
            tree.wait_for_function("() => document.querySelectorAll('#sessions .sess').length === 1", timeout=3000)
            check("the filter looks inside folded dates", [t for t, _ in every()] == ["Thread from last week"], every())
            tree.fill("#find", "")
            tree.locator(".day-toggle").first.click()
            tree.locator(".day-toggle").last.click()
            tree.screenshot(path=str(OUT / "26-folded-dates.png"))
            tree.goto(f"http://127.0.0.1:{side_port}/#/codex/{side_id}")
            tree.wait_for_selector(".threads a.thread:not([data-thread])", timeout=8000)
            fork = tree.locator(".threads a.thread:not([data-thread])")
            check("a Codex side chat links back to the chat it was forked from", fork.inner_text() == "Main chat" and fork.get_attribute("href") == f"#/codex/{main_id}", [fork.inner_text(), fork.get_attribute("href")])
            tree.goto(f"http://127.0.0.1:{side_port}/#/codex/{main_id}")
            tree.wait_for_selector(".prompt .prompt-from", timeout=8000)
            sent = tree.evaluate("() => { const p = document.querySelector('.prompt-from').closest('.prompt'); return [p.querySelector('.prompt-from').textContent, p.querySelector('.text').textContent, document.querySelector('.threads').innerText.replace(/\\s+/g, ' ')] }")
            check("a message a side chat sent shows in the main chat with its sender", sent[:2] == ["sent from Side chat", "Parity fixtures come first & scope waits."] and "Side chat" in sent[2], sent)
            tree.click(".prompt-from")
            tree.wait_for_function("() => document.querySelector('#side-body .prompt')?.textContent.includes('Relay this to the main thread')", timeout=6000)
            check("a click on the sender opens the side chat beside the main chat", tree.evaluate("(id) => location.hash === '#/codex/' + id", main_id), tree.evaluate("() => location.hash"))
            tree.screenshot(path=str(OUT / "28-codex-side-chat.png"))
            tree.keyboard.press("Escape")
            tree.goto(f"http://127.0.0.1:{side_port}/")
            tree.wait_for_selector(".sess[data-child]", timeout=8000)
            tree.fill("#find", "Hypatia")
            tree.wait_for_function("() => document.querySelectorAll('#sessions .sess').length === 1", timeout=3000)
            tree.reload()
            tree.wait_for_function("() => document.querySelectorAll('#sessions .sess').length === 1", timeout=8000)
            check("the filter text comes back after a reload", tree.input_value("#find") == "Hypatia" and [t for t, _ in every()] == ["Hypatia"], [tree.input_value("#find"), every()])
            tree.fill("#find", "")
            tree.wait_for_selector(".sess[data-child]", timeout=8000)
            os.utime(day / f"rollout-2026-01-02T00-00-00-{root_id}.jsonl")
            tree.goto(f"http://127.0.0.1:{side_port}/")
            tree.wait_for_selector(".sess[data-child]", timeout=8000)
            tree.wait_for_timeout(1500)
            tree.reload()
            tree.wait_for_selector(".sess[data-child]", timeout=8000)
            order = [t for t, kid in every() if not kid]
            check("a day lists Claude threads before Codex ones, even when the Codex thread changed last", order == ["Plan the slab work", "Continue this elsewhere", "Design the simulator"], order)
            tree.click("#sources button[data-source=claude]")
            tree.goto(f"http://127.0.0.1:{side_port}/#/claude/{plan_id}")
            tree.wait_for_selector("#dock .plan li", timeout=8000)
            tree.click("#expand")
            tree.reload()
            tree.wait_for_selector("#dock .plan li", timeout=8000)
            kept = tree.evaluate("() => [document.querySelector('#sources button[aria-pressed=true]').dataset.source, document.getElementById('expand').getAttribute('aria-pressed'), [...document.querySelectorAll('#sessions .sess-title')].some(t => t.textContent === 'Design the simulator'), !!document.querySelector('.transcript .node[data-k=tool]')]")
            check("the source filter and the expand mode come back after a reload", kept == ["claude", "true", False, True], kept)
            tree.click("#expand")
            tree.click("#sources button[data-source=all]")
            tree.goto(f"http://127.0.0.1:{side_port}/")
            tree.wait_for_selector(".sess[data-child]", timeout=8000)
            edge = "() => { const l = document.getElementById('sessions'); return [l.hasAttribute('data-full'), getComputedStyle(l.lastElementChild).borderBottomColor] }"
            short = tree.evaluate(edge)
            size = tree.viewport_size
            tree.set_viewport_size({"width": size["width"], "height": 420})
            tree.wait_for_function("() => document.getElementById('sessions').hasAttribute('data-full')", timeout=3000)
            full = tree.evaluate(edge)
            check("the last row keeps its border in a short list and drops it when the list reaches the footer", short[0] is False and short[1] != "rgba(0, 0, 0, 0)" and full == [True, "rgba(0, 0, 0, 0)"], [short, full])
            tree.screenshot(path=str(OUT / "27-list-end.png"))
            thumb = "() => getComputedStyle(document.getElementById('sessions'), '::-webkit-scrollbar-thumb').backgroundColor"
            rest = tree.evaluate(thumb)
            tree.evaluate("() => document.getElementById('sessions').scrollBy(0, 40)")
            tree.wait_for_function("() => document.getElementById('sessions').hasAttribute('data-scrolling')", timeout=2000)
            moving = tree.evaluate(thumb)
            tree.screenshot(path=str(OUT / "29-list-scrolling.png"))
            tree.wait_for_function("() => !document.getElementById('sessions').hasAttribute('data-scrolling')", timeout=3000)
            check("the list's scrollbar shows while it scrolls and hides a moment later", rest == "rgba(0, 0, 0, 0)" and moving != rest and tree.evaluate(thumb) == rest, [rest, moving])
            tree.evaluate("() => document.getElementById('sessions').scrollTo(0, 0)")
            tree.set_viewport_size(size)
            tree.goto(f"http://127.0.0.1:{side_port}/")
            tree.wait_for_selector(".sess[data-child]", timeout=8000)
            tree.fill("#find", "Hypatia")
            tree.wait_for_function("() => document.querySelectorAll('#sessions .sess').length === 1", timeout=3000)
            check("the filter finds a subagent thread by itself", titles() == [["Hypatia", False]], titles())
            tree.close()
        finally:
            side.terminate()
            side.wait(timeout=10)

        pages = len(context.pages)
        worker.evaluate("id => show('#q=' + encodeURIComponent(id))", "live.jsonl-missing")
        page.wait_for_function("() => /nothing to open/.test(document.getElementById('state').textContent)", timeout=8000)
        check("the omnibox handler reuses the open tab", len(context.pages) == pages, len(context.pages))
        check("an unknown id says what it looked for", "live.jsonl-missing" in page.inner_text("#state"), page.inner_text("#state"))
        page.screenshot(path=str(OUT / "05-unknown-id.png"))

        check("no console errors on the page", not errors, errors)
        page.close()
        stopped = worker.evaluate("chrome.runtime.sendNativeMessage('dev.aarnphm.transcripts', { cmd: 'stop' })")
        check("the native host stops the server", stopped.get("stopped") is True and not up(), stopped)
        context.close()

    shutil.rmtree(work, ignore_errors=True)
    failed = [r for r in results if not r["ok"]]
    (OUT / "result.json").write_text(json.dumps({"ran": stamp(), "browser": BROWSER, "passed": len(results) - len(failed), "failed": len(failed), "checks": results}, indent=2) + "\n")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
