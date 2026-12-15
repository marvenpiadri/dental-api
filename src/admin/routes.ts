import { Hono } from 'hono'
import { PLACED_SETTINGS, placeIn } from '../profile/location'
import { createMiddleware } from 'hono/factory'
import { ApiError, fail } from '../http/errors'
import type { AppEnv } from '../http/context'
import { DuplicateKeyError, ExclusionError, type Db } from '../db/client'
import { isUuid, newId, sha256Hex } from '../lib/ids'
import { toDb } from '../lib/time'
import { parseLimit } from '../lib/pagination'
import { profileIn } from '../settings/routes'
import { completeness, loadSelections, selectionsIn, writeProfile } from '../profile/bundle'
import { createClinic } from './bootstrap'
import { PENDING } from '../auth/routes'

/**
 * Operator console API: the owner of Dontalist creates clinic accounts and public profiles by hand and records subscriptions. Clients can sign up for a trial (public/routes.ts) but nothing opens until the operator approves it here.
 * Guarded by the ADMIN_TOKEN secret (header x-dontalist-admin); without a password of 8+ characters the whole API answers 404. Every request counts against a per-address limit (ADMIN_LIMITER), so a guessable password cannot be tried at speed.
 */
export const adminRoutes = new Hono<AppEnv>()
adminRoutes.onError((e, c) => { if (e instanceof ApiError) return fail(c, e); throw e })
adminRoutes.use('*', createMiddleware<AppEnv>(async (c, next) => {
  const t = c.env.ADMIN_TOKEN
  if (!t || t.length < 8) return fail(c, new ApiError(404, 'not_found', 'Not found'))
  // shortcut: without the binding there is no rate limit; set ADMIN_LIMITER (wrangler.jsonc) before choosing a short password.
  const lim = c.env.ADMIN_LIMITER
  if (lim && !(await lim.limit({ key: c.req.header('cf-connecting-ip') ?? 'unknown' })).success) return fail(c, new ApiError(429, 'rate_limited', 'Too many attempts, try again in a minute'))
  const [a, b] = await Promise.all([sha256Hex(c.req.header('x-dontalist-admin') ?? ''), sha256Hex(t)])
  let diff = 0; for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  if (diff) return fail(c, new ApiError(401, 'unauthenticated', 'Operator token required'))
  await next()
}))

const bad = (m = 'Invalid request') => new ApiError(400, 'bad_request', m)
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const body = async (c: { req: { json: () => Promise<unknown> } }) => { const b = await c.req.json().catch(() => null); if (!isRec(b)) throw bad(); return b }
const noExtra = (b: Record<string, unknown>, keys: string[]) => { for (const k of Object.keys(b)) if (!keys.includes(k)) throw bad(`Unknown field "${k}"`) }
const str = (v: unknown, max: number, required = false) => { if (v === undefined || v === null || v === '') { if (required) throw bad('Missing required field'); return undefined } if (typeof v !== 'string' || v.length > max) throw bad(); return v.trim() || undefined }
const day = (v: unknown) => { if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(v) || Number.isNaN(Date.parse(v + 'T00:00:00Z'))) throw bad('Dates must be YYYY-MM-DD'); return v }
function period(v: unknown) {
  if (!isRec(v)) throw bad('subscription is required'); noExtra(v, ['startsOn', 'endsOn', 'note'])
  const startsOn = day(v.startsOn), endsOn = day(v.endsOn)
  if (endsOn < startsOn) throw bad('The end date must not be before the start date')
  return { startsOn, endsOn, note: str(v.note, 500) }
}
const profile = (v: unknown) => { if (!isRec(v)) throw bad('profile is required'); return profileIn(v) }
const audit = (q: Db, clinicId: string, action: string, detail: object, now: Date) =>
  q.run('INSERT INTO audit_event (id, clinic_id, action, target_type, detail, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)', [newId(), clinicId, action, 'clinic', JSON.stringify({ by: 'operator', ...detail }), now])
const taken = (q: Db, p: Record<string, unknown>, except?: string) =>
  q.rows('SELECT 1 FROM clinic_settings WHERE lower(settings ->> \'countryCode\') = lower($1) AND lower(settings ->> \'city\') = lower($2) AND profile ->> \'slug\' = $3 AND ($4::uuid IS NULL OR clinic_id <> $4) LIMIT 1', [p.countryCode ?? '', p.city ?? '', p.slug ?? '', except ?? null]).then((r) => r.length > 0)
const temporaryPassword = () => Array.from(crypto.getRandomValues(new Uint8Array(15)), (b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('')
const statusOf = (s: string | null, e: string | null, today: string) => (!s || !e ? 'none' : s > today ? 'upcoming' : e < today ? 'expired' : 'active')

adminRoutes.post('/clinics', async (c) => {
  const b = await body(c); noExtra(b, ['clinicName', 'timezone', 'owner', 'subscription'])
  if (!isRec(b.owner)) throw bad('owner is required'); noExtra(b.owner, ['name', 'email'])
  const clinicName = str(b.clinicName, 200, true)!, ownerName = str(b.owner.name, 200, true)!, ownerEmail = str(b.owner.email, 254, true)!, tz = str(b.timezone, 64)
  if (tz) { try { new Intl.DateTimeFormat('en', { timeZone: tz }) } catch { throw bad('Unknown timezone') } }
  const sub = period(b.subscription), now = c.get('now'), db = c.get('db'), pw = temporaryPassword()
  try {
    const r = await createClinic(db, c.get('passwords'), { clinicName, ownerEmail, ownerName, password: pw, timezone: tz }, now, async (q, clinicId) => {
      await q.run(`INSERT INTO clinic_settings (clinic_id, settings, settings_version, profile, profile_version, updated_at) VALUES ($1, '{}'::jsonb, 1, $2::jsonb, 1, $3)`, [clinicId, JSON.stringify({ state: 'draft' }), toDb(now)])
      await q.run('INSERT INTO clinic_subscription (id, clinic_id, starts_on, ends_on, note, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [newId(), clinicId, sub.startsOn, sub.endsOn, sub.note ?? null, toDb(now)])
      await audit(q, clinicId, 'admin.clinic.created', { startsOn: sub.startsOn, endsOn: sub.endsOn }, toDb(now))
    })
    return c.json({ clinicId: r.clinicId, ownerEmail: ownerEmail.toLowerCase(), temporaryPassword: pw }, 201)
  } catch (e) {
    if (e instanceof Error && e.message === 'email already in use') throw new ApiError(409, 'email_taken', 'This email already has an account')
    if (e instanceof Error && e.message.startsWith('invalid')) throw bad(e.message === 'invalid email' ? 'Invalid email address' : 'Invalid name')
    if (e instanceof DuplicateKeyError) throw new ApiError(409, 'slug_taken', 'Another clinic already uses this address')
    throw e
  }
})

adminRoutes.get('/clinics', async (c) => {
  const q = c.req.query(), limit = parseLimit(q.limit), offset = q.offset === undefined ? 0 : /^\d{1,6}$/.test(q.offset) ? Number(q.offset) : -1
  if (limit === null || offset < 0 || (q.q ?? '').length > 80) throw bad()
  const today = new Date(c.get('now')).toISOString().slice(0, 10), term = q.q?.trim() || null, db = c.get('db')
  const where = `($1::text IS NULL OR strpos(lower(c.name || ' ' || coalesce(s.profile ->> 'city', '') || ' ' || coalesce(s.profile ->> 'slug', '')), lower($1)) > 0)`
  const [rows, [n]] = await Promise.all([
    db.rows<Record<string, string | boolean | null>>(`SELECT c.id, c.name, c.created_at, s.profile ->> 'city' AS city, s.profile ->> 'slug' AS slug, s.profile ->> 'state' AS state, o.email_norm AS owner_email, u.starts_on, u.ends_on,
        EXISTS (SELECT 1 FROM staff WHERE clinic_id = c.id AND suspended_reason = '${PENDING}') AS pending,
        (SELECT detail ->> 'phone' FROM audit_event WHERE clinic_id = c.id AND action = 'signup' LIMIT 1) AS phone
        FROM clinic c LEFT JOIN ${PLACED_SETTINGS} s ON s.clinic_id = c.id
        LEFT JOIN LATERAL (SELECT email_norm FROM staff WHERE clinic_id = c.id AND role = 'owner' ORDER BY created_at, id LIMIT 1) o ON true
        LEFT JOIN LATERAL (SELECT starts_on, ends_on FROM clinic_subscription WHERE clinic_id = c.id ORDER BY (daterange(starts_on, ends_on, '[]') @> $2::date) DESC, ends_on DESC LIMIT 1) u ON true
       WHERE ${where} ORDER BY pending DESC, lower(c.name), c.id LIMIT $3 OFFSET $4`, [term, today, limit, offset]),
    db.rows<{ n: string }>(`SELECT count(*) AS n FROM clinic c LEFT JOIN ${PLACED_SETTINGS} s ON s.clinic_id = c.id WHERE ${where}`, [term]),
  ])
  return c.json({ total: Number(n.n), offset, limit, items: rows.map((r) => ({ id: r.id, name: r.name, city: r.city, slug: r.slug, state: r.state ?? 'draft', ownerEmail: r.owner_email, startsOn: r.starts_on, endsOn: r.ends_on, subscription: statusOf(r.starts_on as string | null, r.ends_on as string | null, today), pending: r.pending, phone: r.phone, signedUpAt: r.created_at })) })
})

adminRoutes.get('/clinics/:id', async (c) => {
  const id = c.req.param('id'); if (!isUuid(id)) throw new ApiError(404, 'not_found', 'Not found')
  const db = c.get('db'), [r] = await db.rows<Record<string, unknown>>(`SELECT c.id, c.name, c.timezone, s.profile, s.profile_version,
      (SELECT email_norm FROM staff WHERE clinic_id = c.id AND role = 'owner' ORDER BY created_at, id LIMIT 1) AS owner_email
    FROM clinic c LEFT JOIN ${PLACED_SETTINGS} s ON s.clinic_id = c.id WHERE c.id = $1`, [id])
  if (!r) throw new ApiError(404, 'not_found', 'Not found')
  const subs = await db.rows('SELECT id, starts_on AS "startsOn", ends_on AS "endsOn", note FROM clinic_subscription WHERE clinic_id = $1 ORDER BY starts_on DESC LIMIT 50', [id])
  const profile = r.profile && Object.keys(r.profile as object).length ? r.profile as Record<string, unknown> : null, sel = await loadSelections(db, id)
  return c.json({ id: r.id, name: r.name, timezone: r.timezone, ownerEmail: r.owner_email, profile, version: r.profile_version ?? 0, selections: sel, completeness: completeness(profile, sel), subscriptions: subs })
})

adminRoutes.put('/clinics/:id', async (c) => {
  const id = c.req.param('id'); if (!isUuid(id)) throw new ApiError(404, 'not_found', 'Not found')
  const b = await body(c); noExtra(b, ['expectedVersion', 'clinicName', 'profile', 'place', 'selections'])
  if (!Number.isInteger(b.expectedVersion) || (b.expectedVersion as number) < 0) throw bad('expectedVersion must be an integer')
  const name = str(b.clinicName, 200), p = profile(b.profile), sel = b.selections === undefined ? undefined : selectionsIn(b.selections), now = c.get('now')
  const [cl] = await c.get('db').rows('SELECT 1 FROM clinic WHERE id = $1', [id]); if (!cl) throw new ApiError(404, 'not_found', 'Not found')
  const v = await writeProfile(c.get('db'), id, b.expectedVersion as number, p, sel, now, async (q) => {
    if (name) await q.run('UPDATE clinic SET name = $1 WHERE id = $2', [name, id])
    await audit(q, id, 'admin.profile.updated', { state: p.state }, new Date(now))
  }, placeIn(b.place)).catch((e) => { throw e instanceof DuplicateKeyError ? new ApiError(409, 'slug_taken', 'Another clinic already uses this address') : e })
  return c.json({ version: v })
})

adminRoutes.post('/clinics/:id/subscriptions', async (c) => {
  const id = c.req.param('id'); if (!isUuid(id)) throw new ApiError(404, 'not_found', 'Not found')
  const sub = period(await body(c)), now = toDb(c.get('now')), sid = newId()
  await c.get('db').tx(async (q) => {
    const [cl] = await q.rows('SELECT 1 FROM clinic WHERE id = $1', [id]); if (!cl) throw new ApiError(404, 'not_found', 'Not found')
    await q.run('INSERT INTO clinic_subscription (id, clinic_id, starts_on, ends_on, note, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [sid, id, sub.startsOn, sub.endsOn, sub.note ?? null, now])
    await audit(q, id, 'admin.subscription.added', { startsOn: sub.startsOn, endsOn: sub.endsOn }, now)
  }).catch((e) => { throw e instanceof ExclusionError ? new ApiError(409, 'overlap', 'This period overlaps an existing one') : e })
  return c.json({ id: sid }, 201)
})

adminRoutes.delete('/clinics/:id/subscriptions/:sid', async (c) => {
  const id = c.req.param('id'), sid = c.req.param('sid'); if (!isUuid(id) || !isUuid(sid)) throw new ApiError(404, 'not_found', 'Not found')
  const now = toDb(c.get('now'))
  await c.get('db').tx(async (q) => {
    const gone = await q.rows('DELETE FROM clinic_subscription WHERE id = $1 AND clinic_id = $2 RETURNING id', [sid, id]); if (!gone.length) throw new ApiError(404, 'not_found', 'Not found')
    await audit(q, id, 'admin.subscription.removed', {}, now)
  })
  return c.body(null, 204)
})

const TRIAL_DAYS = 14
adminRoutes.post('/clinics/:id/approve', async (c) => {
  const id = c.req.param('id'); if (!isUuid(id)) throw new ApiError(404, 'not_found', 'Not found')
  const now = c.get('now'), today = new Date(now).toISOString().slice(0, 10), end = new Date(now + (TRIAL_DAYS - 1) * 86_400_000).toISOString().slice(0, 10)
  await c.get('db').tx(async (q) => {
    const on = await q.rows('UPDATE staff SET suspended_at = NULL, suspended_reason = NULL, failed_logins = 0, locked_until = NULL WHERE clinic_id = $1 AND suspended_reason = $2 RETURNING id', [id, PENDING])
    if (!on.length) throw new ApiError(409, 'not_pending', 'This account is not waiting for approval')
    await q.run('INSERT INTO clinic_subscription (id, clinic_id, starts_on, ends_on, note, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [newId(), id, today, end, `Free trial, ${TRIAL_DAYS} days`, toDb(now)])
    await audit(q, id, 'admin.clinic.approved', { startsOn: today, endsOn: end }, toDb(now))
  }).catch((e) => { throw e instanceof ExclusionError ? new ApiError(409, 'overlap', 'This period overlaps an existing one') : e })
  return c.json({ startsOn: today, endsOn: end })
})

// Removes a clinic and everything it owns, for good. The operator must type the clinic's name; the file bytes go first so nothing is orphaned in the bucket.
adminRoutes.delete('/clinics/:id', async (c) => {
  const id = c.req.param('id'); if (!isUuid(id)) throw new ApiError(404, 'not_found', 'Not found')
  const db = c.get('db'), [cl] = await db.rows<{ name: string }>('SELECT name FROM clinic WHERE id = $1', [id])
  if (!cl) throw new ApiError(404, 'not_found', 'Not found')
  if (c.req.query('confirm') !== cl.name) throw bad('Type the clinic name to confirm')
  const keys = await db.rows<{ r2_key: string }>('SELECT r2_key FROM file WHERE clinic_id = $1', [id]), store = c.get('files')
  try { for (const k of keys) await store.delete(k.r2_key) } catch { throw new ApiError(502, 'storage_unavailable', 'Could not remove the stored files. Nothing was deleted; try again.') }
  await db.run('SELECT purge_clinic($1)', [id])
  return c.body(null, 204)
})

// ---- catalog: the specialties, services and languages clinics choose from. Clinics never add entries; options are disabled, never deleted, so no clinic loses a selection. ----
const labelsIn = (v: unknown) => {
  if (!isRec(v)) throw bad('labels are required'); noExtra(v, ['en', 'fr', 'ar'])
  return Object.fromEntries(['en', 'fr', 'ar'].map((l) => [l, str(v[l], 80, true)!]))
}
const posIn = (v: unknown) => { if (v === undefined) return undefined; if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 9999) throw bad('Invalid position'); return v as number }
const parentIn = async (q: Db, kind: string, v: unknown) => {
  if (v === undefined || v === null) return null
  if (kind !== 'service' || typeof v !== 'string') throw bad('Only a service can belong to a specialty')
  const [p] = await q.rows('SELECT 1 FROM catalog_item WHERE id = $1 AND kind = $2', [v, 'specialty']); if (!p) throw bad('Unknown specialty'); return v
}
adminRoutes.get('/catalog', async (c) => {
  const rows = await c.get('db').rows<Record<string, unknown>>(`SELECT i.id, i.kind, i.parent_id AS "parentId", i.labels, i.active, i.position, (SELECT count(*) FROM clinic_catalog_item k WHERE k.item_id = i.id)::int AS uses FROM catalog_item i ORDER BY i.kind, i.position, i.id LIMIT 500`)
  return c.json({ items: rows })
})
adminRoutes.post('/catalog', async (c) => {
  const b = await body(c); noExtra(b, ['id', 'kind', 'parentId', 'labels', 'position'])
  if (typeof b.id !== 'string' || !/^[a-z][a-z0-9_]{1,59}$/.test(b.id)) throw bad('The id must be lowercase letters, digits and underscores')
  if (typeof b.kind !== 'string' || !['specialty', 'service', 'language'].includes(b.kind)) throw bad('Invalid kind')
  const labels = labelsIn(b.labels), kind = b.kind
  await c.get('db').tx(async (q) => {
    const parent = await parentIn(q, kind, b.parentId)
    await q.run('INSERT INTO catalog_item (id, kind, parent_id, labels, position) VALUES ($1,$2,$3,$4::jsonb,$5)', [b.id, kind, parent, JSON.stringify(labels), posIn(b.position) ?? 0])
  }).catch((e) => { throw e instanceof DuplicateKeyError ? new ApiError(409, 'exists', 'This id already exists') : e })
  return c.json({ id: b.id }, 201)
})
adminRoutes.put('/catalog/:id', async (c) => {
  const id = c.req.param('id'), b = await body(c); noExtra(b, ['parentId', 'labels', 'position', 'active'])
  if (b.active !== undefined && typeof b.active !== 'boolean') throw bad('active must be true or false')
  const ok = await c.get('db').tx(async (q) => {
    const [cur] = await q.rows<{ kind: string }>('SELECT kind FROM catalog_item WHERE id = $1 FOR UPDATE', [id]); if (!cur) return false
    const parent = b.parentId === undefined ? undefined : await parentIn(q, cur.kind, b.parentId)
    await q.run(`UPDATE catalog_item SET labels = coalesce($2::jsonb, labels), parent_id = CASE WHEN $3::boolean THEN $4 ELSE parent_id END, position = coalesce($5::int, position), active = coalesce($6::boolean, active) WHERE id = $1`,
      [id, b.labels === undefined ? null : JSON.stringify(labelsIn(b.labels)), parent !== undefined, parent ?? null, posIn(b.position) ?? null, b.active ?? null])
    return true
  })
  if (!ok) throw new ApiError(404, 'not_found', 'Not found')
  return c.json({ ok: true })
})
