import { describe, expect, it, vi } from 'vitest';
import { HakoBackendClient, Query, buildApiUrl } from './client';

const BASE = 'https://api.example.test:3000';

describe('buildApiUrl', () => {
  it('leaves single-db URLs byte-identical (absent/default)', () => {
    expect(buildApiUrl(BASE, '/api/collections/m').toString()).toBe(
      'https://api.example.test:3000/api/collections/m',
    );
    expect(buildApiUrl(BASE, '/api/collections/m', 'default').toString()).toBe(
      'https://api.example.test:3000/api/collections/m',
    );
  });

  it('appends ?db= for named databases', () => {
    expect(buildApiUrl(BASE, '/api/collections/m', 'app1').toString()).toBe(
      'https://api.example.test:3000/api/collections/m?db=app1',
    );
  });

  it('coexists with ?options= as a sibling param', () => {
    const url = buildApiUrl(BASE, '/api/collections/m', 'app1');
    url.searchParams.append('options', '{"limit":50}');
    expect(url.searchParams.get('db')).toBe('app1');
    expect(url.searchParams.get('options')).toBe('{"limit":50}');
  });
});

describe('credentials mode (#24)', () => {
  it('threads the credentials option into every fetch (default same-origin)', async () => {
    const inits: Array<any> = [];
    vi.stubGlobal('fetch', async (_input: any, init?: any) => {
      inits.push(init);
      return { ok: true, json: async () => [] } as any;
    });
    try {
      const def = new HakoBackendClient();
      try {
        await def.listCollections();
      } finally {
        def.dispose();
      }
      const inc = new HakoBackendClient({ credentials: 'include' });
      try {
        await inc.listCollections();
      } finally {
        inc.dispose();
      }
      expect(inits[0]?.credentials).toBe('same-origin');
      expect(inits[1]?.credentials).toBe('include');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('database resolution', () => {
  it('defaults to default, ref db wins, useDatabase repoints', () => {
    const client = new HakoBackendClient();
    try {
      expect(client.defaultDatabase).toBe('default');
      const ref = client.doc('m', 'a');
      expect(ref.db).toBeUndefined();
      const scoped = client.doc('m', 'a', 'app1');
      expect(scoped.db).toBe('app1');
      const q = new Query(client.collection('m', 'app2'));
      expect(q.resolvedDb(client)).toBe('app2');
      client.useDatabase('app1');
      expect(client.doc('m', 'a').db).toBeUndefined();
    } finally {
      client.dispose();
    }
  });
});
