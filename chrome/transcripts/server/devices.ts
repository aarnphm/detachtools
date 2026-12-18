import { mkdir, readdir, stat, unlink, utimes } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { STATE } from "./paths"

export interface Device {
  name: string
  ssh: string
}

export interface DeviceState {
  name: string
  syncedAt?: number
  pulled: number
  error?: string
}

const CONFIG = process.env.TRANSCRIPTS_DEVICES ?? join(homedir(), ".config", "transcripts", "devices.json")
const SSH = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8"]
const ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/
const LISTING = [
  'cd "$HOME" || exit 1',
  'find .claude/projects -mindepth 2 -maxdepth 2 -name "*.jsonl" -printf "f %s %T@ %p\\n" 2>/dev/null',
  'find .claude/projects -mindepth 4 -maxdepth 6 -path "*/subagents/*" -name "agent-*" -type f -printf "s %s %T@ %p\\n" 2>/dev/null',
  'find .codex/sessions -name "rollout-*.jsonl" -printf "f %s %T@ %p\\n" 2>/dev/null',
  "exit 0",
].join("; ")

const states = new Map<string, DeviceState>()
let known: Device[] = []

export const mirror = (name: string) => join(STATE, "devices", name)

export async function devices(): Promise<Device[]> {
  const raw: unknown = await Bun.file(CONFIG).json().catch(() => [])
  known = (Array.isArray(raw) ? raw : []).filter((d): d is Device => typeof d?.name === "string" && /^[\w.-]+$/.test(d.name) && typeof d?.ssh === "string" && /^[\w.@-]+$/.test(d.ssh))
  return known
}

export const deviceStates = (): DeviceState[] => known.map((d) => states.get(d.name) ?? { name: d.name, pulled: 0 })

async function run(cmd: string[], stdin?: string): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(cmd, { stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { code, out, err }
}

async function localIds(): Promise<Map<string, { size: number; at: number }>> {
  const out = new Map<string, { size: number; at: number }>()
  const add = async (path: string) => {
    const id = ID.exec(path)?.[1]
    const s = id ? await stat(path).catch(() => undefined) : undefined
    if (id && s) out.set(id, { size: s.size, at: s.mtimeMs })
  }
  const projects = join(homedir(), ".claude", "projects")
  for (const dir of await readdir(projects).catch(() => [] as string[])) for (const name of await readdir(join(projects, dir)).catch(() => [] as string[])) await add(join(projects, dir, name))
  const glob = new Bun.Glob("**/rollout-*.jsonl*")
  for (const dir of ["sessions", "archived_sessions"]) {
    const root = join(homedir(), ".codex", dir)
    if (!(await stat(root).catch(() => undefined))) continue
    for await (const rel of glob.scan({ cwd: root })) await add(join(root, rel))
  }
  return out
}

async function syncOne(device: Device, local: Map<string, { size: number; at: number }>): Promise<DeviceState> {
  const root = mirror(device.name)
  await mkdir(join(root, ".claude", "projects"), { recursive: true })
  await mkdir(join(root, ".codex", "sessions"), { recursive: true })
  const listed = await run(["ssh", ...SSH, device.ssh, LISTING])
  if (listed.code !== 0) throw new Error(listed.err.trim().split("\n").pop() || `ssh exit ${listed.code}`)
  const want: string[] = [".codex/session_index.jsonl"]
  const sides = new Map<string, { path: string; size: number }[]>()
  const files: { path: string; id: string; size: number; at: number }[] = []
  for (const line of listed.out.split("\n")) {
    const m = /^([fs]) (\d+) ([\d.]+) (.+)$/.exec(line)
    if (!m) continue
    if (m[1] === "s") {
      const owner = m[4].split("/subagents/")[0]
      sides.set(owner, [...(sides.get(owner) ?? []), { path: m[4], size: Number(m[2]) }])
      continue
    }
    const id = ID.exec(m[4])?.[1]
    if (id) files.push({ path: m[4], id, size: Number(m[2]), at: Number(m[3]) * 1000 })
  }
  const stale = async (path: string, size: number) => (await stat(join(root, path)).catch(() => undefined))?.size !== size
  let fresh = 0
  for (const f of files) {
    const here = local.get(f.id)
    if (here && !(f.at > here.at + 1000 && f.size !== here.size)) {
      await unlink(join(root, f.path)).catch(() => undefined)
      continue
    }
    if (await stale(f.path, f.size)) {
      want.push(f.path)
      fresh++
    }
    for (const side of sides.get(f.path.slice(0, -".jsonl".length)) ?? []) if (await stale(side.path, side.size)) want.push(side.path)
  }
  if (/[\n']/.test(want.join(""))) throw new Error("a remote path holds a quote or a line break")
  const pack = Bun.spawn(["ssh", ...SSH, device.ssh, 'cd "$HOME" && tar -czf - --ignore-failed-read -T - 2>/dev/null'], { stdin: new Blob([`${want.join("\n")}\n`]), stdout: "pipe", stderr: "ignore" })
  const unpack = Bun.spawn(["tar", "-xzf", "-", "-C", root], { stdin: pack.stdout, stdout: "ignore", stderr: "pipe" })
  const [packed, unpacked, err] = await Promise.all([pack.exited, unpack.exited, new Response(unpack.stderr).text()])
  if (packed > 1 || unpacked !== 0) throw new Error(err.trim().split("\n").pop() || `tar exit ${packed}/${unpacked}`)
  const now = new Date()
  await utimes(root, now, now).catch(() => undefined)
  return { name: device.name, syncedAt: Date.now(), pulled: fresh }
}

let syncing: Promise<boolean> | undefined

export function sync(): Promise<boolean> {
  syncing ??= (async () => {
    const list = await devices()
    if (!list.length) return false
    const local = await localIds()
    await Promise.all(
      list.map(async (d) => {
        try {
          states.set(d.name, await syncOne(d, local))
        } catch (error) {
          states.set(d.name, { ...(states.get(d.name) ?? { name: d.name, pulled: 0 }), error: error instanceof Error ? error.message : String(error) })
        }
      }),
    )
    return true
  })().finally(() => {
    syncing = undefined
  })
  return syncing
}

export async function fetchFile(name: string, remote: string, dest: string): Promise<boolean> {
  const device = (await devices()).find((d) => d.name === name)
  if (!device || !remote.startsWith("/") || /['\n\0]/.test(remote)) return false
  const got = Bun.spawn(["ssh", ...SSH, device.ssh, `cat -- '${remote}'`], { stdin: "ignore", stdout: "pipe", stderr: "ignore" })
  const bytes = await new Response(got.stdout).arrayBuffer()
  if ((await got.exited) !== 0 || !bytes.byteLength || bytes.byteLength > 64 << 20) return false
  await Bun.write(dest, bytes)
  return true
}
