import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { HakoBackendClient, Protocol } from './client';
import { SHAPES } from './contract-shapes.fixture';

/**
 * The contract guard (#62).
 *
 * `contract-shapes.fixture.ts` holds the server's **real** response
 * shapes — measured against a live server by `parity-live.test.ts`,
 * never hand-written. This suite binds the SDK's declared types to that
 * fixture in two directions:
 *
 *  - **compile time** (`npm run typecheck`): the declared type's keys
 *    must equal the measured keys. A surface that drifts back to `any`,
 *    or a type that names a key the server never sends, fails here.
 *  - **run time**: the SDK must return the server's payload verbatim
 *    (no silent reshaping) and call the documented path.
 *
 * When the server changes a shape: re-run the live probe (it
 * regenerates the fixture), then update the declared type to match. Do
 * not edit the fixture by hand — a hand-edited fixture is a guess, and
 * removing guesses is the whole point of this effort.
 */

/** The keys of a declared type, as a literal union. */
type KeysOf<T> = Extract<keyof T, string>;

/** The measured keys of one fixture surface, as a literal union. */
type MeasuredKeys<K extends keyof typeof SHAPES> = (typeof SHAPES)[K]['keys'][number];

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(payload: unknown) {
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

/** A sample value for one measured JSON type. */
function sampleValue(type: string): unknown {
  switch (type) {
    case 'string': return 'x';
    case 'number': return 1;
    case 'boolean': return true;
    case 'null': return null;
    case 'array': return [];
    case 'object': return {};
    default: return undefined;
  }
}

/** A sample payload synthesized from a measured shape. */
function sampleFor(name: keyof typeof SHAPES): unknown {
  const shape = SHAPES[name] as { keys: readonly string[]; types: Record<string, string>; array?: { element_keys: readonly string[]; element_types: Record<string, string> } };
  if (shape.array) {
    const element = Object.fromEntries(
      shape.array.element_keys.map((k) => [k, sampleValue(shape.array!.element_types[k])]),
    );
    return [element];
  }
  return Object.fromEntries(shape.keys.map((k) => [k, sampleValue(shape.types[k])]));
}

describe('the declared types vs the measured server shapes', () => {
  it('the methods return the pinned types (not `any`, not a look-alike)', () => {
    const c = new HakoBackendClient();
    try {
      // `.returns` inspects the method type — it never calls the method,
      // so no request leaves the test.
      expectTypeOf(c.reload).returns.toEqualTypeOf<Promise<Protocol.ReloadResult>>();
      expectTypeOf(c.adminConfig).returns.toEqualTypeOf<Promise<Protocol.AdminConfig>>();
      expectTypeOf(c.engineStats).returns.toEqualTypeOf<Promise<Protocol.EngineStats>>();
      expectTypeOf(c.effectiveConfig).returns.toEqualTypeOf<Promise<Protocol.EffectiveConfig>>();
      expectTypeOf(c.collectionStats).returns.toEqualTypeOf<Promise<Protocol.CollectionStats>>();
      expectTypeOf(c.flush).returns.toEqualTypeOf<Promise<Protocol.SuccessResult>>();
      expectTypeOf(c.compact).returns.toEqualTypeOf<Promise<Protocol.SuccessResult>>();
      expectTypeOf(c.vacuum).returns.toEqualTypeOf<Promise<Protocol.SuccessResult>>();
      expectTypeOf(c.backup).returns.toEqualTypeOf<Promise<Protocol.BackupResult>>();
      expectTypeOf(c.dropCollection).returns.toEqualTypeOf<Promise<Protocol.DropCollectionReport>>();
      expectTypeOf(c.renameCollection).returns.toEqualTypeOf<Promise<Protocol.RenameCollectionReport>>();
      expectTypeOf(c.putBackendSection).returns.toEqualTypeOf<Promise<Protocol.BackendSectionWrite>>();
      expectTypeOf(c.deleteBackendSection).returns.toEqualTypeOf<Promise<Protocol.BackendSectionDelete>>();
      expectTypeOf(c.indexCreate).returns.toEqualTypeOf<Promise<Protocol.IndexCreateResult>>();
      expectTypeOf(c.listIndexes).returns.toEqualTypeOf<Promise<Protocol.IndexDefinition[]>>();
      expectTypeOf(c.hql).returns.toEqualTypeOf<Promise<Protocol.HqlRow[]>>();
      expectTypeOf(c.groupByAggregate).returns.toEqualTypeOf<Promise<Protocol.AggregateRow[]>>();
      expectTypeOf(c.getCountFromServer).returns.toEqualTypeOf<Promise<Protocol.AggregateResult>>();
    } finally {
      c.dispose();
    }
  });

  it('reload: the server\'s shape — there is no `success` key', () => {
    expectTypeOf<KeysOf<Protocol.ReloadResult>>().toEqualTypeOf<MeasuredKeys<'reload'>>();
    expectTypeOf<Protocol.ReloadResult['ok']>().toEqualTypeOf<boolean>();
    expectTypeOf<Protocol.ReloadResult['message']>().toEqualTypeOf<string>();
    expectTypeOf<Protocol.ReloadResult['applied']>().toEqualTypeOf<string[]>();
    expectTypeOf<Protocol.ReloadResult['requires_restart']>().toEqualTypeOf<string[]>();
    expectTypeOf<Protocol.ReloadResult['watched']>().toEqualTypeOf<string[]>();
    // The old declaration promised `success`; the server never sent it.
    expectTypeOf<Protocol.ReloadResult>().not.toHaveProperty('success');
  });

  it('the admin + engine surfaces', () => {
    expectTypeOf<KeysOf<Protocol.AdminConfig>>().toEqualTypeOf<MeasuredKeys<'adminConfig'>>();
    expectTypeOf<Protocol.AdminConfig['config_path']>().toEqualTypeOf<string>();
    expectTypeOf<Protocol.AdminConfig['source']>().toEqualTypeOf<string>();
    expectTypeOf<Protocol.AdminConfig['config']>().toEqualTypeOf<Record<string, unknown>>();
    expectTypeOf<Protocol.AdminConfig['secrets']['service_keys']>().toEqualTypeOf<number>();
    expectTypeOf<Protocol.AdminConfig['secrets']['file_sign_secret']>().toEqualTypeOf<string>();
    expectTypeOf<Protocol.AdminConfig['secrets']['local_jwt_secret']>().toEqualTypeOf<string>();

    expectTypeOf<KeysOf<Protocol.EngineStats>>().toEqualTypeOf<MeasuredKeys<'engineStats'>>();
    expectTypeOf<Protocol.EngineStats['stats']>().toEqualTypeOf<Record<string, unknown>>();

    // `EffectiveConfig` is driver-specific: it names the measured keys
    // and passes the rest through, so the measured keys must be a
    // subset of the declared ones (not an exact match).
    expectTypeOf<MeasuredKeys<'effectiveConfig'>>().toExtend<KeysOf<Protocol.EffectiveConfig>>();
    expectTypeOf<Protocol.EffectiveConfig['indexes_ready']>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<Protocol.EffectiveConfig['index_defs']>().toEqualTypeOf<unknown[] | undefined>();

    expectTypeOf<KeysOf<Protocol.CollectionStats>>().toEqualTypeOf<MeasuredKeys<'collectionStats'>>();
    expectTypeOf<Protocol.CollectionStats['doc_count']>().toEqualTypeOf<number>();
    expectTypeOf<Protocol.CollectionStats['unloaded']>().toEqualTypeOf<boolean>();

    expectTypeOf<KeysOf<Protocol.SuccessResult>>().toEqualTypeOf<MeasuredKeys<'flush'>>();
    expectTypeOf<KeysOf<Protocol.BackupResult>>().toEqualTypeOf<MeasuredKeys<'backup'>>();
    expectTypeOf<Protocol.BackupResult['dest']>().toEqualTypeOf<string>();
  });

  it('the collection lifecycle surfaces', () => {
    expectTypeOf<KeysOf<Protocol.DropCollectionReport>>().toEqualTypeOf<MeasuredKeys<'dropCollection'>>();
    expectTypeOf<Protocol.DropCollectionReport['docs_removed']>().toEqualTypeOf<number>();
    expectTypeOf<Protocol.DropCollectionReport['bytes_reclaimed']>().toEqualTypeOf<number>();
    expectTypeOf<Protocol.DropCollectionReport['collections_dropped']>().toEqualTypeOf<string[]>();

    expectTypeOf<KeysOf<Protocol.RenameCollectionReport>>().toEqualTypeOf<MeasuredKeys<'renameCollection'>>();
    expectTypeOf<Protocol.RenameCollectionReport['moved']>().toEqualTypeOf<number>();
  });

  it('the `__backend` section surfaces', () => {
    expectTypeOf<KeysOf<Protocol.BackendSectionWrite>>().toEqualTypeOf<MeasuredKeys<'putBackendSection'>>();
    expectTypeOf<KeysOf<Protocol.BackendSectionDelete>>().toEqualTypeOf<MeasuredKeys<'deleteBackendSection'>>();
    expectTypeOf<Protocol.BackendSectionWrite['stored']>().toEqualTypeOf<string>();
    expectTypeOf<Protocol.BackendSectionWrite['db']>().toEqualTypeOf<string>();
    expectTypeOf<Protocol.BackendSectionWrite['apply']>().toEqualTypeOf<string>();
    expectTypeOf<Protocol.BackendSectionDelete['removed']>().toEqualTypeOf<string>();
  });

  it('the index surfaces', () => {
    expectTypeOf<KeysOf<Protocol.IndexCreateResult>>().toEqualTypeOf<MeasuredKeys<'indexCreate'>>();
    expectTypeOf<KeysOf<Protocol.IndexDefinition>>().toEqualTypeOf<
      (typeof SHAPES)['listIndexes']['array']['element_keys'][number]
    >();
    expectTypeOf<Protocol.IndexDefinition['name']>().toEqualTypeOf<string>();
    expectTypeOf<Protocol.IndexDefinition['kind']>().toEqualTypeOf<string>();
    expectTypeOf<Protocol.IndexDefinition['fields']>().toEqualTypeOf<string[]>();
    expectTypeOf<Protocol.IndexDefinition['unique']>().toEqualTypeOf<boolean>();
    expectTypeOf<Protocol.IndexDefinition['sparse']>().toEqualTypeOf<boolean>();
  });

  it('the aggregate + HQL surfaces', () => {
    expectTypeOf<Protocol.AggregateResult['count']>().toEqualTypeOf<number>();
    expectTypeOf<Protocol.AggregateFlat>().toEqualTypeOf<Record<string, number>>();
    expectTypeOf<Protocol.AggregateRow['key']>().toEqualTypeOf<string | number | boolean | null>();
    expectTypeOf<Protocol.HqlRow['id']>().toEqualTypeOf<string>();
  });
});

/** The surfaces the SDK returns verbatim: the payload must survive. */
const VERBATIM: Array<{
  name: keyof typeof SHAPES;
  call: (c: HakoBackendClient) => Promise<unknown>;
  path: string;
  method: string;
}> = [
  { name: 'reload', call: c => c.reload(), path: '/api/admin/reload', method: 'POST' },
  { name: 'adminConfig', call: c => c.adminConfig(), path: '/api/admin/config', method: 'GET' },
  { name: 'engineStats', call: c => c.engineStats(), path: '/api/admin/engine/stats', method: 'GET' },
  { name: 'effectiveConfig', call: c => c.effectiveConfig(), path: '/api/admin/engine/effective-config', method: 'GET' },
  { name: 'collectionStats', call: c => c.collectionStats('users'), path: '/api/admin/collection-stats', method: 'GET' },
  { name: 'flush', call: c => c.flush(), path: '/api/admin/flush', method: 'POST' },
  { name: 'compact', call: c => c.compact(), path: '/api/admin/compact', method: 'POST' },
  { name: 'vacuum', call: c => c.vacuum('users'), path: '/api/admin/vacuum', method: 'POST' },
  { name: 'backup', call: c => c.backup('/tmp/backup'), path: '/api/admin/backup', method: 'POST' },
  { name: 'dropCollection', call: c => c.dropCollection('users'), path: '/api/admin/collection/drop', method: 'POST' },
  { name: 'renameCollection', call: c => c.renameCollection('users', 'people'), path: '/api/admin/collection/rename', method: 'POST' },
  { name: 'putBackendSection', call: c => c.putBackendSection('aliases', { decl: [] }), path: '/api/admin/backend/aliases', method: 'PUT' },
  { name: 'deleteBackendSection', call: c => c.deleteBackendSection('aliases'), path: '/api/admin/backend/aliases', method: 'DELETE' },
  { name: 'indexCreate', call: c => c.indexCreate('users', 'idx', ['name']), path: '/api/indexes', method: 'POST' },
  { name: 'listIndexes', call: c => c.listIndexes('users'), path: '/api/indexes', method: 'GET' },
  { name: 'hql', call: c => c.hql('SELECT * FROM users'), path: '/api/hql', method: 'POST' },
  { name: 'groupByAggregate', call: c => c.groupByAggregate(c.collection('users'), 'name', [{ type: 'count' }]), path: '/api/aggregate/users', method: 'POST' },
  { name: 'adminAudit', call: c => c.adminAudit({ limit: 5 }), path: '/api/admin/audit', method: 'GET' },
  { name: 'policyEval', call: c => c.policyEval({ collection: 'users', method: 'list' }), path: '/api/admin/policy/eval', method: 'POST' },
  { name: 'sweepNow', call: c => c.sweepNow(), path: '/api/admin/sweep', method: 'POST' },
  { name: 'resetCollection', call: c => c.resetCollection('users'), path: '/api/admin/collection/reset', method: 'POST' },
  { name: 'indexesReady', call: c => c.indexesReady(), path: '/api/admin/engine/indexes-ready', method: 'GET' },
];

describe('the SDK returns the server\'s payload verbatim', () => {
  for (const { name, call, path, method } of VERBATIM) {
    it(name, async () => {
      const client = new HakoBackendClient();
      try {
        const payload = sampleFor(name);
        const calls = stubFetch(payload);
        const res = await call(client);
        expect(res).toEqual(payload);
        expect(calls[0].url).toContain(path);
        expect(calls[0].init.method ?? 'GET').toBe(method);
      } finally {
        client.dispose();
      }
    });
  }
});

describe('the aggregate surface', () => {
  it('wraps the flat answer with the count shortcut', async () => {
    const client = new HakoBackendClient();
    try {
      const payload = sampleFor('getCountFromServer');
      stubFetch(payload);
      const res = await client.getCountFromServer(client.collection('users'));
      expect(res.data()).toEqual(payload);
      expect(res.count).toBe((payload as Record<string, number>).count_count);
    } finally {
      client.dispose();
    }
  });
});

describe('the reload answer', () => {
  it('carries the applied / requires_restart split — not a `success` flag', async () => {
    const client = new HakoBackendClient();
    try {
      stubFetch({
        ok: true,
        message: 'reload ok: driver=hako data=/x auth=off',
        applied: ['policy'],
        requires_restart: ['admin_uids'],
        watched: ['/x/config.toml'],
      });
      const res = await client.reload();
      expect(res.ok).toBe(true);
      expect(res.applied).toEqual(['policy']);
      expect(res.requires_restart).toEqual(['admin_uids']);
      expect(res.watched).toEqual(['/x/config.toml']);
      expect('success' in res).toBe(false);
    } finally {
      client.dispose();
    }
  });
});
