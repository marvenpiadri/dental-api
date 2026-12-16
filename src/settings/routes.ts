import { completeness, loadSelections, selectionsIn, writeProfile } from '../profile/bundle'
import { withPlace } from '../profile/location'
import { Hono } from 'hono'
import { ApiError, fail } from '../http/errors'
import { authenticate, requires } from '../http/middleware'
import type { AppEnv } from '../http/context'
import { isUuid, newId } from '../lib/ids'
import { toDb } from '../lib/time'
import { formatMoney, parseMoney } from '../lib/money'
import { DuplicateKeyError } from '../db/client'
import { importLink, rateLimited } from './maps-link'

/** Clinic identity and finance settings, the public profile, closures and the price list. Everyone signed in can read (the app needs currency, hours, prices); changing needs settings.edit (profile: the owner). */
export const settingsRoutes = new Hono<AppEnv>()
settingsRoutes.use('*', authenticate)
settingsRoutes.onError((e, c) => { if (e instanceof ApiError) return fail(c, e); throw e })
/** Reads a pasted Google Maps link (follows short links, adds the address when a geocoding key is set). Signed-in people only, so the key cannot be used by strangers. */
settingsRoutes.get('/maps-link', async (c) => {
  if (rateLimited(c.get('principal').staffId)) throw new ApiError(429, 'rate_limited', 'Too many imports')
  const raw = (c.req.query('u') ?? '').slice(0, 2000), lang = c.req.query('lang') === 'fr' ? 'fr' : 'en'
  let r
  try { r = await importLink(raw, lang, c.env.GOOGLE_MAPS_SERVER_KEY) } catch { throw new ApiError(502, 'google', 'Google did not answer') }
  if (!r) throw new ApiError(422, 'link', 'Not a Google Maps link')
  return c.json(r)
})
export const bad = (m = 'Invalid request') => new ApiError(400, 'bad_request', m)
const notFound = () => new ApiError(404, 'not_found', 'Not found')
const body = async (c: { req: { json: () => Promise<unknown> } }) => { const b = await c.req.json().catch(() => null); if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad(); return b as Record<string, unknown> }
export const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
export const text = (v: unknown, max: number): string | undefined => { if (v === undefined || v === null || v === '') return undefined; if (typeof v !== 'string' || v.length > max) throw bad(); return v.trim() || undefined }
export const list = <T>(v: unknown, max: number, one: (x: unknown) => T): T[] | undefined => { if (v === undefined) return undefined; if (!Array.isArray(v) || v.length > max) throw bad(); return v.map(one) }
const imageUrl = (v: unknown, max: number) => { const s = text(v, max); if (s && !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(s)) throw bad('Images must be PNG, JPEG or WebP'); return s }
const day = (v: unknown) => { if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(v) || Number.isNaN(Date.parse(v + 'T00:00:00Z'))) throw bad('Dates must be YYYY-MM-DD'); return v }
export const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))
export const noExtra = (b: Record<string, unknown>, keys: readonly string[]) => { for (const k of Object.keys(b)) if (!keys.includes(k)) throw bad(`Unknown field "${k}"`) }

const SETTINGS_KEYS = ['legalName', 'taxId', 'bank', 'invoiceNote', 'paymentDays', 'address', 'phone', 'email', 'website', 'countryCode', 'city', 'postalCode', 'hours', 'payerTypes', 'payers', 'customProviders', 'docTemplates', 'docDefaults', 'prefs', 'waTemplates', 'hiddenPages', 'logo'] as const
export function settingsIn(b: Record<string, unknown>) {
  noExtra(b, SETTINGS_KEYS)
  const pd = b.paymentDays; if (pd !== undefined && (!Number.isInteger(pd) || (pd as number) < 0 || (pd as number) > 365)) throw bad('paymentDays must be 0-365')
  const cc = text(b.countryCode, 2); if (cc && !/^[A-Z]{2}$/.test(cc)) throw bad('countryCode must be ISO 3166-1 alpha-2')
  if (b.hours !== undefined && (!isRec(b.hours) || JSON.stringify(b.hours).length > 4000)) throw bad('Invalid hours')
  return clean({ legalName: text(b.legalName, 200), taxId: text(b.taxId, 60), bank: text(b.bank, 300), invoiceNote: text(b.invoiceNote, 500), paymentDays: pd, address: text(b.address, 300), phone: text(b.phone, 40), email: text(b.email, 254),
    website: text(b.website, 200), countryCode: cc, city: text(b.city, 100), postalCode: text(b.postalCode, 20), hours: b.hours,
    payerTypes: list(b.payerTypes, 10, (x) => { if (typeof x !== 'string' || x.length > 20) throw bad(); return x }),
    payers: list(b.payers, 200, (x) => { if (!isRec(x)) throw bad(); noExtra(x, ['id', 'type', 'name', 'hidden']); return clean({ id: text(x.id, 60) ?? (() => { throw bad() })(), type: text(x.type, 20) ?? (() => { throw bad() })(), name: text(x.name, 120) ?? (() => { throw bad() })(), hidden: x.hidden === true ? true : undefined }) }),
    customProviders: list(b.customProviders, 200, (x) => { if (!isRec(x)) throw bad(); noExtra(x, ['id', 'name', 'short', 'kind', 'aliases', 'custom']); return clean({ id: text(x.id, 60) ?? (() => { throw bad() })(), name: text(x.name, 120) ?? (() => { throw bad() })(), short: text(x.short, 30), kind: text(x.kind, 20) ?? 'other', custom: true, aliases: list(x.aliases, 10, (a) => text(a, 80) ?? '') }) }),
    // shortcut: templates are stored as the app wrote them (the app normalizes on read); only their size and shape are checked here. Upgrade to a table if clinics need more than 30 or per-template history.
    docTemplates: list(b.docTemplates, 30, (x) => { if (!isRec(x) || typeof x.id !== 'string' || x.id.length > 60 || JSON.stringify(x).length > 40_000) throw bad('Invalid document template'); return x }),
    docDefaults: b.docDefaults === undefined ? undefined : (() => { const d = b.docDefaults; if (!isRec(d) || Object.keys(d).length > 20 || Object.entries(d).some(([k, v]) => k.length > 30 || typeof v !== 'string' || v.length > 60)) throw bad('Invalid document defaults'); return d })(),
    // shortcut: the app normalizes these on read (defaults for anything missing or unknown); here only shape and size are checked.
    prefs: b.prefs === undefined ? undefined : (() => { if (!isRec(b.prefs) || JSON.stringify(b.prefs).length > 4000) throw bad('Invalid preferences'); return b.prefs })(),
    waTemplates: b.waTemplates === undefined ? undefined : (() => { const w = b.waTemplates; if (!isRec(w) || Object.keys(w).length > 20 || Object.entries(w).some(([k, v]) => k.length > 30 || typeof v !== 'string' || v.length > 1000)) throw bad('Invalid message templates'); return w })(),
    hiddenPages: list(b.hiddenPages, 50, (x) => { if (typeof x !== 'string' || x.length > 40) throw bad(); return x }),
    logo: imageUrl(b.logo, 300_000) })
}
const PROFILE_KEYS = ['state', 'displayName', 'intro', 'description', 'cover', 'gallery', 'address', 'phone', 'whatsapp', 'website', 'instagram', 'facebook', 'otherLinks', 'countryCode', 'country', 'region', 'city', 'lat', 'lng', 'placeId', 'slug', 'previousSlugs', 'dentist', 'openingHours', 'closures', 'publishedAt'] as const
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
const hhmm = (v: unknown) => { if (typeof v !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw bad('Times must be HH:MM'); return v }
/** Per day: up to two intervals (a lunch break splits the day). A missing or empty day is a closed day. */
function hoursIn(v: unknown) {
  if (v === undefined) return undefined
  if (!isRec(v)) throw bad('Invalid opening hours'); noExtra(v, DAYS)
  return Object.fromEntries(DAYS.flatMap((d) => {
    const x = v[d]; if (x === undefined) return []
    if (!Array.isArray(x) || x.length > 2) throw bad('At most two intervals a day')
    const iv = x.map((i) => { if (!isRec(i)) throw bad(); noExtra(i, ['open', 'close']); const open = hhmm(i.open), close = hhmm(i.close); if (close <= open) throw bad('Closing time must be after opening time'); return { open, close } })
    if (iv.length === 2 && iv[1].open < iv[0].close) throw bad('Intervals must not overlap')
    return iv.length ? [[d, iv]] : []
  }))
}
const httpUrl = (v: unknown, max: number) => { const s = text(v, max); if (s && !/^https?:\/\/[^\s]+$/i.test(s)) throw bad('Links must start with http:// or https://'); return s }
export function profileIn(input: Record<string, unknown>) {
  // The place (country, city, address) is saved with the clinic's settings, not here; an older client may still send it, so it is ignored.
  const { countryCode: _cc, city: _city, address: _address, ...b } = input
  noExtra(b, PROFILE_KEYS)
  if (!['draft', 'published', 'unpublished', 'closed'].includes(String(b.state))) throw bad('Invalid state')
  const num = (v: unknown, lo: number, hi: number) => { if (v === undefined) return undefined; if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw bad(); return v }
  const slug = text(b.slug, 80); if (slug && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) throw bad('Invalid slug')
  const strs = (v: unknown, n: number, m: number) => list(v, n, (x) => text(x, m) ?? (() => { throw bad() })())
  const dentist = b.dentist === undefined ? undefined : (() => { if (!isRec(b.dentist)) throw bad(); noExtra(b.dentist, ['name', 'title', 'bio', 'qualifications']); return clean({ name: text(b.dentist.name, 120), title: text(b.dentist.title, 120), bio: text(b.dentist.bio, 2000), qualifications: strs(b.dentist.qualifications, 10, 160) }) })()
  const links = list(b.otherLinks, 6, (x) => { if (!isRec(x)) throw bad(); noExtra(x, ['label', 'url']); return { label: text(x.label, 30) ?? (() => { throw bad('Each link needs a label') })(), url: httpUrl(x.url, 300) ?? (() => { throw bad('Each link needs an address') })() } })
  const closures = list(b.closures, 40, (x) => { if (!isRec(x)) throw bad(); noExtra(x, ['from', 'to', 'reason']); const from = day(x.from), to = day(x.to); if (to < from) throw bad('A closure cannot end before it starts'); return clean({ from, to, reason: text(x.reason, 120) }) })
  return clean({ state: b.state, displayName: text(b.displayName, 120), intro: text(b.intro, 300), description: text(b.description, 4000), cover: imageUrl(b.cover, 400_000), gallery: list(b.gallery, 6, (x) => imageUrl(x, 400_000) ?? (() => { throw bad() })()),
    phone: text(b.phone, 40), whatsapp: text(b.whatsapp, 40), website: httpUrl(b.website, 200), instagram: httpUrl(b.instagram, 200), facebook: httpUrl(b.facebook, 200), otherLinks: links,
    country: text(b.country, 64), region: text(b.region, 100), lat: num(b.lat, -90, 90), lng: num(b.lng, -180, 180), placeId: text(b.placeId, 200), slug, previousSlugs: strs(b.previousSlugs, 20, 80),
    dentist, openingHours: hoursIn(b.openingHours), closures, publishedAt: text(b.publishedAt, 40) })
}
const validZone = (z: string) => { try { new Intl.DateTimeFormat('en', { timeZone: z }); return true } catch { return false } }

settingsRoutes.get('/clinic', async (c) => {
  const p = c.get('principal'), [r] = await c.get('db').rows('SELECT c.name, c.timezone, c.currency, s.settings, s.settings_version FROM clinic c LEFT JOIN clinic_settings s ON s.clinic_id = c.id WHERE c.id = $1', [p.clinicId])
  return c.json({ name: r.name, timezone: r.timezone, currency: r.currency, settings: r.settings ?? {}, version: r.settings_version ?? 0 })
})
settingsRoutes.put('/clinic', requires('settings.edit'), async (c) => {
  const p = c.get('principal'), b = await body(c); noExtra(b, ['expectedVersion', 'name', 'timezone', 'currency', 'settings'])
  if (!Number.isInteger(b.expectedVersion) || (b.expectedVersion as number) < 0) throw bad('expectedVersion must be an integer')
  const name = b.name === undefined ? undefined : text(b.name, 200), tz = text(b.timezone, 64), cur = text(b.currency, 3)
  if (b.name !== undefined && !name) throw bad('name is required'); if (tz && !validZone(tz)) throw bad('Unknown timezone'); if (cur && !/^[A-Z]{3}$/.test(cur)) throw bad('currency must be ISO 4217')
  if (!isRec(b.settings)) throw bad('settings is required'); const s = settingsIn(b.settings), now = toDb(c.get('now'))
  const v = await c.get('db').tx(async (db) => {
    await db.run('INSERT INTO clinic_settings (clinic_id, updated_at) VALUES ($1, $2) ON CONFLICT DO NOTHING', [p.clinicId, now])
    const [r] = await db.rows<{ settings_version: number }>('SELECT settings_version FROM clinic_settings WHERE clinic_id = $1 FOR UPDATE', [p.clinicId])
    if (r.settings_version !== b.expectedVersion) throw new ApiError(409, 'stale', 'The clinic settings changed; reload and try again')
    await db.run('UPDATE clinic_settings SET settings = $1::jsonb, settings_version = settings_version + 1, updated_at = $2 WHERE clinic_id = $3', [JSON.stringify(s), now, p.clinicId])
    await db.run('UPDATE clinic SET name = COALESCE($1, name), timezone = COALESCE($2, timezone), currency = COALESCE($3, currency) WHERE id = $4', [name ?? null, tz ?? null, cur ?? null, p.clinicId])
    return r.settings_version + 1
  }).catch((e) => { throw e instanceof DuplicateKeyError ? new ApiError(409, 'slug_taken', 'Another clinic already uses this country, city and page address') : e })
  return c.json({ version: v })
})
// The public page content. Owner only (profile.*), with its own revision counter.
settingsRoutes.get('/clinic/profile', async (c) => {
  const db = c.get('db'), id = c.get('principal').clinicId
  const [r] = await db.rows('SELECT profile, settings, profile_version FROM clinic_settings WHERE clinic_id = $1', [id]), sel = await loadSelections(db, id)
  const profile = r?.profile && Object.keys(r.profile).length ? r.profile : null
  return c.json({ profile, version: r?.profile_version ?? 0, selections: sel, completeness: completeness(profile ? withPlace(profile as Record<string, unknown>, r?.settings as Record<string, unknown> | undefined) : null, sel) })
})
settingsRoutes.put('/clinic/profile', requires('profile.edit'), async (c) => {
  const p = c.get('principal'), b = await body(c); noExtra(b, ['expectedVersion', 'profile', 'selections'])
  if (!Number.isInteger(b.expectedVersion) || (b.expectedVersion as number) < 0) throw bad('expectedVersion must be an integer')
  if (!isRec(b.profile)) throw bad('profile is required')
  const pr = profileIn(b.profile), sel = b.selections === undefined ? undefined : selectionsIn(b.selections)
  const v = await writeProfile(c.get('db'), p.clinicId, b.expectedVersion as number, pr, sel, c.get('now'))
    .catch((e) => { throw e instanceof DuplicateKeyError ? new ApiError(409, 'slug_taken', 'Another clinic already uses this address') : e })
  return c.json({ version: v })
})

// ---- closures (holidays, temporary closures): read by date range ----
settingsRoutes.get('/clinic/closures', async (c) => {
  const q = c.req.query(), from = day(q.from), to = day(q.to)
  if ((Date.parse(to) - Date.parse(from)) / 864e5 > 730 || to < from) throw bad('from/to must be a range of at most 2 years')
  const rows = await c.get('db').rows('SELECT id, from_day::text AS "from", to_day::text AS "to", reason FROM clinic_closure WHERE clinic_id = $1 AND to_day >= $2::date AND from_day <= $3::date ORDER BY from_day, id LIMIT 200', [c.get('principal').clinicId, from, to])
  return c.json({ items: rows.map((r) => ({ id: r.id, from: r.from, to: r.to, reason: r.reason ?? undefined })) })
})
settingsRoutes.post('/clinic/closures', requires('settings.edit'), async (c) => {
  const b = await body(c), from = day(b.from), to = day(b.to ?? b.from), reason = text(b.reason, 200), id = newId(), p = c.get('principal')
  if (to < from || (Date.parse(to) - Date.parse(from)) / 864e5 > 366) throw bad('Invalid range')
  const [n] = await c.get('db').rows<{ n: string }>('SELECT count(*) n FROM clinic_closure WHERE clinic_id = $1', [p.clinicId]); if (Number(n.n) >= 500) throw new ApiError(409, 'limit', 'Too many closures; remove old ones')
  await c.get('db').run('INSERT INTO clinic_closure (id, clinic_id, from_day, to_day, reason) VALUES ($1,$2,$3::date,$4::date,$5)', [id, p.clinicId, from, to, reason ?? null])
  return c.json({ id }, 201)
})
settingsRoutes.delete('/clinic/closures/:id', requires('settings.edit'), async (c) => {
  const id = c.req.param('id'); if (!isUuid(id)) throw notFound()
  if ((await c.get('db').run('DELETE FROM clinic_closure WHERE id = $1 AND clinic_id = $2', [id, c.get('principal').clinicId])) !== 1) throw notFound(); return c.body(null, 204)
})

// ---- price list ----
const entry = (r: Record<string, unknown>) => ({ id: r.code, ...(r.name ? { name: r.name } : {}), price: Number(r.price) })
settingsRoutes.get('/catalog', async (c) => {
  const rows = await c.get('db').rows('SELECT code, name, price FROM catalog_entry WHERE clinic_id = $1 AND archived_at IS NULL ORDER BY code LIMIT 300', [c.get('principal').clinicId])
  return c.json({ items: rows.map(entry) })
})
settingsRoutes.put('/catalog/:code', requires('settings.edit'), async (c) => {
  const code = c.req.param('code'); if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(code)) throw bad('Invalid code')
  const b = await body(c); noExtra(b, ['name', 'price']); const name = text(b.name, 200), p = c.get('principal')
  const raw = typeof b.price === 'number' && Number.isFinite(b.price) ? String(b.price) : b.price; if (typeof raw !== 'string' || !/^\d{1,10}(\.\d{1,2})?$/.test(raw)) throw bad('Invalid price')
  const price = formatMoney(parseMoney(raw))
  await c.get('db').tx(async (db) => {
    const [n] = await db.rows<{ n: string }>('SELECT count(*) n FROM catalog_entry WHERE clinic_id = $1 AND archived_at IS NULL AND code <> $2', [p.clinicId, code]); if (Number(n.n) >= 299) throw new ApiError(409, 'limit', 'The price list is full')
    await db.run('INSERT INTO catalog_entry (clinic_id, code, name, price) VALUES ($1,$2,$3,$4) ON CONFLICT (clinic_id, code) DO UPDATE SET name = EXCLUDED.name, price = EXCLUDED.price, archived_at = NULL', [p.clinicId, code, name ?? null, price])
  })
  return c.body(null, 204)
})
settingsRoutes.delete('/catalog/:code', requires('settings.edit'), async (c) => {
  if ((await c.get('db').run('UPDATE catalog_entry SET archived_at = $1 WHERE clinic_id = $2 AND code = $3 AND archived_at IS NULL', [toDb(c.get('now')), c.get('principal').clinicId, c.req.param('code')])) !== 1) throw notFound(); return c.body(null, 204)
})
