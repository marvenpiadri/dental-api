// UNIT tier (no database): the deployed password-service handler, real Argon2id. The service is deliberately open (no secret).
import { describe, it, expect } from 'vitest'
import { handle, ARGON2 } from '../password-service/src/handler'

const call = (path: string, body: unknown, o: { method?: string; raw?: string } = {}) => {
  const method = o.method ?? 'POST'
  return handle(new Request(`https://svc.test${path}`, { method, body: method === 'POST' ? (o.raw ?? JSON.stringify(body)) : undefined, headers: { 'content-type': 'application/json' } }))
}
const hashOf = async (password: string) => ((await (await call('/hash', { password })).json()) as any).hash as string

describe('password service', () => {
  it('hashes to a standard Argon2id PHC string with the configured parameters and a random salt', async () => {
    const a = await hashOf('correct horse battery'), b = await hashOf('correct horse battery')
    expect(a).toMatch(new RegExp(`^\\$argon2id\\$v=19\\$m=${ARGON2.memorySize},t=${ARGON2.iterations},p=${ARGON2.parallelism}\\$`)); expect(a).not.toBe(b); expect(a).not.toContain('correct')
  })
  it('verifies right and wrong passwords; NFKC makes equivalent spellings match', async () => {
    const h = await hashOf('café password!')
    const v = async (password: string, hash = h) => ((await (await call('/verify', { password, hash })).json()) as any).valid
    expect(await v('café password!')).toBe(true); expect(await v('café password!')).toBe(true); expect(await v('cafe password!')).toBe(false)
  })
  it('treats malformed or foreign hashes as "not valid", never an error', async () => {
    for (const hash of ['', 'garbage', '$argon2id$broken', 'pbkdf2$1000x2$AA$AA', '$2b$10$abcdefghijklmnopqrstuuAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA']) {
      const r = await call('/verify', { password: 'x', hash }); expect(r.status).toBe(200); expect(((await r.json()) as any).valid).toBe(false)
    }
  })
  it('needs no secret or signature: any caller with the URL gets an answer', async () => {
    const r = await handle(new Request('https://svc.test/hash', { method: 'POST', body: JSON.stringify({ password: 'open-pw-1234' }) }))
    expect(r.status).toBe(200); expect(((await r.json()) as any).hash).toMatch(/^\$argon2id\$/)
  })
  it('only POST /hash and POST /verify exist', async () => {
    expect((await call('/hash', null, { method: 'GET' })).status).toBe(404); expect((await call('/admin', {})).status).toBe(404); expect((await call('/', {})).status).toBe(404)
  })
  it('validates input: bad JSON, wrong types, empty and over-long passwords, oversized bodies', async () => {
    expect((await call('/hash', null, { raw: '{nope' })).status).toBe(400)
    for (const b of [{}, { password: 5 }, { password: '' }, { password: 'x'.repeat(513) }, []]) expect((await call('/hash', b)).status, JSON.stringify(b).slice(0, 30)).toBe(400)
    expect((await call('/verify', { password: 'x' })).status).toBe(400); expect((await call('/verify', { password: 'x', hash: 'h'.repeat(301) })).status).toBe(400)
    expect((await call('/hash', { password: 'x'.repeat(3000) })).status).toBe(413)
    expect((await call('/hash', { password: 'x'.repeat(512) })).status).toBe(200) // the limit itself is allowed, not silently truncated
  })
  it('never echoes the password or hash in any answer', async () => {
    const pw = 'very-secret-pw-1234'; const h = await hashOf(pw)
    for (const r of [await call('/verify', { password: pw, hash: h }), await call('/verify', { password: pw, hash: 'junk' }), await call('/hash', { password: pw })]) expect(await r.text()).not.toContain(pw)
  })
})
