// HakoBackend TypeScript client — port of the legacy rethink-firestore
// `ui/src/lib/client.ts`, adapted to the hakobackend wire protocol:
// native WebSocket `/ws` (no socket.io), PATCH-based merge, `{error}`
// failure bodies, local-auth helpers.
//
// Surface (classes, methods, constraints, snapshots) is intentionally
// identical so consumer code migrates by changing imports.

import { hydrateTimestamps } from "./hydrate";
import { watchSnapshot } from "./watch";
import type { SnapshotHost } from "./watch";

/**
 * Named-backend discovery (#76): env vars `VITE_<NAME>_BACKEND_URL` /
 * `NEXT_PUBLIC_<NAME>_BACKEND_URL` register additional backends next to
 * the main one (`VITE_BACKEND_URL` / `NEXT_PUBLIC_BACKEND_URL`, aliased
 * `main`). Pure over a merged env record so it is unit-testable without
 * bundler magic. Names are lowercased; junk/empty entries are ignored.
 */
export function discoverBackendUrls(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  const main = env.VITE_BACKEND_URL || env.NEXT_PUBLIC_BACKEND_URL;
  if (main) out.main = main.replace(/\/+$/, "");
  for (const key of Object.keys(env)) {
    const m = /^(?:VITE|NEXT_PUBLIC)_(.+)_BACKEND_URL$/.exec(key);
    if (!m) continue;
    const url = env[key];
    if (!url) continue;
    const name = m[1].toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) continue;
    out[name] = url.replace(/\/+$/, "");
  }
  return out;
}

// Vite apps inline `import.meta.env` at build time; Next.js apps inline
// `NEXT_PUBLIC_*` process.env (guarded so Vite bundles never reference
// `process` at runtime).
const DISCOVERED_BACKENDS: Record<string, string> = discoverBackendUrls({
  ...(((import.meta as any)?.env as Record<string, string | undefined> | undefined) ?? {}),
  ...(typeof process !== "undefined" ? ((process.env ?? {}) as Record<string, string | undefined>) : {}),
});

const BACKEND_URL = DISCOVERED_BACKENDS.main ?? "";

/**
 * Protocol definitions for backend communication
 */
export namespace Protocol {
  /** Full server operator set (#20): legacy 9 + #84 word/text group +
   * #96 0.25.x group + #179 element-wise group. Wire strings mirror
   * the server exactly. */
  export type Op =
    | '==' | '!=' | '>' | '<' | '>=' | '<='
    | 'array-contains' | 'array-contains-any' | 'in'
    | 'match' | 'match-prefix' | 'contains' | 'starts-with' | 'not-in' | 'array-all-eq'
    | 'between' | 'is-null' | 'is-not-null' | 'exists' | 'like' | 'ends-with'
    | 'array-contains-all' | 'array-all';

  /** Element predicate for `array-all` (#612/#179): every element of
   * the doc array at the field must satisfy `op` against `value`.
   * `op` may itself be 'array-all' with a nested predicate value. */
  export interface ArrayAllPredicate {
    op: Op;
    value: any;
  }

  export type QueryFilter =
    | { field: string; op: Exclude<Op, 'array-all'>; value: any }
    | { field: string; op: 'array-all'; value: ArrayAllPredicate };

  /** Cluster topology snapshot (#37 admin surface). `epoch` is an
   * in-process promotion counter for humans — NOT a fencing token. */
  export interface ClusterInfo {
    members: number;
    writer_index: number;
    epoch: number;
    /** Reads served per member (fan-out accounting). */
    read_counts: number[];
    /** Live socket peerings (0 = mesh not connected). */
    peer_count: number;
  }

  /** One replica's health row (#37): lag in write-micros vs writer. */
  export interface ReplicaHealthInfo {
    index: number;
    lag_versions: number;
    healthy: boolean;
  }

  /** One audit journal entry (#159): ts + ev + event fields (strings). */
  export interface AuditEntry {
    ts: string;
    ev: string;
    [key: string]: string;
  }

  /** Privileged attr update answer (#249): the target uid and the
   * applied attrs echo (empty string = cleared). */
  export interface UserAttrsResult {
    uid: string;
    attrs: Record<string, string>;
  }

  // --- The admin/engine contract shapes (#62).
  //
  // Every shape below was measured against a live server (the shape
  // fixture in contract-shapes.fixture.ts pins them), not assumed. The
  // server is the authority: when it changes, the fixture fails here
  // instead of in a consumer.

  /** The hot-reload answer (POST /api/admin/reload).
   *
   * The server has **no** `success` field — it answers `ok` plus the
   * applied / requires_restart split. A `success` key was never sent,
   * so it is not invented here for compatibility. */
  export interface ReloadResult {
    ok: boolean;
    /** "reload ok: driver=… data=… auth=…" */
    message: string;
    /** The config keys applied in place (sorted). */
    applied: string[];
    /** The config keys that need a restart to take effect (sorted). */
    requires_restart: string[];
    /** The config/policy files watched for changes. */
    watched: string[];
  }

  /** The admin config snapshot (GET /api/admin/config): the redacted
   * config plus the secret *presence* — never a secret itself. */
  export interface AdminConfig {
    config_path: string;
    /** "file+flags" | "default+flags". */
    source: string;
    /** The redacted config snapshot (driver/config dependent). */
    config: Record<string, unknown>;
    secrets: {
      /** How many service keys are configured. */
      service_keys: number;
      /** "[set]" | "[unset]". */
      file_sign_secret: string;
      /** "[set]" | "[unset]". */
      local_jwt_secret: string;
    };
  }

  /** The engine stats envelope (GET /api/admin/engine/stats). The inner
   * map is driver-specific. */
  export interface EngineStats {
    stats: Record<string, unknown>;
  }

  /** The resolved engine config (GET /api/admin/engine/effective-config).
   *
   * Driver-specific: the hako engine's keys are named, every other key
   * passes through as unknown. */
  export interface EffectiveConfig {
    stats?: Record<string, unknown>;
    index_defs?: unknown[];
    indexes_ready?: boolean;
    maintenance?: Record<string, unknown>;
    quiescence?: Record<string, unknown>;
    compression?: Record<string, unknown>;
    [key: string]: unknown;
  }

  /** The per-collection accounting snapshot
   * (GET /api/admin/collection-stats). */
  export interface CollectionStats {
    collection: string;
    /** The live (non-tombstoned) documents in the RAM index. */
    doc_count: number;
    /** The shard's tracked inlined bytes. */
    live_bytes: number;
    /** Every file under the shard directory (segments + WAL + blobs). */
    total_bytes: number;
    segment_count: number;
    wal_bytes: number;
    blob_bytes: number;
    tombstone_count: number;
    /** Lazy residency: parked on disk, absent from the shard map. */
    unloaded: boolean;
  }

  /** The `{success: true}` answer (compact / vacuum / flush). */
  export interface SuccessResult {
    success: boolean;
  }

  /** The backup answer (POST /api/admin/backup): where the copy landed. */
  export interface BackupResult extends SuccessResult {
    dest: string;
  }

  /** The drop-collection report (POST /api/admin/collection/drop). */
  export interface DropCollectionReport {
    /** The live docs that existed at drop time. */
    docs_removed: number;
    /** The on-disk bytes the shard directory held when it was unlinked. */
    bytes_reclaimed: number;
    /** The dropped collection name(s); empty when it did not exist. */
    collections_dropped: string[];
  }

  /** The rename-collection report (POST /api/admin/collection/rename). */
  export interface RenameCollectionReport {
    /** The moved document count. */
    moved: number;
  }

  /** The `__backend` section write answer (PUT /api/admin/backend/{section}). */
  export interface BackendSectionWrite {
    /** The section that was stored ("policy" | "aliases" | "service"). */
    stored: string;
    /** The database the section was stored in. */
    db: string;
    /** How to apply it: "POST /api/admin/reload". */
    apply: string;
  }

  /** The `__backend` section delete answer
   * (DELETE /api/admin/backend/{section}). */
  export interface BackendSectionDelete {
    /** The section that was removed. */
    removed: string;
    db: string;
    apply: string;
  }

  /** One index definition (GET /api/indexes). */
  export interface IndexDefinition {
    name: string;
    /** "simple" | "composite" | "fts" | "vector" | "traverse". */
    kind: string;
    fields: string[];
    unique: boolean;
    sparse: boolean;
  }

  /** The index-create answer (POST /api/indexes). */
  export interface IndexCreateResult extends SuccessResult {
    index: IndexDefinition;
  }

  /** The flat aggregate answer: one entry per aggregation, keyed by
   * `{type}_{field}` (`count_count` for a count). */
  export type AggregateFlat = Record<string, number>;

  /** One grouped-aggregate row (the `group_by` form): the group key
   * plus the aggregation values. */
  export interface AggregateRow {
    /** The group value (null for a present-null group). */
    key: string | number | boolean | null;
    [aggregation: string]: unknown;
  }

  /** The aggregate answer: the server's payload plus the count shortcut. */
  export interface AggregateResult<T = AggregateFlat> {
    /** The server's raw aggregate payload. */
    data(): T;
    /** The count shortcut: `count_count` (the server's key for a count
     * aggregation) or `count` from an older engine. */
    count: number;
  }

  /** One HQL result row (POST /api/hql): the document's fields plus its
   * id and the server's timestamps. */
  export interface HqlRow {
    id: string;
    [field: string]: any;
  }

  export interface ElemMatch {
    field: string;
    filters: QueryFilter[];
  }

  export interface OrderBy {
    field: string;
    direction: 'asc' | 'desc';
  }

  export interface QueryOptions {
    filters: QueryFilter[];
    /** Flattened-any OR groups (#20): matches when ANY filter in ANY group matches. */
    or_groups?: QueryFilter[][];
    /** NOT groups (#20): matches when NO group fully matches. */
    not_groups?: QueryFilter[][];
    /** NOT-OR groups (#39): each group OR-combined, then negated
     * (three-valued: absent-field members are UNKNOWN and reject). */
    not_or_groups?: QueryFilter[][];
    /** elemMatch clauses (#20): some array element matches all sub-filters. */
    elem_match?: ElemMatch[];
    fields: string[];
    orderBy: OrderBy[];
    limit?: number;
    offset?: number;
    /** Scalar bound, or array tuple bound for composite cursors over
     * multi-field orderBy (#20: bound length must equal orderBy length). */
    startAt?: any;
    startAfter?: any;
    endAt?: any;
    endBefore?: any;
    /** Engine 0.26.10 index hints (#257): prefer this index name.
     * Honored on hako/cluster drivers; ignored elsewhere. */
    use_index?: string;
    /** Engine 0.26.10 index hints (#257): require this index name;
     * drivers that cannot honor it fail closed server-side. */
    require_index?: string;
  }

  export interface ChangeEvent {
    type: 'add' | 'change' | 'remove';
    old_val?: any;
    new_val?: any;
  }

  export interface BatchOperation {
    type: 'set' | 'update' | 'delete' | 'add' | 'get';
    collection: string;
    id?: string;
    data?: any;
    options?: { merge?: boolean };
  }
}

/**
 * TypeScript-first interfaces for Document Data
 */
export type DocumentData = Record<string, any>;

/** File metadata doc sub-object (managed files, `/api/files/*`). */
export interface FileMeta {
  name: string;
  mime: string;
  size: number;
  sha256: string;
  state: 'ready' | 'pending';
  createdAt?: string;
  updatedAt?: string;
  uploader?: string;
  pendingSince?: number;
}

/** Soft-delete retention record (GET /api/admin/restore-available and
 * /api/admin/delete-queue). Times are Unix seconds. */
/** One linked provider identity (#169): the caller's account linked
 * this provider uid to itself. `linked_at` is epoch seconds. */
export interface LinkRecord {
  provider_uid: string;
  provider: any;
  linked_at: any;
}

/** Result of an action-token issuance (#170): the raw token is echoed
 * only to privileged callers (admin / scoped service) for operator-assisted
 * delivery; self-service verify requests return `{success, uid}` with no
 * token (delivery is via the server webhook to the app's mailer). */
export interface ActionTokenIssuance {
  success?: boolean;
  token?: string;
  exp?: number;
  uid?: string;
}

export interface RestoreRecord {
  col: string;
  id: string;
  /** Unix seconds when the delete happened. */
  deleted_at: number;
  /** Unix seconds when the sweeper may purge the record. */
  scheduled_at: number;
  /** Encoded payload size in bytes. */
  bytes: number;
}

export interface FirestoreDataConverter<T> {
  toFirestore(modelObject: T): DocumentData;
  fromFirestore(snapshot: QueryDocumentSnapshot<DocumentData>): T;
}

export interface DocumentSnapshot<T = DocumentData> {
  id: string;
  exists: boolean;
  ref: DocumentReference<T>;
  data(): T | undefined;
}

export interface QueryDocumentSnapshot<T = DocumentData> extends DocumentSnapshot<T> {
  data(): T;
}

export interface DocumentChange<T = DocumentData> {
  type: 'added' | 'modified' | 'removed';
  doc: QueryDocumentSnapshot<T>;
  oldIndex: number;  // -1 if added
  newIndex: number;  // -1 if removed
}

export interface QuerySnapshot<T = DocumentData> {
  docs: QueryDocumentSnapshot<T>[];
  docChanges(): DocumentChange<T>[];
  empty: boolean;
  forEach(callback: (result: QueryDocumentSnapshot<T>) => void, thisArg?: any): void;
}

/**
 * Extensible Query Constraint System
 */
export interface QueryConstraint {
  readonly type: string;
  apply(options: Protocol.QueryOptions): void;
}

export class WhereConstraint implements QueryConstraint {
  readonly type = 'where';
  constructor(private field: string, private op: Protocol.Op, private value: any) {}
  apply(options: Protocol.QueryOptions) {
    if (this.op === 'array-all') {
      options.filters.push({ field: this.field, op: 'array-all', value: this.value as Protocol.ArrayAllPredicate });
    } else {
      options.filters.push({ field: this.field, op: this.op, value: this.value });
    }
  }
}

export class OrderByConstraint implements QueryConstraint {
  readonly type = 'orderBy';
  constructor(private field: string, private direction: 'asc' | 'desc') {}
  apply(options: Protocol.QueryOptions) {
    options.orderBy.push({ field: this.field, direction: this.direction });
  }
}

export class LimitConstraint implements QueryConstraint {
  readonly type = 'limit';
  constructor(private n: number) {}
  apply(options: Protocol.QueryOptions) {
    options.limit = this.n;
  }
}

/** Planner index hint (#257, engine 0.26.10): prefer the named index. */
export class UseIndexConstraint implements QueryConstraint {
  readonly type = 'use_index';
  constructor(private index: string) {}
  apply(options: Protocol.QueryOptions) {
    options.use_index = this.index;
  }
}

/** Planner index hint (#257, engine 0.26.10): require the named index;
 * unsupported drivers reject the query instead of ignoring it. */
export class RequireIndexConstraint implements QueryConstraint {
  readonly type = 'require_index';
  constructor(private index: string) {}
  apply(options: Protocol.QueryOptions) {
    options.require_index = this.index;
  }
}

export class SelectConstraint implements QueryConstraint {
  readonly type = 'select';
  constructor(private fields: string[]) {}
  apply(options: Protocol.QueryOptions) {
    options.fields.push(...this.fields);
  }
}

export class CursorConstraint implements QueryConstraint {
  readonly type: 'startAt' | 'startAfter' | 'endAt' | 'endBefore';
  /**
   * Cursor bound: a scalar for single-field orderBy, or an array tuple
   * (one value per orderBy field, lexicographic) for composite cursors (#20).
   */
  constructor(type: 'startAt' | 'startAfter' | 'endAt' | 'endBefore', private value: unknown) {
    this.type = type;
  }
  apply(options: Protocol.QueryOptions) {
    options[this.type] = this.value;
  }
}

export class OffsetConstraint implements QueryConstraint {
  readonly type = 'offset';
  constructor(private n: number) {}
  apply(options: Protocol.QueryOptions) {
    options.offset = this.n;
  }
}

/** One OR group (#20): appended per instance; server semantics are
 * flattened-any across all groups (matches the engine exactly). */
export class OrGroupConstraint implements QueryConstraint {
  readonly type = 'or_group';
  constructor(private filters: Protocol.QueryFilter[]) {}
  apply(options: Protocol.QueryOptions) {
    (options.or_groups ??= []).push(this.filters);
  }
}

/** One NOT group (#20): the doc must not fully match this group. */
export class NotGroupConstraint implements QueryConstraint {
  readonly type = 'not_group';
  constructor(private filters: Protocol.QueryFilter[]) {}
  apply(options: Protocol.QueryOptions) {
    (options.not_groups ??= []).push(this.filters);
  }
}

/** One NOT-OR group (#39): the doc must not match ANY member (negation
 * of the OR-combined group, three-valued like NOT groups). */
export class NotOrGroupConstraint implements QueryConstraint {
  readonly type = 'not_or_group';
  constructor(private filters: Protocol.QueryFilter[]) {}
  apply(options: Protocol.QueryOptions) {
    (options.not_or_groups ??= []).push(this.filters);
  }
}

/** elemMatch clause (#20): some element of the array at `field` must
 * match every sub-filter (sub-field "" means the element itself). */
export class ElemMatchConstraint implements QueryConstraint {
  readonly type = 'elem_match';
  constructor(private field: string, private filters: Protocol.QueryFilter[]) {}
  apply(options: Protocol.QueryOptions) {
    (options.elem_match ??= []).push({ field: this.field, filters: this.filters });
  }
}

/**
 * What a reconnect reports to the client (#63).
 *
 * The signal fires **after** the new socket opened and the subscriptions
 * were re-sent — the moment the live feed is back, not merely the moment
 * a socket object exists.
 */
export interface ReconnectInfo {
  /** The reconnect attempt (1 = the first reconnect after the drop). */
  attempt: number;
  /** The backoff that was waited before this attempt (ms). */
  delayMs: number;
  /** The subscriptions that were re-established on the new socket. */
  subscriptions: number;
}

/**
 * Native-WebSocket connection manager (replaces socket.io).
 * Manual reconnect with backoff; resubscribes on open; per-key events.
 */
class ConnectionManager {
  private socket: WebSocket | null = null;
  private subscriptions: Map<string, { tableName: string; options: Protocol.QueryOptions | null; isGroup: boolean; db: string }> = new Map();
  private listeners: Map<string, Set<(change: Protocol.ChangeEvent) => void>> = new Map();
  private identity: { token: string } | null = null;
  private readonly silent: boolean;
  private isConnected: boolean = false;
  private reconnectDelay: number = 1000;
  /** The reconnect attempts since the last successful open (0 = the
   * first connect has not happened yet). */
  private reconnectAttempt: number = 0;
  /** The backoff the current attempt waits (ms). */
  private pendingDelay: number = 0;
  private reconnectListeners: Array<(info: ReconnectInfo) => void> = [];
  private closed: boolean = false;
  /** #76: this socket's base (`ws(s)://…`), derived from the owning client's URL. */
  private readonly wsBase: string;

  constructor(silent = false, wsBase = '') {
    this.silent = silent;
    this.wsBase = wsBase;
    this.connect();
  }

  private connect() {
    if (this.closed || typeof WebSocket === 'undefined') return;
    // No ?token= in the URL (#42 M1): the bearer would land in proxy/
    // server logs. The server accepts per-subscribe frame tokens (sent
    // in subscribe/resubscribe below) and cookie/header upgrade auth.
    const url = `${this.wsBase}/ws`;
    // ponytail: guard the constructor (not just the callbacks) — an empty
    // base URL (tests, SSR, misconfig) throws synchronously here, which
    // used to crash module scope. Degrade to disconnected + backoff.
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.isConnected = false;
      this.scheduleReconnect();
      return;
    }
    this.socket = ws;

    ws.onopen = () => {
      if (!this.silent) console.log('[HakoBackend] Connected to backend');
      this.isConnected = true;
      this.reconnectDelay = 1000;
      this.resubscribe();
      this.notifyReconnect();
    };

    ws.onmessage = (ev) => {
      let msg: any;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
      } catch {
        return;
      }
      if (msg.type === 'change' && typeof msg.key === 'string') {
        const set = this.listeners.get(msg.key);
        if (!set) return;
        // Server shape {kind, doc} -> legacy {type, old_val, new_val}.
        const change: Protocol.ChangeEvent = msg.kind === 'remove'
          ? { type: 'remove', old_val: hydrateTimestamps(msg.doc), new_val: undefined }
          : { type: msg.kind, old_val: undefined, new_val: hydrateTimestamps(msg.doc) };
        set.forEach((cb) => cb(change));
      }
    };

    ws.onclose = () => {
      this.isConnected = false;
      if (this.closed) return;
      if (!this.silent) console.warn(`[HakoBackend] Disconnected, retrying in ${this.reconnectDelay}ms`);
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      // onclose follows and drives the backoff.
    };
  }

  /**
   * Schedule the next reconnect attempt (#63): the attempt counter and the
   * backoff that was waited are what `onReconnect` reports.
   */
  private scheduleReconnect() {
    if (this.closed) return;
    this.reconnectAttempt += 1;
    this.pendingDelay = this.reconnectDelay;
    setTimeout(() => this.connect(), this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 10000);
  }

  /**
   * Tell the client the live feed is back (#63): the socket opened and the
   * subscriptions were re-sent. The very first connect is not a reconnect
   * and reports nothing.
   */
  private notifyReconnect() {
    if (this.reconnectAttempt === 0) return;
    const info: ReconnectInfo = {
      attempt: this.reconnectAttempt,
      delayMs: this.pendingDelay,
      subscriptions: this.subscriptions.size,
    };
    this.reconnectAttempt = 0;
    this.pendingDelay = 0;
    // A listener that throws must not take the transport down.
    this.reconnectListeners.slice().forEach((listener) => {
      try {
        listener(info);
      } catch (err) {
        if (!this.silent) console.warn('[HakoBackend] an onReconnect listener failed', err);
      }
    });
  }

  /**
   * Notified after a reconnect (#63). Returns the unsubscribe function.
   */
  onReconnect(listener: (info: ReconnectInfo) => void): () => void {
    this.reconnectListeners.push(listener);
    return () => {
      this.reconnectListeners = this.reconnectListeners.filter((l) => l !== listener);
    };
  }

  /**
   * Update the auth identity used for socket subscriptions. Re-emits every
   * active subscription so authorized feeds get established.
   */
  setIdentity(identity: { token: string } | null) {
    this.identity = identity;
    if (this.isConnected) {
      this.resubscribe();
    }
  }

  close() {
    this.closed = true;
    this.socket?.close();
  }

  private send(msg: any) {
    if (this.isConnected && this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(msg));
    }
  }

  private resubscribe() {
    if (this.subscriptions.size > 0) {
      if (!this.silent) console.log(`[HakoBackend] Resubscribing to ${this.subscriptions.size} subscriptions`);
      this.subscriptions.forEach((subscription, subscriptionKey) => {
        this.send({
          type: 'subscribe',
          key: subscriptionKey,
          collection: subscription.tableName,
          options: subscription.options || {},
          group: subscription.isGroup,
          db: subscription.db,
          token: this.identity?.token,
        });
      });
    }
  }

  subscribe(table: string, options: Protocol.QueryOptions | null, isGroup: boolean, callback: (change: Protocol.ChangeEvent) => void, db = 'default') {
    // Two live queries on the same collection with different filters must get
    // distinct server-side subscriptions, so include a stable options fingerprint
    // in the key. The server treats this key as opaque. The db joins the key:
    // same collection in two databases are different feeds.
    const subscriptionKey = `${isGroup ? 'group:' : ''}${db}|${table}|${JSON.stringify(options || {})}`;
    this.subscriptions.set(subscriptionKey, { tableName: table, options, isGroup, db });
    let set = this.listeners.get(subscriptionKey);
    if (!set) {
      set = new Set();
      this.listeners.set(subscriptionKey, set);
    }
    set.add(callback);
    this.send({
      type: 'subscribe',
      key: subscriptionKey,
      collection: table,
      options: options || {},
      group: isGroup,
      db,
      token: this.identity?.token,
    });

    return () => {
      set!.delete(callback);
      if (set!.size === 0) {
        this.listeners.delete(subscriptionKey);
        this.subscriptions.delete(subscriptionKey);
        this.send({ type: 'unsubscribe', key: subscriptionKey });
      }
    };
  }
}

async function throwForStatus(response: Response, fallback: string): Promise<never> {
  let detail = fallback;
  try {
    const body = await response.json();
    // hakobackend failure shape: {error, code?}.
    if (body && typeof body.error === 'string') detail = body.error;
  } catch {
    // non-JSON body: keep the fallback.
  }
  // #74: carry the HTTP status on the thrown error (additive — message
  // shapes are unchanged) so callers can branch on 401/403 programmatically
  // instead of matching message text (local-session retry/expiry logic).
  const err = response.status === 403
    ? new Error(`Permission denied by security rules (${detail})`)
    : new Error(`${fallback} (HTTP ${response.status}: ${detail})`);
  (err as Error & { status?: number }).status = response.status;
  throw err;
}

/**
 * Build an API URL, appending `?db=` only for non-default databases
 * (single-db URLs stay byte-identical to before). Pure (takes the base
 * explicitly) so URL shaping is unit-testable without a client.
 */
export function buildApiUrl(base: string, path: string, db?: string): URL {
  // Per-segment encoding (#42 M4): interpolated collection/id/field
  // values cannot break out of their segment (no /, ?, #, \ smuggling);
  // legitimate hierarchical collection paths keep their slashes as
  // separators. Dot segments are rejected outright — URL normalization
  // (including %2e forms) would otherwise traverse to a sibling path.
  const encoded = path
    .split('/')
    .map((seg) => {
      let decoded = seg;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        // malformed escape: fall through, encodeURIComponent escapes %.
      }
      if (decoded === '.' || decoded === '..') {
        throw new Error(`invalid path segment in "${path}"`);
      }
      return seg.includes('%') ? seg : encodeURIComponent(seg);
    })
    .join('/');
  const url = new URL(encoded, base);
  if (db && db !== 'default') url.searchParams.append('db', db);
  return url;
}
export type VectorMetric = 'cosine' | 'l2' | 'inner_product';

export interface VectorHit {
  id: string;
  score: number;
  doc: any;
}

export interface TraverseHit {
  collection: string;
  id: string;
  depth: number;
  cost?: number;
  doc: any;
  /** Discovery route as "col/id" chain (only when includePath). */
  path?: string[];
  /** Edge doc per hop ("edge_col/id" or null for inline refs; only when includeVia). */
  via?: Array<string | null>;
}

export interface TraversePredicate {
  field?: string;
  value: any;
}

export interface TraverseSearchOptions {
  nodeMatch?: TraversePredicate;
  edgeMatch?: TraversePredicate;
  /** Defaults to field "type" when field omitted. */
  edgeType?: TraversePredicate;
  includePath?: boolean;
  includeVia?: boolean;
}

function predBody(p?: TraversePredicate): any {
  if (!p) return undefined;
  return p.field !== undefined ? { field: p.field, value: p.value } : { value: p.value };
}

/** Join modes (#39): keyed (by inner id, or indexed inner field when
 * `on_inner` set), hash (unindexed inner field), reference (`on_outer`
 * holds a `{"__ref__": "coll/id"}` marker). */
export type JoinMode = 'keyed' | 'hash' | 'reference';

export interface JoinSpec {
  collection: string;
  on_outer: string;
  on_inner?: string;
  mode?: JoinMode;
  fields?: string[];
}

/** One joined row (#39): flattened docs (`{id, ...data}` both sides);
 * outer rows with no inner match are excluded server-side. */
export interface JoinRow {
  outer: { id: string; [key: string]: any };
  inner: { id: string; [key: string]: any };
}

/** Declared schema field kinds (#39), mirroring server wire names. */
export type FieldKind = 'string' | 'int' | 'float' | 'bool' | 'null' | 'array' | 'map' | 'bytes' | 'timestamp' | 'any';

export interface FieldRule {
  name: string;
  kind: FieldKind;
  required?: boolean;
  default?: any;
}

/** Per-collection schema declaration (#39): constrains only the named
 * fields; undeclared fields stay free. */
export interface CollectionSchema {
  fields: FieldRule[];
}

export class HakoBackendClient {
  private connection: ConnectionManager;
  private identity: { token: string } | null = null;
  private identityListeners: Array<() => void> = [];
  /**
   * Default database for every call (`?db=`). Single-db apps never touch
   * this; multi-db apps set it per reference (`collection(name, db)`) or
   * per bulk call — or point it once via `useDatabase`.
   */
  defaultDatabase = 'default';

  private readonly credentialsMode: RequestCredentials;
  private readonly silentMode: boolean;
  private readonly explicitBaseUrl: boolean;
  private namedBackends = new Map<string, HakoBackendClient>();
  private _backendName?: string;

  /**
   * Effective backend origin for this instance (#76): the explicit
   * `baseUrl` option, else the env-discovered main backend, else ''.
   * REST, WS, and auth endpoints all derive from it.
   */
  readonly baseUrl: string;

  /** Discovery name when minted via `backend(name)`; undefined for direct instances. */
  get backendName(): string | undefined {
    return this._backendName;
  }

  /**
   * `credentials` rides every REST call (#24): "same-origin" (default,
   * browser default) or "include" for cookie-mode local auth against a
   * cross-origin backend URL. WS identity is unaffected (token frames).
   *
   * `baseUrl` (#76) points this instance at a specific backend (main
   * env default when omitted) — the seam for one app talking to several
   * backends; see `backend(name)` for env-discovered ones.
   */
  constructor(opts?: { credentials?: RequestCredentials; silent?: boolean; baseUrl?: string }) {
    this.credentialsMode = opts?.credentials ?? 'same-origin';
    this.silentMode = opts?.silent ?? false;
    this.explicitBaseUrl = !!opts?.baseUrl;
    this.baseUrl = opts?.baseUrl ? opts.baseUrl.replace(/\/+$/, '') : BACKEND_URL;
    this.connection = new ConnectionManager(this.silentMode, this.baseUrl.replace(/^http/, 'ws'));
  }

  /**
   * Namespace for per-backend session storage (#76): the discovery name
   * for `backend(name)` handles, else the explicit-`baseUrl` origin,
   * else '' (plain default key — env-default apps are unchanged).
   */
  sessionStorageNamespace(): string {
    if (this._backendName) return this._backendName;
    if (this.explicitBaseUrl && this.baseUrl) {
      try {
        return new URL(this.baseUrl).origin;
      } catch {
        return this.baseUrl;
      }
    }
    return '';
  }

  /**
   * Handle for an env-discovered named backend (#76): a full client
   * bound to that backend's URL (own identity/socket; credentials mode
   * inherited), cached per name. `main`/`default` return this client.
   * Unknown names throw, listing the known ones.
   */
  backend(name: string): HakoBackendClient {
    const key = name.toLowerCase();
    if (key === 'main' || key === 'default') return this;
    const cached = this.namedBackends.get(key);
    if (cached) return cached;
    const url = DISCOVERED_BACKENDS[key];
    if (!url) {
      const known = [...new Set(['main', ...Object.keys(DISCOVERED_BACKENDS)])].join(', ');
      throw new Error(`unknown backend "${name}" (known backends: ${known})`);
    }
    const child = new HakoBackendClient({ baseUrl: url, credentials: this.credentialsMode, silent: this.silentMode });
    child._backendName = key;
    this.namedBackends.set(key, child);
    return child;
  }

  /** Single fetch seam: applies the credentials mode to every call. */
  private fetchAuth(input: RequestInfo | URL, init?: RequestInit) {
    return fetch(input, { credentials: this.credentialsMode, ...(init ?? {}) });
  }

  /** Point this client at another database (default for later calls). */
  useDatabase(name: string) {
    this.defaultDatabase = name;
  }

  /**
   * Build an API URL, appending `?db=` only for non-default databases
   * (single-db URLs stay byte-identical to before).
   */
  private apiUrl(path: string, db?: string): URL {
    const name = db ?? this.defaultDatabase;
    return buildApiUrl(this.baseUrl || 'http://localhost', path, name);
  }

  /** Origin of the configured backend (#42 M2): the fetch interceptor
   * scopes bearer attachment to same-origin or this origin. */
  backendOrigin(): string {
    try {
      return new URL(this.absUrl('/')).origin;
    } catch {
      return '';
    }
  }

  /** Absolute URL for non-`?db=` endpoints (auth/health): same localhost
   * fallback as apiUrl so an unset backend URL never throws Invalid URL. */
  private absUrl(path: string): string {
    return new URL(path, this.baseUrl || 'http://localhost').toString();
  }

  /** Effective db: explicit override ?? reference db ?? client default. */
  private dbOf(ref?: { db?: string }, override?: string): string {
    return override ?? ref?.db ?? this.defaultDatabase;
  }

  /** Release the socket (apps with HMR / tests). */
  dispose() {
    this.connection.close();
  }

  setIdentity(id: { token: string } | null) {
    const prevToken = this.identity?.token ?? null;
    const nextToken = id?.token ?? null;
    this.identity = id;
    // Propagate to the socket layer so pending (previously anonymous)
    // subscriptions are re-emitted with the fresh token.
    this.connection.setIdentity(id);
    // Notify active snapshots on EVERY change (#42 M3): setting lets
    // refetch after a 403-before-token; clearing/switching must purge
    // the previous identity's snapshot data, not leave it rendered.
    // Identical-token re-sets are no-ops for snapshots (no refetch storm
    // on repeated pushes of the same credential).
    if (prevToken !== nextToken) {
      this.identityListeners.forEach((listener) => listener());
    }
  }

  onIdentityChange(listener: () => void): () => void {
    this.identityListeners.push(listener);
    return () => {
      this.identityListeners = this.identityListeners.filter((l) => l !== listener);
    };
  }

  /**
   * Notified after the socket reconnects and the subscriptions are
   * re-established (#63) — the moment the live feed is back.
   *
   * The first connect is **not** a reconnect: the listener fires only
   * after a drop. Returns the unsubscribe function.
   *
   * ```ts
   * const off = client.onReconnect(({ attempt, delayMs, subscriptions }) => {
   *   setLive(true); // attempt: 1 = the first reconnect after the drop
   * });
   * ```
   */
  onReconnect(listener: (info: ReconnectInfo) => void): () => void {
    return this.connection.onReconnect(listener);
  }

  private get headers(): HeadersInit {
    const h: HeadersInit = { "Content-Type": "application/json" };
    if (this.identity?.token) {
      h["Authorization"] = `Bearer ${this.identity.token}`;
    }
    return h;
  }

  collection<T = DocumentData>(name: string, db?: string) {
    return new CollectionReference<T>(this, name, null, db);
  }

  collectionGroup<T = DocumentData>(name: string, db?: string) {
    return new Query<T>(new CollectionReference<T>(this, name, null, db), [], true, db);
  }

  doc<T = DocumentData>(collectionName: string, id: string, db?: string) {
    return new DocumentReference<T>(this, collectionName, id, db);
  }

  async getDocs<T = DocumentData>(q: Query<T> | CollectionReference<T>, opts?: { expand?: string[] }): Promise<QuerySnapshot<T>> {
    const queryObj = q instanceof CollectionReference ? new Query<T>(q) : q;
    const options = queryObj.buildOptions();
    const baseUrl = queryObj.isGroup ? `/api/collectionGroup/${queryObj.colRef.name}` : `/api/collections/${queryObj.colRef.name}`;

    const url = this.apiUrl(baseUrl, queryObj.resolvedDb(this));
    url.searchParams.append('options', JSON.stringify(options));
    if (opts?.expand?.length) url.searchParams.append('expand', opts.expand.join(','));

    const response = await this.fetchAuth(url.toString(), {
      headers: this.headers
    });
    if (!response.ok) {
      await throwForStatus(response, `Failed to fetch collection ${queryObj.colRef.name}`);
    }
    const rawData = await response.json();
    const hydratedData = hydrateTimestamps(rawData);

    const docsList = hydratedData.map((item: any) => {
      const docRef = new DocumentReference<T>(queryObj.colRef.client, queryObj.colRef.name, item.id);
      return new HakoBackendQueryDocumentSnapshot<T>(item.id, item, docRef);
    });

    return {
      docs: docsList,
      docChanges: () => [],
      empty: docsList.length === 0,
      forEach(callback: (doc: QueryDocumentSnapshot<T>) => void, thisArg?: any) {
        docsList.forEach(callback, thisArg);
      }
    };
  }

  async getDoc<T = DocumentData>(docRef: DocumentReference<T>, opts?: { expand?: string[] }): Promise<DocumentSnapshot<T>> {
    const url = this.apiUrl(`/api/collections/${docRef.collectionName}/${docRef.id}`, this.dbOf(docRef));
    if (opts?.expand?.length) url.searchParams.append('expand', opts.expand.join(','));
    const response = await this.fetchAuth(url.toString(), {
      headers: this.headers
    });
    if (response.status === 404) {
      return new HakoBackendDocumentSnapshot<T>(docRef.id, undefined, false, docRef);
    }
    if (!response.ok) {
      await throwForStatus(response, `Failed to fetch document ${docRef.id}`);
    }
    const rawData = await response.json();
    const hydratedDoc = hydrateTimestamps(rawData);

    return new HakoBackendDocumentSnapshot<T>(
      docRef.id,
      hydratedDoc,
      true,
      docRef,
      (docRef as any).converter
    );
  }

  onSnapshot<T = DocumentData>(
    q: Query<T> | CollectionReference<T>,
    onNext: (snapshot: QuerySnapshot<T>) => void,
    onError?: (error: Error) => void
  ): () => void;
  onSnapshot<T = DocumentData>(
    ref: DocumentReference<T>,
    onNext: (snapshot: DocumentSnapshot<T>) => void,
    onError?: (error: Error) => void
  ): () => void;
  onSnapshot<T = DocumentData>(
    q: Query<T> | CollectionReference<T> | DocumentReference<T>,
    onNext: (snapshot: any) => void,
    onError?: (error: Error) => void
  ): () => void {
    // ponytail: the engine lives in watch.ts (testable behind a fake
    // host); this method only binds the real client as the host.
    if (q instanceof DocumentReference) {
      // Doc watch = point query (id ==, limit 1), mapped to a doc
      // snapshot (absent = exists:false). Same emulation consumers
      // hand-rolled; now one generic overload.
      const colRef = new CollectionReference<T>(q.client, q.collectionName, null, q.db);
      const queryObj = new Query<T>(colRef, [
        new WhereConstraint('id', '==', q.id),
        new LimitConstraint(1),
      ], false, q.db);
      return watchSnapshot(
        this.host(),
        queryObj,
        queryObj.colRef.name,
        queryObj.resolvedDb(this),
        (qs) => {
          const hit = qs.docs.find((d) => d.id === q.id);
          onNext(hit ?? new HakoBackendDocumentSnapshot<T>(q.id, undefined, false, q));
        },
        onError,
      );
    }
    const queryObj = q instanceof CollectionReference ? new Query<T>(q) : q;
    return watchSnapshot(
      this.host(),
      queryObj,
      queryObj.colRef.name,
      queryObj.resolvedDb(this),
      onNext,
      onError,
    );
  }

  /**
   * This client bound as a SnapshotHost (powers the react hooks and any
   * custom watcher UI without touching the socket layer directly).
   */
  host(): SnapshotHost {
    return {
      getDocs: <U>(qq: Query<U> | CollectionReference<U>) => this.getDocs<U>(qq),
      onIdentityChange: (cb: () => void) => this.onIdentityChange(cb),
      subscribe: (
        table: string,
        options: Protocol.QueryOptions | null,
        isGroup: boolean,
        cb: (change: Protocol.ChangeEvent) => void,
        db?: string,
      ) => this.connection.subscribe(table, options, isGroup, cb, db),
    };
  }

  async setDoc<T = DocumentData>(docRef: DocumentReference<T>, data: T, options: { merge?: boolean } = {}) {
    // hakobackend splits replace vs merge across methods (no ?merge= flag):
    // merge -> PATCH, otherwise PUT.
    const method = options.merge ? "PATCH" : "PUT";
    const url = this.apiUrl(`/api/collections/${docRef.collectionName}/${docRef.id}`, this.dbOf(docRef));

    const response = await this.fetchAuth(url.toString(), {
      method,
      headers: this.headers,
      body: JSON.stringify(data)
    });
    if (!response.ok) await throwForStatus(response, `Failed to set document ${docRef.id}`);
    const rawData = await response.json();
    return hydrateTimestamps(rawData);
  }

  async addDoc<T = DocumentData>(colRef: CollectionReference<T>, data: T) {
    const response = await this.fetchAuth(this.apiUrl(`/api/collections/${colRef.name}`, this.dbOf(colRef)).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify(data)
    });
    if (!response.ok) await throwForStatus(response, `Failed to add document to ${colRef.name}`);
    const rawData = await response.json();
    return hydrateTimestamps(rawData);
  }

  async updateDoc<T = DocumentData>(docRef: DocumentReference<T>, data: Partial<T>) {
    const response = await this.fetchAuth(this.apiUrl(`/api/collections/${docRef.collectionName}/${docRef.id}`, this.dbOf(docRef)).toString(), {
      method: "PATCH",
      headers: this.headers,
      body: JSON.stringify(data)
    });
    if (!response.ok) await throwForStatus(response, `Failed to update document ${docRef.id}`);
    const rawData = await response.json();
    return hydrateTimestamps(rawData);
  }

  async deleteDoc<T = DocumentData>(docRef: DocumentReference<T>, options?: { force?: boolean }) {
    const url = this.apiUrl(`/api/collections/${docRef.collectionName}/${docRef.id}`, this.dbOf(docRef));
    // ?mode=force (issue #63): legacy hard delete — skips the soft-delete
    // retention/restore window. Soft (tombstone) is the default.
    if (options?.force) url.searchParams.append('mode', 'force');
    const response = await this.fetchAuth(url.toString(), {
      method: "DELETE",
      headers: this.headers
    });
    if (!response.ok) await throwForStatus(response, `Failed to delete document ${docRef.id}`);
    const rawData = await response.json();
    return hydrateTimestamps(rawData);
  }

  /**
   * Bulk patch by filter (#22): sets top-level patch fields on every
   * match server-side (per-doc Update gate, fail-closed). Plain fields
   * only — `__type__` atomics are rejected by the server here.
   */
  async patchWhere(collectionName: string, filters: Protocol.QueryFilter[], patch: Record<string, any>, db?: string): Promise<{ matched: number; applied: number }> {
    const response = await this.fetchAuth(this.apiUrl(`/api/patch-where/${collectionName}`, db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ options: { filters, fields: [], orderBy: [] }, patch })
    });
    if (!response.ok) await throwForStatus(response, `Failed bulk patch on ${collectionName}`);
    return response.json();
  }

  /** Bulk soft-delete by filter (#22): restore window applies per doc. */
  async deleteWhere(collectionName: string, filters: Protocol.QueryFilter[], db?: string): Promise<{ matched: number; applied: number }> {
    const response = await this.fetchAuth(this.apiUrl(`/api/delete-where/${collectionName}`, db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ options: { filters, fields: [], orderBy: [] } })
    });
    if (!response.ok) await throwForStatus(response, `Failed bulk delete on ${collectionName}`);
    return response.json();
  }

  /** Query plan introspection (#22): driver explain report as JSON. */
  /** Engine HQL (#203): POST /api/hql {script, params?}. Statements are
   * policy-gated server-side (reads by List/Get slots, mutations by their
   * write slots, field-scoped writes refused). `params` is a named
   * object ({name: value} for $name) or a positional array ($1, $2, ...).
   * Resolves with the rows array [{id, ...fields}]. */
  async hql(script: string, params?: Record<string, any> | any[], db?: string): Promise<Protocol.HqlRow[]> {
    const response = await this.fetchAuth(this.apiUrl('/api/hql', db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify(params === undefined ? { script } : { script, params })
    });
    if (!response.ok) await throwForStatus(response, 'Failed to execute HQL');
    return response.json();
  }

  async explain(collectionName: string, options?: Protocol.QueryOptions, db?: string): Promise<any> {
    const response = await this.fetchAuth(this.apiUrl(`/api/explain/${collectionName}`, db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ options: options ?? { filters: [], fields: [], orderBy: [] } })
    });
    if (!response.ok) await throwForStatus(response, `Failed explain on ${collectionName}`);
    return response.json();
  }

  /** Engine join (#39): POST /api/join/{collection}. `options` filters/
   * limits the outer side (limit/offset slice joined rows server-side);
   * cursor bounds are rejected by the server. */
  async join(collectionName: string, spec: JoinSpec, opts?: { options?: Protocol.QueryOptions; db?: string }): Promise<JoinRow[]> {
    const response = await this.fetchAuth(this.apiUrl(`/api/join/${collectionName}`, opts?.db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ options: opts?.options ?? { filters: [], fields: [], orderBy: [] }, join: spec })
    });
    if (!response.ok) await throwForStatus(response, `Failed join on ${collectionName}`);
    return response.json();
  }

  /** Declare/replace a collection schema (#39): engine-side required/
   * kind/default gate on writes (hako/cluster drivers; 501 elsewhere). */
  async setSchema(collectionName: string, schema: CollectionSchema, db?: string): Promise<CollectionSchema> {
    const response = await this.fetchAuth(this.apiUrl(`/api/schema/${collectionName}`, db).toString(), {
      method: "PUT",
      headers: this.headers,
      body: JSON.stringify(schema)
    });
    if (!response.ok) await throwForStatus(response, `Failed to set schema on ${collectionName}`);
    const body = await response.json();
    return body.schema ?? schema;
  }

  /** Read a collection schema (#39); null when none is declared. */
  async getSchema(collectionName: string, db?: string): Promise<CollectionSchema | null> {
    const response = await this.fetchAuth(this.apiUrl(`/api/schema/${collectionName}`, db).toString(), { headers: this.headers });
    if (response.status === 404) return null;
    if (!response.ok) await throwForStatus(response, `Failed to get schema on ${collectionName}`);
    return response.json();
  }

  /** Clear a collection schema (#39): writes become unconstrained. */
  async clearSchema(collectionName: string, db?: string): Promise<{ success: boolean }> {
    const response = await this.fetchAuth(this.apiUrl(`/api/schema/${collectionName}`, db).toString(), {
      method: "DELETE",
      headers: this.headers
    });
    if (!response.ok) await throwForStatus(response, `Failed to clear schema on ${collectionName}`);
    return response.json();
  }

  /** Names of collections with declared schemas visible to this caller (#39). */
  async listSchemas(db?: string): Promise<string[]> {
    const response = await this.fetchAuth(this.apiUrl('/api/schemas', db).toString(), { headers: this.headers });
    if (!response.ok) await throwForStatus(response, 'Failed to list schemas');
    return response.json();
  }

  async indexCreate(collectionName: string, indexName: string, fields: string[], db?: string, opts?: { kind?: 'simple' | 'composite' | 'fts'; unique?: boolean; sparse?: boolean }): Promise<Protocol.IndexCreateResult> {
    const response = await this.fetchAuth(this.apiUrl('/api/indexes', db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ collection: collectionName, name: indexName, fields, ...(opts?.kind ? { kind: opts.kind } : {}), ...(opts?.unique ? { unique: true } : {}), ...(opts?.sparse ? { sparse: true } : {}) })
    });
    if (!response.ok) await throwForStatus(response, `Failed to create index ${indexName} on ${collectionName}`);
    return response.json();
  }

  /** List indexes on a collection (all kinds: simple/composite/fts/vector/traverse). */
  async listIndexes(collectionName: string, db?: string): Promise<Protocol.IndexDefinition[]> {
    const url = this.apiUrl('/api/indexes', db);
    url.searchParams.set('collection', collectionName);
    const response = await this.fetchAuth(url.toString(), { headers: this.headers });
    if (!response.ok) await throwForStatus(response, `Failed to list indexes on ${collectionName}`);
    return response.json();
  }

  /** Drop an index by its listed name. */
  async dropIndex(collectionName: string, name: string, db?: string) {
    const url = this.apiUrl('/api/indexes', db);
    url.searchParams.set('collection', collectionName);
    url.searchParams.set('name', name);
    const response = await this.fetchAuth(url.toString(), {
      method: 'DELETE',
      headers: this.headers
    });
    if (!response.ok) await throwForStatus(response, `Failed to drop index ${name} on ${collectionName}`);
    return response.json();
  }

  /**
   * Create a vector (KNN) index over a JSON number-array field.
   * metric: 'cosine' (default) | 'l2'. dim 1..=4096.
   */
  async vectorIndexCreate(collectionName: string, field: string, dim: number, metric: VectorMetric = 'cosine', db?: string, binaryStage1 = false, opts?: { m?: number; efConstruction?: number; efSearch?: number }) {
    const response = await this.fetchAuth(this.apiUrl('/api/vector-index', db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ collection: collectionName, field, dim, metric, binary_stage1: binaryStage1, ...(opts?.m !== undefined ? { m: opts.m } : {}), ...(opts?.efConstruction !== undefined ? { ef_construction: opts.efConstruction } : {}), ...(opts?.efSearch !== undefined ? { ef_search: opts.efSearch } : {}) })
    });
    if (!response.ok) await throwForStatus(response, `Failed to create vector index on ${collectionName}.${field}`);
    return response.json();
  }

  /**
   * KNN search: nearest-first [{id, score, doc}]. query is a plain
   * number array (Float32Array works too — Array.from flattens it,
   * since fetch bodies are JSON). Scores are exact metric distances.
   */
  async vectorSearch(collectionName: string, field: string, query: number[] | Float32Array, k = 10, metric: VectorMetric = 'cosine', db?: string, opts?: { filters?: Protocol.QueryOptions; maxDistance?: number }): Promise<VectorHit[]> {
    const response = await this.fetchAuth(this.apiUrl(`/api/vector-search/${collectionName}`, db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ field, query: Array.from(query), k, metric, ...(opts?.filters ? { filters: opts.filters } : {}), ...(opts?.maxDistance !== undefined ? { max_distance: opts.maxDistance } : {}) })
    });
    if (!response.ok) await throwForStatus(response, `Failed vector search on ${collectionName}.${field}`);
    return response.json();
  }

  /** Batch KNN (#21): one hit list per query vector, input order. */
  async vectorSearchBatch(collectionName: string, field: string, queries: Array<number[] | Float32Array>, k = 10, metric: VectorMetric = 'cosine', db?: string): Promise<VectorHit[][]> {
    const response = await this.fetchAuth(this.apiUrl(`/api/vector-search-batch/${collectionName}`, db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ field, queries: queries.map((q) => Array.from(q)), k, metric })
    });
    if (!response.ok) await throwForStatus(response, `Failed vector batch search on ${collectionName}.${field}`);
    return response.json();
  }

  /** Vector index readiness (#21): is the backfill done/searchable? */
  async vectorIndexReady(collectionName: string, field: string, db?: string): Promise<{ collection: string; field: string; ready: boolean }> {
    const url = this.apiUrl('/api/vector-index', db);
    url.searchParams.set('collection', collectionName);
    url.searchParams.set('field', field);
    const response = await this.fetchAuth(url.toString(), { headers: this.headers });
    if (!response.ok) await throwForStatus(response, `Failed vector index readiness on ${collectionName}.${field}`);
    return response.json();
  }

  /**
   * Track a collection as a traversal target (reverse lookup + incoming BFS).
   */
  async traverseIndexCreate(collectionName: string, db?: string) {
    const response = await this.fetchAuth(this.apiUrl('/api/traverse-index', db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ collection: collectionName })
    });
    if (!response.ok) await throwForStatus(response, `Failed to create traverse index on ${collectionName}`);
    return response.json();
  }

  /**
   * Graph BFS from a doc: [{collection, id, depth, doc}] in walk order.
   * direction: 'outgoing' (default) | 'incoming' | 'both'; edge null =
   * any ref field. Phase B: via (edge collection) + weight (numeric
   * prop) switch to cost-ordered Dijkstra; hits carry cost.
   */
  async traverseSearch(collectionName: string, startId: string, direction: 'outgoing' | 'incoming' | 'both' = 'outgoing', edge: string | null = null, maxDepth = 10, k = 100, via: string | null = null, weight: string | null = null, db?: string, opts?: TraverseSearchOptions): Promise<TraverseHit[]> {
    const response = await this.fetchAuth(this.apiUrl(`/api/traverse-search/${collectionName}`, db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ start_id: startId, direction, edge, max_depth: maxDepth, k, via, weight, ...(opts?.nodeMatch ? { node_match: predBody(opts.nodeMatch) } : {}), ...(opts?.edgeMatch ? { edge_match: predBody(opts.edgeMatch) } : {}), ...(opts?.edgeType ? { edge_type: predBody(opts.edgeType) } : {}), ...(opts?.includePath ? { include_path: true } : {}), ...(opts?.includeVia ? { include_via: true } : {}) })
    });
    if (!response.ok) await throwForStatus(response, `Failed traverse search on ${collectionName}/${startId}`);
    return response.json();
  }

  /**
   * Register an edge collection (tracks it + `_from`/`_to` lookup).
   */
  async edgeIndexCreate(collectionName: string, db?: string) {
    const response = await this.fetchAuth(this.apiUrl('/api/edge-index', db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ collection: collectionName })
    });
    if (!response.ok) await throwForStatus(response, `Failed to create edge index on ${collectionName}`);
    return response.json();
  }

  /** Simple-paths walk (#21): every simple path per reached node
   * (cost-ordered); pass includePath to carry full routes on hits. */
  async simplePaths(collectionName: string, startId: string, direction: 'outgoing' | 'incoming' | 'both' = 'outgoing', edge: string | null = null, maxDepth = 10, k = 100, via: string | null = null, weight: string | null = null, db?: string, opts?: TraverseSearchOptions): Promise<TraverseHit[]> {
    const response = await this.fetchAuth(this.apiUrl(`/api/simple-paths/${collectionName}`, db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ start_id: startId, direction, edge, max_depth: maxDepth, k, via, weight, ...(opts?.nodeMatch ? { node_match: predBody(opts.nodeMatch) } : {}), ...(opts?.edgeMatch ? { edge_match: predBody(opts.edgeMatch) } : {}), ...(opts?.edgeType ? { edge_type: predBody(opts.edgeType) } : {}), ...(opts?.includePath ? { include_path: true } : {}), ...(opts?.includeVia ? { include_via: true } : {}) })
    });
    if (!response.ok) await throwForStatus(response, `Failed simple-paths on ${collectionName}/${startId}`);
    return response.json();
  }

  /** Graph analytics (#21): components | cycle | topo_sort | degree | communities. */
  async graphAnalysis(collectionName: string, analysis: string, opts: { direction?: 'outgoing' | 'incoming' | 'both'; edge?: string | null; via?: string | null; weight?: string | null; nodeMatch?: TraversePredicate; edgeMatch?: TraversePredicate; edgeType?: TraversePredicate; db?: string } = {}): Promise<any> {
    const response = await this.fetchAuth(this.apiUrl(`/api/graph-analysis/${collectionName}`, opts.db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ analysis, direction: opts.direction ?? 'outgoing', edge: opts.edge ?? null, via: opts.via ?? null, weight: opts.weight ?? null, ...(opts.nodeMatch ? { node_match: predBody(opts.nodeMatch) } : {}), ...(opts.edgeMatch ? { edge_match: predBody(opts.edgeMatch) } : {}), ...(opts.edgeType ? { edge_type: predBody(opts.edgeType) } : {}) })
    });
    if (!response.ok) await throwForStatus(response, `Failed graph analysis ${analysis} on ${collectionName}`);
    return response.json();
  }

  /**
   * Hybrid retrieval: FTS (sparse) + KNN (dense) fused with Reciprocal
   * Rank Fusion. Rows [{id, score (fused, desc), doc}]. rrfK 0 = engine
   * default 60. Needs an FTS index + a vector index on the collection.
   */
  async hybridSearch(collectionName: string, textField: string, textQuery: string, vecField: string, query: number[] | Float32Array, k = 10, rrfK = 0, db?: string, opts?: { filters?: Protocol.QueryOptions }): Promise<VectorHit[]> {
    const response = await this.fetchAuth(this.apiUrl(`/api/hybrid-search/${collectionName}`, db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ text_field: textField, text_query: textQuery, vec_field: vecField, query: Array.from(query), k, rrf_k: rrfK, ...(opts?.filters ? { filters: opts.filters } : {}) })
    });
    if (!response.ok) await throwForStatus(response, `Failed hybrid search on ${collectionName}`);
    return response.json();
  }

  /**
   * Text vector search (#36): the server embeds `text` via its configured
   * embed-srv ([embed] in hakobackend.toml) — no vector plumbing on the
   * client. 400 when the server has no [embed] configured; 502 when the
   * embed service is unreachable. Numeric `vectorSearch` is unchanged.
   */
  async vectorSearchText(collectionName: string, field: string, text: string, k = 10, metric: VectorMetric = 'cosine', db?: string, opts?: { filters?: Protocol.QueryOptions; maxDistance?: number }): Promise<VectorHit[]> {
    const response = await this.fetchAuth(this.apiUrl(`/api/vector-search-text/${collectionName}`, db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ field, text, k, metric, ...(opts?.filters ? { filters: opts.filters } : {}), ...(opts?.maxDistance !== undefined ? { max_distance: opts.maxDistance } : {}) })
    });
    if (!response.ok) await throwForStatus(response, `Failed text vector search on ${collectionName}.${field}`);
    return response.json();
  }

  /**
   * Text hybrid search (#36): server-side embedding, then the same
   * FTS+KNN RRF fusion as `hybridSearch`. Same configuration/error
   * contract as `vectorSearchText`.
   */
  async hybridSearchText(collectionName: string, textField: string, text: string, vecField: string, k = 10, rrfK = 0, db?: string, opts?: { filters?: Protocol.QueryOptions }): Promise<VectorHit[]> {
    const response = await this.fetchAuth(this.apiUrl(`/api/hybrid-search-text/${collectionName}`, db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ text_field: textField, text, vec_field: vecField, k, rrf_k: rrfK, ...(opts?.filters ? { filters: opts.filters } : {}) })
    });
    if (!response.ok) await throwForStatus(response, `Failed text hybrid search on ${collectionName}`);
    return response.json();
  }

  /**
   * Personalized PageRank: teleport mass `1 - damping` on the seed set
   * (seeds = ["col/id"] or [] for classic PageRank). damping 0 = engine
   * default 0.85; top 0 = all nodes. Rows [{node, score}] score desc.
   */
  async graphPagerank(collectionName: string, seeds: string[] = [], opts: { direction?: 'outgoing' | 'incoming' | 'both'; edge?: string; via?: string; damping?: number; top?: number } = {}, db?: string): Promise<Array<{ node: string; score: number }>> {
    const response = await this.fetchAuth(this.apiUrl(`/api/graph-pagerank/${collectionName}`, db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({
        seeds,
        direction: opts.direction ?? 'outgoing',
        edge: opts.edge ?? null,
        via: opts.via ?? null,
        damping: opts.damping ?? 0,
        top: opts.top ?? 0
      })
    });
    if (!response.ok) await throwForStatus(response, `Failed pagerank on ${collectionName}`);
    return response.json();
  }

  /**
   * Seed-scoped N-hop subgraph: `{nodes, edges}` around one seed (same
   * shape as a graph export). maxDepth = hop cap (default 10).
   */
  async subgraph(collectionName: string, seedId: string, opts: { direction?: 'outgoing' | 'incoming' | 'both'; edge?: string; via?: string; maxDepth?: number; projectFields?: string[] } = {}, db?: string): Promise<{ nodes: any[]; edges: any[] }> {
    const response = await this.fetchAuth(this.apiUrl(`/api/subgraph/${collectionName}`, db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({
        seed_id: seedId,
        direction: opts.direction ?? 'outgoing',
        edge: opts.edge ?? null,
        via: opts.via ?? null,
        max_depth: opts.maxDepth ?? 10,
        ...(opts.projectFields ? { project_fields: opts.projectFields } : {})
      })
    });
    if (!response.ok) await throwForStatus(response, `Failed subgraph on ${collectionName}/${seedId}`);
    return response.json();
  }

  /**
   * Move docs between collections (archive/restore): timestamp-preserving
   * put at dst first, fresh tombstone at src; returns {moved, missing}.
   * Refusals (excluded sides, same-side) surface as thrown errors.
   */
  async relocateDocs(src: string, dst: string, ids: string[], db?: string): Promise<{ moved: string[]; missing: string[] }> {
    const response = await this.fetchAuth(this.apiUrl('/api/relocate', db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ src, dst, ids })
    });
    if (!response.ok) await throwForStatus(response, `Failed to relocate ${src} -> ${dst}`);
    return response.json();
  }

  /** Explicit load of one (usually lazy archive) collection. */
  async loadCollection(collectionName: string, db?: string) {
    const response = await this.fetchAuth(this.apiUrl('/api/collections/load', db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ collection: collectionName })
    });
    if (!response.ok) await throwForStatus(response, `Failed to load collection ${collectionName}`);
    return response.json();
  }

  /** Explicit evict of one lazy collection (refuses non-lazy). */
  async unloadCollection(collectionName: string, db?: string) {
    const response = await this.fetchAuth(this.apiUrl('/api/collections/unload', db).toString(), {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ collection: collectionName })
    });
    if (!response.ok) await throwForStatus(response, `Failed to unload collection ${collectionName}`);
    return response.json();
  }

  /** Archive-group collections present but not loaded. */
  async unloadedCollections(db?: string): Promise<string[]> {
    const response = await this.fetchAuth(this.apiUrl('/api/collections/unloaded', db).toString(), {
      headers: this.headers
    });
    if (!response.ok) await throwForStatus(response, 'Failed to list unloaded collections');
    return response.json();
  }

  /**
   * Single-field read without fetching the whole doc: GET
   * /api/collections/{coll}/{id}/{field.path}. Returns the raw JSON
   * value (missing fields fall back to the legacy list shape server-side,
   * so an empty array is ambiguous — check doc existence first when it
   * matters). Dotted paths descend nested objects.
   */
  async getField<T = DocumentData>(docRef: DocumentReference<T>, fieldPath: string): Promise<any> {
    const response = await this.fetchAuth(this.apiUrl(`/api/collections/${docRef.collectionName}/${docRef.id}/${fieldPath}`, this.dbOf(docRef)).toString(), {
      headers: this.headers
    });
    if (response.status === 404) {
      return undefined;
    }
    if (!response.ok) await throwForStatus(response, `Failed to fetch field ${fieldPath} of ${docRef.id}`);
    return hydrateTimestamps(await response.json());
  }

  writeBatch(db?: string) {
    const operations: Protocol.BatchOperation[] = [];
    const targetDb = db ?? this.defaultDatabase;
    return {
      set: <T = DocumentData>(docRef: DocumentReference<T>, data: T, options: { merge?: boolean } = {}) => {
        operations.push({ type: 'set', collection: docRef.collectionName, id: docRef.id, data, options });
      },
      update: <T = DocumentData>(docRef: DocumentReference<T>, data: Partial<T>) => {
        operations.push({ type: 'update', collection: docRef.collectionName, id: docRef.id, data });
      },
      delete: <T = DocumentData>(docRef: DocumentReference<T>) => {
        operations.push({ type: 'delete', collection: docRef.collectionName, id: docRef.id });
      },
      commit: async () => {
        const response = await this.fetchAuth(this.apiUrl('/api/batch', targetDb).toString(), {
          method: 'POST',
          headers: this.headers,
          body: JSON.stringify({ operations })
        });
        if (!response.ok) await throwForStatus(response, 'Batch commit failed');
        const rawData = await response.json();
        return hydrateTimestamps(rawData);
      }
    };
  }

  async runTransaction(updateFunction: (transaction: any) => Promise<any>, db?: string) {
    const operations: Protocol.BatchOperation[] = [];
    const transaction = {
      get: async <T = DocumentData>(docRef: DocumentReference<T>) => {
        const snap = await this.getDoc(docRef);
        operations.push({ type: 'get', collection: docRef.collectionName, id: docRef.id });
        return snap;
      },
      set: <T = DocumentData>(docRef: DocumentReference<T>, data: T, options: { merge?: boolean } = {}) => {
        operations.push({ type: 'set', collection: docRef.collectionName, id: docRef.id, data, options });
      },
      update: <T = DocumentData>(docRef: DocumentReference<T>, data: Partial<T>) => {
        operations.push({ type: 'update', collection: docRef.collectionName, id: docRef.id, data });
      },
      delete: <T = DocumentData>(docRef: DocumentReference<T>) => {
        operations.push({ type: 'delete', collection: docRef.collectionName, id: docRef.id });
      }
    };

    const result = await updateFunction(transaction);

    const response = await this.fetchAuth(this.apiUrl('/api/transaction', db).toString(), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ operations })
    });

    if (!response.ok) await throwForStatus(response, 'Transaction failed');
    return result;
  }

  async getCountFromServer<T = DocumentData>(q: Query<T> | CollectionReference<T>, db?: string): Promise<Protocol.AggregateResult> {
    return this.aggregate(q, [{ type: 'count' }], db);
  }

  async getSumFromServer<T = DocumentData>(q: Query<T> | CollectionReference<T>, field: string, db?: string): Promise<Protocol.AggregateResult> {
    return this.aggregate(q, [{ type: 'sum', field }], db);
  }

  async getAverageFromServer<T = DocumentData>(q: Query<T> | CollectionReference<T>, field: string, db?: string): Promise<Protocol.AggregateResult> {
    return this.aggregate(q, [{ type: 'avg', field }], db);
  }

  async getMinFromServer<T = DocumentData>(q: Query<T> | CollectionReference<T>, field: string, db?: string): Promise<Protocol.AggregateResult> {
    return this.aggregate(q, [{ type: 'min', field }], db);
  }

  async getMaxFromServer<T = DocumentData>(q: Query<T> | CollectionReference<T>, field: string, db?: string): Promise<Protocol.AggregateResult> {
    return this.aggregate(q, [{ type: 'max', field }], db);
  }

  /** Grouped aggregation (#22): rows `[{key, <agg>: value}]`; docs absent
   * the group field are excluded, present-null groups under key null. */
  async groupByAggregate<T = DocumentData>(q: Query<T> | CollectionReference<T>, groupField: string, aggregations: Array<{ type: string; field?: string; alias?: string }>, db?: string): Promise<Protocol.AggregateRow[]> {
    const res = await this.aggregate(q, aggregations, db, groupField);
    return res.data() as unknown as Protocol.AggregateRow[];
  }

  private async aggregate<T = DocumentData>(q: Query<T> | CollectionReference<T>, aggregations: any[], db?: string, groupBy?: string): Promise<Protocol.AggregateResult<any>> {
    const queryObj = q instanceof CollectionReference ? new Query<T>(q) : q;
    const options = queryObj.buildOptions();

    const response = await this.fetchAuth(this.apiUrl(`/api/aggregate/${queryObj.colRef.name}`, db ?? queryObj.resolvedDb(this)).toString(), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ options, aggregations, ...(groupBy ? { group_by: groupBy } : {}) })
    });

    if (!response.ok) {
      await throwForStatus(response, 'Aggregation failed');
    }

    const result = await response.json();
    return {
      data: () => result,
      // hakobackend keys results `{type}_{field}` (`count_count` for counts).
      count: result.count_count !== undefined ? result.count_count : result.count,
    };
  }

  // --- Managed files (/api/files/*): byte files + metadata docs.
  // Metadata lives in the addressed collection; bytes are
  // content-addressed server-side. See HTTP_CONTRACT §15.

  async uploadFile(
    collection: string,
    id: string,
    file: Blob,
    opts: { field?: string; fileName?: string; db?: string } = {},
  ): Promise<{ id: string; file: FileMeta }> {
    const field = opts.field && opts.field !== 'file' ? `/${opts.field}` : '';
    const form = new FormData();
    form.append('file', file, opts.fileName ?? (file as File).name ?? 'upload');
    const response = await this.fetchAuth(this.apiUrl(`/api/files/${collection}/${id}${field}`, opts.db).toString(), {
      method: 'POST',
      headers: this.authHeaders(),
      body: form,
    });
    if (!response.ok) await throwForStatus(response, `Failed to upload file to ${collection}/${id}`);
    return response.json();
  }

  async uploadFiles(
    collection: string,
    files: Blob[],
    opts: { fileName?: (i: number) => string; db?: string } = {},
  ): Promise<Array<{ id: string; file: FileMeta }>> {
    const form = new FormData();
    files.forEach((f, i) => form.append('file', f, opts.fileName?.(i) ?? (f as File).name ?? `upload-${i}`));
    const response = await this.fetchAuth(this.apiUrl(`/api/files/${collection}`, opts.db).toString(), {
      method: 'POST',
      headers: this.authHeaders(),
      body: form,
    });
    if (!response.ok) await throwForStatus(response, `Failed batch upload to ${collection}`);
    return response.json();
  }

  async downloadFile(
    collection: string,
    id: string,
    opts: { field?: string; db?: string } = {},
  ): Promise<Blob> {
    const field = opts.field && opts.field !== 'file' ? `/${opts.field}` : '';
    const response = await this.fetchAuth(this.apiUrl(`/api/files/${collection}/${id}${field}`, opts.db).toString(), {
      headers: this.authHeaders(),
    });
    if (!response.ok) await throwForStatus(response, `Failed to download file ${collection}/${id}`);
    return response.blob();
  }

  async deleteFile(
    collection: string,
    id: string,
    opts: { field?: string; db?: string } = {},
  ): Promise<{ ok: boolean }> {
    const field = opts.field && opts.field !== 'file' ? `/${opts.field}` : '';
    const response = await this.fetchAuth(this.apiUrl(`/api/files/${collection}/${id}${field}`, opts.db).toString(), {
      method: 'DELETE',
      headers: this.authHeaders(),
    });
    if (!response.ok) await throwForStatus(response, `Failed to delete file ${collection}/${id}`);
    return response.json();
  }

  /** Mint a signed URL (relative; same-origin usable as-is). */
  async signFile(
    collection: string,
    id: string,
    expSecs: number,
    opts: { field?: string; db?: string } = {},
  ): Promise<{ url: string; exp: number }> {
    const field = opts.field && opts.field !== 'file' ? `/${opts.field}` : '';
    const url = this.apiUrl(`/api/files/${collection}/${id}${field}`, opts.db);
    url.searchParams.append('sign', String(expSecs));
    const response = await this.fetchAuth(url.toString(), { headers: this.authHeaders() });
    if (!response.ok) await throwForStatus(response, `Failed to sign file ${collection}/${id}`);
    return response.json();
  }

  /** Authorization header only (multipart bodies set their own content type). */
  private authHeaders(): HeadersInit {
    const h: HeadersInit = {};
    if (this.identity?.token) {
      h["Authorization"] = `Bearer ${this.identity.token}`;
    }
    return h;
  }

  async listCollections(db?: string): Promise<string[]> {
    const response = await this.fetchAuth(this.apiUrl('/api/collections', db).toString(), {
      headers: this.headers
    });
    if (!response.ok) await throwForStatus(response, 'Failed to fetch collections');
    return response.json();
  }

  async createCollection(name: string, db?: string): Promise<{ success: boolean }> {
    const response = await this.fetchAuth(this.apiUrl('/api/collections', db).toString(), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ name })
    });
    if (!response.ok) await throwForStatus(response, 'Failed to create collection');
    return response.json();
  }

  async getSystemInfo(): Promise<{ status: string; type: string }> {
    const response = await this.fetchAuth(this.absUrl('/api/health'));
    if (!response.ok) await throwForStatus(response, 'Failed to fetch system info');
    const body = await response.json();
    // hakobackend reports `{status, db}`; legacy callers read `.type`.
    return { status: body.status, type: body.db ?? body.type };
  }

  /** Readiness probe (#39): true when the server reports ready.
   * Never throws (a probe must not crash its caller). */
  async ready(): Promise<boolean> {
    try {
      const response = await fetch(this.absUrl('/api/ready').toString());
      if (!response.ok) return false;
      const body = await response.json().catch(() => null);
      return body?.ready ?? true;
    } catch {
      return false;
    }
  }

  // --- Local auth (BFF cookies + bearer-capable responses) ---

  async register(id: string, password: string, extra?: Record<string, any>) {
    const response = await this.fetchAuth(this.absUrl('/api/auth/register'), {
      method: 'POST',
      headers: this.headers,
      // Extra fields first (#42 L1): a caller object can never override
      // the credentials being registered.
      body: JSON.stringify({ ...(extra || {}), id, password })
    });
    if (!response.ok) await throwForStatus(response, 'Registration failed');
    return response.json();
  }

  async login(id: string, password: string) {
    const response = await this.fetchAuth(this.absUrl('/api/auth/login'), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ id, password })
    });
    if (!response.ok) await throwForStatus(response, 'Login failed');
    return response.json();
  }

  async logout() {
    const response = await this.fetchAuth(this.absUrl('/api/auth/logout'), {
      method: 'POST',
      headers: this.headers
    });
    if (!response.ok) await throwForStatus(response, 'Logout failed');
    // Clear the local identity mirror (#42 L4): token, socket identity,
    // and snapshot refetch/purge follow from setIdentity.
    this.setIdentity(null);
    return response.json();
  }

  /**
   * Rotate the refresh token (#24): cookie-mode by default; pass a
   * stored refresh token for token-response deployments (server knob).
   * Returns the issuance JSON — wiring the new access token into
   * setIdentity (or your TokenSource) stays the app's job.
   */
  async refresh(refreshToken?: string) {
    const response = await this.fetchAuth(this.absUrl('/api/auth/refresh'), {
      method: 'POST',
      headers: this.headers,
      ...(refreshToken ? { body: JSON.stringify({ refresh_token: refreshToken }) } : {})
    });
    if (!response.ok) await throwForStatus(response, 'Refresh failed');
    return response.json();
  }

  /**
   * GitHub OAuth entry URL (#24): navigate the browser here; the server
   * runs PKCE + state and lands back with a local session cookie
   * (credentials: 'include' / same-origin applies to later calls).
   */
  githubLoginUrl(): string {
    return this.absUrl('/api/auth/github/login');
  }

  async me() {
    const response = await this.fetchAuth(this.absUrl('/api/auth/me'), {
      headers: this.headers
    });
    if (!response.ok) await throwForStatus(response, 'Failed to fetch profile');
    return response.json();
  }

  /** Link another provider identity to the signed-in account (#169):
   * present a fresh token from that provider. Explicit only — never
   * inferred from email. 409 when the identity is bound elsewhere. */
  async linkAccount(providerToken: string): Promise<{ success: boolean; linked: string; already: boolean }> {
    const response = await this.fetchAuth(this.absUrl('/api/auth/link'), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ token: providerToken })
    });
    if (!response.ok) await throwForStatus(response, 'Failed to link account');
    return response.json();
  }

  /** Remove one of the caller's provider links (#169). */
  async unlinkAccount(providerUid: string): Promise<{ success: boolean }> {
    const response = await this.fetchAuth(this.absUrl('/api/auth/unlink'), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ provider_uid: providerUid })
    });
    if (!response.ok) await throwForStatus(response, 'Failed to unlink account');
    return response.json();
  }

  /** List the caller's linked provider identities (#169). */
  async listLinks(): Promise<LinkRecord[]> {
    const response = await this.fetchAuth(this.absUrl('/api/auth/links'), { headers: this.headers });
    if (!response.ok) await throwForStatus(response, 'Failed to list links');
    return response.json();
  }

  /** Request an email-verification token (#170): self callers receive
   * an ack only (the token is delivered via the server webhook to the
   * app's mailer — never echoed, so verification can't self-attest);
   * admin/service callers receive the token for operator delivery. */
  async requestEmailVerification(uid?: string): Promise<ActionTokenIssuance> {
    const response = await this.fetchAuth(this.absUrl('/api/auth/verify-email/request'), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify(uid ? { uid } : {})
    });
    if (!response.ok) await throwForStatus(response, 'Failed to request email verification');
    return response.json();
  }

  /** Confirm email verification with a delivered token (#170). */
  async confirmEmailVerification(token: string): Promise<{ success: boolean }> {
    const response = await this.fetchAuth(this.absUrl('/api/auth/verify-email/confirm'), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ token })
    });
    if (!response.ok) await throwForStatus(response, 'Failed to confirm email verification');
    return response.json();
  }

  /** Request a password-reset token (#170): uniform ack; a token is
   * returned only to admin/service/self-authenticated callers — other
   * callers' tokens are delivered via the server's configured webhook
   * and never appear here. */
  async requestPasswordReset(login: string): Promise<{ success: boolean; token?: string; exp?: number }> {
    const response = await this.fetchAuth(this.absUrl('/api/auth/password-reset/request'), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ login })
    });
    if (!response.ok) await throwForStatus(response, 'Failed to request password reset');
    return response.json();
  }

  /** Complete a password reset with a delivered token (#170): sets the
   * new password and revokes all existing sessions. */
  async confirmPasswordReset(token: string, password: string): Promise<{ success: boolean }> {
    const response = await this.fetchAuth(this.absUrl('/api/auth/password-reset/confirm'), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ token, password })
    });
    if (!response.ok) await throwForStatus(response, 'Failed to reset password');
    return response.json();
  }

  // --- Admin (is_admin-gated; same Bearer token) ---

  /** Soft-delete retention record: what was deleted, when, and when the
   * sweeper may purge it. `collection` scopes the list; omit for all. */
  async restoreAvailable(collection?: string, db?: string): Promise<RestoreRecord[]> {
    const url = this.apiUrl('/api/admin/restore-available', db);
    if (collection) url.searchParams.append('collection', collection);
    const response = await this.fetchAuth(url.toString(), { headers: this.headers });
    if (!response.ok) await throwForStatus(response, 'Failed to list restorable documents');
    return response.json();
  }

  /** Soft-deleted docs due for the sweeper purge. `collection` scopes the
   * list; omit for all. */
  async deleteQueue(collection?: string, db?: string): Promise<RestoreRecord[]> {
    const url = this.apiUrl('/api/admin/delete-queue', db);
    if (collection) url.searchParams.append('collection', collection);
    const response = await this.fetchAuth(url.toString(), { headers: this.headers });
    if (!response.ok) await throwForStatus(response, 'Failed to list the delete queue');
    return response.json();
  }

  /** Undo a soft delete (409 when a policy cancel-rule rejects it,
   * 404 when no retention record exists). Returns the live doc. */
  async restoreDoc(collection: string, id: string, db?: string): Promise<DocumentData> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/restore', db).toString(), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ collection, id })
    });
    if (!response.ok) await throwForStatus(response, `Failed to restore ${collection}/${id}`);
    return hydrateTimestamps(await response.json());
  }

  /** Run one sweeper pass now: purge tombstones past their window.
   * Returns the purged record count. */
  async sweepNow(): Promise<{ purged: number }> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/sweep').toString(), {
      method: 'POST',
      headers: this.headers
    });
    if (!response.ok) await throwForStatus(response, 'Failed to run the sweeper');
    return response.json();
  }

  /** Effective config snapshot (paths, public config, secret presence). */
  /** Engine-wide stats map (driver-specific keys). Admin-gated server-side. */
  async engineStats(db?: string): Promise<Protocol.EngineStats> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/engine/stats', db).toString(), { headers: this.headers });
    if (!response.ok) await throwForStatus(response, 'Failed to fetch engine stats');
    return response.json();
  }

  /** Resolved engine configuration (driver-specific shape). */
  async effectiveConfig(db?: string): Promise<Protocol.EffectiveConfig> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/engine/effective-config', db).toString(), { headers: this.headers });
    if (!response.ok) await throwForStatus(response, 'Failed to fetch effective config');
    return response.json();
  }

  /** Are all indexes built/searchable on this driver? */
  async indexesReady(db?: string): Promise<{ ready: boolean }> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/engine/indexes-ready', db).toString(), { headers: this.headers });
    if (!response.ok) await throwForStatus(response, 'Failed to fetch indexes readiness');
    return response.json();
  }

  /** Cluster topology + accounting (#37). Admin-gated server-side;
   * non-cluster drivers answer 501. */
  async clusterInfo(db?: string): Promise<Protocol.ClusterInfo> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/cluster/info', db).toString(), { headers: this.headers });
    if (!response.ok) await throwForStatus(response, 'Failed to fetch cluster info');
    return response.json();
  }

  /** Per-replica health (#37): drives the lag-guard recomputation
   * server-side before answering. */
  async clusterHealth(db?: string): Promise<Protocol.ReplicaHealthInfo[]> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/cluster/health', db).toString(), { headers: this.headers });
    if (!response.ok) await throwForStatus(response, 'Failed to fetch cluster health');
    return response.json();
  }

  /** Promote a member to writer (#37); resolves with the new epoch.
   * Out-of-range/tailer index = 400 server-side. */
  async clusterPromote(index: number, db?: string): Promise<{ epoch: number }> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/cluster/promote', db).toString(), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ index }),
    });
    if (!response.ok) await throwForStatus(response, `Failed to promote cluster member ${index}`);
    return response.json();
  }

  /** Audit journal window (#159): newest-first entries from the bounded
   * in-memory ring mirroring the journald stream. Admin-gated.
   * `ev` = exact event string filter; `actor` matches the entry's
   * login/uid/admin field; `limit` default 100, clamped server-side. */
  async adminAudit(opts?: { ev?: string; actor?: string; limit?: number }, db?: string): Promise<Protocol.AuditEntry[]> {
    const url = this.apiUrl('/api/admin/audit', db);
    if (opts?.ev) url.searchParams.set('ev', opts.ev);
    if (opts?.actor) url.searchParams.set('actor', opts.actor);
    if (opts?.limit !== undefined) url.searchParams.set('limit', String(opts.limit));
    const response = await this.fetchAuth(url.toString(), { headers: this.headers });
    if (!response.ok) await throwForStatus(response, 'Failed to fetch audit entries');
    return response.json();
  }

  /** Privileged user-attribute update (#249): set/clear allowlisted
   * `[identity].attrs` fields on a local user doc (promotion without
   * offline edits). Admin-gated server-side (`admin_uids`); only
   * allowlisted fields are writable and `password_hash` never is.
   * Empty string / null clears the claim; claims land at the target's
   * next login/refresh. `id` is the raw local user id or the
   * `local:`-prefixed uid. */
  async adminSetUserAttrs(id: string, attrs: Record<string, string | null>, db?: string): Promise<Protocol.UserAttrsResult> {
    const response = await this.fetchAuth(this.apiUrl(`/api/admin/users/${id}/attrs`, db).toString(), {
      method: 'PATCH',
      headers: this.headers,
      body: JSON.stringify(attrs),
    });
    if (!response.ok) await throwForStatus(response, `Failed to update attrs for user ${id}`);
    return response.json();
  }

  /** SSE change-stream URL (contract §7): GET /api/stream/<collection>
   * with `options` (Query snapshot+filter) and optional `group`.
   * The WS watch API is the primary realtime surface; this URL serves
   * EventSource/curl consumers. */
  collectionStreamUrl(collectionName: string, opts?: { options?: Protocol.QueryOptions; group?: string; token?: string }, db?: string): string {
    const url = this.apiUrl(`/api/stream/${collectionName}`, db);
    if (opts?.options) url.searchParams.set('options', JSON.stringify(opts.options));
    if (opts?.group) url.searchParams.set('group', opts.group);
    // ?token= fallback lands in the URL — TLS only (contract §7).
    // Without it, cookie auth rides same-origin EventSource requests.
    if (opts?.token) url.searchParams.set('token', opts.token);
    return url.toString();
  }

  /** Browser EventSource subscription over collectionStreamUrl.
   * Returns null where EventSource is unavailable (Node, tests).
   * Caller owns close(). */
  collectionStream(
    collectionName: string,
    opts?: { options?: Protocol.QueryOptions; group?: string; token?: string },
    handlers?: { onChange?: (doc: any) => void; onError?: (e: any) => void },
    db?: string,
  ): EventSource | null {
    if (typeof EventSource === 'undefined') return null;
    const es = new EventSource(this.collectionStreamUrl(collectionName, opts, db));
    if (handlers?.onChange) {
      es.addEventListener('change', (e: MessageEvent) => {
        try {
          handlers.onChange!(JSON.parse(e.data));
        } catch {
          handlers.onChange!(e.data);
        }
      });
    }
    if (handlers?.onError) es.onerror = handlers.onError;
    return es;
  }

  /** Per-collection size/accounting snapshot. */
  async collectionStats(collectionName: string, db?: string): Promise<Protocol.CollectionStats> {
    const url = this.apiUrl('/api/admin/collection-stats', db);
    url.searchParams.set('collection', collectionName);
    const response = await this.fetchAuth(url.toString(), { headers: this.headers });
    if (!response.ok) await throwForStatus(response, `Failed collection stats for ${collectionName}`);
    return response.json();
  }

  /** Drop a collection entirely (admin). Returns the engine report. */
  async dropCollection(collectionName: string, db?: string): Promise<Protocol.DropCollectionReport> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/collection/drop', db).toString(), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ collection: collectionName })
    });
    if (!response.ok) await throwForStatus(response, `Failed to drop collection ${collectionName}`);
    return response.json();
  }

  /** Rename a collection (admin). Returns the moved document count. */
  async renameCollection(collectionName: string, newName: string, db?: string): Promise<Protocol.RenameCollectionReport> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/collection/rename', db).toString(), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ collection: collectionName, new: newName })
    });
    if (!response.ok) await throwForStatus(response, `Failed to rename collection ${collectionName}`);
    return response.json();
  }

  /** Reset a collection: purge its tombstones (admin). Returns {purged}. */
  async resetCollection(collectionName: string, db?: string): Promise<{ purged: number }> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/collection/reset', db).toString(), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ collection: collectionName })
    });
    if (!response.ok) await throwForStatus(response, `Failed to reset collection ${collectionName}`);
    return response.json();
  }

  /**
   * Backup the whole engine database to a server-side path (admin).
   * `dest` must sit OUTSIDE the data dir (backup copies the root tree).
   */
  async backup(dest: string, db?: string): Promise<Protocol.BackupResult> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/backup', db).toString(), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ dest })
    });
    if (!response.ok) await throwForStatus(response, 'Failed to run backup');
    return response.json();
  }

  /** Compact engine storage (whole engine, or one collection). */
  async compact(collectionName?: string, db?: string): Promise<Protocol.SuccessResult> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/compact', db).toString(), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify(collectionName ? { collection: collectionName } : {})
    });
    if (!response.ok) await throwForStatus(response, 'Failed to compact');
    return response.json();
  }

  /** Vacuum one collection (admin). */
  async vacuum(collectionName: string, db?: string): Promise<Protocol.SuccessResult> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/vacuum', db).toString(), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ collection: collectionName })
    });
    if (!response.ok) await throwForStatus(response, `Failed to vacuum ${collectionName}`);
    return response.json();
  }

  /** Flush engine buffers to disk (admin). */
  async flush(db?: string): Promise<Protocol.SuccessResult> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/flush', db).toString(), {
      method: 'POST',
      headers: this.headers
    });
    if (!response.ok) await throwForStatus(response, 'Failed to flush');
    return response.json();
  }

  /** The admin config snapshot: the redacted config + the secret
   * presence (never a secret itself). */
  async adminConfig(): Promise<Protocol.AdminConfig> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/config').toString(), { headers: this.headers });
    if (!response.ok) await throwForStatus(response, 'Failed to fetch admin config');
    return response.json();
  }

  /** Policy diagnostic (#39/#35): why would this identity be allowed or
   * denied on this collection+method? Admin-gated server-side; read-only.
   * `fields_allowed` is null when neither `data` nor `doc` is given. */
  async policyEval(input: {
    collection: string;
    method: 'get' | 'list' | 'create' | 'update' | 'delete';
    uid?: string | null;
    claims?: Record<string, any>;
    doc?: Record<string, any> | null;
    data?: Record<string, any> | null;
  }, db?: string): Promise<{
    collection: string;
    policy: string;
    method: string;
    allowed: boolean;
    rule_is_fields: boolean;
    strip_fields: string[];
    fields_allowed: boolean | null;
  }> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/policy/eval', db).toString(), {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify(input),
    });
    if (!response.ok) await throwForStatus(response, 'Failed to evaluate policy');
    return response.json();
  }

  /** Read one `__backend` config section (`policy` | `aliases` |
   * `service`): 404 when not set. Values are audited server-side. */
  async getBackendSection(section: 'policy' | 'aliases' | 'service', db?: string): Promise<DocumentData | null> {
    const response = await this.fetchAuth(this.apiUrl(`/api/admin/backend/${section}`, db).toString(), { headers: this.headers });
    if (response.status === 404) return null;
    if (!response.ok) await throwForStatus(response, `Failed to read __backend/${section}`);
    return response.json();
  }

  /** Write one `__backend` config section (validated at write time).
   * policy: `{ toml }`; aliases: `{ decl: [...] }`; service: `{ keys }`.
   * Apply afterwards with reload(). */
  async putBackendSection(section: 'policy' | 'aliases' | 'service', doc: DocumentData, db?: string): Promise<Protocol.BackendSectionWrite> {
    const response = await this.fetchAuth(this.apiUrl(`/api/admin/backend/${section}`, db).toString(), {
      method: 'PUT',
      headers: this.headers,
      body: JSON.stringify(doc)
    });
    if (!response.ok) await throwForStatus(response, `Failed to store __backend/${section}`);
    return response.json();
  }

  /** Roll back one `__backend` config section: the next reload falls back
   * to the config file's value for that section. */
  async deleteBackendSection(section: 'policy' | 'aliases' | 'service', db?: string): Promise<Protocol.BackendSectionDelete> {
    const response = await this.fetchAuth(this.apiUrl(`/api/admin/backend/${section}`, db).toString(), {
      method: 'DELETE',
      headers: this.headers
    });
    if (!response.ok) await throwForStatus(response, `Failed to remove __backend/${section}`);
    return response.json();
  }

  /** Hot-reload: applies `__backend` sections over the config file.
   *
   * Failure = 400 with the old config fully retained. The answer splits
   * the changed config keys into the ones applied in place and the ones
   * that need a restart. */
  async reload(): Promise<Protocol.ReloadResult> {
    const response = await this.fetchAuth(this.apiUrl('/api/admin/reload').toString(), {
      method: 'POST',
      headers: this.headers
    });
    if (!response.ok) await throwForStatus(response, 'Failed to reload');
    return response.json();
  }
}

/**
 * Reference Classes
 */
export class CollectionReference<T = DocumentData> {
  readonly path: string;

  constructor(
    public client: HakoBackendClient,
    public name: string,
    public converter: FirestoreDataConverter<T> | null = null,
    public db?: string
  ) {
    this.path = name;
  }

  withConverter<U>(converter: FirestoreDataConverter<U>): CollectionReference<U> {
    return new CollectionReference<U>(this.client, this.name, converter, this.db);
  }
}

export class DocumentReference<T = DocumentData> {
  readonly path: string;
  declare readonly __refType: T;

  constructor(
    public client: HakoBackendClient,
    public collectionName: string,
    public id: string,
    public db?: string
  ) {
    this.path = collectionName ? `${collectionName}/${id}` : id;
  }
}

export class Query<T = DocumentData> {
  constructor(
    public colRef: CollectionReference<T>,
    public constraints: QueryConstraint[] = [],
    public isGroup: boolean = false,
    public db?: string
  ) {}

  /** Effective database: query override ?? collection db (server default applies when unset). */
  resolvedDb(client: HakoBackendClient): string {
    return this.db ?? this.colRef.db ?? client.defaultDatabase;
  }

  buildOptions(): Protocol.QueryOptions {
    const options: Protocol.QueryOptions = { filters: [], fields: [], orderBy: [] };
    this.constraints.forEach(c => c.apply(options));
    return options;
  }
}

/**
 * Snapshot Implementations (exported for the watch engine + tests;
 * consumers normally meet these through snapshots, not imports).
 */
export class HakoBackendDocumentSnapshot<T> implements DocumentSnapshot<T> {
  constructor(
    public id: string,
    private _data: any | undefined,
    public exists: boolean,
    public ref: DocumentReference<T>,
    private converter: FirestoreDataConverter<T> | null = null
  ) {}

  data(): T | undefined {
    if (!this._data) return undefined;
    if (this.converter) {
      const rawSnap = new HakoBackendQueryDocumentSnapshot<any>(this.id, this._data, this.ref);
      return this.converter.fromFirestore(rawSnap);
    }
    return this._data as T;
  }
}

export class HakoBackendQueryDocumentSnapshot<T> extends HakoBackendDocumentSnapshot<T> implements QueryDocumentSnapshot<T> {
  constructor(id: string, data: T, ref: DocumentReference<T>) {
    super(id, data, true, ref);
  }
  data(): T { return super.data()!; }
}

export const hakobackend = new HakoBackendClient();
