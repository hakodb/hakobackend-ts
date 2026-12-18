import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HakoBackendClient } from './client';

/**
 * The live contract-parity probe (#parity): the SDK against a real
 * hakobackend server.
 *
 * The unit suite pins the SDK's own wire shapes with a stubbed fetch;
 * this probe pins the SDK against the server that actually answers —
 * the only way a shape drift on either side shows up. Every surface
 * records the server's real response keys, so the report names the
 * drift instead of hiding it.
 *
 * It is opt-in: without HAKOBACKEND_LIVE=1 it skips (the CI has no
 * server). Run it against a scratch server:
 *
 *   HAKOBACKEND_LIVE=1 \
 *   VITE_BACKEND_URL=http://127.0.0.1:3241 \
 *   HAKOBACKEND_TOKEN=<the service key> \
 *   npx vitest run src/parity-live.test.ts
 */

const LIVE = process.env.HAKOBACKEND_LIVE === '1';
const TOKEN = process.env.HAKOBACKEND_TOKEN ?? '';

type Shape = {
  keys: string[];
  types: Record<string, string>;
  /** Set for array surfaces: the length + the first element's shape. */
  array?: { length: number; element_keys: string[]; element_types: Record<string, string> };
  sample: unknown;
};

const shapes: Record<string, Shape> = {};
let client: HakoBackendClient;

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

/** Record the server's actual response shape for one surface. */
function record(name: string, body: unknown): void {
  const keys = body && typeof body === 'object' && !Array.isArray(body)
    ? Object.keys(body as object).sort()
    : [];
  const types: Record<string, string> = {};
  for (const k of keys) {
    types[k] = typeOf((body as Record<string, unknown>)[k]);
  }
  shapes[name] = { keys, types, sample: body };
}

/** Record an array surface: the element shape plus the array itself. */
function recordArray(name: string, body: unknown): void {
  const rows = Array.isArray(body) ? body : [];
  const first = rows[0];
  const isObject = !!first && typeof first === 'object' && !Array.isArray(first);
  const elementKeys = isObject ? Object.keys(first as object).sort() : [];
  const elementTypes: Record<string, string> = {};
  if (isObject) {
    for (const k of elementKeys) {
      elementTypes[k] = typeOf((first as Record<string, unknown>)[k]);
    }
  }
  shapes[name] = {
    keys: [],
    types: {},
    array: { length: rows.length, element_keys: elementKeys, element_types: elementTypes },
    sample: body,
  };
}

function shapeOf(name: string): string[] {
  return shapes[name]?.keys ?? [];
}

beforeAll(() => {
  if (!LIVE) return;
  client = new HakoBackendClient();
  client.setIdentity({ token: TOKEN });
});

afterAll(() => {
  client?.dispose();
});

describe.skipIf(!LIVE)('the live contract parity (the server that answers)', () => {
  it('the health + ready surfaces', async () => {
    const info = await client.getSystemInfo();
    record('getSystemInfo', info);
    expect(info.status).toBeTruthy();
    expect(info.type).toBeTruthy();
    expect(await client.ready()).toBe(true);
  });

  it('the data plane: create, write, read, list, delete', async () => {
    const coll = 'parity_probe';
    await client.createCollection(coll);
    await client.setDoc(client.doc(coll, 'p1'), { v: 1, marker: 'parity' });
    const snap = await client.getDoc(client.doc(coll, 'p1'));
    expect(snap.exists).toBe(true);
    expect(snap.data()).toMatchObject({ v: 1 });
    const list = await client.getDocs(client.collection(coll));
    expect(list.docs.length).toBeGreaterThan(0);
    const cols = await client.listCollections();
    recordArray('listCollections', cols);
    expect(cols).toContain(coll);
    await client.deleteDoc(client.doc(coll, 'p1'));
  });

  it('the reload surface: the applied / requires_restart split', async () => {
    const res: any = await client.reload();
    record('reload', res);
    expect(res.ok).toBe(true);
    expect(Array.isArray(res.applied)).toBe(true);
    expect(Array.isArray(res.requires_restart)).toBe(true);
    expect(Array.isArray(res.watched)).toBe(true);
  });

  it('the config surface', async () => {
    const cfg = await client.adminConfig();
    record('adminConfig', cfg);
    expect(cfg.config_path).toBeTruthy();
    expect(cfg.config).toBeTruthy();
    expect(cfg.secrets).toBeTruthy();
  });

  it('the backend section surfaces (the per-db config docs)', async () => {
    const put: any = await client.putBackendSection('aliases', {
      decl: [{ pattern: '/api/alias/p/:id', target_path: '/api/collections/p', target_query: '' }],
    });
    record('putBackendSection', put);
    expect(put.stored).toBe('aliases');
    const got = await client.getBackendSection('aliases');
    record('getBackendSection', got);
    expect(got).toBeTruthy();
    const del: any = await client.deleteBackendSection('aliases');
    record('deleteBackendSection', del);
  });

  it('the engine admin surfaces', async () => {
    record('engineStats', await client.engineStats());
    record('effectiveConfig', await client.effectiveConfig());
    record('indexesReady', await client.indexesReady());
    record('collectionStats', await client.collectionStats('parity_probe'));
    record('flush', await client.flush());
    record('compact', await client.compact());
    record('sweepNow', await client.sweepNow());
  });

  it('the cluster admin surfaces', async () => {
    // The cluster admin is the cluster driver's surface: on another driver
    // the server answers 501 (the documented "no engine admin" answer).
    // That is a driver fact, not a shape drift — record it as n/a.
    try {
      record('clusterInfo', await client.clusterInfo());
      record('clusterHealth', await client.clusterHealth());
    } catch (e) {
      const msg = String(e);
      if (!msg.includes('501')) throw e;
      record('clusterInfo', { not_applicable: 'the cluster driver is not in use (501)' });
    }
  });

  it('the audit surface', async () => {
    const events = await client.adminAudit({ limit: 5 });
    recordArray('adminAudit', events);
    expect(Array.isArray(events)).toBe(true);
  });

  it('the policy eval surface', async () => {
    const res = await client.policyEval({
      collection: 'parity_probe',
      method: 'list',
      uid: 'local:root',
    });
    record('policyEval', res);
    expect(res.collection).toBe('parity_probe');
    expect(typeof res.allowed).toBe('boolean');
    expect(Array.isArray(res.strip_fields)).toBe(true);
  });

  it('the HQL surface', async () => {
    await client.setDoc(client.doc('parity_probe', 'hql1'), { v: 1, marker: 'parity' });
    const rows = await client.hql('SELECT * FROM parity_probe');
    recordArray('hql', rows);
    expect(Array.isArray(rows)).toBe(true);
  });

  it('the aggregate surfaces (count + group_by)', async () => {
    await client.setDoc(client.doc('parity_probe', 'agg1'), { v: 1, marker: 'parity' });
    const q = client.collection('parity_probe');
    const count = await client.getCountFromServer(q);
    record('getCountFromServer', count.data());
    const grouped = await client.groupByAggregate(q, 'v', [{ type: 'count' }]);
    recordArray('groupByAggregate', grouped);
  });

  it('the schema + index surfaces', async () => {
    record('createCollection', await client.createCollection('parity_scratch'));
    const schema = await client.setSchema('parity_scratch', {
      fields: [{ name: 'v', kind: 'int' }],
    });
    record('setSchema', schema);
    record('getSchema', await client.getSchema('parity_scratch'));
    recordArray('listSchemas', await client.listSchemas());
    record('clearSchema', await client.clearSchema('parity_scratch'));
    record('indexCreate', await client.indexCreate('parity_scratch', 'parity_v_idx', ['v']));
    recordArray('listIndexes', await client.listIndexes('parity_scratch'));
    record('vectorIndexReady', await client.vectorIndexReady('parity_scratch', 'v'));
  });

  it('the bulk mutation surfaces', async () => {
    await client.setDoc(client.doc('parity_scratch', 's1'), { v: 1, marker: 'parity' });
    await client.setDoc(client.doc('parity_scratch', 's2'), { v: 2, marker: 'parity' });
    record('patchWhere', await client.patchWhere(
      'parity_scratch',
      [{ field: 'marker', op: '==', value: 'parity' }],
      { touched: true },
    ));
    record('deleteWhere', await client.deleteWhere(
      'parity_scratch',
      [{ field: 'marker', op: '==', value: 'parity' }],
    ));
  });

  it('the collection lifecycle surfaces', async () => {
    record('resetCollection', await client.resetCollection('parity_scratch'));
    record('renameCollection', await client.renameCollection('parity_scratch', 'parity_scratch2'));
    record('dropCollection', await client.dropCollection('parity_scratch2'));
    recordArray('unloadedCollections', await client.unloadedCollections());
  });

  it('the backup + vacuum surfaces', async () => {
    const dest = '/tmp/opencode/parity-live/backup-scratch';
    record('backup', await client.backup(dest));
    await client.setDoc(client.doc('parity_probe', 'v1'), { v: 1 });
    record('vacuum', await client.vacuum('parity_probe'));
  });

  it('the restore + delete-queue surfaces', async () => {
    recordArray('restoreAvailable', await client.restoreAvailable());
    recordArray('deleteQueue', await client.deleteQueue());
  });

  it('the report: the server\'s real response shapes', async () => {
    const report = Object.fromEntries(
      Object.entries(shapes).map(([k, v]) => [k, {
        keys: v.keys,
        types: v.types,
        ...(v.array ? { array: v.array } : {}),
      }]),
    );
    // eslint-disable-next-line no-console
    console.log('PARITY_SHAPES ' + JSON.stringify(report, null, 2));
    // Durable artifact: the measurement the issue quotes.
    const out = process.env.PARITY_OUT;
    if (out) {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
    }
    // The contract fixture itself (src/contract-shapes.fixture.ts): the
    // regression guard for the SDK's declared types. It is GENERATED
    // here, never hand-edited — a hand-edited fixture is a guess, and a
    // guess is exactly what this effort removes.
    const fixture = process.env.PARITY_FIXTURE;
    if (fixture) {
      const { writeFileSync } = await import('node:fs');
      const server = process.env.PARITY_SERVER_VERSION ?? 'unknown';
      const header = [
        '// GENERATED by src/parity-live.test.ts — DO NOT HAND-EDIT.',
        '//',
        `// The server's real response shapes, measured against ${server}.`,
        '// Re-measure with the live probe; the SDK\'s declared types are',
        '// checked against this file by src/contract-shapes.test.ts.',
        '',
      ].join('\n');
      writeFileSync(
        fixture,
        header + 'export const SHAPES = ' + JSON.stringify(report, null, 2) + ' as const;\n',
      );
    }
    expect(Object.keys(shapes).length).toBeGreaterThan(0);
  });
});
