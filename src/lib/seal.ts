// AES-GCM with a key derived from a Worker secret. Output: base64(iv || ciphertext). Only for the short-lived sign-up card (db/migrations/0004).
const key = async (secret: string) => crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret)), 'AES-GCM', false, ['encrypt', 'decrypt'])
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))
export async function seal(secret: string, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12)), ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(secret), new TextEncoder().encode(text)))
  return b64(new Uint8Array([...iv, ...ct]))
}
export async function unseal(secret: string, sealed: string): Promise<string> {
  const raw = Uint8Array.from(atob(sealed), (ch) => ch.charCodeAt(0))
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, await key(secret), raw.slice(12)))
}
