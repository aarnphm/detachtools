import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

const ROOT = join(homedir(), "Library", "Application Support", "Claude", "claude-code-sessions")

interface Record {
  key: string
  local?: string
  cli?: string
  title?: string
  from?: string
  archived?: boolean
}

export interface Desktop {
  local?: string
  title?: string
  parent?: string
  archived?: boolean
}

const seen = new Map<string, Record>()

export async function desktop(): Promise<Map<string, Desktop>> {
  const out = new Map<string, Desktop>()
  const cliOf = new Map<string, string>()
  const records: Record[] = []
  const glob = new Bun.Glob("*/*/local_*.json")
  try {
    for await (const rel of glob.scan({ cwd: ROOT })) {
      const path = join(ROOT, rel)
      const s = await stat(path).catch(() => undefined)
      if (!s) continue
      const key = `${s.mtimeMs}:${s.size}`
      let rec = seen.get(path)
      if (rec?.key !== key) {
        const data = await Bun.file(path).json().catch(() => undefined)
        rec = { key, local: data?.sessionId, cli: data?.cliSessionId, title: typeof data?.title === "string" ? data.title : undefined, from: data?.forkedFromSessionId ?? data?.spawnedFrom?.sessionId, archived: data?.isArchived === true }
        seen.set(path, rec)
      }
      records.push(rec)
      if (rec.local && rec.cli) cliOf.set(rec.local, rec.cli)
    }
  } catch {
    return out
  }
  for (const rec of records) if (rec.cli) out.set(rec.cli, { local: rec.local, title: rec.title, parent: rec.from ? cliOf.get(rec.from) : undefined, archived: rec.archived })
  return out
}
