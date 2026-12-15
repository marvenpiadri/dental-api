import type { Db } from '../db/client'
import { withPlace } from './location'
import { ApiError } from '../http/errors'
import { bad, isRec, noExtra, text } from '../settings/routes'

/** A clinic's catalog choices: specialties and languages are plain ids, services also carry the clinic's own short text, optional price range and visibility. */
export type Selections = { specialties: string[]; languages: string[]; services: { id: string; description?: string; priceFrom?: number; priceTo?: number; visible: boolean }[] }

const ID = /^[a-z][a-z0-9_]{1,59}$/
const ids = (v: unknown, max: number) => {
  if (!Array.isArray(v) || v.length > max) throw bad()
  const out = v.map((x) => { if (typeof x !== 'string' || !ID.test(x)) throw bad('Invalid option'); return x })
  if (new Set(out).size !== out.length) throw bad('Duplicate option')
  return out
}
const price = (v: unknown) => { if (v === undefined || v === null || v === '') return undefined; if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 9_999_999) throw bad('Invalid price'); return Math.round(v * 100) / 100 }

export function selectionsIn(v: unknown): Selections {
  if (!isRec(v)) throw bad('selections must be an object'); noExtra(v, ['specialties', 'languages', 'services'])
  const services = (() => {
    if (!Array.isArray(v.services) || v.services.length > 80) throw bad()
    const out = v.services.map((x) => {
      if (!isRec(x)) throw bad(); noExtra(x, ['id', 'description', 'priceFrom', 'priceTo', 'visible'])
      if (typeof x.id !== 'string' || !ID.test(x.id)) throw bad('Invalid option')
      const priceFrom = price(x.priceFrom), priceTo = price(x.priceTo)
      if (priceTo !== undefined && (priceFrom === undefined || priceTo < priceFrom)) throw bad('The upper price needs a starting price and must not be lower')
      return { id: x.id, description: text(x.description, 300), priceFrom, priceTo, visible: x.visible === undefined ? true : x.visible === true }
    })
    if (new Set(out.map((s) => s.id)).size !== out.length) throw bad('Duplicate option')
    return out
  })()
  return { specialties: ids(v.specialties, 12), languages: ids(v.languages, 12), services }
}


/** Every id must exist with the right kind and be enabled, unless this clinic already holds it (disabling an option never blocks saving a clinic that has it). */
async function check(db: Db, clinicId: string, s: Selections) {
  const want = [...s.specialties.map((id) => [id, 'specialty']), ...s.languages.map((id) => [id, 'language']), ...s.services.map((x) => [x.id, 'service'])]
  if (!want.length) return
  const found = await db.rows<{ id: string; kind: string; active: boolean; held: boolean }>(
    `SELECT i.id, i.kind, i.active, EXISTS (SELECT 1 FROM clinic_catalog_item k WHERE k.clinic_id = $2 AND k.item_id = i.id) AS held FROM catalog_item i WHERE i.id = ANY($1)`, [want.map((w) => w[0]), clinicId])
  const by = new Map(found.map((r) => [r.id, r]))
  for (const [id, kind] of want) { const r = by.get(id); if (!r || r.kind !== kind || (!r.active && !r.held)) throw bad(`Unknown or disabled option "${id}"`) }
}

export async function loadSelections(db: Db, clinicId: string): Promise<Selections> {
  const rows = await db.rows<{ id: string; kind: string; description: string | null; price_from: string | null; price_to: string | null; visible: boolean }>(
    'SELECT i.id, i.kind, k.description, k.price_from::text, k.price_to::text, k.visible FROM clinic_catalog_item k JOIN catalog_item i ON i.id = k.item_id WHERE k.clinic_id = $1 ORDER BY k.position, i.id LIMIT 200', [clinicId])
  const of = (kind: string) => rows.filter((r) => r.kind === kind)
  return {
    specialties: of('specialty').map((r) => r.id), languages: of('language').map((r) => r.id),
    services: of('service').map((r) => ({ id: r.id, description: r.description ?? undefined, priceFrom: r.price_from === null ? undefined : Number(r.price_from), priceTo: r.price_to === null ? undefined : Number(r.price_to), visible: r.visible })),
  }
}

/** Replaces the clinic's choices. Call inside the transaction that saves the profile. */
export async function saveSelections(db: Db, clinicId: string, s: Selections) {
  await check(db, clinicId, s)
  await db.run('DELETE FROM clinic_catalog_item WHERE clinic_id = $1', [clinicId])
  const rows = [...s.specialties.map((id) => ({ id })), ...s.languages.map((id) => ({ id })), ...s.services]
  let pos = 0
  for (const r of rows as { id: string; description?: string; priceFrom?: number; priceTo?: number; visible?: boolean }[])
    await db.run('INSERT INTO clinic_catalog_item (clinic_id, item_id, description, price_from, price_to, visible, position) VALUES ($1,$2,$3,$4,$5,$6,$7)', [clinicId, r.id, r.description ?? null, r.priceFrom ?? null, r.priceTo ?? null, r.visible ?? true, pos++])
}

type P = Record<string, unknown>
const has = (v: unknown) => typeof v === 'string' ? v.trim().length > 0 : v !== undefined && v !== null
const CHECKS: [string, (p: P, s: Selections) => boolean, boolean][] = [
  // [key, done?, required to publish?]
  ['description', (p) => has(p.description) && String(p.description).length >= 40, true],
  ['dentist', (p) => has((p.dentist as P | undefined)?.name), false],
  ['city', (p) => has(p.countryCode) && has(p.city), true],
  ['address', (p) => has(p.address), true],
  ['coordinates', (p) => typeof p.lat === 'number' && typeof p.lng === 'number', false],
  ['languages', (_, s) => s.languages.length > 0, false],
  ['specialties', (_, s) => s.specialties.length > 0, true],
  ['services', (_, s) => s.services.length > 0, false],
  ['contact', (p) => has(p.phone) || has(p.whatsapp), true],
  ['hours', (p) => !!p.openingHours && Object.keys(p.openingHours as object).length > 0, false],
  ['slug', (p) => has(p.slug), true],
]
export function completeness(p: P | null, s: Selections) {
  const prof = p ?? {}, missing = CHECKS.filter(([, ok]) => !ok(prof, s)).map(([k]) => k)
  return { total: CHECKS.length, done: CHECKS.length - missing.length, missing, publishBlockers: CHECKS.filter(([k, , req]) => req && missing.includes(k)).map(([k]) => k) }
}
export function assertPublishable(p: P, s: Selections) {
  if (p.state !== 'published') return
  const b = completeness(p, s).publishBlockers
  if (b.length) throw new ApiError(422, 'incomplete', `Cannot publish yet. Missing: ${b.join(', ')}`)
}

/** The one write path for a clinic's public profile (owner and operator). Locks the row, checks the revision, keeps slug history and publish time on the server, validates the publish rules, saves the catalog choices. `selections` undefined leaves them as they are. */
export async function writeProfile(db: Db, clinicId: string, expectedVersion: number, profile: P, selections: Selections | undefined, nowMs: number, inside?: (q: Db) => Promise<void>, place?: Record<string, unknown>) {
  const now = new Date(nowMs)
  return db.tx(async (q) => {
    await q.run('INSERT INTO clinic_settings (clinic_id, updated_at) VALUES ($1, $2) ON CONFLICT DO NOTHING', [clinicId, now])
    const [r] = await q.rows<{ profile: P | null; settings: P | null; profile_version: number }>('SELECT profile, settings, profile_version FROM clinic_settings WHERE clinic_id = $1 FOR UPDATE', [clinicId])
    if (r.profile_version !== expectedVersion) throw new ApiError(409, 'stale', 'The profile changed; reload and try again')
    const old: P = r.profile ?? {}, sel = selections ?? await loadSelections(q, clinicId)
    const prev = new Set(Array.isArray(old.previousSlugs) ? (old.previousSlugs as string[]) : [])
    if (typeof old.slug === 'string' && old.slug && old.slug !== profile.slug) prev.add(old.slug)
    if (typeof profile.slug === 'string') prev.delete(profile.slug)
    const p: P = { ...profile, previousSlugs: [...prev].slice(-20) }
    if (!p.previousSlugs || !(p.previousSlugs as string[]).length) delete p.previousSlugs
    if (p.state === 'published') p.publishedAt = typeof old.publishedAt === 'string' ? old.publishedAt : now.toISOString(); else if (old.publishedAt) p.publishedAt = old.publishedAt
    let settings = r.settings
    if (place && Object.keys(place).length) {
      settings = { ...(r.settings ?? {}), ...place }
      await q.run('UPDATE clinic_settings SET settings = $1::jsonb, settings_version = settings_version + 1, updated_at = $2 WHERE clinic_id = $3', [JSON.stringify(settings), now, clinicId])
    }
    assertPublishable(withPlace(p, settings), sel)
    if (selections) await saveSelections(q, clinicId, selections)
    await q.run('UPDATE clinic_settings SET profile = $1::jsonb, profile_version = profile_version + 1, updated_at = $2 WHERE clinic_id = $3', [JSON.stringify(p), now, clinicId])
    await inside?.(q)
    return r.profile_version + 1
  })
}
