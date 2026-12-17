import { afterEach, describe, expect, it, vi } from 'vitest'
import { importLink, parseMapsLink, rateLimited } from '../src/settings/maps-link'

afterEach(() => vi.unstubAllGlobals())
const osm = (address: Record<string, string>) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ osm_type: 'way', osm_id: 7, address }))))

describe('Google Maps link import', () => {
  it('fills the address from OpenStreetMap in Google-style components', async () => {
    osm({ house_number: '12', road: 'Rue Allal Ben Abdellah', suburb: 'Agdal', city: 'Rabat', postcode: '10090', country: 'Maroc', country_code: 'ma' })
    const r = await importLink('https://www.google.com/maps/place/Clinic/@33.9,-6.9,17z/data=!3d33.9265!4d-6.9125', 'fr')
    expect(r?.address).toBe('12 Rue Allal Ben Abdellah, Agdal, Rabat, 10090, Maroc')
    expect(r?.geo?.addressComponents).toContainEqual({ types: ['country'], longText: 'Maroc', shortText: 'MA' })
    expect(r?.geo?.addressComponents).toContainEqual({ types: ['locality'], longText: 'Rabat', shortText: 'Rabat' })
  })
  it('still returns the pin when the address lookup fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down') }))
    expect(await importLink('https://www.google.com/maps/place/Clinic/@33.9,-6.9,17z/data=!3d33.9265!4d-6.9125', 'en')).toMatchObject({ lat: 33.9265, lng: -6.9125 })
  })
  it('reads the pin before the map centre', async () => {
    osm({})
    const r = await importLink('https://www.google.com/maps/place/Clinic/@33.9,-6.9,17z/data=!3d33.9265!4d-6.9125', 'en')
    expect(r).toMatchObject({ lat: 33.9265, lng: -6.9125, name: 'Clinic' })
  })
  it('refuses links that are not Google hosts, without opening them', async () => {
    expect(parseMapsLink('https://example.com/@33.9,-6.9')).toBeNull()
    expect(await importLink('https://example.com/maps', 'en')).toBeNull()
  })
  it('limits one person to 20 imports a minute', () => {
    let last = false
    for (let i = 0; i < 21; i++) last = rateLimited('staff-x', 1_000)
    expect(last).toBe(true)
    expect(rateLimited('staff-y', 1_000)).toBe(false)
  })
})
