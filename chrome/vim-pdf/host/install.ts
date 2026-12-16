import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir, platform } from "node:os"
import { join } from "node:path"

const HOST = "dev.aarnphm.vimpdf"
const STATE = process.env.VIM_PDF_STATE ?? join(homedir(), ".local", "state", "vim-pdf")
const LAUNCHER = join(STATE, "native-host")
const support = join(homedir(), "Library", "Application Support")
const config = join(homedir(), ".config")

const BROWSERS: Record<string, string> =
  platform() === "darwin"
    ? {
        chrome: join(support, "Google", "Chrome"),
        helium: join(support, "net.imput.helium"),
        chromium: join(support, "Chromium"),
        brave: join(support, "BraveSoftware", "Brave-Browser"),
        edge: join(support, "Microsoft Edge"),
        arc: join(support, "Arc", "User Data"),
      }
    : {
        chrome: join(config, "google-chrome"),
        chromium: join(config, "chromium"),
        brave: join(config, "BraveSoftware", "Brave-Browser"),
      }

export function extensionId(dir: string): string {
  const digest = new Bun.CryptoHasher("sha256").update(realpathSync(dir)).digest("hex")
  return [...digest.slice(0, 32)].map((c) => String.fromCharCode(97 + Number.parseInt(c, 16))).join("")
}

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`
const flag = (name: string) => {
  const at = process.argv.indexOf(name)
  return at >= 0 ? process.argv[at + 1] : undefined
}

const only = flag("--dir")
const wanted = flag("--browsers")?.split(",")
const unknown = wanted?.filter((name) => !(name in BROWSERS)) ?? []
if (unknown.length) {
  console.error(`unknown browser: ${unknown.join(", ")}. known: ${Object.keys(BROWSERS).join(", ")}`)
  process.exit(2)
}
const targets = only
  ? [only]
  : Object.entries(BROWSERS)
      .filter(([name, dir]) => (wanted ? wanted.includes(name) : existsSync(dir)))
      .map(([, dir]) => join(dir, "NativeMessagingHosts"))
const files = targets.map((dir) => join(dir, `${HOST}.json`))

if (process.argv.includes("--uninstall")) {
  for (const file of [...files, LAUNCHER]) {
    rmSync(file, { force: true })
    console.log(`removed ${file}`)
  }
  process.exit(0)
}

const ext = flag("--ext") ?? join(homedir(), ".local", "share", "chrome-extensions", "vim-pdf")
if (!existsSync(ext)) {
  console.error(`no unpacked extension at ${ext}. run ./build.sh ${ext} first, or pass --ext <dir>.`)
  process.exit(1)
}
const extra = flag("--ids")?.split(",").filter(Boolean) ?? []
const badIds = extra.filter((id) => !/^[a-p]{32}$/.test(id))
if (badIds.length) {
  console.error(`not an extension id: ${badIds.join(", ")}`)
  process.exit(2)
}
const ids = [...new Set([extensionId(ext), ...extra])]

const bun = Bun.which("bun") ?? process.execPath
if (!existsSync(join(import.meta.dir, "node_modules", "yjs"))) {
  const deps = Bun.spawnSync([bun, "install", "--frozen-lockfile"], { cwd: import.meta.dir, stdout: "inherit", stderr: "inherit" })
  if (deps.exitCode !== 0) console.error("bun install failed in host/: sync stays off until yjs is installed")
}
mkdirSync(STATE, { recursive: true })
const exports = ["VIM_PDF_DB", "VIM_PDF_SYNC", "VIM_PDF_RELAY"]
  .filter((name) => process.env[name])
  .map((name) => `export ${name}=${quote(process.env[name]!)}\n`)
  .join("")
writeFileSync(LAUNCHER, `#!/bin/sh\n${exports}exec ${quote(bun)} ${quote(join(import.meta.dir, "host.ts"))} "$@"\n`)
chmodSync(LAUNCHER, 0o755)
console.log(`wrote ${LAUNCHER}`)

const manifest = {
  name: HOST,
  description: "Stores Vim PDF marks in a local SQLite file",
  path: LAUNCHER,
  type: "stdio",
  allowed_origins: ids.map((id) => `chrome-extension://${id}/`),
}
for (const file of files) {
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`wrote ${file}`)
}
console.log(`extension id ${ids[0]} (unpacked from ${ext})`)
