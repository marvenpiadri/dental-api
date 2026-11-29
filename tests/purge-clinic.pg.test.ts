// Real PostgreSQL: the operator can remove a whole clinic, including its append-only history, and only that clinic.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { harness } from './pg/harness'

const TOKEN = 'operator-token-operator-token-0123456789'
const env = { PASSWORD_PEPPER: 'pepper', APP_ORIGIN: 'https://app.test', API_ORIGIN: 'https://api.test', ADMIN_TOKEN: TOKEN }
const H = { origin: 'https://app.test', 'x-dontalist-csrf': '1', 'content-type': 'application/json' }
let h: Awaited<ReturnType<typeof harness>>
beforeAll(async () => { h = await harness() })
afterAll(async () => { await h.drop() })
const admin = (method: string, path: string) => h.app.request('/v1/admin' + path, { method, headers: { ...H, 'x-dontalist-admin': TOKEN } }, env)
const count = async (sql: string, a: unknown[] = []) => Number((await h.db.rows<{ n: string }>(sql, a))[0].n)

describe('deleting a clinic', () => {
  it('needs the clinic name, removes the clinic with its append-only history and files, and leaves other clinics alone', async () => {
    const signup = await h.app.request('/v1/public/signup', { method: 'POST', headers: H, body: JSON.stringify({ clinicName: 'To Delete', ownerName: 'Dr Gone', email: 'gone@example.test', phone: '+212600000009', password: 'a long enough password' }) }, env)
    expect(signup.status).toBe(201)
    const id = (await h.db.rows<{ id: string }>("SELECT id FROM clinic WHERE name = 'To Delete'"))[0].id
    expect((await admin('POST', `/clinics/${id}/approve`)).status).toBe(200)
    const login = await h.app.request('/v1/auth/login', { method: 'POST', headers: H, body: JSON.stringify({ email: 'gone@example.test', password: 'a long enough password' }) }, env)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    const p = await h.app.request('/v1/patients', { method: 'POST', headers: { ...H, cookie }, body: JSON.stringify({ fullName: 'Soon Gone' }) }, env); expect(p.status).toBe(201)
    expect(await count('SELECT count(*) n FROM audit_event WHERE clinic_id = $1', [id])).toBeGreaterThan(1) // append-only rows exist
    await expect(h.db.run('DELETE FROM audit_event WHERE clinic_id = $1', [id])).rejects.toThrow(/append-only/) // the runtime path still cannot delete history

    const before = { patientsA: await count('SELECT count(*) n FROM patient WHERE clinic_id = $1', [h.A.clinicId]), audit: await count('SELECT count(*) n FROM audit_event WHERE clinic_id = $1', [h.A.clinicId]) }
    expect((await admin('DELETE', `/clinics/${id}`)).status).toBe(400)
    expect((await admin('DELETE', `/clinics/${id}?confirm=nope`)).status).toBe(400)
    expect((await admin('DELETE', `/clinics/${id}?confirm=${encodeURIComponent('To Delete')}`)).status).toBe(204)

    for (const t of ['clinic', 'staff', 'patient', 'audit_event', 'clinic_settings', 'clinic_subscription', 'auth_session'])
      expect(await count(`SELECT count(*) n FROM ${t} WHERE ${t === 'clinic' ? 'id' : 'clinic_id'} = $1`, [id])).toBe(0)
    expect(await count('SELECT count(*) n FROM patient WHERE clinic_id = $1', [h.A.clinicId])).toBe(before.patientsA)
    expect(await count('SELECT count(*) n FROM audit_event WHERE clinic_id = $1', [h.A.clinicId])).toBe(before.audit)
    expect((await admin('DELETE', `/clinics/${id}?confirm=x`)).status).toBe(404)
    expect((await h.app.request('/v1/auth/login', { method: 'POST', headers: H, body: JSON.stringify({ email: 'gone@example.test', password: 'a long enough password' }) }, env)).status).toBe(401)
    // the append-only guarantee is intact afterwards
    await expect(h.db.run('DELETE FROM audit_event WHERE clinic_id = $1', [h.A.clinicId])).rejects.toThrow(/append-only/)
  })
})
