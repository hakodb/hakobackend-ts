import { afterEach, describe, expect, it, vi } from 'vitest';
import { HakoBackendClient } from './client';

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(payload: any, ok = true, status = 200) {
  const calls: Array<{ url: string; init: any }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok, status, json: async () => payload } as any;
    }),
  );
  return calls;
}

describe('index lifecycle (#23)', () => {
  it('indexCreate carries kind/unique only when set', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ success: true, index: { name: 'age' } });
      await client.indexCreate('people', 'age', ['age']);
      expect(JSON.parse(calls[0].init.body)).toEqual({ collection: 'people', name: 'age', fields: ['age'] });
      await client.indexCreate('people', 'fts_body', ['body'], undefined, { kind: 'fts', unique: true });
      expect(JSON.parse(calls[1].init.body)).toEqual({
        collection: 'people', name: 'fts_body', fields: ['body'], kind: 'fts', unique: true,
      });
    } finally {
      client.dispose();
    }
  });

  it('listIndexes/dropIndex hit the indexes endpoint with params', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([{ name: 'age', kind: 'simple' }]);
      const listed = await client.listIndexes('people');
      expect(listed).toEqual([{ name: 'age', kind: 'simple' }]);
      const u1 = new URL(calls[0].url);
      expect(u1.pathname).toBe('/api/indexes');
      expect(u1.searchParams.get('collection')).toBe('people');
      const calls2 = stubFetch({ success: true });
      await client.dropIndex('people', 'age');
      const u2 = new URL(calls2[0].url);
      expect(calls2[0].init.method).toBe('DELETE');
      expect(u2.searchParams.get('collection')).toBe('people');
      expect(u2.searchParams.get('name')).toBe('age');
    } finally {
      client.dispose();
    }
  });
});

describe('engine admin (#23)', () => {
  it('stats/config/ready/collection-stats read endpoints', async () => {
    const client = new HakoBackendClient();
    try {
      let calls = stubFetch({ stats: { t_count: 2 } });
      const s = await client.engineStats();
      expect(s).toEqual({ stats: { t_count: 2 } });
      expect(calls[0].url).toContain('/api/admin/engine/stats');
      calls = stubFetch({ durability: 'interval' });
      await client.effectiveConfig();
      expect(calls[0].url).toContain('/api/admin/engine/effective-config');
      calls = stubFetch({ ready: true });
      expect((await client.indexesReady()).ready).toBe(true);
      expect(calls[0].url).toContain('/api/admin/engine/indexes-ready');
      calls = stubFetch({ collection: 'people', doc_count: 2 });
      const cs = await client.collectionStats('people');
      expect(cs.doc_count).toBe(2);
      expect(new URL(calls[0].url).searchParams.get('collection')).toBe('people');
    } finally {
      client.dispose();
    }
  });

  it('collection lifecycle + maintenance post bodies', async () => {
    const client = new HakoBackendClient();
    try {
      let calls = stubFetch({ collections_dropped: ['people'] });
      await client.dropCollection('people');
      expect(calls[0].url).toContain('/api/admin/collection/drop');
      expect(JSON.parse(calls[0].init.body)).toEqual({ collection: 'people' });

      calls = stubFetch({ moved: 2 });
      const renamed = await client.renameCollection('people', 'folks');
      expect(renamed).toEqual({ moved: 2 });
      expect(JSON.parse(calls[0].init.body)).toEqual({ collection: 'people', new: 'folks' });

      calls = stubFetch({ purged: 1 });
      await client.resetCollection('folks');
      expect(calls[0].url).toContain('/api/admin/collection/reset');

      calls = stubFetch({ success: true, dest: '/backup/out' });
      await client.backup('/backup/out');
      expect(calls[0].url).toContain('/api/admin/backup');
      expect(JSON.parse(calls[0].init.body)).toEqual({ dest: '/backup/out' });

      calls = stubFetch({ success: true });
      await client.compact();
      expect(JSON.parse(calls[0].init.body)).toEqual({});
      await client.compact('folks');
      expect(JSON.parse(calls[1].init.body)).toEqual({ collection: 'folks' });

      calls = stubFetch({ success: true });
      await client.vacuum('folks');
      expect(calls[0].url).toContain('/api/admin/vacuum');
      await client.flush();
      expect(calls[1].url).toContain('/api/admin/flush');
      expect(calls[1].init.method).toBe('POST');
    } finally {
      client.dispose();
    }
  });
});

describe('admin user attrs (#249)', () => {
  it('PATCHes /api/admin/users/{id}/attrs with the attrs body', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ uid: 'local:alice', attrs: { role: 'admin' } });
      const res = await client.adminSetUserAttrs('alice', { role: 'admin' });
      expect(res).toEqual({ uid: 'local:alice', attrs: { role: 'admin' } });
      const u = new URL(calls[0].url);
      expect(u.pathname).toBe('/api/admin/users/alice/attrs');
      expect(calls[0].init.method).toBe('PATCH');
      expect(JSON.parse(calls[0].init.body)).toEqual({ role: 'admin' });
      // uid-form id and a clearing empty string pass through untouched
      // (apiUrl percent-encodes the colon; the server decodes it).
      await client.adminSetUserAttrs('local:alice', { role: '' });
      expect(new URL(calls[1].url).pathname).toBe('/api/admin/users/local%3Aalice/attrs');
      expect(JSON.parse(calls[1].init.body)).toEqual({ role: '' });
    } finally {
      client.dispose();
    }
  });
});
