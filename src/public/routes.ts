import { seal } from '../lib/seal'
import { Hono } from 'hono'
import { ApiError, fail } from '../http/errors'
import type { AppEnv } from '../http/context'
import { parseLimit } from '../lib/pagination'
import { createClinic } from '../admin/bootstrap'
import { PENDING } from '../auth/routes'
import { validPassword } from '../auth/password'
import { newId } from '../lib/ids'
import { toDb } from '../lib/time'
import { DuplicateKeyError } from '../db/client'

/** The public clinic directory: no sign-in, read-only, bounded. A clinic is listed only while a subscription period covers today AND its own profile is "published". Only public fields leave the database. */
export const publicRoutes = new Hono<AppEnv>()
publicRoutes.onError((e, c) => { if (e instanceof ApiError) return fail(c, e); throw e })

const slugify = (t: string) => t.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '')
const safeUrl = (u: unknown) => (typeof u === 'string' && /^https?:\/\/[^\s]+$/i.test(u) ? u : null)
const LISTED = `s.profile ->> 'state' = 'published' AND coalesce(s.profile ->> 'slug', '') <> '' AND coalesce(s.profile ->> 'city', '') <> ''
  AND EXISTS (SELECT 1 FROM clinic_subscription u WHERE u.clinic_id = c.id AND $1::date BETWEEN u.starts_on AND u.ends_on)`
const LANGS = ['en', 'fr', 'ar']
const lang = (v: unknown) => (typeof v === 'string' && LANGS.includes(v) ? v : 'en')
const pathOf = (r: Record<string, string | null>) => `/clinics/${slugify(r.country || r.code || '')}/${slugify(r.city ?? '')}/${r.slug}`
const FROM = 'FROM clinic_settings s JOIN clinic c ON c.id = s.clinic_id'

const open = (c: { header: (k: string, v: string) => void }, age = 60) => {
  c.header('Cache-Control', `public, max-age=${age}`)
  c.header('Access-Control-Allow-Origin', '*') // read-only public data, no cookies: the marketing site and the SSR app may read it
  c.header('Cross-Origin-Resource-Policy', 'cross-origin')
}
const ID = /^[a-z][a-z0-9_]{1,59}$/
const opt = (v: string | undefined) => { if (v === undefined || v === '') return null; if (!ID.test(v)) throw new ApiError(400, 'bad_request', 'Invalid request'); return v }

publicRoutes.get('/clinics', async (c) => {
  const q = c.req.query(), limit = parseLimit(q.limit, 15, 50)
  const offset = q.offset === undefined ? 0 : /^\d{1,5}$/.test(q.offset) ? Number(q.offset) : -1
  if (limit === null || offset < 0 || (q.city ?? '').length > 100 || (q.q ?? '').length > 80) throw new ApiError(400, 'bad_request', 'Invalid request')
  const today = new Date(c.get('now')).toISOString().slice(0, 10), city = q.city?.trim() || null, term = q.q?.trim() || null, db = c.get('db')
  const specialty = opt(q.specialty), service = opt(q.service), language = opt(q.language)
  const has = (n: number, visibleOnly = false) => `($${n}::text IS NULL OR EXISTS (SELECT 1 FROM clinic_catalog_item k WHERE k.clinic_id = c.id AND k.item_id = $${n}${visibleOnly ? ' AND k.visible' : ''}))`
  const filter = `${LISTED} AND ($2::text IS NULL OR lower(s.profile ->> 'city') = lower($2))
    AND ($3::text IS NULL OR strpos(lower(coalesce(s.profile ->> 'displayName', c.name) || ' ' || coalesce(s.profile ->> 'address', '') || ' ' || (s.profile ->> 'city')), lower($3)) > 0)
    AND ${has(4)} AND ${has(5, true)} AND ${has(6)}`
  const args = [today, city, term, specialty, service, language]
  const [rows, [n], cities] = await Promise.all([
    db.rows<Record<string, string | null>>(`SELECT c.id, coalesce(s.profile ->> 'displayName', c.name) AS name, s.profile ->> 'intro' AS intro, s.profile ->> 'city' AS city, s.profile ->> 'region' AS region,
        s.profile ->> 'country' AS country, s.profile ->> 'countryCode' AS code, s.profile ->> 'slug' AS slug, s.profile ->> 'address' AS address, s.profile ->> 'whatsapp' AS whatsapp, s.profile ->> 'website' AS website
      ${FROM} WHERE ${filter} ORDER BY lower(coalesce(s.profile ->> 'displayName', c.name)), c.id LIMIT $7 OFFSET $8`, [...args, limit, offset]),
    db.rows<{ n: string }>(`SELECT count(*) AS n ${FROM} WHERE ${filter}`, args),
    db.rows<{ city: string }>(`SELECT DISTINCT s.profile ->> 'city' AS city ${FROM} WHERE ${LISTED} ORDER BY 1 LIMIT 200`, [today]),
  ])
  const spec = rows.length ? await db.rows<{ clinic_id: string; item_id: string }>(`SELECT k.clinic_id, k.item_id FROM clinic_catalog_item k JOIN catalog_item i ON i.id = k.item_id AND i.kind = 'specialty' WHERE k.clinic_id = ANY($1::uuid[]) ORDER BY k.position LIMIT 1000`, [rows.map((r) => r.id)]) : []
  open(c)
  return c.json({
    total: Number(n.n), offset, limit, cities: cities.map((r) => r.city),
    items: rows.map((r) => ({ name: r.name, intro: r.intro, city: r.city, region: r.region, address: r.address, whatsapp: r.whatsapp, website: safeUrl(r.website), specialties: spec.filter((x) => x.clinic_id === r.id).map((x) => x.item_id), path: pathOf(r) })),
  })
})

/** The options clinics choose from, labelled in one language. Only enabled entries; a clinic that still holds a disabled one keeps showing it on its own page. */
publicRoutes.get('/catalog', async (c) => {
  const l = lang(c.req.query().lang)
  const rows = await c.get('db').rows<{ id: string; kind: string; parent_id: string | null; label: string }>(
    `SELECT id, kind, parent_id, coalesce(labels ->> $1, labels ->> 'en') AS label FROM catalog_item WHERE active ORDER BY kind, position, id LIMIT 500`, [l])
  const of = (k: string) => rows.filter((r) => r.kind === k).map((r) => ({ id: r.id, label: r.label, ...(r.parent_id ? { specialty: r.parent_id } : {}) }))
  open(c, 300)
  return c.json({ lang: l, specialties: of('specialty'), services: of('service'), languages: of('language') })
})

/** Every live page, for the sitemap. Bounded; a clinic directory this size fits one file. */
publicRoutes.get('/sitemap', async (c) => {
  const today = new Date(c.get('now')).toISOString().slice(0, 10)
  const rows = await c.get('db').rows<Record<string, string | null>>(`SELECT s.profile ->> 'country' AS country, s.profile ->> 'countryCode' AS code, s.profile ->> 'city' AS city, s.profile ->> 'slug' AS slug, s.updated_at::text AS updated ${FROM} WHERE ${LISTED} ORDER BY c.id LIMIT 5000`, [today])
  open(c, 300)
  return c.json({ items: rows.map((r) => ({ path: pathOf(r), updatedAt: r.updated })) })
})

publicRoutes.get('/clinics/:country/:city/:slug', async (c) => {
  const { country, city, slug } = c.req.param(), l = lang(c.req.query().lang)
  if (![country, city, slug].every((x) => /^[a-z0-9-]{1,80}$/.test(x))) throw new ApiError(404, 'not_found', 'Not found')
  const today = new Date(c.get('now')).toISOString().slice(0, 10), db = c.get('db')
  const cols = `c.id, coalesce(s.profile ->> 'displayName', c.name) AS name, s.profile, s.updated_at::text AS updated, s.profile ->> 'country' AS country, s.profile ->> 'countryCode' AS code, s.profile ->> 'city' AS city, s.profile ->> 'slug' AS slug`
  const match = (r: Record<string, unknown>) => slugify(String(r.country || r.code || '')) === country && slugify(String(r.city ?? '')) === city
  const [cur] = (await db.rows<Record<string, unknown>>(`SELECT ${cols} ${FROM} WHERE ${LISTED} AND s.profile ->> 'slug' = $2 LIMIT 20`, [today, slug])).filter(match)
  if (!cur) {
    const [old] = (await db.rows<Record<string, unknown>>(`SELECT ${cols} ${FROM} WHERE ${LISTED} AND s.profile -> 'previousSlugs' ? $2 LIMIT 20`, [today, slug])).filter(match)
    if (old) { open(c); return c.json({ redirectTo: pathOf(old as Record<string, string | null>) }) }
    throw new ApiError(404, 'not_found', 'Not found')
  }
  const p = cur.profile as Record<string, unknown>
  const items = await db.rows<{ id: string; kind: string; label: string; description: string | null; price_from: string | null; price_to: string | null; visible: boolean }>(
    `SELECT i.id, i.kind, coalesce(i.labels ->> $2, i.labels ->> 'en') AS label, k.description, k.price_from::text, k.price_to::text, k.visible
       FROM clinic_catalog_item k JOIN catalog_item i ON i.id = k.item_id WHERE k.clinic_id = $1 ORDER BY k.position, i.id LIMIT 200`, [cur.id, l])
  const of = (kind: string) => items.filter((r) => r.kind === kind)
  const link = (k: string) => safeUrl(p[k])
  const pick = (...k: string[]) => Object.fromEntries(k.filter((x) => p[x] !== undefined).map((x) => [x, p[x]]))
  const dentist = p.dentist as Record<string, unknown> | undefined
  open(c)
  return c.json({
    name: cur.name, path: pathOf(cur as Record<string, string | null>), updatedAt: cur.updated, lang: l,
    ...pick('intro', 'description', 'address', 'phone', 'whatsapp', 'country', 'countryCode', 'region', 'city', 'lat', 'lng', 'slug', 'openingHours', 'publishedAt'),
    website: link('website'), instagram: link('instagram'), facebook: link('facebook'),
    otherLinks: Array.isArray(p.otherLinks) ? (p.otherLinks as { label: string; url: string }[]).filter((x) => safeUrl(x.url)) : [],
    cover: link('cover'), gallery: Array.isArray(p.gallery) ? (p.gallery as unknown[]).map(safeUrl).filter(Boolean) : [],
    dentist: dentist ? pick2(dentist, ['name', 'title', 'bio', 'qualifications']) : undefined,
    specialties: of('specialty').map((r) => ({ id: r.id, label: r.label })), languages: of('language').map((r) => ({ id: r.id, label: r.label })),
    services: of('service').filter((r) => r.visible).map((r) => ({ id: r.id, label: r.label, description: r.description ?? undefined, priceFrom: r.price_from === null ? undefined : Number(r.price_from), priceTo: r.price_to === null ? undefined : Number(r.price_to) })),
  })
})
const pick2 = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]))

// ---- self sign-up: a 14-day free trial that the operator approves by hand. Until then the owner cannot sign in and nothing is listed publicly. ----
const SIGNUP_PER_HOUR = 20, SIGNUP_PENDING_MAX = 200
const text = (v: unknown, max: number) => { if (typeof v !== 'string' || !v.trim() || v.length > max) throw new ApiError(400, 'bad_request', 'Invalid request'); return v.trim() }
publicRoutes.post('/signup', async (c) => {
  const b = await c.req.json().catch(() => null)
  if (typeof b !== 'object' || b === null || Array.isArray(b)) throw new ApiError(400, 'bad_request', 'Invalid request')
  for (const k of Object.keys(b)) if (!['clinicName', 'ownerName', 'email', 'phone', 'password'].includes(k)) throw new ApiError(400, 'bad_request', 'Invalid request')
  const r = b as Record<string, unknown>, clinicName = text(r.clinicName, 200), ownerName = text(r.ownerName, 200), email = text(r.email, 254), phone = text(r.phone, 30), password = r.password
  if (!/^[+\d][\d ().-]{5,29}$/.test(phone)) throw new ApiError(400, 'bad_request', 'Enter a phone number we can reach you on')
  if (typeof password !== 'string' || !validPassword(password)) throw new ApiError(400, 'weak_password', 'Use a password of at least 12 characters')
  const db = c.get('db'), now = c.get('now')
  // Bounded: a flood of sign-ups cannot fill the database before the operator looks.
  const [n] = await db.rows<{ hour: string; pending: string }>(`SELECT count(*) FILTER (WHERE c.created_at > $1) AS hour, count(*) AS pending FROM staff s JOIN clinic c ON c.id = s.clinic_id WHERE s.suspended_reason = $2`, [toDb(now - 3_600_000), PENDING])
  if (Number(n.hour) >= SIGNUP_PER_HOUR || Number(n.pending) >= SIGNUP_PENDING_MAX) throw new ApiError(429, 'busy', 'Sign-up is busy. Please try again later.')
  try {
    await createClinic(db, c.get('passwords'), { clinicName, ownerEmail: email, ownerName, password }, now, async (q, clinicId) => {
      await q.run(`INSERT INTO clinic_settings (clinic_id, settings, settings_version, profile, profile_version, updated_at) VALUES ($1, '{}'::jsonb, 1, '{"state":"draft"}'::jsonb, 1, $2)`, [clinicId, toDb(now)])
      await q.run('UPDATE staff SET suspended_at = $1, suspended_reason = $2 WHERE clinic_id = $3', [toDb(now), PENDING, clinicId])
      const k = c.env.SIGNUP_CARD_KEY; if (k && k.length >= 32) await q.run('INSERT INTO signup_card (clinic_id, sealed, created_at) VALUES ($1, $2, $3)', [clinicId, await seal(k, password), toDb(now)])
      await q.run('INSERT INTO audit_event (id, clinic_id, action, target_type, detail, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)', [newId(), clinicId, 'signup', 'clinic', JSON.stringify({ phone }), toDb(now)])
    })
  } catch (e) {
    if (e instanceof Error && e.message === 'email already in use') throw new ApiError(409, 'email_taken', 'This email already has an account')
    if (e instanceof Error && e.message.startsWith('invalid')) throw new ApiError(400, 'bad_request', 'Invalid request')
    if (e instanceof DuplicateKeyError) throw new ApiError(409, 'email_taken', 'This email already has an account')
    throw e
  }
  return c.json({ status: 'pending' }, 201)
})
