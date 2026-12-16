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

describe('cluster admin (#37)', () => {
  it('clusterInfo/clusterHealth/promote wire shapes', async () => {
    const client = new HakoBackendClient();
    try {
      let calls = stubFetch({ members: 2, writer_index: 0, epoch: 3, read_counts: [10, 9], peer_count: 2 });
      const info = await client.clusterInfo();
      expect(info).toEqual({ members: 2, writer_index: 0, epoch: 3, read_counts: [10, 9], peer_count: 2 });
      expect(calls[0].url).toContain('/api/admin/cluster/info');

      calls = stubFetch([{ index: 0, lag_versions: 0, healthy: true }, { index: 1, lag_versions: 12, healthy: true }]);
      const health = await client.clusterHealth('app2');
      expect(health).toHaveLength(2);
      expect(calls[0].url).toContain('/api/admin/cluster/health');
      expect(new URL(calls[0].url).searchParams.get('db')).toBe('app2');

      calls = stubFetch({ epoch: 4 });
      expect(await client.clusterPromote(1)).toEqual({ epoch: 4 });
      expect(calls[0].init.method).toBe('POST');
      expect(JSON.parse(calls[0].init.body)).toEqual({ index: 1 });
    } finally {
      client.dispose();
    }
  });
});

describe('audit read (#159)', () => {
  it('adminAudit passes ev/actor/limit params', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([{ ts: '2026-01-01T00:00:00Z', ev: 'auth.login.ok', login: 'ada' }]);
      const rows = await client.adminAudit({ ev: 'auth.login.ok', actor: 'ada', limit: 50 });
      expect(rows).toHaveLength(1);
      expect(rows[0].ev).toBe('auth.login.ok');
      const u = new URL(calls[0].url);
      expect(u.pathname).toContain('/api/admin/audit');
      expect(u.searchParams.get('ev')).toBe('auth.login.ok');
      expect(u.searchParams.get('actor')).toBe('ada');
      expect(u.searchParams.get('limit')).toBe('50');
    } finally {
      client.dispose();
    }
  });

  it('adminAudit without opts sends no filter params', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([]);
      await client.adminAudit();
      const u = new URL(calls[0].url);
      expect(u.searchParams.get('ev')).toBeNull();
      expect(u.searchParams.get('actor')).toBeNull();
      expect(u.searchParams.get('limit')).toBeNull();
    } finally {
      client.dispose();
    }
  });
});

describe('sparse indexCreate (#157 parity)', () => {
  it('sparse rides the body only when requested', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ success: true });
      await client.indexCreate('items', 'opt', ['opt'], undefined, { unique: true, sparse: true });
      expect(JSON.parse(calls[0].init.body)).toMatchObject({ unique: true, sparse: true });
      await client.indexCreate('items', 'opt2', ['opt2'], undefined, { unique: true });
      expect(JSON.parse(calls[1].init.body)).not.toHaveProperty('sparse');
    } finally {
      client.dispose();
    }
  });
});

describe('SSE stream URL (contract §7)', () => {
  it('collectionStreamUrl carries options/group/token params', () => {
    const client = new HakoBackendClient();
    try {
      const url = client.collectionStreamUrl('posts', {
        options: { filters: [{ field: 'published', op: '==', value: true }], fields: [], orderBy: [] },
        group: 'ui',
        token: 'tok123',
      });
      const u = new URL(url);
      expect(u.pathname).toContain('/api/stream/posts');
      expect(JSON.parse(u.searchParams.get('options')!)).toEqual({
        filters: [{ field: 'published', op: '==', value: true }],
        fields: [],
        orderBy: [],
      });
      expect(u.searchParams.get('group')).toBe('ui');
      expect(u.searchParams.get('token')).toBe('tok123');
      // No EventSource in Node test env → null, no throw.
      expect(client.collectionStream('posts')).toBeNull();
    } finally {
      client.dispose();
    }
  });
});
