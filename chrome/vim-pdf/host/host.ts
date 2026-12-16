import { COMMANDS, StoreError } from "./store"

const MAX_REPLY = 1024 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder()

function handle(message: unknown) {
  if (typeof message !== "object" || message === null || Array.isArray(message))
    return { ok: false, error: "invalid", message: "a request is a JSON object" }
  const { id, cmd, ...args } = message as Record<string, unknown>
  if (!Object.hasOwn(COMMANDS, String(cmd))) return { id, ok: false, error: "invalid", message: `unknown command ${String(cmd)}` }
  try {
    return { id, ok: true, ...COMMANDS[String(cmd)](args) }
  } catch (e) {
    if (e instanceof StoreError) return { id, ok: false, error: e.code, message: e.message, ...(e.current !== undefined && { current: e.current }) }
    console.error(e)
    return { id, ok: false, error: "internal", message: String((e as Error)?.message ?? e) }
  }
}

function reply(value: { id?: unknown }) {
  let body = encoder.encode(JSON.stringify(value))
  if (body.length > MAX_REPLY)
    body = encoder.encode(JSON.stringify({ id: value.id, ok: false, error: "internal", message: `the reply is ${body.length} bytes, over Chrome's 1 MB cap` }))
  const frame = new Uint8Array(4 + body.length)
  new DataView(frame.buffer).setUint32(0, body.length, true)
  frame.set(body, 4)
  process.stdout.write(frame)
}

let pending = new Uint8Array(0)
for await (const chunk of Bun.stdin.stream()) {
  const joined = new Uint8Array(pending.length + chunk.length)
  joined.set(pending)
  joined.set(chunk, pending.length)
  pending = joined
  while (pending.length >= 4) {
    const size = new DataView(pending.buffer, pending.byteOffset).getUint32(0, true)
    if (pending.length < 4 + size) break
    const text = decoder.decode(pending.subarray(4, 4 + size))
    pending = pending.subarray(4 + size)
    let message: unknown
    try {
      message = JSON.parse(text)
    } catch {
      reply({ ok: false, error: "invalid", message: "the message was not JSON" })
      continue
    }
    reply(handle(message))
  }
}
