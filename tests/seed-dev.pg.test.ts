// Real PostgreSQL: the development seed adds its rows once and a second run changes nothing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { harness } from './pg/harness'
import { seedDevData } from '../src/admin/seed-dev'

let h: Awaited<ReturnType<typeof harness>>
beforeAll(async () => { h = await harness() })
afterAll(async () => { await h.drop() })

describe('dev seed', () => {
  it('is idempotent and the API sees the demo data', async () => {
    const clinic = h.A.clinicId
    const first = await seedDevData(h.db, clinic)
    expect(first.added).toBe(12)
    expect((await seedDevData(h.db, clinic)).added).toBe(0)
    const n = (await h.db.rows<{ n: string }>("SELECT count(*) n FROM patient WHERE clinic_id = $1 AND full_name LIKE 'Demo Patient%'", [clinic]))[0].n
    expect(Number(n)).toBe(4)
    const list = await h.json(await h.call('ownerA', 'GET', '/v1/patients?q=demo patient'))
    expect(list.items.map((x: any) => x.number)).toEqual(['P-0001', 'P-0002', 'P-0003', 'P-0004'])
    expect((await h.json(await h.call('ownerB', 'GET', '/v1/patients?q=demo patient'))).items).toEqual([])
    await expect(seedDevData(h.db, '5eed0000-0000-4000-8000-0000000000ff')).rejects.toThrow('clinic not found')
  })
})
