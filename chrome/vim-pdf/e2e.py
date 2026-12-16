# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright==1.56.0"]
# ///
"""End-to-end check of vim-pdf marks: viewer -> native host -> SQLite -> notes page -> viewer.

Run: uv run e2e.py [OUT_DIR]      (from chrome/vim-pdf; OUT_DIR defaults to ~/workspace/output/vim-pdf-marks)

Builds the extension into OUT_DIR/ext, registers the native host into a throwaway profile with its own
database (OUT_DIR/marks.sqlite), writes a two-page fixture PDF, and drives headless Helium. Never touches
the real browsers, ~/.local/state/vim-pdf or ~/.local/share/chrome-extensions. Writes screenshots and
result.json to OUT_DIR. Exit 1 on any failed check.
"""
import functools
import hashlib
import http.server
import json
import os
import pathlib
import shutil
import sqlite3
import subprocess
import sys
import threading
import time

from playwright.sync_api import sync_playwright

HERE = pathlib.Path(__file__).resolve().parent
OUT = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else pathlib.Path.home() / "workspace/output/vim-pdf-marks").resolve()
PORT = int(os.environ.get("VIM_PDF_E2E_PORT", "4615"))
BROWSER = os.environ.get("BROWSER_PATH", "/Applications/Helium.app/Contents/MacOS/Helium")
EXT, PROFILE, WWW, STATE, DB = OUT / "ext", OUT / "profile", OUT / "www", OUT / "state", OUT / "marks.sqlite"
LINES = [
  ["PagedAttention partitions the KV cache into fixed size blocks.",
   "A block table maps logical blocks to physical blocks in GPU memory.",
   "Copy on write lets parallel samples share prompt blocks."],
  ["Prefix caching reuses blocks whose token hashes match.",
   "Eviction frees the least recently used cached blocks first."],
]
results: list[dict] = []


def check(name: str, ok: bool, detail: object = "") -> None:
  results.append({"check": name, "ok": bool(ok), "detail": detail})
  print(("pass" if ok else "FAIL"), name, "" if ok else detail, flush=True)


def fixture_pdf() -> bytes:
  objs = ["<< /Type /Catalog /Pages 2 0 R >>", None, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
  kids = []
  for page in LINES:
    text = "BT /F1 14 Tf 72 720 Td 20 TL " + " ".join(f"({line}) Tj T*" for line in page) + " ET"
    objs.append(f"<< /Length {len(text)} >>\nstream\n{text}\nendstream")
    objs.append(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {len(objs)} 0 R /Resources << /Font << /F1 3 0 R >> >> >>")
    kids.append(f"{len(objs)} 0 R")
  objs[1] = f"<< /Type /Pages /Kids [{' '.join(kids)}] /Count {len(kids)} >>"
  objs.append("<< /Title (vim-pdf fixture) >>")
  out, offsets = bytearray(b"%PDF-1.4\n"), []
  for n, body in enumerate(objs, 1):
    offsets.append(len(out))
    out += f"{n} 0 obj\n{body}\nendobj\n".encode()
  xref = len(out)
  out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
  out += "".join(f"{o:010d} 00000 n \n" for o in offsets).encode()
  out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R /Info {len(objs)} 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
  return bytes(out)


def extension_id(path: pathlib.Path) -> str:
  digest = hashlib.sha256(str(path.resolve()).encode()).hexdigest()[:32]
  return "".join(chr(97 + int(c, 16)) for c in digest)


def rows() -> list[dict]:
  con = sqlite3.connect(DB)
  con.row_factory = sqlite3.Row
  got = [dict(r) for r in con.execute("SELECT mark_id, doc, kind, page, quote, body, revision FROM marks WHERE deleted_at IS NULL ORDER BY page, created_at")]
  con.close()
  return got


SELECT_LINE = """([page, line]) => {
  const spans = [...document.querySelectorAll(`.page[data-page-number="${page}"] .textLayer span`)].filter((s) => s.textContent.trim().length > 20);
  const span = spans[line];
  const range = document.createRange();
  range.selectNodeContents(span);
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  return range.toString();
}"""
STATUS = "() => document.getElementById('anStatus')?.textContent ?? ''"
SHARE = """() => ({
  open: !document.getElementById('anShare').hidden,
  expanded: document.getElementById('anShareButton').getAttribute('aria-expanded'),
  state: document.getElementById('anShareState').textContent,
  write: !document.getElementById('anCopyWrite').disabled,
  read: !document.getElementById('anCopyRead').disabled,
  hint: document.getElementById('anShareHint').hidden ? '' : document.getElementById('anShareHint').textContent,
})"""
# Fake host for the sync side the real host may not have yet: wraps connectNative so chosen commands get
# canned replies and the test can push unsolicited events; every other command reaches the real host.
FAKE_HOST = """(() => {
  const realConnect = chrome.runtime.connectNative.bind(chrome.runtime);
  const fake = { listeners: [], copied: [], replies: {
    'sync.status': { enabled: true, relay: 'https://relay.test', device: 'dev', room: 'r'.repeat(22), mode: 'own', head: 3, pending: 0, state: 'live' },
    'share.link': (m) => ({ url: `https://aarnphm.xyz/pdf-share#v=1&doc=${m.doc}&mode=${m.mode}` }),
  } };
  fake.emit = (message) => { for (const fn of fake.listeners) fn(message); };
  window.__fakeHost = fake;
  window.__realHost = (cmd, args) => new Promise((resolve, reject) => {
    const port = realConnect('dev.aarnphm.vimpdf');
    port.onMessage.addListener((m) => { port.disconnect(); m.ok ? resolve(m) : reject(new Error(m.message)); });
    port.postMessage({ id: 1, cmd, ...args });
  });
  chrome.runtime.connectNative = (name) => {
    const real = realConnect(name);
    return {
      postMessage(message) {
        const reply = fake.replies[message.cmd];
        if (!reply) return real.postMessage(message);
        setTimeout(() => {
          const body = typeof reply === 'function' ? reply(message) : reply;
          for (const fn of fake.listeners) fn({ id: message.id, ok: true, ...body });
        }, 5);
      },
      onMessage: { addListener(fn) { fake.listeners.push(fn); real.onMessage.addListener(fn); } },
      onDisconnect: real.onDisconnect,
      disconnect: () => real.disconnect(),
    };
  };
  navigator.clipboard.writeText = async (text) => { fake.copied.push(text); };
})()"""
REMOTE = "([cmd, args]) => window.__realHost(cmd, args)"


def setup() -> str:
  for path in (EXT, PROFILE, WWW, STATE):
    shutil.rmtree(path, ignore_errors=True)
  DB.unlink(missing_ok=True)
  OUT.mkdir(parents=True, exist_ok=True)
  subprocess.run([str(HERE / "build.sh"), str(EXT)], check=True, stdout=subprocess.DEVNULL)
  env = {**os.environ, "VIM_PDF_DB": str(DB), "VIM_PDF_STATE": str(STATE)}
  subprocess.run(["bun", str(HERE / "host/install.ts"), "--dir", str(PROFILE / "NativeMessagingHosts"), "--ext", str(EXT)], check=True, env=env, stdout=subprocess.DEVNULL)
  WWW.mkdir(parents=True)
  (WWW / "fixture.pdf").write_bytes(fixture_pdf())
  handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(WWW))
  handler.log_message = lambda *args: None
  server = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), handler)
  threading.Thread(target=server.serve_forever, daemon=True).start()
  return hashlib.sha256((WWW / "fixture.pdf").read_bytes()).hexdigest()


def run(doc: str) -> None:
  ext_id = extension_id(EXT)
  src = f"http://127.0.0.1:{PORT}/fixture.pdf"
  viewer = f"chrome-extension://{ext_id}/web/viewer.html?src={src}"
  errors: list[str] = []
  with sync_playwright() as p:
    ctx = p.chromium.launch_persistent_context(
      str(PROFILE), executable_path=BROWSER, headless=True, viewport={"width": 1400, "height": 900},
      args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}"],
      # The host inherits the browser's environment: keep it off the real sync.json and relay.
      env={**os.environ, "VIM_PDF_SYNC": str(STATE / "sync.json"), "VIM_PDF_RELAY": "http://127.0.0.1:9"})
    pg = ctx.new_page()
    pg.on("pageerror", lambda e: errors.append(str(e)))
    pg.goto(viewer)
    pg.wait_for_selector('.page[data-page-number="1"] .textLayer span', timeout=30000)
    pg.wait_for_function(f"() => /saved/.test(({STATUS})())", timeout=15000)
    check("viewer reaches the host", "saved" in pg.evaluate(STATUS), pg.evaluate(STATUS))

    quote = pg.evaluate(SELECT_LINE, [1, 0])
    pg.wait_for_timeout(200)
    check("selection shows the bubble", pg.evaluate("() => !document.getElementById('anBubble').hidden"))
    pg.keyboard.press("q")
    pg.wait_for_function("() => document.activeElement?.tagName === 'TEXTAREA'", timeout=5000)
    pg.keyboard.type("why blocks and not pages? [[kv-cache-from-scratch]]")
    pg.evaluate("() => { document.activeElement.blur(); document.getElementById('viewerContainer').focus(); }")
    pg.evaluate(SELECT_LINE, [1, 2])
    pg.wait_for_timeout(200)
    pg.keyboard.press("a")
    pg.evaluate("() => { getSelection().removeAllRanges(); document.getElementById('viewerContainer').focus(); }")
    pg.keyboard.press("A")
    pg.wait_for_function("() => document.activeElement?.tagName === 'TEXTAREA'", timeout=5000)
    pg.keyboard.type("page note")
    pg.evaluate("() => { document.activeElement.blur(); document.getElementById('viewerContainer').focus(); }")
    pg.evaluate("() => document.querySelector('.page[data-page-number=\"2\"]').scrollIntoView()")
    pg.wait_for_timeout(400)
    pg.keyboard.press("v")
    box = pg.evaluate("() => document.querySelector('.page[data-page-number=\"2\"]').getBoundingClientRect().toJSON()")
    x0, y0 = box["x"] + 60, box["y"] + 40
    pg.mouse.move(x0, y0)
    pg.mouse.down()
    pg.mouse.move(x0 + 300, y0 + 120, steps=6)
    pg.mouse.up()
    pg.wait_for_function("() => document.querySelector('#viewer .an-mark[data-region]')", timeout=5000)
    pg.keyboard.type("figure: the eviction order")
    card = pg.evaluate("() => document.querySelector('#anPanel .an-card[data-active], #anPanel .an-card')?.innerText ?? ''")
    check("region card has no stray null", "null" not in card, card)
    pg.evaluate("() => { document.activeElement.blur(); document.getElementById('viewerContainer').focus(); }")
    pg.wait_for_timeout(1500)
    pg.wait_for_function(f"() => /4 marks · saved/.test(({STATUS})())", timeout=15000)
    pg.screenshot(path=str(OUT / "viewer-marks.png"))

    stored = rows()
    check("four marks in SQLite", len(stored) == 4, stored)
    question = next((r for r in stored if r["kind"] == "question"), None)
    check("question row has quote, body and doc", bool(question) and question["quote"].strip() == quote.strip()
          and question["body"].startswith("why blocks") and question["doc"] == doc, question)
    check("kinds and page note stored", sorted(r["kind"] for r in stored) == ["mark", "mark", "mark", "question"]
          and any(r["quote"] == "" and r["body"] == "page note" for r in stored)
          and any(r["page"] == 2 and r["body"].startswith("figure") for r in stored), stored)

    notes = ctx.new_page()
    notes.on("pageerror", lambda e: errors.append(str(e)))
    notes.goto(f"chrome-extension://{ext_id}/notes/index.html#doc={doc}")
    notes.wait_for_function("(q) => [...document.querySelectorAll('#list blockquote')].some((b) => b.textContent.includes(q))",
                            arg=quote.strip()[:40], timeout=15000)
    check("notes page lists the question quote", True)
    check("notes page renders the body", "why blocks and not pages?" in notes.inner_text("#list"))
    check("notes page names the document", "vim-pdf fixture" in notes.inner_text("#docs"))
    notes.screenshot(path=str(OUT / "notes-stream.png"))
    notes.keyboard.press("2")
    notes.wait_for_timeout(500)
    text = notes.inner_text("#list")
    check("questions view holds only the question", "why blocks" in text and "page note" not in text, text[:300])
    notes.screenshot(path=str(OUT / "notes-questions.png"))
    with notes.expect_download(timeout=10000) as download:
      notes.keyboard.press("1")
      notes.wait_for_timeout(300)
      notes.keyboard.press("e")
      notes.wait_for_selector("a.download", timeout=10000).click()
    markdown = pathlib.Path(download.value.path()).read_text()
    (OUT / "export.md").write_text(markdown)
    check("export is a garden quote with a page link", f"> [vim-pdf fixture, p. 1]({src}#page=1)" in markdown
          and f"> {quote.strip()}" in markdown, markdown[:400])

    link = notes.eval_on_selector_all("#list a.page", "(as) => as.map((a) => a.href)")
    target = next((h for h in link if question and h.endswith(f"#mark={question['mark_id']}")), None)
    check("notes page links back with #mark=", bool(target), link)
    back = ctx.new_page()
    back.on("pageerror", lambda e: errors.append(str(e)))
    back.goto(target or viewer)
    back.wait_for_function("() => document.querySelector('#viewer .an-mark[data-active]')", timeout=20000)
    check("deep link activates the mark", True)
    check("deep link opens the card with the note",
          "why blocks" in back.evaluate("() => document.querySelector('#anPanel .an-card textarea')?.value ?? ''"))
    check("reload restores highlights, region and page note",
          back.evaluate("() => document.querySelectorAll('#viewer .an-mark').length") >= 2
          and back.evaluate("() => document.querySelectorAll('#viewer .an-pin').length") >= 1
          and back.evaluate("() => document.querySelectorAll('#viewer .an-mark[data-region]').length") >= 1)
    meta = back.inner_text("#anPanel .an-card .an-meta")
    check("card header has no stray null", "null" not in meta, meta)
    back.screenshot(path=str(OUT / "viewer-deeplink.png"))
    panel_state = "() => [document.getElementById('anPanel').hidden, document.getElementById('anMarksButton').getAttribute('aria-pressed')]"
    back.click("#anMarksButton")
    closed = back.evaluate(panel_state)
    back.click("#anMarksButton")
    check("toolbar marks button toggles the panel", closed == [True, "false"] and back.evaluate(panel_state) == [False, "true"],
          [closed, back.evaluate(panel_state)])

    # Sync UI against the real host: no sync.json in this profile, so sync is off.
    order = back.evaluate("() => document.getElementById('anShareButton')?.nextElementSibling?.id")
    icon = back.evaluate("() => getComputedStyle(document.getElementById('anShareButton'), '::before').maskImage")
    check("share button sits before the marks button, with its icon", order == "anMarksButton" and "svg" in icon, [order, icon[:60]])
    back.wait_for_function(f"() => /sync off$/.test(({STATUS})())", timeout=10000)
    check("status shows count, save state and sync state", back.evaluate(STATUS) == "4 marks · saved · sync off", back.evaluate(STATUS))
    back.click("#anShareButton")
    back.wait_for_function("() => document.getElementById('anShareState').textContent === 'sync off'", timeout=10000)
    share = back.evaluate(SHARE)
    check("share popover opens with sync off and the init hint",
          share["open"] and share["expanded"] == "true" and not share["write"] and not share["read"]
          and "bun host/sync.ts init" in share["hint"], share)
    geo = back.evaluate("() => [document.getElementById('anShare').getBoundingClientRect().toJSON(), document.getElementById('anShareButton').getBoundingClientRect().toJSON()]")
    check("popover hangs under the share button", abs(geo[0]["top"] - geo[1]["bottom"] - 4) < 1.5 and geo[0]["right"] <= 1400, geo)
    back.screenshot(path=str(OUT / "viewer-share-off.png"))
    back.keyboard.press("Escape")
    share_esc = back.evaluate(SHARE)
    active_kept = back.evaluate("() => document.querySelectorAll('#viewer .an-mark[data-active]').length") > 0
    back.click("#anShareButton")
    back.mouse.click(700, 500)
    share_out = back.evaluate(SHARE)
    check("escape and an outside click close the popover; escape keeps the active mark",
          not share_esc["open"] and share_esc["expanded"] == "false" and active_kept and not share_out["open"], [share_esc, active_kept, share_out])
    back.focus("#anShareButton")
    back.keyboard.press("Enter")
    focus = back.evaluate("() => { const a = document.activeElement; return [document.getElementById('anShare').contains(a), a.matches(':focus-visible'), getComputedStyle(a).outlineStyle]; }")
    back.keyboard.press("Escape")
    check("keyboard open moves visible focus into the popover, escape returns it",
          focus[0] and focus[1] and focus[2] == "solid" and back.evaluate("() => document.activeElement?.id") == "anShareButton",
          [focus, back.evaluate("() => document.activeElement?.outerHTML.slice(0, 80)")])

    notes.bring_to_front()
    notes.wait_for_function("() => document.getElementById('syncState').textContent === 'sync off'", timeout=10000)
    check("notes page shows sync off next to the host dot", not notes.evaluate("() => document.getElementById('syncState').hidden"))
    notes.fill("#joinLink", f"https://aarnphm.xyz/pdf-share#v=1&doc={doc}&r=AAAA")
    notes.press("#joinLink", "Enter")
    notes.wait_for_function("() => /^join failed/.test(document.getElementById('statusLeft').textContent)", timeout=10000)
    check("join with sync off reports the host refusal", True, notes.inner_text("#statusLeft"))
    notes.screenshot(path=str(OUT / "notes-sync-off.png"))

    # Sync UI against a fake: sync.status, share.link, share.join and the port events are canned in the page;
    # marks still come from the real host and SQLite.
    fk = ctx.new_page()
    fk.on("pageerror", lambda e: errors.append(str(e)))
    fk.add_init_script(FAKE_HOST)
    fk.goto(target or viewer)
    fk.wait_for_function("() => document.querySelector('#anPanel .an-card textarea')", timeout=20000)
    fk.wait_for_function(f"() => /^4 marks · saved · live$/.test(({STATUS})())", timeout=15000)
    check("[fake] status shows live", True, fk.evaluate(STATUS))
    fk.click("#anShareButton")
    fk.wait_for_function("() => document.getElementById('anShareState').textContent === 'live'", timeout=5000)
    share = fk.evaluate(SHARE)
    fk.screenshot(path=str(OUT / "viewer-share-live.png"))
    fk.click("#anCopyWrite")
    fk.wait_for_function("() => window.__fakeHost.copied.length === 1", timeout=5000)
    copied = fk.evaluate("() => window.__fakeHost.copied[0]")
    check("[fake] live popover copies a write link and closes",
          share["write"] and share["read"] and not share["hint"] and f"doc={doc}&mode=write" in copied and not fk.evaluate(SHARE)["open"], [share, copied])
    fk.evaluate("(doc) => window.__fakeHost.emit({ event: 'sync.state', doc, state: 'read-only' })", doc)
    fk.wait_for_function(f"() => /read-only$/.test(({STATUS})())", timeout=5000)
    fk.evaluate("() => { window.__fakeHost.replies['sync.status'] = { ...window.__fakeHost.replies['sync.status'], mode: 'read', state: 'live' }; }")
    fk.click("#anShareButton")
    fk.wait_for_function("() => document.getElementById('anShareState').textContent === 'read-only'", timeout=5000)
    share = fk.evaluate(SHARE)
    fk.screenshot(path=str(OUT / "viewer-share-readonly.png"))
    fk.keyboard.press("Escape")
    check("[fake] read-only: sync.state event reaches the status, write link disabled", not share["write"] and share["read"], share)
    fk.evaluate("(doc) => window.__fakeHost.replies['sync.status'].mode = 'own'", doc)

    remote = {"doc": doc, "src": src, "kind": "mark", "target": {"type": "page", "page": 2}}
    fk.evaluate(REMOTE, ["mark.put", {"mark": {**remote, "id": "remoteaaaa", "body": "from another machine"}, "revision": 0}])
    fk.evaluate("(doc) => window.__fakeHost.emit({ event: 'marks.changed', doc })", doc)
    fk.wait_for_function(f"() => /^5 marks · saved/.test(({STATUS})())", timeout=10000)
    check("[fake event, real host] marks.changed reloads the marks", True, fk.evaluate(STATUS))

    active_id = fk.evaluate("() => document.querySelector('#anPanel li:has(.an-card)')?.dataset.id")
    fk.evaluate(REMOTE, ["mark.put", {"mark": {**remote, "id": "remotebbbb", "body": "second remote"}, "revision": 0}])
    fk.focus("#anPanel .an-card textarea")
    fk.keyboard.press("End")
    fk.keyboard.type(" typed while remote")
    fk.evaluate("(doc) => window.__fakeHost.emit({ event: 'marks.changed', doc })", doc)
    fk.wait_for_timeout(150)
    held = fk.evaluate(STATUS)
    fk.wait_for_function(f"() => /^6 marks · saved/.test(({STATUS})())", timeout=10000)
    after = fk.evaluate("""() => { const t = document.querySelector('#anPanel .an-card textarea');
      return { value: t?.value, focused: document.activeElement === t, id: t?.closest('li')?.dataset.id }; }""")
    body = next((r["body"] for r in rows() if r["mark_id"] == active_id), "")
    check("[fake event, real host] reload waits while a note is typed, then keeps the note and the active mark",
          held.startswith("5 marks") and after["value"].endswith("typed while remote")
          and after["focused"] and after["id"] == active_id and body.endswith("typed while remote"), [held, after, active_id, body])
    fk.keyboard.type(" then blur")
    fk.evaluate("(doc) => { document.activeElement.blur(); window.__fakeHost.emit({ event: 'marks.changed', doc }); }", doc)
    fk.wait_for_timeout(1500)
    fk.wait_for_function(f"() => /^6 marks · saved/.test(({STATUS})())", timeout=10000)
    body = next((r["body"] for r in rows() if r["mark_id"] == active_id), "")
    check("[fake event, real host] marks.changed right after a blur inside the save delay keeps the note, no conflict",
          body.endswith("typed while remote then blur") and "conflict" not in fk.evaluate(STATUS), [fk.evaluate(STATUS), body])
    fk.evaluate(REMOTE, ["mark.delete", {"markId": "remotebbbb", "revision": 1}])
    fk.evaluate("(doc) => window.__fakeHost.emit({ event: 'marks.changed', doc })", doc)
    fk.wait_for_function(f"() => /^5 marks · saved/.test(({STATUS})())", timeout=10000)
    check("[fake event, real host] a mark deleted elsewhere leaves the viewer", True, fk.evaluate(STATUS))
    fk.screenshot(path=str(OUT / "viewer-remote.png"))

    nf = ctx.new_page()
    nf.on("pageerror", lambda e: errors.append(str(e)))
    nf.add_init_script(FAKE_HOST)
    nf.goto(f"chrome-extension://{ext_id}/notes/index.html#doc={doc}")
    nf.wait_for_function("() => document.getElementById('syncState').textContent === 'live'", timeout=10000)
    nf.wait_for_selector("#list .mark", timeout=10000)
    check("[fake] notes page shows the selected doc live", True)
    nf.evaluate(REMOTE, ["mark.put", {"mark": {**remote, "id": "remotecccc", "body": "notes refresh check"}, "revision": 0}])
    nf.evaluate("(doc) => window.__fakeHost.emit({ event: 'marks.changed', doc })", doc)
    nf.wait_for_function("() => document.getElementById('list').textContent.includes('notes refresh check')", timeout=10000)
    check("[fake event, real host] notes page refreshes on marks.changed", True)
    nf.evaluate("""([doc, src]) => { window.__fakeHost.replies['share.join'] = { doc, src, title: 'vim-pdf fixture', mode: 'write' }; }""", [doc, src])
    nf.keyboard.press("K")
    nf.wait_for_function("() => !/doc=/.test(location.hash)", timeout=5000)
    nf.fill("#joinLink", f"https://aarnphm.xyz/pdf-share#v=1&doc={doc}&r=AAAA")
    nf.press("#joinLink", "Enter")
    nf.wait_for_function(f"() => location.hash.includes('doc={doc}') && /^joined/.test(document.getElementById('statusLeft').textContent)", timeout=10000)
    check("[fake] join opens the joined document's view", "vim-pdf fixture" in nf.inner_text("#context h1"), nf.inner_text("#context"))
    nf.screenshot(path=str(OUT / "notes-sync-live.png"))
    check("no page errors", not errors, errors)
    ctx.close()


def main() -> None:
  started = time.time()
  doc = setup()
  try:
    run(doc)
  except Exception as error:
    check("run finished", False, repr(error))
  failed = [r for r in results if not r["ok"]]
  (OUT / "result.json").write_text(json.dumps({
    "command": f"uv run e2e.py {OUT}", "browser": BROWSER, "fixture": str(WWW / "fixture.pdf"), "doc": doc,
    "db": str(DB), "seconds": round(time.time() - started, 1), "passed": len(results) - len(failed),
    "failed": len(failed), "checks": results}, indent=2))
  print(f"{len(results) - len(failed)}/{len(results)} passed; evidence in {OUT}")
  sys.exit(1 if failed else 0)


if __name__ == "__main__":
  main()
