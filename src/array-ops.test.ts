import { describe, expect, it } from 'vitest';
import { HakoBackendClient, Query, WhereConstraint } from './client';

describe('element-wise array ops (#48)', () => {
  it('array-contains-all rides the wire as a filter value array', () => {
    const client = new HakoBackendClient();
    try {
      const q = new Query(client.collection('posts'), [
        new WhereConstraint('tags', 'array-contains-all', ['a', 'c']),
      ]);
      expect(q.buildOptions().filters).toEqual([
        { field: 'tags', op: 'array-contains-all', value: ['a', 'c'] },
      ]);
    } finally {
      client.dispose();
    }
  });

  it('array-all rides the wire as an element-predicate object', () => {
    const client = new HakoBackendClient();
    try {
      const q = new Query(client.collection('posts'), [
        new WhereConstraint('scores', 'array-all', { op: '>', value: 0 }),
      ]);
      expect(q.buildOptions().filters).toEqual([
        { field: 'scores', op: 'array-all', value: { op: '>', value: 0 } },
      ]);
    } finally {
      client.dispose();
    }
  });

  it('nested array-all predicates typecheck and serialize', () => {
    const client = new HakoBackendClient();
    try {
      const q = new Query(client.collection('posts'), [
        new WhereConstraint('matrix', 'array-all', {
          op: 'array-all',
          value: { op: '>=', value: 0 },
        }),
      ]);
      expect(q.buildOptions().filters).toEqual([
        {
          field: 'matrix',
          op: 'array-all',
          value: { op: 'array-all', value: { op: '>=', value: 0 } },
        },
      ]);
    } finally {
      client.dispose();
    }
  });
});
