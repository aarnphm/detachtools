import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname } from "node:path"
import type { Artifact } from "./types"

const PUBLISHED = /"(?:content|text)":\s*"Published ((?:[^"\\]|\\.)+?) at (https:\/\/claude\.ai\/(?:code\/)?artifact\/([\w-]+)) \(Version (\d+)/g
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

export function collect(text: string, into: Map<string, Artifact>): boolean {
  let changed = false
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
  return Promise.all([...found.values()].map(async (a) => ({ ...a, title: await titleOf(a.file) })))
}

export async function artifactsIn(path: string, size: number): Promise<Artifact[] | undefined> {
  let state = scanned.get(path)
  if (!state || size < state.size) state = { size: 0, found: new Map() }
  const file = Bun.file(path)
  let at = Math.max(0, state.size - OVERLAP)
  while (at < size) {
    const end = Math.min(size, at + CHUNK)
    collect(await file.slice(at, end).text(), state.found)
    if (end === size) break
    at = end - OVERLAP
  }
  state.size = size
  scanned.set(path, state)
  return named(state.found)
}
