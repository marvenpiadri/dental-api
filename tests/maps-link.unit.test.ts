import { describe, expect, it } from 'vitest'
import { importLink, parseMapsLink, rateLimited } from '../src/settings/maps-link'

describe('Google Maps link import', () => {
  it('reads the pin before the map centre', async () => {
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
