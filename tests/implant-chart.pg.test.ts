// Real PostgreSQL: the exact tooth the frontend engine writes for an implant (toothSelection, peri-implant status, perio, MPI/MBI)
// is accepted per tooth, comes back unchanged, and a bad key is still refused. Fixture generated with the app's own writeChart().
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { harness } from './pg/harness'
import implant from './fixtures/implant-tooth.json'

let h: Awaited<ReturnType<typeof harness>>, pid: string
const P = (s = '') => `/v1/patients/${pid}${s}`
beforeAll(async () => { h = await harness(); pid = (await h.json(await h.call('recA', 'POST', '/v1/patients', { fullName: 'Implant Patient' }))).id })
afterAll(async () => { await h.drop() })

describe('implant tooth in the chart', () => {
  it('is created, patched and read back exactly as the frontend wrote it', async () => {
    expect((await h.call('dentA', 'POST', P('/chart'), { chart: { version: '2.22', globals: {}, teeth: { '46': { toothSelection: 'natural' } } } })).status).toBe(201)
    const r = await h.call('dentA', 'PATCH', P('/chart'), { changes: [{ scope: 'teeth', tooth: '46', expectedRev: 1, set: implant }] })
    expect(r.status).toBe(200)
    const c = await h.json(await h.call('dentA', 'GET', P('/chart')))
    expect(c.chart.teeth['46']).toMatchObject(implant)
    expect(c.chart.teeth['46']).toMatchObject({ toothSelection: 'implant', periImplant: 'peri-implantitis-moderate', mpi: { buccal: 2 }, mbi: { mesial: 3 } })
    expect(c.revs.teeth['46']).toBe(2)
  })
  it('refuses a stale revision and an unsafe key', async () => {
    expect((await h.call('dentA', 'PATCH', P('/chart'), { changes: [{ scope: 'teeth', tooth: '46', expectedRev: 1, set: { periImplant: 'none' } }] })).status).toBe(409)
    expect((await h.call('dentA', 'PATCH', P('/chart'), { changes: [{ scope: 'teeth', tooth: '46', expectedRev: 2, set: { 'bad key': 1 } }] })).status).toBe(422)
  })
})
