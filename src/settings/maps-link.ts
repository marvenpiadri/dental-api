/** Reads a pasted Google Maps link for the clinic's location (copied from the app's rules; the app asks this API because only the API sees the session cookie). */
export interface PlaceResult { id: string; displayName?: string; formattedAddress?: string; location?: { lat: number; lng: number }; addressComponents?: { types: string[]; longText: string; shortText: string }[] }

/** What a Google Maps link gives us without calling any API: coordinates, the place name and sometimes the place id. */
export interface MapsLink { lat?: number; lng?: number; name?: string; placeId?: string }

/** Only Google's own hosts are ever opened or followed (stops the link import being used to reach other servers). */
const HOSTS = /^(www\.|maps\.)?google\.[a-z.]{2,6}$|^maps\.app\.goo\.gl$|^goo\.gl$|^g\.page$|^share\.google$|^consent\.google\.com$/;
export const isMapsHost = (host: string): boolean => HOSTS.test(host.toLowerCase());

/** Short links (maps.app.goo.gl/…, share.google/…) carry nothing until they are followed. */
export const isShortLink = (u: URL): boolean => /^(maps\.app\.goo\.gl|goo\.gl|g\.page|share\.google)$/.test(u.hostname.toLowerCase());

const num = (s: string | undefined | null): number | undefined => {
  const n = Number(s);
  return s && Number.isFinite(n) ? n : undefined;
};
const valid = (lat?: number, lng?: number): boolean => lat !== undefined && lng !== undefined && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

export function parseMapsLink(raw: string): MapsLink | null {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return null; }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !isMapsHost(url.hostname)) return null;
  const out: MapsLink = {};
  const text = decodeURIComponent(url.pathname + url.search + (url.hash ?? '')).replace(/\+/g, ' ');
  // The pin's own coordinates (!3d…!4d…) beat the map centre (@lat,lng), which is only where the view was left.
  const pin = /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/.exec(text);
  const centre = /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/.exec(text);
  const query = /[?&](?:q|query|ll|destination)=(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/.exec(decodeURIComponent(url.search));
  const m = pin ?? query ?? centre;
  if (m && valid(num(m[1]), num(m[2]))) { out.lat = num(m[1]); out.lng = num(m[2]); }
  const place = /\/maps\/place\/([^/@]+)/.exec(decodeURIComponent(url.pathname));
  if (place) out.name = place[1].replace(/\+/g, ' ').trim() || undefined;
  const id = url.searchParams.get('query_place_id') ?? url.searchParams.get('place_id') ?? /[?&]q=place_id:([\w-]+)/.exec(url.search)?.[1];
  if (id) out.placeId = id;
  return out.lat !== undefined || out.placeId || out.name ? out : null;
}

export interface LinkResult extends MapsLink { address?: string; geo?: PlaceResult }

/** Follows a Google link by hand, one hop at a time, and only to Google hosts. Consent pages are unwrapped to the link they continue to. */
export async function followLink(raw: string): Promise<URL | null> {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  for (let hop = 0; hop < 6; hop++) {
    if (!isMapsHost(url.hostname) || url.protocol !== 'https:') return null;
    if (url.hostname === 'consent.google.com') { const next = url.searchParams.get('continue'); if (!next) return null; try { url = new URL(next); } catch { return null; } continue; }
    if (!isShortLink(url) && parseMapsLink(url.href)) return url;
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000), headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Dontalist link import)' } });
    const next = res.headers.get('location');
    if (!next) return parseMapsLink(url.href) ? url : null;
    url = new URL(next, url);
  }
  return null;
}

/** Address for a point, from OpenStreetMap's free reverse lookup (no key; fair use is about one request a second and an identifying User-Agent, plenty for a settings import). Shaped like Google's components so the app reads both the same way. */
export async function reverseGeocode(lat: number, lng: number, lang: string): Promise<PlaceResult | null> {
  const u = new URL('https://nominatim.openstreetmap.org/reverse');
  u.search = new URLSearchParams({ format: 'jsonv2', lat: String(lat), lon: String(lng), zoom: '18', addressdetails: '1', 'accept-language': lang }).toString();
  const res = await fetch(u, { signal: AbortSignal.timeout(5000), headers: { 'User-Agent': 'Dontalist link import (https://dontalist.com)' } });
  if (!res.ok) return null;
  const body = (await res.json()) as { osm_type?: string; osm_id?: number; address?: Record<string, string> };
  const a = body.address;
  if (!a) return null;
  const street = [a.house_number, a.road].filter(Boolean).join(' ');
  const area = a.suburb ?? a.neighbourhood, city = a.city ?? a.town ?? a.village ?? a.municipality;
  const parts: [string, string | undefined, string?][] = [['street_number', a.house_number], ['route', a.road], ['sublocality', area], ['locality', city], ['administrative_area_level_1', a.state], ['postal_code', a.postcode], ['country', a.country, a.country_code?.toUpperCase()]];
  return {
    id: `osm:${body.osm_type ?? ''}${body.osm_id ?? ''}`,
    formattedAddress: [street, area, city, a.postcode, a.country].filter(Boolean).join(', '),
    location: { lat, lng },
    addressComponents: parts.filter((p): p is [string, string, string?] => !!p[1]).map(([type, long, short]) => ({ types: [type], longText: long, shortText: short ?? long })),
  };
}

const hits = new Map<string, number[]>();
/** 20 imports a minute per address per Worker instance. Per-isolate memory only: a soft limit, not a guarantee across instances (see docs/architecture-tidb.md). */
export const rateLimited = (ip: string, now = Date.now()): boolean => {
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  recent.push(now); hits.set(ip, recent);
  return recent.length > 20;
};

export async function importLink(raw: string, lang: string): Promise<LinkResult | null> {
  const final = await followLink(raw);
  const parsed = final && parseMapsLink(final.href);
  if (!parsed) return null;
  const geo = parsed.lat !== undefined && parsed.lng !== undefined ? await reverseGeocode(parsed.lat, parsed.lng, lang).catch(() => null) : null;
  return { ...parsed, ...(geo ? { geo, address: geo.formattedAddress } : {}) };
}
