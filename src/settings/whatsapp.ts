import { Hono } from 'hono'
import { ApiError, fail } from '../http/errors'
import { authenticate, requires } from '../http/middleware'
import type { AppEnv } from '../http/context'
import type { Bindings } from '../env'
import { toDb } from '../lib/time'

/**
 * WhatsApp Business connection through Meta's Embedded Signup. The browser only receives the public app and configuration ids and sends back the
 * short-lived `code` plus the chosen asset ids; the code is exchanged here and the token stored encrypted. Nothing here sends a message.
 * shortcut: not exercised against Meta (no app credentials in development); verify with a real app before release.
 */
export const whatsappRoutes = new Hono<AppEnv>()
whatsappRoutes.use('*', authenticate)
whatsappRoutes.onError((e, c) => { if (e instanceof ApiError) return fail(c, e); throw e })

const GRAPH = 'https://graph.facebook.com'
const version = (e: Bindings) => /^v\d+\.\d+$/.test(e.META_GRAPH_VERSION ?? '') ? e.META_GRAPH_VERSION! : 'v23.0'
export const missing = (e: Bindings): string[] => (['META_APP_ID', 'META_APP_SECRET', 'META_EMBEDDED_SIGNUP_CONFIG_ID', 'WHATSAPP_TOKEN_KEY'] as const).filter((k) => !e[k]?.trim())

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))
const unb64 = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0))
const key = (e: Bindings) => { const raw = unb64(e.WHATSAPP_TOKEN_KEY!); if (raw.length !== 32) throw new ApiError(503, 'unavailable', 'Service unavailable'); return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']) }
export async function seal(e: Bindings, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12)), ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(e), new TextEncoder().encode(plain)))
  return b64(iv) + '.' + b64(ct)
}
export async function unseal(e: Bindings, sealed: string): Promise<string> {
  const [iv, ct] = sealed.split('.'); return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await key(e), unb64(ct)))
}

class Graph extends Error { constructor(public status: number, public auth: boolean) { super('graph') } }
async function graph<T>(e: Bindings, path: string, token: string | null, params: Record<string, string> = {}): Promise<T> {
  const u = new URL(`${GRAPH}/${version(e)}/${path}`); for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v)
  let res: Response
  try { res = await fetch(u, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(8000) }) } catch { throw new Graph(0, false) }
  if (!res.ok) { const j = (await res.json().catch(() => ({}))) as { error?: { code?: number } }; throw new Graph(res.status, res.status === 401 || j.error?.code === 190 || j.error?.code === 10) }
  return (await res.json()) as T
}

type Row = { state: string; waba_id: string | null; phone_number_id: string | null; display_phone: string | null; business_name: string | null; connected_at: string | null; checked_at: string | null; last_error: string | null; token_enc: string | null }
const view = (r: Row | undefined) => r ? { state: r.state, wabaId: r.waba_id, phoneNumberId: r.phone_number_id, displayPhone: r.display_phone, businessName: r.business_name, connectedAt: r.connected_at, checkedAt: r.checked_at, lastError: r.last_error } : { state: 'not_connected' }

whatsappRoutes.get('/clinic/whatsapp', requires('settings.view'), async (c) => {
  const gaps = missing(c.env)
  const [r] = await c.get('db').rows<Row>('SELECT state, waba_id, phone_number_id, display_phone, business_name, connected_at, checked_at, last_error, token_enc FROM whatsapp_connection WHERE clinic_id = $1', [c.get('principal').clinicId])
  return c.json({ setup: gaps.length ? { ready: false, missing: gaps } : { ready: true, appId: c.env.META_APP_ID, configId: c.env.META_EMBEDDED_SIGNUP_CONFIG_ID, graphVersion: version(c.env) }, connection: view(r) })
})

const id = (v: unknown, max = 40) => { if (typeof v !== 'string' || !/^[0-9]{5,}$/.test(v) || v.length > max) throw new ApiError(400, 'bad_request', 'Invalid request'); return v }
whatsappRoutes.post('/clinic/whatsapp/connect', requires('settings.manage'), async (c) => {
  if (missing(c.env).length) throw new ApiError(409, 'setup_required', 'WhatsApp Business is not set up on this installation')
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  if (!b || typeof b.code !== 'string' || b.code.length < 5 || b.code.length > 2000) throw new ApiError(400, 'bad_request', 'Invalid request')
  const waba = id(b.wabaId), phone = id(b.phoneNumberId), e = c.env
  try {
    const t = await graph<{ access_token?: string }>(e, 'oauth/access_token', null, { client_id: e.META_APP_ID!, client_secret: e.META_APP_SECRET!, code: b.code })
    if (!t.access_token) throw new Graph(400, false)
    // The chosen number must belong to the chosen account, and the token must be able to read both.
    const nums = await graph<{ data?: { id: string; display_phone_number?: string; verified_name?: string }[] }>(e, `${waba}/phone_numbers`, t.access_token, { fields: 'id,display_phone_number,verified_name', limit: '50' })
    const n = nums.data?.find((x) => x.id === phone)
    if (!n) throw new ApiError(422, 'asset_mismatch', 'That phone number does not belong to the selected WhatsApp Business account')
    const now = toDb(c.get('now')), sealed = await seal(e, t.access_token)
    await c.get('db').run(`INSERT INTO whatsapp_connection (clinic_id, state, waba_id, phone_number_id, display_phone, business_name, token_enc, connected_at, checked_at, last_error, updated_at)
      VALUES ($1,'connected',$2,$3,$4,$5,$6,$7,$7,NULL,$7) ON CONFLICT (clinic_id) DO UPDATE SET state = 'connected', waba_id = EXCLUDED.waba_id, phone_number_id = EXCLUDED.phone_number_id, display_phone = EXCLUDED.display_phone,
      business_name = EXCLUDED.business_name, token_enc = EXCLUDED.token_enc, connected_at = EXCLUDED.connected_at, checked_at = EXCLUDED.checked_at, last_error = NULL, updated_at = EXCLUDED.updated_at`,
      [c.get('principal').clinicId, waba, phone, n.display_phone_number ?? null, n.verified_name ?? null, sealed, now])
  } catch (err) {
    if (err instanceof Graph) throw new ApiError(err.status === 0 ? 502 : 422, err.status === 0 ? 'upstream' : 'meta_rejected', err.status === 0 ? 'WhatsApp did not answer' : 'WhatsApp did not accept the authorization. Start the connection again.')
    throw err
  }
  const [r] = await c.get('db').rows<Row>('SELECT state, waba_id, phone_number_id, display_phone, business_name, connected_at, checked_at, last_error, token_enc FROM whatsapp_connection WHERE clinic_id = $1', [c.get('principal').clinicId])
  return c.json({ connection: view(r) })
})

/** Reads the number back with the stored token. Sends nothing. A rejected token marks the connection as needing attention. */
whatsappRoutes.post('/clinic/whatsapp/test', requires('settings.manage'), async (c) => {
  const p = c.get('principal'), db = c.get('db')
  const [r] = await db.rows<Row>('SELECT state, waba_id, phone_number_id, display_phone, business_name, connected_at, checked_at, last_error, token_enc FROM whatsapp_connection WHERE clinic_id = $1', [p.clinicId])
  if (!r || r.state === 'disconnected' || !r.token_enc) throw new ApiError(409, 'not_connected', 'WhatsApp Business is not connected')
  if (missing(c.env).length) throw new ApiError(409, 'setup_required', 'WhatsApp Business is not set up on this installation')
  const now = toDb(c.get('now'))
  try {
    await graph(c.env, r.phone_number_id!, await unseal(c.env, r.token_enc), { fields: 'id' })
    await db.run("UPDATE whatsapp_connection SET state = 'connected', checked_at = $1, last_error = NULL, updated_at = $1 WHERE clinic_id = $2", [now, p.clinicId])
    return c.json({ ok: true })
  } catch (err) {
    if (err instanceof Graph && err.auth) { await db.run("UPDATE whatsapp_connection SET state = 'needs_attention', checked_at = $1, last_error = 'expired', updated_at = $1 WHERE clinic_id = $2", [now, p.clinicId]); return c.json({ ok: false, reason: 'expired' }) }
    if (err instanceof Graph) throw new ApiError(502, 'upstream', 'WhatsApp did not answer')
    throw err
  }
})

whatsappRoutes.delete('/clinic/whatsapp', requires('settings.manage'), async (c) => {
  await c.get('db').run("UPDATE whatsapp_connection SET state = 'disconnected', token_enc = NULL, last_error = NULL, updated_at = $1 WHERE clinic_id = $2", [toDb(c.get('now')), c.get('principal').clinicId])
  return c.body(null, 204)
})
