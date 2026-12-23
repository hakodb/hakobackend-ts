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

describe('bulk mutation (#22)', () => {
  it('patchWhere posts filters + patch and returns matched/applied', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ matched: 2, applied: 2 });
      const res = await client.patchWhere('people', [{ field: 'age', op: '>', value: 15 }], { flag: true });
      expect(res).toEqual({ matched: 2, applied: 2 });
      expect(calls[0].url).toContain('/api/patch-where/people');
      expect(JSON.parse(calls[0].init.body)).toEqual({
        options: { filters: [{ field: 'age', op: '>', value: 15 }], fields: [], orderBy: [] },
        patch: { flag: true },
      });
    } finally {
      client.dispose();
    }
  });

  it('deleteWhere posts filters to the bulk endpoint', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ matched: 1, applied: 1 });
      const res = await client.deleteWhere('people', [{ field: 'name', op: '==', value: 'bob' }]);
      expect(res.applied).toBe(1);
      expect(calls[0].url).toContain('/api/delete-where/people');
      expect(JSON.parse(calls[0].init.body).options.filters).toEqual([{ field: 'name', op: '==', value: 'bob' }]);
    } finally {
      client.dispose();
    }
  });
});

describe('aggregates min/max/groupBy (#22)', () => {
  it('getMin/getMax send min/max aggregation types', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ min_age: 5, count_count: 3 });
      const res = await client.getMinFromServer(client.collection('people'), 'age');
      expect(JSON.parse(calls[0].init.body).aggregations).toEqual([{ type: 'min', field: 'age' }]);
      expect(res.data()).toEqual({ min_age: 5, count_count: 3 });
      expect(res.count).toBe(3);
      stubFetch({ max_age: 30, count_count: 3 });
      const res2 = await client.getMaxFromServer(client.collection('people'), 'age');
      expect(res2.data()).toEqual({ max_age: 30, count_count: 3 });
    } finally {
      client.dispose();
    }
  });

  it('groupByAggregate sends group_by and returns the rows array', async () => {
    const client = new HakoBackendClient();
    try {
      const rows = [{ key: 'x', count: 2, sum_age: 40, count_distinct_age: 2 }, { key: null, count: 1, sum_age: 7, count_distinct_age: 1 }];
      const calls = stubFetch(rows);
      const res = await client.groupByAggregate(client.collection('people'), 'cat', [
        { type: 'count' },
        { type: 'sum', field: 'age' },
        { type: 'count_distinct', field: 'age' },
      ]);
      expect(res).toEqual(rows);
      const body = JSON.parse(calls[0].init.body);
      expect(body.group_by).toBe('cat');
      expect(body.aggregations).toEqual([{ type: 'count' }, { type: 'sum', field: 'age' }, { type: 'count_distinct', field: 'age' }]);
    } finally {
      client.dispose();
    }
  });
});

describe('explain + expand (#22)', () => {
  it('explain posts options and returns the report', async () => {
    const client = new HakoBackendClient();
    try {
      const report = { collection: 'people', scan: 'index', collection_rows: 3 };
      const calls = stubFetch(report);
      const res = await client.explain('people', {
        filters: [{ field: 'age', op: '==', value: 1 }],
        fields: [],
        orderBy: [],
      });
      expect(res).toEqual(report);
      expect(calls[0].url).toContain('/api/explain/people');
      expect(JSON.parse(calls[0].init.body).options.filters).toEqual([
        { field: 'age', op: '==', value: 1 },
      ]);
    } finally {
      client.dispose();
    }
  });

  it('getDoc/getDocs append ?expand= only when requested', async () => {
    const client = new HakoBackendClient();
    try {
      const docPayload = {
        id: 'p1',
        author: { __ref__: 'people/u1' },
        author__doc: { id: 'u1', name: 'Ann' },
      };
      const calls = stubFetch(docPayload);
      const snap = await client.getDoc(client.doc('posts', 'p1'), { expand: ['author'] });
      expect(new URL(calls[0].url).searchParams.get('expand')).toBe('author');
      expect(snap.data()).toMatchObject({ author__doc: { id: 'u1', name: 'Ann' } });
      const calls2 = stubFetch([docPayload]);
      const list = await client.getDocs(client.collection('posts'), { expand: ['author'] });
      expect(new URL(calls2[0].url).searchParams.get('expand')).toBe('author');
      expect(list.docs[0].data()).toMatchObject({ author__doc: { name: 'Ann' } });
      const calls3 = stubFetch([docPayload]);
      await client.getDocs(client.collection('posts'));
      expect(new URL(calls3[0].url).searchParams.get('expand')).toBeNull();
    } finally {
      client.dispose();
    }
  });
});
