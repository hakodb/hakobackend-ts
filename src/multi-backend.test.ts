// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HakoBackendClient, discoverBackendUrls } from './client';
import { createLocalSessionManager } from './local-session';

beforeEach(() => {
  window.localStorage.clear();
});
afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.NEXT_PUBLIC_DOSEN_BACKEND_URL;
  vi.resetModules();
});

describe('discoverBackendUrls (#76)', () => {
  it('registers named backends from both env prefixes and aliases main', () => {
    const found = discoverBackendUrls({
      VITE_BACKEND_URL: 'https://main.example.com/',
      NEXT_PUBLIC_DOSEN_BACKEND_URL: 'https://people.example.com',
      VITE_ARCHIVE_BACKEND_URL: 'https://archive.example.com///',
      UNRELATED: 'x',
      NEXT_PUBLIC_EMPTY_BACKEND_URL: '',
    });
    expect(found).toEqual({
      main: 'https://main.example.com',
      dosen: 'https://people.example.com',
      archive: 'https://archive.example.com',
    });
  });

  it('ignores malformed names and missing main', () => {
    expect(discoverBackendUrls({ NEXT_PUBLIC__BACKEND_URL: 'https://x.example.com' })).toEqual({});
    expect(discoverBackendUrls({})).toEqual({});
    expect(discoverBackendUrls({ NEXT_PUBLIC_STAFF_DIR_BACKEND_URL: 'https://s.example.com' })).toEqual({
      staff_dir: 'https://s.example.com',
    });
  });
});

describe('per-instance baseUrl (#76)', () => {
  it('routes REST and WS per instance, env default unchanged when unset', async () => {
    const seen: string[] = [];
    const realFetch = window.fetch;
    window.fetch = (async (input: any) => {
      seen.push(String(input));
      return { ok: true, json: async () => ({ id: 'x' }) } as any;
    }) as any;
    const wsUrls: string[] = [];
    class MockWS {
      constructor(url: string) {
        wsUrls.push(url);
      }
      close() {}
    }
    vi.stubGlobal('WebSocket', MockWS as any);
    try {
      const a = new HakoBackendClient({ baseUrl: 'https://a.example.com', silent: true });
      const b = new HakoBackendClient({ baseUrl: 'https://b.example.com/', silent: true });
      expect(a.backendOrigin()).toBe('https://a.example.com');
      expect(b.backendOrigin()).toBe('https://b.example.com');
      expect(wsUrls).toContain('wss://a.example.com/ws');
      expect(wsUrls).toContain('wss://b.example.com/ws');

      await a.getDoc(a.doc('peg_dosen', 'd1')).catch(() => undefined);
      await b.getDoc(b.doc('peg_dosen', 'd1')).catch(() => undefined);
      expect(seen[0]).toContain('https://a.example.com/api/collections/peg_dosen/d1');
      expect(seen[1]).toContain('https://b.example.com/api/collections/peg_dosen/d1');
      a.dispose();
      b.dispose();
    } finally {
      window.fetch = realFetch;
    }
  });
});

describe('backend(name) handles (#76)', () => {
  it('mints cached named handles from env discovery and rejects unknown names', async () => {
    process.env.NEXT_PUBLIC_DOSEN_BACKEND_URL = 'https://people.example.com';
    const fresh = await import('./client');
    const main = new fresh.HakoBackendClient({ silent: true });
    expect(main.backend('main')).toBe(main);
    expect(main.backend('default')).toBe(main);
    const dosen = main.backend('dosen');
    expect(main.backend('DOSEN')).toBe(dosen);
    expect(dosen.baseUrl).toBe('https://people.example.com');
    expect(dosen.backendName).toBe('dosen');
    expect(main.backendName).toBeUndefined();
    expect(() => main.backend('nope')).toThrow(/unknown backend "nope".*dosen/);
    dosen.dispose();
    main.dispose();
  });

  it('namespaces session storage per backend and adopts the legacy key once', async () => {
    process.env.NEXT_PUBLIC_DOSEN_BACKEND_URL = 'https://people.example.com';
    const fresh = await import('./client');
    const main = new fresh.HakoBackendClient({ silent: true });
    const dosen = main.backend('dosen');
    try {
      const m1 = createLocalSessionManager({
        client: dosen as any,
        initial: { access_token: 'dtok', refresh_token: 'dref', expires_in: 600 },
      });
      expect(window.localStorage.getItem('hakodb.localSession.v1:dosen')).toContain('dtok');
      expect(window.localStorage.getItem('hakodb.localSession.v1')).toBeNull();
      m1.stop();

      // Legacy pair under the plain key is adopted + re-persisted namespaced.
      window.localStorage.clear();
      window.localStorage.setItem(
        'hakodb.localSession.v1',
        JSON.stringify({ accessToken: 'legacy', refreshToken: 'lref', expiresInSec: 600, issuedAt: Date.now() }),
      );
      const m2 = createLocalSessionManager({ client: dosen as any });
      expect(m2.getTokens()?.accessToken).toBe('legacy');
      expect(window.localStorage.getItem('hakodb.localSession.v1:dosen')).toContain('legacy');
      m2.stop();
    } finally {
      main.dispose();
    }
  });

  it('keeps the plain storage key for env-default clients (pre-#76 behavior)', async () => {
    const client = new HakoBackendClient({ silent: true });
    const m = createLocalSessionManager({
      client: client as any,
      initial: { access_token: 'mtok', refresh_token: 'mref', expires_in: 600 },
    });
    expect(window.localStorage.getItem('hakodb.localSession.v1')).toContain('mtok');
    expect(window.localStorage.getItem('hakodb.localSession.v1:main')).toBeNull();
    m.stop();
    client.dispose();
  });
});
