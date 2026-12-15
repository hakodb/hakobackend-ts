import { afterEach, describe, expect, it, vi } from 'vitest';
import { HakoBackendClient, NotOrGroupConstraint, Query } from './client';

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

describe('join (#39)', () => {
  it('join posts spec + default options and returns rows', async () => {
    const client = new HakoBackendClient();
    try {
      const rows = [{ outer: { id: 'p1', author: 'a1' }, inner: { id: 'a1', name: 'Ada' } }];
      const calls = stubFetch(rows);
      const res = await client.join('posts', { collection: 'authors', on_outer: 'author' });
      expect(res).toEqual(rows);
      expect(calls[0].url).toContain('/api/join/posts');
      expect(calls[0].init.method).toBe('POST');
      expect(JSON.parse(calls[0].init.body)).toEqual({
        options: { filters: [], fields: [], orderBy: [] },
        join: { collection: 'authors', on_outer: 'author' },
      });
    } finally {
      client.dispose();
    }
  });

  it('join passes explicit options and hash spec through', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([]);
      await client.join(
        'posts',
        { collection: 'cities', on_outer: 'city', on_inner: 'name', mode: 'hash', fields: ['name'] },
        { options: { filters: [{ field: 'published', op: '==', value: true }], fields: [], orderBy: [], limit: 5 } },
      );
      const body = JSON.parse(calls[0].init.body);
      expect(body.options.limit).toBe(5);
      expect(body.join).toEqual({ collection: 'cities', on_outer: 'city', on_inner: 'name', mode: 'hash', fields: ['name'] });
    } finally {
      client.dispose();
    }
  });
});

describe('collection schemas (#39)', () => {
  const schema = {
    fields: [
      { name: 'nip', kind: 'string' as const, required: true },
      { name: 'age', kind: 'int' as const, default: 0 },
    ],
  };

  it('setSchema PUTs the declaration and returns the stored schema', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ success: true, schema });
      expect(await client.setSchema('users', schema)).toEqual(schema);
      expect(calls[0].url).toContain('/api/schema/users');
      expect(calls[0].init.method).toBe('PUT');
      expect(JSON.parse(calls[0].init.body)).toEqual(schema);
    } finally {
      client.dispose();
    }
  });

  it('getSchema returns the schema, and null on 404', async () => {
    const client = new HakoBackendClient();
    try {
      let calls = stubFetch(schema);
      expect(await client.getSchema('users')).toEqual(schema);
      expect(calls[0].url).toContain('/api/schema/users');
      calls = stubFetch({ error: 'no schema for collection' }, false, 404);
      expect(await client.getSchema('users')).toBeNull();
    } finally {
      client.dispose();
    }
  });

  it('clearSchema DELETEs and listSchemas GETs the enumeration', async () => {
    const client = new HakoBackendClient();
    try {
      let calls = stubFetch({ success: true });
      expect(await client.clearSchema('users')).toEqual({ success: true });
      expect(calls[0].init.method).toBe('DELETE');
      calls = stubFetch(['users', 'posts']);
      expect(await client.listSchemas()).toEqual(['users', 'posts']);
      expect(calls[0].url).toContain('/api/schemas');
    } finally {
      client.dispose();
    }
  });
});

describe('not_or_groups + ready (#39)', () => {
  it('NotOrGroupConstraint lands in buildOptions as not_or_groups', () => {
    const client = new HakoBackendClient();
    try {
      const q = new Query(client.collection('posts'), [
        new NotOrGroupConstraint([
          { field: 'age', op: '>=', value: 25 },
          { field: 'name', op: '==', value: 'y' },
        ]),
      ]);
      expect(q.buildOptions().not_or_groups).toEqual([
        [
          { field: 'age', op: '>=', value: 25 },
          { field: 'name', op: '==', value: 'y' },
        ],
      ]);
    } finally {
      client.dispose();
    }
  });

  it('ready resolves true/false from the probe and never throws', async () => {
    const client = new HakoBackendClient();
    try {
      let calls = stubFetch({ ready: true });
      expect(await client.ready()).toBe(true);
      expect(calls[0].url).toContain('/api/ready');
      stubFetch({ ready: false }, false, 503);
      expect(await client.ready()).toBe(false);
    } finally {
      client.dispose();
    }
  });
});
