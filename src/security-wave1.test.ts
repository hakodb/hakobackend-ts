// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HakoBackendClient,
  buildApiUrl,
  type QuerySnapshot,
} from './client';
import { bindTokenSource, type TokenSource } from './auth';
import { watchSnapshot, type SnapshotHost } from './watch';
import { CollectionReference, HakoBackendQueryDocumentSnapshot, Query } from './client';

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

function source(token: string | null): TokenSource & { emit(): void; set(t: string | null): void } {
  let current = token;
  const cbs = new Set<() => void>();
  return {
    getToken: async () => current,
    subscribe: (cb: () => void) => {
      cbs.add(cb);
      return () => cbs.delete(cb);
    },
    emit: () => cbs.forEach((cb) => cb()),
    set(t) {
      current = t;
      cbs.forEach((cb) => cb());
    },
  };
}

describe('M2: interceptor origin scoping', () => {
  it('attaches to same-origin /api/ but NOT cross-origin /api/', async () => {
    const client = new HakoBackendClient();
    try {
      const src = source('tok-123');
      const seen: Array<[string, any]> = [];
      const realFetch = window.fetch;
      window.fetch = (async (input: any, init?: any) => {
        seen.push([String(input), init]);
        return { ok: true, json: async () => ({}) } as any;
      }) as any;
      try {
        const unbind = bindTokenSource(client, src);
        await fetch('/api/collections/m');
        await fetch('https://third-party.example/api/data');
        expect(new Headers(seen[0][1]?.headers).get('Authorization')).toBe('Bearer tok-123');
        expect(new Headers(seen[1][1]?.headers).get('Authorization')).toBeNull();
        unbind();
      } finally {
        window.fetch = realFetch;
      }
    } finally {
      client.dispose();
    }
  });

  it('honors an explicit Authorization on a Request input (L3) and stops attaching after unbind (L2)', async () => {
    const client = new HakoBackendClient();
    try {
      const src = source('tok-123');
      const realFetch = window.fetch;
      let got: any = null;
      window.fetch = (async (_input: any, init?: any) => {
        got = init;
        return { ok: true, json: async () => ({}) } as any;
      }) as any;
      try {
        const unbind = bindTokenSource(client, src);
        const req = new Request('http://localhost/api/collections/m', {
          headers: { Authorization: 'Bearer explicit' },
        });
        await fetch(req);
        expect(new Headers(got?.headers).get('Authorization')).toBe('Bearer explicit');
        unbind();
        await fetch('/api/collections/m');
        expect(new Headers(got?.headers).get('Authorization')).toBeNull();
      } finally {
        window.fetch = realFetch;
      }
    } finally {
      client.dispose();
    }
  });
});

describe('M3/L4: identity lifecycle', () => {
  it('setIdentity(null) notifies listeners; identical re-set does not', () => {
    const client = new HakoBackendClient();
    try {
      let calls = 0;
      const off = client.onIdentityChange(() => calls++);
      client.setIdentity({ token: 'a' });
      client.setIdentity({ token: 'a' });
      client.setIdentity(null);
      client.setIdentity(null);
      expect(calls).toBe(2);
      off();
    } finally {
      client.dispose();
    }
  });

  it('logout() clears the local identity mirror on success', async () => {
    const client = new HakoBackendClient();
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }) as any),
      );
      client.setIdentity({ token: 'tok' });
      let notified = 0;
      client.onIdentityChange(() => notified++);
      await client.logout();
      expect((client as any).identity).toBeNull();
      expect(notified).toBe(1);
    } finally {
      client.dispose();
    }
  });

  it('watch purges and refetches on identity switch after a successful load', async () => {
    const client = new HakoBackendClient();
    try {
      let calls = 0;
      const listeners: Array<() => void> = [];
      const host: SnapshotHost = {
        getDocs: async () => {
          calls++;
          return {
            docs: [new HakoBackendQueryDocumentSnapshot('d1', { v: calls }, undefined as any)],
            docChanges: () => [],
            empty: false,
            forEach(cb: any) {},
          } as unknown as QuerySnapshot<any>;
        },
        onIdentityChange: (cb) => {
          listeners.push(cb);
          return () => {};
        },
        subscribe: () => () => {},
      };
      const snapshots: QuerySnapshot<any>[] = [];
      const stop = watchSnapshot(
        host,
        new Query(new CollectionReference(client, 'm')),
        'm',
        'default',
        (s) => snapshots.push(s),
        () => {},
      );
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      expect(calls).toBe(1);
      expect(snapshots[snapshots.length - 1]?.docs).toHaveLength(1);
      listeners.forEach((cb) => cb());
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      expect(calls).toBe(2);
      // An empty purge snapshot precedes the refetched one.
      expect(snapshots.some((s) => s.empty && s.docs.length === 0)).toBe(true);
      expect(snapshots[snapshots.length - 1]?.docs).toHaveLength(1);
      stop();
    } finally {
      client.dispose();
    }
  });
});

describe('M4: buildApiUrl segment encoding', () => {
  it('encodes ?, #, backslash and spaces inside segments', () => {
    const url = buildApiUrl('http://x.test', '/api/collections/a?db=evil');
    expect(url.pathname).toContain('a%3Fdb%3Devil');
    expect(url.searchParams.get('db')).toBeNull();
    const url2 = buildApiUrl('http://x.test', '/api/collections/a b\\c#d');
    expect(url2.pathname).toContain('a%20b%5Cc%23d');
  });

  it('rejects dot segments (raw and encoded)', () => {
    expect(() => buildApiUrl('http://x.test', '/api/collections/../../admin')).toThrow();
    expect(() => buildApiUrl('http://x.test', '/api/collections/%2e%2e/admin')).toThrow();
  });

  it('preserves hierarchical collection paths and plain ids', () => {
    const url = buildApiUrl('http://x.test', '/api/collections/posts/123/revisions/r1');
    expect(url.pathname).toBe('/api/collections/posts/123/revisions/r1');
  });
});

describe('L1: register extra cannot override credentials', () => {
  it('id/password win over extra fields', async () => {
    const client = new HakoBackendClient();
    try {
      let body: any = null;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init: any) => {
          body = JSON.parse(init.body);
          return { ok: true, status: 200, json: async () => ({ ok: true }) } as any;
        }),
      );
      await client.register('alice', 's3cret', { id: 'mallory', password: 'pwned', plan: 'pro' });
      expect(body.id).toBe('alice');
      expect(body.password).toBe('s3cret');
      expect(body.plan).toBe('pro');
    } finally {
      client.dispose();
    }
  });
});

describe('silent flag + policyEval (#11/#35 parity)', () => {
  it('silent client constructs and operates without connection logs', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const client = new HakoBackendClient({ silent: true });
      try {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ allowed: true }) }) as any),
        );
        const res = await client.policyEval({ collection: 'docs', method: 'get', uid: 'local:u1' });
        expect(res.allowed).toBe(true);
        expect(log).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
      } finally {
        client.dispose();
      }
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it('policyEval posts the diagnostic body to the admin endpoint', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({
        collection: 'docs', policy: 'docs', method: 'create',
        allowed: true, rule_is_fields: true, strip_fields: [], fields_allowed: true,
      });
      const res = await client.policyEval({
        collection: 'docs', method: 'create', uid: 'local:u1',
        claims: { unit: 'ops' }, data: { unit: 'ops' },
      });
      expect(res.fields_allowed).toBe(true);
      expect(calls[0].url).toContain('/api/admin/policy/eval');
      expect(calls[0].init.method).toBe('POST');
      expect(JSON.parse(calls[0].init.body)).toEqual({
        collection: 'docs', method: 'create', uid: 'local:u1',
        claims: { unit: 'ops' }, data: { unit: 'ops' },
      });
    } finally {
      client.dispose();
    }
  });
});
