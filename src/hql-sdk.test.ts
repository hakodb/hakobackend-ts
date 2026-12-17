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

describe('hql endpoint client (#60)', () => {
  it('posts named params and returns rows', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([{ id: 'u1', name: 'Alice' }]);
      const rows = await client.hql('SELECT name FROM users WHERE age >= $min', { min: 18 });
      expect(rows).toEqual([{ id: 'u1', name: 'Alice' }]);
      expect(calls[0].url).toContain('/api/hql');
      expect(calls[0].init.method).toBe('POST');
      expect(JSON.parse(calls[0].init.body)).toEqual({
        script: 'SELECT name FROM users WHERE age >= $min',
        params: { min: 18 },
      });
    } finally {
      client.dispose();
    }
  });

  it('posts positional params and db selection', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([{ updated: 1 }]);
      await client.hql("UPDATE users SET age = 31 WHERE name = $1", ['Alice'], 'app2');
      const u = new URL(calls[0].url);
      expect(u.pathname).toContain('/api/hql');
      expect(u.searchParams.get('db')).toBe('app2');
      expect(JSON.parse(calls[0].init.body)).toEqual({
        script: "UPDATE users SET age = 31 WHERE name = $1",
        params: ['Alice'],
      });
    } finally {
      client.dispose();
    }
  });

  it('omits params when not provided', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([]);
      await client.hql('SELECT * FROM users');
      expect(JSON.parse(calls[0].init.body)).toEqual({ script: 'SELECT * FROM users' });
    } finally {
      client.dispose();
    }
  });
});
