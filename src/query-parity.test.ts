import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CursorConstraint,
  ElemMatchConstraint,
  HakoBackendClient,
  LimitConstraint,
  NotGroupConstraint,
  RequireIndexConstraint,
  OffsetConstraint,
  OrGroupConstraint,
  OrderByConstraint,
  Query,
  UseIndexConstraint,
  WhereConstraint,
} from './client';

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(payload: any = []) {
  const calls: Array<{ url: string; init: any }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => payload } as any;
    }),
  );
  return calls;
}

function optionsOf(call: { url: string }) {
  return JSON.parse(new URL(call.url).searchParams.get('options')!);
}

describe('query parity (#20)', () => {
  it('passes the newer filter ops through verbatim', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([]);
      const q = new Query(client.collection('m'), [
        new WhereConstraint('a', 'not-in', [1, 2]),
        new WhereConstraint('b', 'between', [1, 5]),
        new WhereConstraint('c', 'is-null', null),
        new WhereConstraint('d', 'like', 'h%o'),
        new WhereConstraint('e', 'ends-with', 'world'),
        new WhereConstraint('f', 'match', 'quick fox'),
      ]);
      await client.getDocs(q);
      const opts = optionsOf(calls[0]);
      expect(opts.filters).toEqual([
        { field: 'a', op: 'not-in', value: [1, 2] },
        { field: 'b', op: 'between', value: [1, 5] },
        { field: 'c', op: 'is-null', value: null },
        { field: 'd', op: 'like', value: 'h%o' },
        { field: 'e', op: 'ends-with', value: 'world' },
        { field: 'f', op: 'match', value: 'quick fox' },
      ]);
    } finally {
      client.dispose();
    }
  });

  it('serializes offset, or/not groups, elemMatch, and composite cursors', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([]);
      const q = new Query(client.collection('m'), [
        new OrderByConstraint('age', 'asc'),
        new OrderByConstraint('name', 'desc'),
        new LimitConstraint(10),
        new OffsetConstraint(5),
        new OrGroupConstraint([
          { field: 'age', op: '>', value: 25 },
          { field: 'name', op: '==', value: 'b' },
        ]),
        new NotGroupConstraint([{ field: 'age', op: '>=', value: 20 }]),
        new ElemMatchConstraint('tags', [{ field: 'sku', op: '==', value: 'x1' }]),
        new CursorConstraint('startAfter', [20, 'b']),
      ]);
      await client.getDocs(q);
      const opts = optionsOf(calls[0]);
      expect(opts.offset).toBe(5);
      expect(opts.limit).toBe(10);
      expect(opts.or_groups).toEqual([
        [
          { field: 'age', op: '>', value: 25 },
          { field: 'name', op: '==', value: 'b' },
        ],
      ]);
      expect(opts.not_groups).toEqual([[{ field: 'age', op: '>=', value: 20 }]]);
      expect(opts.elem_match).toEqual([
        { field: 'tags', filters: [{ field: 'sku', op: '==', value: 'x1' }] },
      ]);
      expect(opts.startAfter).toEqual([20, 'b']);
      expect(opts.orderBy).toEqual([
        { field: 'age', direction: 'asc' },
        { field: 'name', direction: 'desc' },
      ]);
    } finally {
      client.dispose();
    }
  });

  it('passes index hints through verbatim (#257)', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([]);
      const q = new Query(client.collection('m'), [
        new WhereConstraint('a', '==', 1),
        new UseIndexConstraint('idx_a'),
        new RequireIndexConstraint('idx_a'),
      ]);
      await client.getDocs(q);
      const opts = optionsOf(calls[0]);
      expect(opts.use_index).toBe('idx_a');
      expect(opts.require_index).toBe('idx_a');
    } finally {
      client.dispose();
    }
  });

  it('omits complex keys when unused (plain queries byte-identical)', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([]);
      await client.getDocs(new Query(client.collection('m'), [new WhereConstraint('a', '==', 1)]));
      const opts = optionsOf(calls[0]);
      expect(Object.keys(opts).sort()).toEqual(['fields', 'filters', 'orderBy']);
    } finally {
      client.dispose();
    }
  });
});
