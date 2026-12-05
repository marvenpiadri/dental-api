// UNIT tier (no database): the readiness endpoint reports what is configured, never values.
import { describe, it, expect } from 'vitest'
import { createApp } from '../src/app'
import { httpPasswordService } from '../src/auth/password-service'

const env = { APP_ORIGIN: 'https://dontalist.com', API_ORIGIN: 'https://api.dontalist.com' }
const db = (up: boolean) => ({ rows: async () => { if (!up) throw new Error('secret connection detail'); return [{ '?column?': 1 }] }, run: async () => {}, tx: async () => { throw new Error('unused') } })
const ready = async (o: { up: boolean; passwords: boolean }) => {
  const app = createApp({ db: () => db(o.up) as never, passwords: () => httpPasswordService(o.passwords ? { url: 'https://pw.test', secret: 'x'.repeat(40) } : {}) })
  const r = await app.request('/health/ready', {}, env)
  return { status: r.status, body: await r.json() as Record<string, unknown> }
}
describe('GET /health/ready', () => {
  it('is 200 when the database answers and the password service is configured', async () => {
    expect(await ready({ up: true, passwords: true })).toEqual({ status: 200, body: { ok: true, database: true, passwordService: true, files: false } })
  })
  it('is 503 and names the missing piece when the password service is not configured (the sign-in 503)', async () => {
    expect(await ready({ up: true, passwords: false })).toEqual({ status: 503, body: { ok: false, database: true, passwordService: false, files: false } })
  })
  it('is 503 when the database is down, without leaking the error', async () => {
    const r = await ready({ up: false, passwords: true })
    expect(r.status).toBe(503); expect(JSON.stringify(r.body)).not.toContain('secret')
  })
  it('reports database:false, not a generic 503, when the database factory throws (DATABASE_URL missing)', async () => {
    const app = createApp({ db: () => { throw new Error('database connection string is not configured') }, passwords: () => httpPasswordService({ url: 'https://pw.test', secret: 'x'.repeat(40) }) })
    const r = await app.request('/health/ready', {}, env)
    expect(r.status).toBe(503); expect(await r.json()).toEqual({ ok: false, database: false, databaseError: 'not_configured', passwordService: true, files: false })
  })
  it('names only a coarse reason for a database failure', async () => {
    const app = createApp({ db: () => ({ rows: async () => { throw Object.assign(new Error('password authentication failed for user x'), { code: '28P01' }) }, run: async () => {}, tx: async () => { throw new Error('unused') } }) as never, passwords: () => httpPasswordService({}) })
    const r = await app.request('/health/ready', {}, env), t = await r.text()
    expect(JSON.parse(t).databaseError).toBe('28P01'); expect(t).not.toContain('password authentication')
  })
})
