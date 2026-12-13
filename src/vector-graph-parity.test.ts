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

describe('vector parity (#21)', () => {
  it('vectorIndexCreate carries HNSW opts + inner_product only when set', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ success: true, ready: false });
      await client.vectorIndexCreate('pts', 'emb', 2, 'inner_product', undefined, true, { m: 16, efConstruction: 48, efSearch: 64 });
      expect(JSON.parse(calls[0].init.body)).toEqual({
        collection: 'pts', field: 'emb', dim: 2, metric: 'inner_product', binary_stage1: true, m: 16, ef_construction: 48, ef_search: 64,
      });
      await client.vectorIndexCreate('pts', 'emb', 2);
      expect(JSON.parse(calls[1].init.body)).toEqual({
        collection: 'pts', field: 'emb', dim: 2, metric: 'cosine', binary_stage1: false,
      });
    } finally {
      client.dispose();
    }
  });

  it('vectorSearch sends filters + max_distance only when provided', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([{ id: 'b', score: 0.1, doc: {} }]);
      const hits = await client.vectorSearch('pts', 'emb', [1, 0], 5, 'cosine', undefined, {
        filters: { filters: [{ field: 'cat', op: '==', value: 'x' }], fields: [], orderBy: [] },
        maxDistance: 0.5,
      });
      expect(hits[0].id).toBe('b');
      const body = JSON.parse(calls[0].init.body);
      expect(body.max_distance).toBe(0.5);
      expect(body.filters.filters).toEqual([{ field: 'cat', op: '==', value: 'x' }]);
      await client.vectorSearch('pts', 'emb', [1, 0]);
      const plain = JSON.parse(calls[1].init.body);
      expect(plain).not.toHaveProperty('filters');
      expect(plain).not.toHaveProperty('max_distance');
    } finally {
      client.dispose();
    }
  });

  it('hybridSearch forwards admission filters', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([]);
      await client.hybridSearch('pts', 'body', 'fox', 'emb', [1, 0], 10, 0, undefined, {
        filters: { filters: [{ field: 'cat', op: '==', value: 'x' }], fields: [], orderBy: [] },
      });
      expect(JSON.parse(calls[0].init.body).filters.filters).toEqual([{ field: 'cat', op: '==', value: 'x' }]);
    } finally {
      client.dispose();
    }
  });

  it('vectorSearchText posts text (filters/max_distance only when set)', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([{ id: 'b', score: 0.1, doc: {} }]);
      const hits = await client.vectorSearchText('pts', 'emb', 'brown fox', 5, 'cosine', undefined, {
        filters: { filters: [{ field: 'cat', op: '==', value: 'x' }], fields: [], orderBy: [] },
        maxDistance: 0.5,
      });
      expect(hits[0].id).toBe('b');
      expect(calls[0].url).toContain('/api/vector-search-text/pts');
      const body = JSON.parse(calls[0].init.body);
      expect(body).toMatchObject({ field: 'emb', text: 'brown fox', k: 5, metric: 'cosine', max_distance: 0.5 });
      expect(body.filters.filters).toEqual([{ field: 'cat', op: '==', value: 'x' }]);
      await client.vectorSearchText('pts', 'emb', 'brown fox');
      const plain = JSON.parse(calls[1].init.body);
      expect(plain).not.toHaveProperty('filters');
      expect(plain).not.toHaveProperty('max_distance');
    } finally {
      client.dispose();
    }
  });

  it('hybridSearchText posts text_field/text/vec_field (+filters)', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([]);
      await client.hybridSearchText('pts', 'body', 'quick fox', 'emb', 10, 60, undefined, {
        filters: { filters: [{ field: 'cat', op: '==', value: 'x' }], fields: [], orderBy: [] },
      });
      expect(calls[0].url).toContain('/api/hybrid-search-text/pts');
      const body = JSON.parse(calls[0].init.body);
      expect(body).toMatchObject({ text_field: 'body', text: 'quick fox', vec_field: 'emb', k: 10, rrf_k: 60 });
      expect(body.filters.filters).toEqual([{ field: 'cat', op: '==', value: 'x' }]);
    } finally {
      client.dispose();
    }
  });

  it('vectorSearchBatch + vectorIndexReady hit their endpoints', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch([[{ id: 'a' }], [{ id: 'b' }]]);
      const res = await client.vectorSearchBatch('pts', 'emb', [[1, 0], new Float32Array([0, 1])], 1, 'l2');
      expect(res).toEqual([[{ id: 'a' }], [{ id: 'b' }]]);
      expect(calls[0].url).toContain('/api/vector-search-batch/pts');
      expect(JSON.parse(calls[0].init.body).queries).toEqual([[1, 0], [0, 1]]);
      const calls2 = stubFetch({ collection: 'pts', field: 'emb', ready: true });
      const ready = await client.vectorIndexReady('pts', 'emb');
      expect(ready.ready).toBe(true);
      const url = new URL(calls2[0].url);
      expect(url.pathname).toBe('/api/vector-index');
      expect(url.searchParams.get('collection')).toBe('pts');
      expect(url.searchParams.get('field')).toBe('emb');
    } finally {
      client.dispose();
    }
  });
});

describe('graph parity (#21)', () => {
  it('traverseSearch sends predicates + include flags, returns path/via', async () => {
    const client = new HakoBackendClient();
    try {
      const payload = [{ collection: 'g', id: 'c', depth: 2, cost: 2, doc: {}, path: ['g/a', 'g/b', 'g/c'], via: [null, 'rel/e1'] }];
      const calls = stubFetch(payload);
      const hits = await client.traverseSearch('g', 'a', 'outgoing', null, 10, 100, 'rel', 'w', undefined, {
        nodeMatch: { field: 'cat', value: 'keep' },
        edgeType: { value: 'follows' },
        includePath: true,
        includeVia: true,
      });
      expect(hits[0].path).toEqual(['g/a', 'g/b', 'g/c']);
      const body = JSON.parse(calls[0].init.body);
      expect(body.node_match).toEqual({ field: 'cat', value: 'keep' });
      expect(body.edge_type).toEqual({ value: 'follows' });
      expect(body.include_path).toBe(true);
      expect(body.include_via).toBe(true);
      expect(body.via).toBe('rel');
      expect(body.weight).toBe('w');
    } finally {
      client.dispose();
    }
  });

  it('simplePaths + graphAnalysis + subgraph projectFields wire shapes', async () => {
    const client = new HakoBackendClient();
    try {
      let calls = stubFetch([{ collection: 'g', id: 'c', depth: 2, cost: 3, doc: {}, path: ['g/a', 'g/c'] }]);
      const hits = await client.simplePaths('g', 'a', 'outgoing', null, 10, 100, null, null, undefined, { includePath: true });
      expect(calls[0].url).toContain('/api/simple-paths/g');
      expect(hits[0].path).toEqual(['g/a', 'g/c']);

      calls = stubFetch({ components: [['g/a', 'g/b']] });
      const comps = await client.graphAnalysis('g', 'components', { direction: 'both' });
      expect(comps.components).toEqual([['g/a', 'g/b']]);
      expect(calls[0].url).toContain('/api/graph-analysis/g');
      expect(JSON.parse(calls[0].init.body)).toMatchObject({ analysis: 'components', direction: 'both' });

      calls = stubFetch({ nodes: [{ id: 'a', doc: { cat: 'keep' } }], edges: [] });
      const sub = await client.subgraph('g', 'a', { projectFields: ['cat'] });
      expect(JSON.parse(calls[0].init.body).project_fields).toEqual(['cat']);
      expect(sub.nodes[0].doc).toEqual({ cat: 'keep' });
    } finally {
      client.dispose();
    }
  });
});
