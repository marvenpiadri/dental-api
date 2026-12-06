// Real PostgreSQL: trial sign-up, operator approval, and operator deletion of a clinic (including append-only history).
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { harness, NOW } from './pg/harness'

const TOKEN = 'operator-token-operator-token-0123456789'
const env = { PASSWORD_PEPPER: 'pepper', APP_ORIGIN: 'https://app.test', API_ORIGIN: 'https://api.test', ADMIN_TOKEN: TOKEN }
const H = { origin: 'https://app.test', 'x-dontalist-csrf': '1', 'content-type': 'application/json' }
let h: Awaited<ReturnType<typeof harness>>
beforeAll(async () => { h = await harness() })
afterAll(async () => { await h.drop() })

const post = (path: string, b: unknown, headers: Record<string, string> = H) => h.app.request(path, { method: 'POST', headers, body: JSON.stringify(b) }, env)
const admin = (method: string, path: string) => h.app.request('/v1/admin' + path, { method, headers: { ...H, 'x-dontalist-admin': TOKEN } }, env)
const form = (o: Record<string, unknown> = {}) => ({ clinicName: 'Cabinet Trial', ownerName: 'Dr Trial', email: 'trial@example.test', phone: '+212 600 000 002', password: 'a long enough password', ...o })
const login = (email = 'trial@example.test', password = 'a long enough password') => post('/v1/auth/login', { email, password })

describe('trial sign-up', () => {
  let id = ''
  it('validates input, refuses extra fields and requests from other origins', async () => {
    for (const bad of [form({ clinicName: '' }), form({ email: 'nope' }), form({ phone: 'abc' }), form({ password: 'short' }), { ...form(), role: 'owner' }]) expect((await post('/v1/public/signup', bad)).status).toBe(400)
    expect((await post('/v1/public/signup', form(), { ...H, origin: 'https://evil.test' })).status).toBe(403)
  })
  it('creates a pending account that cannot sign in and is not listed, and tells the owner why', async () => {
    const r = await post('/v1/public/signup', form()); expect(r.status).toBe(201); expect((await h.json(r)).status).toBe('pending')
    const l = await login(); expect(l.status).toBe(403); expect((await h.json(l)).error.code).toBe('pending_approval')
    expect((await login('trial@example.test', 'wrong wrong wrong')).status).toBe(401) // a wrong password still learns nothing
    expect((await post('/v1/public/signup', form())).status).toBe(409)
    const list = await h.json(await admin('GET', '/clinics?q=Trial')); const row = list.items[0]; id = row.id
    expect(row).toMatchObject({ pending: true, phone: '+212 600 000 002', subscription: 'none' })
    expect((await h.json(await h.app.request('/v1/public/clinics?q=Trial', {}, env))).total).toBe(0)
  })
  it('approval opens the account and starts a 14-day trial; it cannot be approved twice', async () => {
    const a = await admin('POST', `/clinics/${id}/approve`); expect(a.status).toBe(200)
    expect(await h.json(a)).toEqual({ startsOn: '2026-11-16', endsOn: '2026-11-29' })
    expect((await login()).status).toBe(200)
    expect((await admin('POST', `/clinics/${id}/approve`)).status).toBe(409)
    expect((await h.json(await admin('GET', '/clinics?q=Trial'))).items[0]).toMatchObject({ pending: false, subscription: 'active' })
  })
  it('limits sign-ups per hour', async () => {
    let last = 201
    for (let i = 0; i < 25 && last === 201; i++) last = (await post('/v1/public/signup', form({ email: `bulk${i}@example.test` }))).status
    expect(last).toBe(429)
  })
})


describe('sign-up card (password kept sealed only until approval)', () => {
  let h: Awaited<ReturnType<typeof harness>> // its own database: the earlier flood test fills the pending cap
  beforeAll(async () => { h = await harness() }); afterAll(async () => { await h.drop() })
  const kenv = { ...env, SIGNUP_CARD_KEY: 'card-key-card-key-card-key-0123456789' }
  const p = (path: string, b: unknown) => h.app.request(path, { method: 'POST', headers: H, body: JSON.stringify(b) }, kenv)
  const adm = (path: string, e = kenv) => h.app.request('/v1/admin' + path, { method: 'POST', headers: { ...H, 'x-dontalist-admin': TOKEN } }, e)
  it('returns the chosen password once at approval, never stores it in clear, and deletes it', async () => {
    const pw = 'my chosen long password'
    expect((await p('/v1/public/signup', { clinicName: 'Cabinet Card', ownerName: 'Dr Card', email: 'card@example.test', phone: '+212 600 000 003', password: pw })).status).toBe(201)
    const [row] = await h.db.rows<{ id: string; sealed: string }>("SELECT c.id, s.sealed FROM clinic c JOIN signup_card s ON s.clinic_id = c.id WHERE c.name = 'Cabinet Card'")
    expect(row.sealed).not.toContain(pw)
    const a = await h.json(await adm(`/clinics/${row.id}/approve`)); expect(a.password).toBe(pw)
    expect(await h.db.rows('SELECT 1 FROM signup_card WHERE clinic_id = $1', [row.id])).toHaveLength(0)
  })
  it('keeps nothing and returns no password when the key is not configured', async () => {
    expect((await h.app.request('/v1/public/signup', { method: 'POST', headers: H, body: JSON.stringify(form({ clinicName: 'Cabinet NoKey', email: 'nokey@example.test' })) }, env)).status).toBe(201)
    const [row] = await h.db.rows<{ id: string }>("SELECT id FROM clinic WHERE name = 'Cabinet NoKey'")
    expect(await h.db.rows('SELECT 1 FROM signup_card WHERE clinic_id = $1', [row.id])).toHaveLength(0)
    expect((await h.json(await adm(`/clinics/${row.id}/approve`, env))).password).toBeUndefined()
  })
})
