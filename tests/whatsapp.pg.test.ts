// Real PostgreSQL: WhatsApp Business connection. Meta's Graph API is stubbed (no network, no real app); this proves our own rules, not Meta.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { env, harness } from './pg/harness'
import { seal, unseal } from '../src/settings/whatsapp'

let h: Awaited<ReturnType<typeof harness>>
beforeAll(async () => { h = await harness() })
afterAll(async () => { await h.drop() })
const CFG = { META_APP_ID: '123456789', META_APP_SECRET: 'shh-app-secret', META_EMBEDDED_SIGNUP_CONFIG_ID: '987654321', WHATSAPP_TOKEN_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) }
afterEach(() => { for (const k of Object.keys(CFG)) delete env[k]; vi.unstubAllGlobals() })
const meta = (routes: Record<string, () => Response>) => vi.stubGlobal('fetch', vi.fn(async (u: URL) => { const k = Object.keys(routes).find((p) => u.pathname.includes(p)); return k ? routes[k]() : new Response('{}', { status: 404 }) }))
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } })
const connect = (who = 'ownerA', body: object = { code: 'AQB-code-123', wabaId: '1111111', phoneNumberId: '2222222' }) => h.call(who, 'POST', '/v1/clinic/whatsapp/connect', body)

describe('WhatsApp Business connection', () => {
  it('reports setup required, with only the names of what is missing, and refuses to connect', async () => {
    const g = await h.json(await h.call('ownerA', 'GET', '/v1/clinic/whatsapp'))
    expect(g.setup.ready).toBe(false); expect(g.setup.missing).toContain('META_APP_SECRET'); expect(g.connection.state).toBe('not_connected')
    expect((await connect()).status).toBe(409)
  })

  it('exposes only public ids when set up, and the browser never sees a secret', async () => {
    Object.assign(env, CFG)
    const res = await h.call('ownerA', 'GET', '/v1/clinic/whatsapp'), raw = await res.text()
    expect(JSON.parse(raw).setup).toMatchObject({ ready: true, appId: '123456789', configId: '987654321' })
    expect(raw).not.toContain('shh-app-secret'); expect(raw).not.toContain(CFG.WHATSAPP_TOKEN_KEY)
  })

  it('connects, stores the token encrypted, isolates clinics, and enforces permissions', async () => {
    Object.assign(env, CFG)
    expect((await connect('recA')).status).toBe(403)
    meta({ 'oauth/access_token': () => json({ access_token: 'EAAB-secret-token' }), '1111111/phone_numbers': () => json({ data: [{ id: '2222222', display_phone_number: '+212 600 000000', verified_name: 'Cabinet A' }] }) })
    const res = await connect(); expect(res.status).toBe(200)
    expect((await h.json(res)).connection).toMatchObject({ state: 'connected', displayPhone: '+212 600 000000', businessName: 'Cabinet A' })
    expect(JSON.stringify(await h.json(await h.call('ownerA', 'GET', '/v1/clinic/whatsapp')))).not.toContain('EAAB-secret-token')
    expect((await h.json(await h.call('ownerB', 'GET', '/v1/clinic/whatsapp'))).connection.state).toBe('not_connected')
    const [row] = await h.db.rows<{ token_enc: string }>('SELECT token_enc FROM whatsapp_connection', [])
    expect(row.token_enc).not.toContain('EAAB'); expect(await unseal(env as never, row.token_enc)).toBe('EAAB-secret-token')
  })

  it('rejects a number that is not in the chosen account, and a code Meta refuses', async () => {
    Object.assign(env, CFG)
    meta({ 'oauth/access_token': () => json({ access_token: 't' }), '/phone_numbers': () => json({ data: [{ id: '9999999' }] }) })
    expect((await connect('ownerB')).status).toBe(422)
    meta({ 'oauth/access_token': () => json({ error: { code: 100 } }, 400) })
    expect((await connect('ownerB')).status).toBe(422)
    expect((await connect('ownerB', { code: 'x', wabaId: 'abc', phoneNumberId: '1' })).status).toBe(400)
  })

  it('test marks an expired token as needing attention and sends nothing; disconnect removes the token', async () => {
    Object.assign(env, CFG)
    const calls = meta({ '2222222': () => json({ error: { code: 190 } }, 401) })
    const t = await h.json(await h.call('ownerA', 'POST', '/v1/clinic/whatsapp/test')); expect(t).toEqual({ ok: false, reason: 'expired' })
    expect((await h.json(await h.call('ownerA', 'GET', '/v1/clinic/whatsapp'))).connection.state).toBe('needs_attention')
    expect((globalThis.fetch as unknown as { mock: { calls: [URL, RequestInit?][] } }).mock.calls.every(([u, i]) => !i?.method || i.method === 'GET')).toBe(true); void calls
    expect((await h.call('ownerA', 'DELETE', '/v1/clinic/whatsapp')).status).toBe(204)
    expect((await h.json(await h.call('ownerA', 'GET', '/v1/clinic/whatsapp'))).connection.state).toBe('disconnected')
    expect((await h.db.rows<{ token_enc: string | null }>('SELECT token_enc FROM whatsapp_connection', []))[0].token_enc).toBeNull()
    expect((await h.call('ownerA', 'POST', '/v1/clinic/whatsapp/test')).status).toBe(409)
  })

  it('seal and unseal round-trip, and a different key cannot read it', async () => {
    const s = await seal(CFG as never, 'abc'); expect(await unseal(CFG as never, s)).toBe('abc')
    await expect(unseal({ ...CFG, WHATSAPP_TOKEN_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(8))) } as never, s)).rejects.toBeTruthy()
  })
})
