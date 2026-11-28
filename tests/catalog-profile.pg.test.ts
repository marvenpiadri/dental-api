// Real PostgreSQL: the structured catalog, clinic selections, and the public clinic page / sitemap / filters.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { harness } from './pg/harness'

const TOKEN = 'operator-token-operator-token-0123456789'
const env = { PASSWORD_PEPPER: 'pepper', APP_ORIGIN: 'https://app.test', API_ORIGIN: 'https://api.test', ADMIN_TOKEN: TOKEN }
const H = { origin: 'https://app.test', 'x-dontalist-csrf': '1', 'content-type': 'application/json' }
let h: Awaited<ReturnType<typeof harness>>
beforeAll(async () => { h = await harness() })
afterAll(async () => { await h.drop() })
const admin = (m: string, p: string, b?: unknown) => h.app.request('/v1/admin' + p, { method: m, headers: { ...H, 'x-dontalist-admin': TOKEN }, body: b === undefined ? undefined : JSON.stringify(b) }, env)
const pub = (p: string) => h.app.request('/v1/public' + p, {}, env)
const prof = (o: object = {}) => ({ state: 'published', displayName: 'Cabinet Picker', intro: 'Soins', description: 'Cabinet dentaire moderne au centre de Fès, soins pour toute la famille.', address: '3 Rue Picker', phone: '+212600000001', whatsapp: '+212600000001', city: 'Fès', country: 'Maroc', countryCode: 'MA', slug: 'cabinet-picker', lat: 34.03, lng: -5, website: 'https://picker.test', instagram: 'https://instagram.com/picker', dentist: { name: 'Dr Picker', qualifications: ['DDS'] }, openingHours: { mon: [{ open: '09:00', close: '12:30' }, { open: '14:00', close: '18:00' }], sat: [{ open: '09:00', close: '13:00' }] }, ...o })
const sel = { specialties: ['orthodontics'], languages: ['fr', 'ar'], services: [{ id: 'braces', description: 'Appareils fixes', priceFrom: 3000, priceTo: 8000, visible: true }, { id: 'dental_cleaning', visible: false }] }
let id = ''
const put = async (profile: object, selections?: object) => { const d = await h.json(await admin('GET', '/clinics/' + id)); return admin('PUT', '/clinics/' + id, { expectedVersion: d.version, profile, selections }) }

describe('catalog', () => {
  it('is seeded with labels in three languages and public reads only enabled entries, localized', async () => {
    const fr = await h.json(await pub('/catalog?lang=fr')); expect(fr.specialties.length).toBe(10); expect(fr.languages.map((l: any) => l.id)).toEqual(expect.arrayContaining(['fr', 'ar', 'en', 'es']))
    expect(fr.services.find((s: any) => s.id === 'braces')).toMatchObject({ specialty: 'orthodontics' })
    const ar = await h.json(await pub('/catalog?lang=ar')); expect(ar.specialties[0].label).not.toBe(fr.specialties[0].label)
    expect((await h.json(await pub('/catalog?lang=xx'))).lang).toBe('en')
  })
  it('only the operator manages it; ids are unique and fixed; no delete', async () => {
    expect((await h.app.request('/v1/admin/catalog', {}, env)).status).toBe(401)
    const L = { en: 'Sleep dentistry', fr: 'Dentisterie du sommeil', ar: 'طب أسنان النوم' }
    expect((await admin('POST', '/catalog', { id: 'sleep_dentistry', kind: 'specialty', labels: L })).status).toBe(201)
    expect((await admin('POST', '/catalog', { id: 'sleep_dentistry', kind: 'specialty', labels: L })).status).toBe(409)
    expect((await admin('POST', '/catalog', { id: 'Bad Id', kind: 'specialty', labels: L })).status).toBe(400)
    expect((await admin('POST', '/catalog', { id: 'x_one', kind: 'specialty', labels: { en: 'a', fr: 'b' } })).status).toBe(400) // all three labels needed
    expect((await admin('POST', '/catalog', { id: 'x_two', kind: 'service', parentId: 'braces', labels: L })).status).toBe(400) // parent must be a specialty
    expect((await admin('POST', '/catalog', { id: 'x_three', kind: 'language', parentId: 'orthodontics', labels: L })).status).toBe(400)
    expect((await admin('PUT', '/catalog/sleep_dentistry', { id: 'renamed' })).status).toBe(400)
    expect((await admin('PUT', '/catalog/nope', { active: false })).status).toBe(404)
    expect((await admin('DELETE', '/catalog/sleep_dentistry')).status).toBeGreaterThanOrEqual(400) // there is no delete
    expect((await admin('PUT', '/catalog/sleep_dentistry', { labels: { ...L, en: 'Sleep medicine' } })).status).toBe(200)
    const all = await h.json(await admin('GET', '/catalog')); expect(all.items.find((i: any) => i.id === 'sleep_dentistry').labels.en).toBe('Sleep medicine')
  })
})

describe('a clinic page built from the catalog', () => {
  it('publishes with catalog choices and a service price range', async () => {
    id = (await h.json(await admin('POST', '/clinics', { clinicName: 'Cabinet Picker', owner: { name: 'P', email: 'p@example.test' }, subscription: { startsOn: '2026-01-01', endsOn: '2027-12-31' } }))).clinicId
    expect((await put(prof(), { ...sel, services: [{ id: 'braces', priceFrom: 9000, priceTo: 100, visible: true }] })).status).toBe(400) // upper price below the start
    expect((await put(prof(), { ...sel, languages: ['fr', 'fr'] })).status).toBe(400)
    expect((await put(prof(), sel)).status).toBe(200)
    const d = await h.json(await admin('GET', '/clinics/' + id)); expect(d.selections.services[0]).toMatchObject({ id: 'braces', priceFrom: 3000, priceTo: 8000 }); expect(d.completeness.done).toBeGreaterThan(8)
  })
  it('serves the public page by country/city/slug with localized labels, visible services only and no internal data', async () => {
    const r = await pub('/clinics/maroc/fes/cabinet-picker?lang=fr'); expect(r.status).toBe(200)
    const j = await h.json(r); expect(j.specialties).toEqual([{ id: 'orthodontics', label: expect.any(String) }]); expect(j.languages.length).toBe(2)
    expect(j.services.map((s: any) => s.id)).toEqual(['braces']); expect(j.services[0]).toMatchObject({ priceFrom: 3000, priceTo: 8000, description: 'Appareils fixes' })
    expect(j.openingHours.mon).toHaveLength(2); expect(j.openingHours.tue).toBeUndefined(); expect(j.lat).toBe(34.03); expect(j.dentist.name).toBe('Dr Picker')
    const text = JSON.stringify(j); for (const secret of ['p@example.test', 'subscription', 'startsOn', 'previousSlugs', 'timezone', 'owner']) expect(text).not.toContain(secret)
    expect(j.id).toBeUndefined()
    expect((await pub('/clinics/maroc/rabat/cabinet-picker')).status).toBe(404) // wrong city
    expect((await pub('/clinics/maroc/fes/unknown')).status).toBe(404)
    expect((await pub('/clinics/maroc/fes/Bad%20Slug')).status).toBe(404)
  })
  it('redirects an old address, and hides the page when unpublished or the subscription is not active', async () => {
    const d = await h.json(await admin('GET', '/clinics/' + id)); expect((await put({ ...d.profile, slug: 'picker-dental' })).status).toBe(200)
    expect(await h.json(await pub('/clinics/maroc/fes/cabinet-picker'))).toEqual({ redirectTo: '/clinics/maroc/fes/picker-dental' })
    expect((await pub('/clinics/maroc/fes/picker-dental')).status).toBe(200)
    const sm = await h.json(await pub('/sitemap')); expect(sm.items.map((i: any) => i.path)).toContain('/clinics/maroc/fes/picker-dental'); expect(JSON.stringify(sm)).not.toContain('cabinet-picker')
    const n = await h.json(await admin('GET', '/clinics/' + id)); expect((await put({ ...n.profile, state: 'unpublished' })).status).toBe(200)
    expect((await pub('/clinics/maroc/fes/picker-dental')).status).toBe(404); expect((await pub('/clinics/maroc/fes/cabinet-picker')).status).toBe(404)
    expect(JSON.stringify(await h.json(await pub('/sitemap')))).not.toContain('picker-dental')
    expect((await put({ ...n.profile, state: 'published' })).status).toBe(200) // and back
    expect((await pub('/clinics/maroc/fes/picker-dental')).status).toBe(200)
  })
  it('the directory filters by specialty, service (visible only) and language', async () => {
    const n = async (q: string) => (await h.json(await pub('/clinics?' + q))).total
    expect(await n('specialty=orthodontics')).toBe(1); expect(await n('specialty=endodontics')).toBe(0)
    expect(await n('service=braces')).toBe(1); expect(await n('service=dental_cleaning')).toBe(0) // selected but hidden
    expect(await n('language=ar')).toBe(1); expect(await n('language=es')).toBe(0)
    expect((await pub('/clinics?specialty=Bad;DROP')).status).toBe(400)
    const item = (await h.json(await pub('/clinics?specialty=orthodontics'))).items[0]; expect(item.specialties).toEqual(['orthodontics']); expect(item.id).toBeUndefined()
  })
})

describe('disabling an option never erases it from clinics', () => {
  it('keeps existing selections and the public page; blocks new choices; saving the clinic again still works', async () => {
    expect((await admin('PUT', '/catalog/braces', { active: false })).status).toBe(200)
    expect((await h.json(await pub('/catalog'))).services.map((s: any) => s.id)).not.toContain('braces')
    expect((await h.json(await pub('/clinics/maroc/fes/picker-dental'))).services.map((s: any) => s.id)).toEqual(['braces'])
    const d = await h.json(await admin('GET', '/clinics/' + id)); expect(d.selections.services.map((s: any) => s.id)).toContain('braces')
    expect((await put(d.profile, d.selections)).status).toBe(200) // the clinic still holds it, so saving is fine
    const o = await h.json(await admin('POST', '/clinics', { clinicName: 'Other', owner: { name: 'O', email: 'o@example.test' }, subscription: { startsOn: '2026-01-01', endsOn: '2027-12-31' } }))
    const g = await h.json(await admin('GET', '/clinics/' + o.clinicId))
    expect((await admin('PUT', '/clinics/' + o.clinicId, { expectedVersion: g.version, profile: { state: 'draft' }, selections: { specialties: [], languages: [], services: [{ id: 'braces' }] } })).status).toBe(400) // a clinic that does not hold it cannot add it
    expect((await admin('PUT', '/catalog/braces', { active: true })).status).toBe(200)
  })
  it('a clinic cannot add catalog entries through its profile editor', async () => {
    const d = await h.json(await admin('GET', '/clinics/' + id))
    expect((await put(d.profile, { ...d.selections, services: [...d.selections.services, { id: 'my_made_up_service' }] })).status).toBe(400)
  })
})

describe('migration 0017 on legacy profiles', () => {
  it('maps language codes, drops free-text lists, moves address and phone into the profile', async () => {
    const sql = (await import('node:fs')).readFileSync('db/migrations/0017_catalog_profile.sql', 'utf8'); const tail = sql.slice(sql.indexOf('-- Older profiles'))
    const cid = crypto.randomUUID()
    await h.db.run('INSERT INTO clinic (id, name, created_at) VALUES ($1, $2, now())', [cid, 'Legacy'])
    await h.db.run('INSERT INTO clinic_settings (clinic_id, profile, settings, updated_at) VALUES ($1, $2::jsonb, $3::jsonb, now())', [cid, JSON.stringify({ state: 'draft', languages: ['fr', 'klingon'], services: ['x'], specialties: ['y'] }), JSON.stringify({ address: '1 Old St', phone: '+2126' })])
    await h.db.run(tail, [])
    const [r] = await h.db.rows<{ profile: Record<string, unknown> }>('SELECT profile FROM clinic_settings WHERE clinic_id = $1', [cid])
    expect(r.profile).toEqual({ state: 'draft', address: '1 Old St', phone: '+2126' })
    expect((await h.db.rows<{ item_id: string }>('SELECT item_id FROM clinic_catalog_item WHERE clinic_id = $1', [cid])).map((x) => x.item_id)).toEqual(['fr'])
  })
})
