import { ApiError } from '../http/errors'
/**
 * The clinic's place (country, city, address) lives once, in `settings`, and is edited on one screen. The public profile never stores it.
 * `PLACED_SETTINGS` is a drop-in for `clinic_settings` whose `profile` already carries that place, so public pages, the directory and the
 * publish checks read the same single source.
 */
export const PLACED_SETTINGS = `(SELECT clinic_id, settings, settings_version, profile_version, updated_at,
  profile || jsonb_strip_nulls(jsonb_build_object('address', settings -> 'address', 'countryCode', settings -> 'countryCode', 'city', settings -> 'city')) AS profile
  FROM clinic_settings)`

export type Place = { countryCode?: string; city?: string; address?: string }
/** Validates a place sent by the operator: the same rules as the clinic's own settings. */
export function placeIn(v: unknown): Place | undefined {
  if (v === undefined) return undefined
  const bad = (m: string) => new ApiError(400, 'bad_request', m)
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw bad('place must be an object')
  const o = v as Record<string, unknown>, out: Place = {}
  for (const k of Object.keys(o)) if (!['countryCode', 'city', 'address'].includes(k)) throw bad(`Unknown field: ${k}`)
  const t = (x: unknown, max: number) => { if (x === undefined || x === null || x === '') return undefined; if (typeof x !== 'string' || x.trim().length > max) throw bad('Invalid place'); return x.trim() }
  const cc = t(o.countryCode, 2); if (cc && !/^[A-Z]{2}$/.test(cc)) throw bad('countryCode must be ISO 3166-1 alpha-2')
  return { ...(cc ? { countryCode: cc } : {}), ...(t(o.city, 100) ? { city: t(o.city, 100) } : {}), ...(t(o.address, 160) ? { address: t(o.address, 160) } : {}) }
}

/** The same overlay for code that already holds both objects. */
export const withPlace = (profile: Record<string, unknown>, settings: Record<string, unknown> | null | undefined): Record<string, unknown> => {
  const out = { ...profile }
  for (const k of ['address', 'countryCode', 'city']) { const v = settings?.[k]; if (typeof v === 'string' && v.trim()) out[k] = v }
  return out
}
