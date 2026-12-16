# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright==1.56.0"]
# ///
"""Browser E2E of vim-pdf sync: three Helium profiles through the garden relay running locally.

Run: uv run e2e-sync.py [OUT_DIR]    (from chrome/vim-pdf; OUT_DIR defaults to ~/workspace/output/vim-pdf-sync-browser)

A and B are one person's two machines (paired with sync.ts export/import). C is someone else who opens
A's read link. Each profile has its own database, sync.json and native host. The relay is
`wrangler dev -c worker/pdf-sync.dev.toml --local` from GARDEN (default ~/workspace/garden) with its
state under OUT_DIR. Never touches the real browsers, ~/.local/state/vim-pdf or the deployed relay.
"""
import functools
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
import urllib.request

from playwright.sync_api import sync_playwright

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from e2e import SELECT_LINE, STATUS, extension_id, fixture_pdf  # noqa: E402

OUT = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else pathlib.Path.home() / "workspace/output/vim-pdf-sync-browser").resolve()
GARDEN = pathlib.Path(os.environ.get("GARDEN", pathlib.Path.home() / "workspace/garden"))
BROWSER = os.environ.get("BROWSER_PATH", "/Applications/Helium.app/Contents/MacOS/Helium")
RELAY_PORT, WEB_PORT = 8791, 4616
RELAY = f"http://127.0.0.1:{RELAY_PORT}"
EXT = OUT / "ext"
results: list[dict] = []


class Quiet(http.server.SimpleHTTPRequestHandler):
  def log_message(self, *args) -> None:
    pass


def check(name: str, ok: bool, detail: object = "") -> None:
  results.append({"check": name, "ok": bool(ok), "detail": detail})
  print(("pass" if ok else "FAIL"), name, detail if not ok else "", flush=True)


def env_for(name: str) -> dict:
  home = OUT / name
  return {**os.environ, "VIM_PDF_DB": str(home / "marks.sqlite"), "VIM_PDF_STATE": str(home / "state"),
          "VIM_PDF_SYNC": str(home / "sync.json"), "VIM_PDF_RELAY": RELAY}


def sync_cli(name: str, *args: str) -> str:
  return subprocess.run(["bun", str(HERE / "host/sync.ts"), *args], env=env_for(name), check=True,
                        capture_output=True, text=True).stdout.strip()


def live_marks(name: str) -> list[dict]:
  con = sqlite3.connect(OUT / name / "marks.sqlite")
  con.row_factory = sqlite3.Row
  got = [dict(r) for r in con.execute("SELECT mark_id, kind, body FROM marks WHERE deleted_at IS NULL ORDER BY created_at")]
  con.close()
  return got


def start_relay() -> subprocess.Popen:
  log = open(OUT / "relay.log", "w")
  relay = subprocess.Popen(
    ["pnpm", "exec", "wrangler", "dev", "-c", "worker/pdf-sync.dev.toml", "--port", str(RELAY_PORT), "--local",
     "--ip", "127.0.0.1", "--persist-to", str(OUT / "relay-state")],
    cwd=GARDEN, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
  for _ in range(120):
    try:
      urllib.request.urlopen(f"{RELAY}/pdf-sync/{'A' * 22}/log", timeout=1).read()
      return relay
    except OSError:
      time.sleep(0.5)
  raise RuntimeError("relay did not start; see relay.log")


def setup() -> None:
  for path in [EXT, OUT / "www", OUT / "relay-state", *(OUT / n for n in "ABC")]:
    shutil.rmtree(path, ignore_errors=True)
  OUT.mkdir(parents=True, exist_ok=True)
  subprocess.run([str(HERE / "build.sh"), str(EXT)], check=True, stdout=subprocess.DEVNULL)
  for name in "ABC":
    (OUT / name).mkdir()
    subprocess.run(["bun", str(HERE / "host/install.ts"), "--dir", str(OUT / name / "profile/NativeMessagingHosts"),
                    "--ext", str(EXT)], check=True, env=env_for(name), stdout=subprocess.DEVNULL)
  sync_cli("A", "init", "--relay", RELAY)
  code = next(line for line in sync_cli("A", "export").splitlines() if line.startswith("vim-pdf-space:"))
  sync_cli("B", "import", code, "--relay", RELAY)
  sync_cli("C", "init", "--relay", RELAY)
  (OUT / "www").mkdir()
  (OUT / "www/fixture.pdf").write_bytes(fixture_pdf())
  handler = functools.partial(Quiet, directory=str(OUT / "www"))
  server = http.server.ThreadingHTTPServer(("127.0.0.1", WEB_PORT), handler)
  threading.Thread(target=server.serve_forever, daemon=True).start()


def mark(pg, line: int, key: str, note: str) -> None:
  pg.evaluate(SELECT_LINE, [1, line])
  pg.wait_for_timeout(200)
  pg.keyboard.press(key)
  pg.wait_for_function("() => document.activeElement?.tagName === 'TEXTAREA'", timeout=5000)
  pg.keyboard.type(note)
  pg.evaluate("() => { document.activeElement.blur(); document.getElementById('viewerContainer').focus(); }")


def run() -> None:
  ext_id = extension_id(EXT)
  viewer = f"chrome-extension://{ext_id}/web/viewer.html?src=http://127.0.0.1:{WEB_PORT}/fixture.pdf"
  errors: list[str] = []
  with sync_playwright() as p:
    def browser(name: str):
      ctx = p.chromium.launch_persistent_context(
        str(OUT / name / "profile"), executable_path=BROWSER, headless=True, viewport={"width": 1400, "height": 900},
        args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}"], env=env_for(name))
      ctx.add_init_script("""(() => { const write = navigator.clipboard?.writeText?.bind(navigator.clipboard);
        if (navigator.clipboard) navigator.clipboard.writeText = (text) => { window.__copied = text; return write(text).catch(() => {}); }; })()""")
      return ctx

    def page(ctx, url: str):
      pg = ctx.new_page()
      pg.on("pageerror", lambda e: errors.append(str(e)))
      pg.goto(url)
      return pg

    def opened(ctx, state: str):
      pg = page(ctx, viewer)
      pg.wait_for_selector('.page[data-page-number="1"] .textLayer span', timeout=30000)
      pg.wait_for_function(f"(s) => ({STATUS})().endsWith(s)", arg=state, timeout=20000)
      return pg

    a_ctx, b_ctx, c_ctx = browser("A"), browser("B"), browser("C")
    a, b = opened(a_ctx, "live"), opened(b_ctx, "live")
    check("A and B both report live", True)

    mark(a, 0, "q", "from A: why blocks?")
    started = time.time()
    b.wait_for_function("() => document.querySelectorAll('#viewer .an-mark').length >= 1", timeout=20000)
    check("A's question shows up in B's viewer", True, f"{time.time() - started:.2f}s")
    b.evaluate("() => document.getElementById('anPanel').hidden && document.getElementById('anMarksButton').click()")
    b.wait_for_function("() => document.getElementById('anPanel').innerText.includes('PagedAttention')", timeout=10000)
    note_on_b = lambda: any(r["body"] == "from A: why blocks?" and r["kind"] == "question" for r in live_marks("B"))
    for _ in range(40):
      if note_on_b():
        break
      time.sleep(0.25)
    check("B's panel lists A's question and B's database holds the note", note_on_b(), live_marks("B"))

    mark(b, 2, "x", "from B: disagree")
    a.wait_for_function("() => [...document.querySelectorAll('#viewer .an-mark')].some((m) => m.dataset.kind === 'contra')", timeout=20000)
    check("B's disagreement shows up in A's viewer", True)
    a.wait_for_timeout(800)
    a.screenshot(path=str(OUT / "a-viewer.png"))
    b.screenshot(path=str(OUT / "b-viewer.png"))
    a_rows, b_rows = live_marks("A"), live_marks("B")
    check("A and B hold the same marks in SQLite", sorted(map(json.dumps, a_rows)) == sorted(map(json.dumps, b_rows)) and len(a_rows) == 2,
          [a_rows, b_rows])

    a.click("#anShareButton")
    a.wait_for_selector("#anShare:not([hidden])", timeout=5000)
    a.screenshot(path=str(OUT / "a-share.png"))
    a.click("#anCopyRead")
    a.wait_for_function("() => typeof window.__copied === 'string'", timeout=10000)
    link = a.evaluate("() => window.__copied")
    check("read link carries no write secret", "#v=1" in link and "&k=" in link and "&r=" not in link, link.split("#")[0])

    notes = page(c_ctx, f"chrome-extension://{ext_id}/notes/index.html")
    notes.wait_for_selector("#joinLink", timeout=15000)
    notes.fill("#joinLink", link)
    notes.click("#joinButton")
    notes.wait_for_function("() => document.getElementById('list').innerText.includes('from A')", timeout=20000)
    check("C joins the read link and the notes page lists A's and B's notes", "from B" in notes.inner_text("#list"))
    notes.screenshot(path=str(OUT / "c-notes.png"))
    c = opened(c_ctx, "read-only")
    check("C's viewer opens the shared PDF read-only", c.evaluate("() => document.querySelectorAll('#viewer .an-mark').length") == 2)

    mark(c, 1, "q", "C's private question")
    c.wait_for_timeout(2500)
    check("C's own mark stays on C", len(live_marks("C")) == 3 and len(live_marks("A")) == 2, [len(live_marks(n)) for n in "ABC"])

    mark(a, 1, "q", "late from A")
    c.wait_for_function("() => document.querySelectorAll('#viewer .an-mark').length >= 4", timeout=20000)
    check("C keeps receiving A's later marks live", True)
    c.screenshot(path=str(OUT / "c-viewer.png"))
    check("no page errors", not errors, errors)
    for ctx in (a_ctx, b_ctx, c_ctx):
      ctx.close()


def main() -> None:
  started = time.time()
  setup()
  relay = start_relay()
  try:
    run()
  except Exception as error:
    check("run finished", False, repr(error))
  finally:
    os.killpg(relay.pid, 15)
  failed = [r for r in results if not r["ok"]]
  (OUT / "result.json").write_text(json.dumps({
    "command": f"uv run e2e-sync.py {OUT}", "relay": f"{GARDEN} worker/pdf-sync.dev.toml", "browser": BROWSER,
    "seconds": round(time.time() - started, 1), "passed": len(results) - len(failed), "failed": len(failed),
    "checks": results}, indent=2))
  print(f"{len(results) - len(failed)}/{len(results)} passed; evidence in {OUT}")
  sys.exit(1 if failed else 0)


if __name__ == "__main__":
  main()
