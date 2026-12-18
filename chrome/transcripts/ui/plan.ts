import type { Item, ToolItem } from "../server/types"
import { plain } from "./ansi"
import { label, summary } from "./tools"

export type StepStatus = "pending" | "in_progress" | "completed"

export interface Step {
  text: string
  status: StepStatus
}

export interface Activity {
  verb: string
  detail: string
  since: number
}

const STATUS = new Set(["pending", "in_progress", "completed"])
const status = (value: unknown): StepStatus => (STATUS.has(String(value)) ? (value as StepStatus) : "pending")
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "")

function listed(rows: unknown, key: string): Step[] | undefined {
  if (!Array.isArray(rows)) return
  const out: Step[] = []
  for (const row of rows) {
    const name = text(row?.[key]) || text(row?.content) || text(row?.step)
    if (name) out.push({ text: name, status: status(row?.status) })
  }
  return out
}

export function planOf(items: Iterable<Item>): Step[] {
  let steps: Step[] = []
  const tasks = new Map<string, Step>()
  let byTask = false
  const advance = () => {
    const at = steps.findIndex((s) => s.status === "in_progress")
    if (at >= 0) steps[at].status = "completed"
    const next = steps.find((s) => s.status === "pending")
    if (next) next.status = "in_progress"
  }
  for (const item of items) {
    if (item.k === "user") {
      if (!byTask && steps.length && steps.every((s) => s.status === "completed")) steps = []
      continue
    }
    if (item.k !== "tool" || item.status === "err") continue
    const input = (item.input ?? {}) as Record<string, any>
    switch (label(item.name)) {
      case "update_plan": {
        const whole = listed(input.items, "content") ?? listed(input.plan, "step")
        if (whole) {
          steps = whole
          byTask = false
          break
        }
        if (input.advance === true) advance()
        if (Array.isArray(input.done)) for (const n of input.done) if (steps[n - 1]) steps[n - 1].status = "completed"
        if (typeof input.start === "number" && steps[input.start - 1]) {
          for (const s of steps) if (s.status === "in_progress") s.status = "completed"
          steps[input.start - 1].status = "in_progress"
        }
        break
      }
      case "wrap_up":
        if (!byTask) for (const s of steps) s.status = "completed"
        break
      case "todowrite": {
        const whole = listed(input.todos, "content")
        if (whole) {
          steps = whole
          byTask = false
        }
        break
      }
      case "taskcreate": {
        const name = text(input.subject)
        if (!name) break
        if (!byTask) tasks.clear()
        byTask = true
        const id = /#(\d+)/.exec(item.out ?? "")?.[1] ?? String(tasks.size + 1)
        tasks.set(id, { text: name, status: "pending" })
        steps = [...tasks.values()]
        break
      }
      case "taskupdate": {
        const id = String(input.taskId ?? "")
        const task = tasks.get(id)
        if (!task || !byTask) break
        if (input.status === "deleted") tasks.delete(id)
        else if (input.status !== undefined) task.status = status(input.status)
        if (text(input.subject)) task.text = text(input.subject)
        steps = [...tasks.values()]
        break
      }
    }
  }
  return steps
}

export function activityOf(items: Item[], updatedAt: number, cwd?: string): Activity | undefined {
  let tail: Item | undefined
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.k === "note") {
      if (item.kind === "abort" || item.kind === "error") return
      continue
    }
    tail = item
    break
  }
  if (!tail || tail.k === "text") return
  if (tail.k === "tool" && tail.status === "run") return { verb: label(tail.name), detail: plain(summary(tail as ToolItem, cwd)), since: tail.t ?? updatedAt }
  return { verb: "thinking", detail: "", since: updatedAt }
}

export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`
}
