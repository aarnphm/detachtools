import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname } from "node:path"
import type { Artifact } from "./types"

const PUBLISHED = /"(?:content|text)":\s*"Published ((?:[^"\\]|\\.)+?) at (https:\/\/claude\.ai\/(?:code\/)?artifact\/([\w-]+)) \(Version (\d+)/g
const CONNECTOR = /\\"seq\\":(\d+),\\"slug\\":\\"[\w-]+\\",\\"title\\":\\"(.{1,300}?)\\",\\"updated_at\\":\\"[^"\\]*\\",\\"url\\":\\"(https:\/\/claude\.ai\/(?:code\/)?artifact\/([\w-]+))\\"/g
const PAGE = /\\*"id\\*":\\*"(page_[0-9a-f]{32})\\*",\\*"url\\*":\\*"(https:\/\/chatgpt\.com\/space\/page_[0-9a-f]{32})\\*",\\*"activities\\*":\[[^\]]{0,200}\],\\*"title\\*":\\*"(.{1,300}?)\\*"[,}]/g
const PUBLISH_CALL = '"name":"mcp__claude-artifacts__publish_files","input":{'
const ENTRY_PATH = /"as":"index\.html","path":"((?:[^"\\]|\\.)+)"|"path":"((?:[^"\\]|\\.)+)","as":"index\.html"/
const CHUNK = 8 << 20
const OVERLAP = 4096

const titles = new Map<string, { key: number; title: string }>()
const scanned = new Map<string, { size: number; found: Map<string, Artifact> }>()

function fallback(file: string): string {
  const name = basename(file)
  return /^index\.html?$/.test(name) ? basename(dirname(file)) : name.replace(/\.(html?|md)$/, "")
}

async function titleOf(file: string): Promise<string> {
  if (!file.startsWith(`${homedir()}/`)) return fallback(file)
  const s = await stat(file).catch(() => undefined)
  if (!s) return fallback(file)
  const hit = titles.get(file)
  if (hit?.key === s.mtimeMs) return hit.title
  const head = await Bun.file(file).slice(0, 65536).text().catch(() => "")
  const title = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(head)?.[1]?.trim().replace(/\s+/g, " ") || fallback(file)
  titles.set(file, { key: s.mtimeMs, title })
  return title
}

export function collect(text: string, into: Map<string, Artifact>, pages = false): boolean {
  let changed = false
  if (pages && text.includes("page_")) {
    for (const m of text.matchAll(PAGE)) {
      let title = m[3].replace(/\\+$/, "")
      try {
        title = JSON.parse(`"${title.replace(/\\+"/g, '\\"')}"`)
      } catch {}
      const old = into.get(m[1])
      if (old?.title === title) continue
      into.set(m[1], { id: m[1], url: m[2], file: "", title, version: 1, kind: "page" })
      changed = true
    }
  }
  if (text.includes('\\"seq\\":')) {
    const calls: { at: number; file: string }[] = []
    for (let at = text.indexOf(PUBLISH_CALL); at >= 0; at = text.indexOf(PUBLISH_CALL, at + 1)) {
      const hit = ENTRY_PATH.exec(text.slice(at, at + 4096))
      const raw = hit?.[1] ?? hit?.[2]
      if (!raw) continue
      try {
        calls.push({ at, file: JSON.parse(`"${raw}"`) })
      } catch {}
    }
    for (const m of text.matchAll(CONNECTOR)) {
      let title = m[2]
      try {
        title = JSON.parse(JSON.parse(`"\\"${m[2]}\\""`))
      } catch {}
      const version = Number(m[1])
      const old = into.get(m[4])
      const call = calls.findLast((c) => c.at < m.index)
      const file = call && !calls.some((c) => c.at > call.at && c.at < m.index) && !text.slice(call.at, m.index).includes('\\"seq\\":') ? call.file : (old?.file ?? "")
      if (old && old.version >= version && old.title === title && old.file === file) continue
      into.set(m[4], { id: m[4], url: m[3], file, title, version: Math.max(version, old?.version ?? 0), source: "connector" } as Artifact)
      changed = true
    }
  }
  if (!text.includes("Published ")) return changed
  for (const m of text.matchAll(PUBLISHED)) {
    let file = m[1]
    try {
      file = JSON.parse(`"${m[1]}"`)
    } catch {}
    const version = Number(m[4])
    const old = into.get(m[3])
    if (old && old.version >= version && old.file === file) continue
    into.set(m[3], { id: m[3], url: m[2], file, title: old?.file === file ? old.title : fallback(file), version: Math.max(version, old?.version ?? 0) })
    changed = true
  }
  return changed
}

export async function named(found: Map<string, Artifact>): Promise<Artifact[] | undefined> {
  if (!found.size) return undefined
  return Promise.all([...found.values()].map(async (a) => ({ ...a, title: a.file && (a as { source?: string }).source !== "connector" && a.kind !== "page" ? await titleOf(a.file) : a.title })))
}

export async function artifactsIn(path: string, size: number, pages = false): Promise<Artifact[] | undefined> {
  let state = scanned.get(path)
  if (!state || size < state.size) state = { size: 0, found: new Map() }
  const file = Bun.file(path)
  let at = Math.max(0, state.size - OVERLAP)
  while (at < size) {
    const end = Math.min(size, at + CHUNK)
    collect(await file.slice(at, end).text(), state.found, pages)
    if (end === size) break
    at = end - OVERLAP
  }
  state.size = size
  scanned.set(path, state)
  return named(state.found)
}

export async function pageMarkdown(path: string, page: string): Promise<{ title: string; text: string } | undefined> {
  const text = await Bun.file(path).text().catch(() => "")
  let found: { title: string; text: string } | undefined
  for (const line of text.split("\n")) {
    if (!line.includes(page) || !line.includes("create_page")) continue
    try {
      const item = JSON.parse(line)?.payload?.item
      if (item?.type !== "McpToolCall" || !/create_page$/.test(item.tool ?? "")) continue
      const blocks: unknown[] = item.arguments?.initial_blocks ?? []
      found = { title: String(item.arguments?.title ?? ""), text: blocks.map((b) => (typeof b === "string" ? b : typeof (b as { markdown?: string })?.markdown === "string" ? (b as { markdown: string }).markdown : "")).filter(Boolean).join("\n\n") }
    } catch {}
  }
  return found
}
