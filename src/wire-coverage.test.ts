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
      return {
        ok,
        status,
        json: async () => payload,
        blob: async () => new Blob(['x'], { type: 'text/plain' }),
      } as any;
    }),
  );
  return calls;
}

describe('CRUD wire shapes', () => {
  it('setDoc PUT, addDoc POST, updateDoc PATCH, deleteDoc force flag', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ ok: true });
      await client.setDoc(client.doc('m', 'a'), { v: 1 });
      expect(calls[0].url).toContain('/api/collections/m/a');
      expect(calls[0].init.method).toBe('PUT');
      expect(JSON.parse(calls[0].init.body)).toEqual({ v: 1 });
      await client.setDoc(client.doc('m', 'a'), { v: 2 }, { merge: true });
      expect(calls[1].init.method).toBe('PATCH');
      await client.addDoc(client.collection('m'), { v: 3 });
      expect(calls[2].url).toContain('/api/collections/m');
      expect(calls[2].init.method).toBe('POST');
      await client.updateDoc(client.doc('m', 'a'), { v: 4 });
      expect(calls[3].init.method).toBe('PATCH');
      await client.deleteDoc(client.doc('m', 'a'), { force: true });
      expect(calls[4].init.method).toBe('DELETE');
      expect(new URL(calls[4].url).searchParams.get('mode')).toBe('force');
      await client.deleteDoc(client.doc('m', 'a'));
      expect(new URL(calls[5].url).searchParams.get('mode')).toBeNull();
    } finally {
      client.dispose();
    }
  });

  it('listCollections/createCollection/getSystemInfo/collectionGroup', async () => {
    const client = new HakoBackendClient();
    try {
      let calls = stubFetch(['a', 'b']);
      expect(await client.listCollections()).toEqual(['a', 'b']);
      expect(calls[0].url).toContain('/api/collections');
      calls = stubFetch({ name: 'x' });
      await client.createCollection('x');
      expect(calls[0].init.method).toBe('POST');
      expect(JSON.parse(calls[0].init.body)).toEqual({ name: 'x' });
      calls = stubFetch({ status: 'ok', db: 'hakodb' });
      expect(await client.getSystemInfo()).toEqual({ status: 'ok', type: 'hakodb' });
      expect(calls[0].url).toContain('/api/health');
      calls = stubFetch([]);
      await client.getDocs(client.collectionGroup('posts'));
      expect(calls[0].url).toContain('/api/collectionGroup/posts');
    } finally {
      client.dispose();
    }
  });
});

describe('batch + transaction wire shapes', () => {
  it('writeBatch commit posts set/update/delete operations', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([{ id: 'a', success: true }]);
      const b = client.writeBatch();
      b.set(client.doc('m', 'a'), { v: 1 });
      b.update(client.doc('m', 'a'), { v: 2 });
      b.delete(client.doc('m', 'a'));
      await b.commit();
      expect(calls[0].url).toContain('/api/batch');
      const body = JSON.parse(calls[0].init.body);
      expect(body.operations).toEqual([
        { type: 'set', collection: 'm', id: 'a', data: { v: 1 }, options: {} },
        { type: 'update', collection: 'm', id: 'a', data: { v: 2 } },
        { type: 'delete', collection: 'm', id: 'a' },
      ]);
    } finally {
      client.dispose();
    }
  });

  it('runTransaction records get/set/delete and returns the fn result', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([{ success: true }]);
      // tx.get does an immediate getDoc — the stub serves a doc body.
      const result = await client.runTransaction(async (tx) => {
        const snap = await tx.get(client.doc('m', 'a'));
        tx.set(client.doc('m', 'b'), { v: 9 });
        tx.delete(client.doc('m', 'c'));
        return snap.exists;
      });
      expect(result).toBe(true);
      const txCall = calls.find((c) => c.url.includes('/api/transaction'))!;
      const body = JSON.parse(txCall.init.body);
      expect(body.operations.map((o: any) => o.type)).toEqual(['get', 'set', 'delete']);
      expect(body.operations[1]).toMatchObject({ collection: 'm', id: 'b', data: { v: 9 } });
    } finally {
      client.dispose();
    }
  });
});

describe('aggregates count wire (#25 coverage)', () => {
  it('getCountFromServer sends count aggregation, reads count_count', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ count_count: 7 });
      const res = await client.getCountFromServer(client.collection('m'));
      expect(JSON.parse(calls[0].init.body).aggregations).toEqual([{ type: 'count' }]);
      expect(res.data()).toEqual({ count_count: 7 });
      expect(res.count).toBe(7);
    } finally {
      client.dispose();
    }
  });
});

describe('auth BFF wire (#24/#25)', () => {
  it('register/login/logout/me/refresh bodies + githubLoginUrl', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ access_token: 'tok' });
      await client.register('u1', 'pw123456', { nick: 'U' });
      expect(calls[0].url).toContain('/api/auth/register');
      expect(JSON.parse(calls[0].init.body)).toEqual({ id: 'u1', password: 'pw123456', nick: 'U' });
      await client.login('u1', 'pw123456');
      expect(JSON.parse(calls[1].init.body)).toEqual({ id: 'u1', password: 'pw123456' });
      await client.logout();
      expect(calls[2].init.method).toBe('POST');
      await client.me();
      expect(calls[3].url).toContain('/api/auth/me');
      await client.refresh();
      expect(calls[4].url).toContain('/api/auth/refresh');
      expect(calls[4].init.body).toBeUndefined();
      await client.refresh('r-tok');
      expect(JSON.parse(calls[5].init.body)).toEqual({ refresh_token: 'r-tok' });
      expect(client.githubLoginUrl()).toContain('/api/auth/github/login');
    } finally {
      client.dispose();
    }
  });
});

describe('managed files wire (#25 coverage)', () => {
  it('upload multipart, download blob, delete, sign', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ id: 'f1', file: { name: 'a.txt' } });
      const up = await client.uploadFile('media', 'f1', new Blob(['hi'], { type: 'text/plain' }), { fileName: 'a.txt' });
      expect(up.id).toBe('f1');
      expect(calls[0].url).toContain('/api/files/media/f1');
      expect(calls[0].init.body).toBeInstanceOf(FormData);
      expect((calls[0].init.body as FormData).get('file')).toBeTruthy();

      const dl = await client.downloadFile('media', 'f1');
      expect(dl).toBeInstanceOf(Blob);
      expect(calls[1].init.method ?? 'GET').toBe('GET');

      const dcalls = stubFetch({ ok: true });
      await client.deleteFile('media', 'f1');
      expect(dcalls[0].init.method).toBe('DELETE');
      expect(dcalls[0].url).toContain('/api/files/media/f1');

      const calls3 = stubFetch({ url: '/api/files/media/f1?exp=1&sig=x', exp: 1 });
      const signed = await client.signFile('media', 'f1', 60);
      expect(signed.exp).toBe(1);
      expect(calls3[0].url).toContain('sign=60');
    } finally {
      client.dispose();
    }
  });

  it('batch upload appends one part per file', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([{ id: 'a' }, { id: 'b' }]);
      await client.uploadFiles('media', [new Blob(['1']), new Blob(['2'])], { fileName: (i) => `f${i}.bin` });
      const form = calls[0].init.body as FormData;
      expect(form.getAll('file')).toHaveLength(2);
      expect(calls[0].url).toContain('/api/files/media');
    } finally {
      client.dispose();
    }
  });
});
