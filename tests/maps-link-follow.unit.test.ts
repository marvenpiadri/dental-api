import { afterEach, describe, expect, it, vi } from 'vitest'
import { followLink } from '../src/settings/maps-link'

describe('followLink', () => {
  const place = 'https://www.google.com/maps/place/Cabinet/@34.0,-6.8,17z/data=!3d34.0531!4d-6.7985';
  const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } });
  const stub = (steps: Record<string, Response | Error>) => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: URL) => { seen.push(u.href); const r = steps[u.href]; if (r instanceof Error) throw r; return r ?? new Response(null, { status: 404 }); }));
    return seen;
  };
  afterEach(() => vi.unstubAllGlobals());

  it('resolves a share.google link through its redirects to the place', async () => {
    const seen = stub({ 'https://share.google/k1WrMipGL1SyqbLt9': redirect('https://maps.app.goo.gl/AbC'), 'https://maps.app.goo.gl/AbC': redirect(place) });
    expect((await followLink('https://share.google/k1WrMipGL1SyqbLt9'))?.href).toBe(place);
    expect(seen).toHaveLength(2);
  });
  it('resolves a maps.app.goo.gl link and returns a standard Maps link without fetching', async () => {
    const seen = stub({ 'https://maps.app.goo.gl/x': redirect(place) });
    expect((await followLink('https://maps.app.goo.gl/x'))?.href).toBe(place);
    seen.length = 0; stub({});
    expect((await followLink(place))?.href).toBe(place);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('unwraps a consent page to the link it continues to', async () => {
    stub({ 'https://share.google/c': redirect('https://consent.google.com/m?continue=' + encodeURIComponent(place)) });
    expect((await followLink('https://share.google/c'))?.href).toBe(place);
  });
  it('refuses non-Google links and non-https links without fetching', async () => {
    stub({});
    for (const u of ['https://evil.com/x', 'http://share.google/x', 'https://share.google.evil.com/x', 'ftp://share.google/x', 'nonsense']) expect(await followLink(u)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('stops when a redirect leaves Google or downgrades to http', async () => {
    const seen = stub({ 'https://share.google/a': redirect('https://evil.com/steal'), 'https://share.google/b': redirect('http://maps.app.goo.gl/x') });
    expect(await followLink('https://share.google/a')).toBeNull();
    expect(await followLink('https://share.google/b')).toBeNull();
    expect(seen).toEqual(['https://share.google/a', 'https://share.google/b']);
  });
  it('gives up after six hops and on a timeout', async () => {
    const loop: Record<string, Response> = {};
    for (let i = 0; i < 12; i++) loop[`https://share.google/h${i}`] = redirect(`https://share.google/h${i + 1}`);
    const seen = stub(loop);
    expect(await followLink('https://share.google/h0')).toBeNull();
    expect(seen.length).toBeLessThanOrEqual(6);
    stub({ 'https://share.google/t': new DOMException('timeout', 'TimeoutError') as unknown as Error });
    await expect(followLink('https://share.google/t')).rejects.toBeTruthy();
  });
  it('gives nothing when the link ends without coordinates or a place', async () => {
    stub({ 'https://share.google/n': new Response(null, { status: 200 }) });
    expect(await followLink('https://share.google/n')).toBeNull();
  });
});
