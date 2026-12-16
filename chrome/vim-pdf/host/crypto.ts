import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { DB_PATH } from "./store"

// beside the database by default, so a throwaway VIM_PDF_DB never syncs into the real space
export const SYNC_PATH = process.env.VIM_PDF_SYNC ?? join(dirname(DB_PATH), "sync.json")
export const DEFAULT_RELAY = "https://aarnphm.xyz"

const subtle = crypto.subtle
const utf8 = new TextEncoder()
// Ed25519 PKCS#8 header for a bare 32-byte seed (RFC 8410)
const PKCS8_ED25519 = Uint8Array.from(Buffer.from("302e020100300506032b657004220420", "hex"))

export const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url")
export const unb64 = (text: string) => {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("not base64url")
  return new Uint8Array(Buffer.from(text, "base64url"))
}
export const random = (n: number) => crypto.getRandomValues(new Uint8Array(n))
export const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
export const sha256 = (bytes: Uint8Array) => new Uint8Array(new Bun.CryptoHasher("sha256").update(bytes).digest())

export async function hkdf(ikm: Uint8Array, info: string, length = 32) {
  const key = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"])
  const bits = await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8.encode(info) }, key, length * 8)
  return new Uint8Array(bits)
}

export type Signer = { pub: Uint8Array; sign(message: Uint8Array): Promise<Uint8Array> }

export async function signer(seed: Uint8Array): Promise<Signer> {
  if (seed.length !== 32) throw new Error("an Ed25519 seed is 32 bytes")
  const key = await subtle.importKey("pkcs8", concat(PKCS8_ED25519, seed), { name: "Ed25519" }, true, ["sign"])
  const jwk = await subtle.exportKey("jwk", key)
  return { pub: unb64(jwk.x!), sign: async (message) => new Uint8Array(await subtle.sign("Ed25519", key, message)) }
}

export async function verify(pub: Uint8Array, sig: Uint8Array, message: Uint8Array) {
  if (pub.length !== 32 || sig.length !== 64) return false
  try {
    const key = await subtle.importKey("raw", pub, { name: "Ed25519" }, false, ["verify"])
    return await subtle.verify("Ed25519", key, sig, message)
  } catch {
    return false
  }
}

export type RoomKeys = {
  room: string
  mode: "own" | "write" | "read"
  secret?: Uint8Array // R, absent for read rooms
  content: CryptoKey
  contentRaw: Uint8Array
  write?: Signer
}

export async function roomFromSecret(secret: Uint8Array, mode: "own" | "write"): Promise<RoomKeys> {
  const room = b64((await hkdf(secret, "vim-pdf/id")).subarray(0, 16))
  const contentRaw = await hkdf(secret, "vim-pdf/enc")
  return {
    room,
    mode,
    secret,
    contentRaw,
    content: await subtle.importKey("raw", contentRaw, "AES-GCM", false, ["encrypt", "decrypt"]),
    write: await signer(await hkdf(secret, "vim-pdf/write")),
  }
}

export async function roomForRead(room: string, contentRaw: Uint8Array): Promise<RoomKeys> {
  return { room, mode: "read", contentRaw, content: await subtle.importKey("raw", contentRaw, "AES-GCM", false, ["encrypt", "decrypt"]) }
}

export const ownRoomSecret = (space: Uint8Array, doc: string) => hkdf(space, `vim-pdf/room/${doc}`)

const updateMessage = (room: string, update: Uint8Array) => concat(utf8.encode(`vim-pdf/update\n${room}\n`), sha256(update))

export async function seal(keys: RoomKeys, device: Signer, update: Uint8Array) {
  const sig = await device.sign(updateMessage(keys.room, update))
  const plaintext = utf8.encode(JSON.stringify({ v: 1, author: b64(device.pub), sig: b64(sig), update: b64(update) }))
  const nonce = random(12)
  const ct = await subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: utf8.encode(keys.room) }, keys.content, plaintext)
  return concat(nonce, new Uint8Array(ct))
}

// null when the entry fails decryption, parsing or the device signature
export async function unseal(keys: RoomKeys, body: Uint8Array): Promise<{ author: string; update: Uint8Array } | null> {
  if (body.length < 12 + 16) return null
  try {
    const pt = await subtle.decrypt({ name: "AES-GCM", iv: body.subarray(0, 12), additionalData: utf8.encode(keys.room) }, keys.content, body.subarray(12))
    const entry = JSON.parse(new TextDecoder().decode(pt))
    if (entry?.v !== 1 || typeof entry.author !== "string" || typeof entry.sig !== "string" || typeof entry.update !== "string") return null
    const update = unb64(entry.update)
    if (!(await verify(unb64(entry.author), unb64(entry.sig), updateMessage(keys.room, update)))) return null
    return { author: entry.author, update }
  } catch {
    return null
  }
}

export async function relaySig(keys: RoomKeys, head: string, body: Uint8Array) {
  if (!keys.write) throw new Error("a read room cannot sign")
  return b64(await keys.write.sign(concat(utf8.encode(head), sha256(body))))
}

export type SyncFile = { relay: string; space: string; device: string }

export function readSyncFile(path = SYNC_PATH): SyncFile | null {
  if (!existsSync(path)) return null
  const raw = JSON.parse(readFileSync(path, "utf8"))
  const space = unb64(raw.space)
  const device = unb64(raw.device)
  if (space.length !== 32 || device.length !== 32) throw new Error(`${path}: space and device must be 32 bytes each`)
  return { relay: String(raw.relay || DEFAULT_RELAY), space: raw.space, device: raw.device }
}

export function writeSyncFile(file: SyncFile, path = SYNC_PATH) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}

export const relayOf = (file: SyncFile) => (process.env.VIM_PDF_RELAY || file.relay).replace(/\/+$/, "")
