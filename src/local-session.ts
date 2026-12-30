/**
 * Opt-in local-session manager for browser apps on the gateway's local
 * issuer with `local_token_response = true` (#74): short-lived access JWT
 * + rotating opaque refresh token with server-side reuse-detection.
 *
 * Why this exists: the SDK core deliberately leaves token storage and
 * refresh scheduling to the app (`TokenSource`/`bindTokenSource`), but
 * every token-response browser consumer otherwise re-implements the same
 * glue — and the common mistakes are production 403s:
 *  - the access JWT expires silently; the UI still looks signed in while
 *    writes are denied (`403 Permission denied by policy`);
 *  - two tabs presenting the same refresh token concurrently trip
 *    reuse-detection and the server revokes **all** sessions.
 *
 * This helper owns the rotating pair instead: proactive refresh before
 * expiry, single-flight refresh within the tab, and a lease-coordinated
 * single-flight across tabs (only the lease leader ever presents a
 * refresh token; followers adopt the rotated pair). It never disables or
 * weakens server-side reuse-detection — see the residual-risk note on
 * `createLocalSessionManager`. Framework-free; plug `manager.tokenSource`
 * into `bindTokenSource` exactly like any other source.
 */

import type { HakoBackendClient } from './client';
import type { TokenSource } from './auth';

/** One rotating token pair plus the metadata the manager schedules by. */
export interface LocalSessionTokens {
  accessToken: string;
  refreshToken: string;
  /** Access-token lifetime in seconds, as issued (`expires_in`). */
  expiresInSec: number;
  /** Epoch ms when this pair was adopted/issued locally. */
  issuedAt: number;
}

/** Wire shape of a local-issuer token response (`local_token_response`). */
export interface LocalSessionIssuance {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

/**
 * Persistence for the token pair. The SDK imposes no store: supply
 * localStorage/sessionStorage/a memory map/your own vault. `subscribe`
 * (optional) fires when another tab/context changes the stored pair —
 * the default adapter wires it to the `storage` event.
 */
export interface SessionStorageAdapter {
  load(): LocalSessionTokens | null;
  save(tokens: LocalSessionTokens): void;
  clear(): void;
  subscribe?(cb: () => void): () => void;
}

export interface LocalSessionManagerOptions {
  client: HakoBackendClient;
  /** Fresh pair from a login response. Wins over stored tokens when given. */
  initial?: LocalSessionIssuance;
  /** Token persistence. Default: localStorage-backed (memory fallback). */
  storage?: SessionStorageAdapter;
  /**
   * Storage key for the default adapter. Default `hakodb.localSession.v1`,
   * namespaced per backend (`…:<name|origin>`) when the client targets a
   * non-default backend (#76).
   */
  storageKey?: string;
  /** Fired whenever the pair changes (initial adoption, rotation, cross-tab adoption). */
  onTokens?: (tokens: LocalSessionTokens) => void;
  /** Fired exactly once when the server rejects the refresh token (session ended). */
  onExpired?: () => void;
  /** Refresh when the remaining access lifetime drops to this many seconds. Default 120. */
  refreshLeadSec?: number;
  /** Proactive-check cadence in ms. Default 60_000. */
  checkIntervalMs?: number;
}

export interface LocalSessionManager {
  /** A `TokenSource` to hand to `bindTokenSource`. */
  tokenSource: TokenSource;
  /** Current access token, refreshing first when inside the lead window. */
  ensureFresh(): Promise<string | null>;
  /** Force one refresh cycle now. Resolves false when refresh was rejected/failed. */
  refreshNow(): Promise<boolean>;
  /**
   * Run `fn`; on a permission (403) failure, force one refresh and retry
   * exactly once. A rejected refresh fires `onExpired` and rethrows the
   * original error.
   */
  retryOn403<T>(fn: () => Promise<T>): Promise<T>;
  /** Current pair (or null when there is no live session). */
  getTokens(): LocalSessionTokens | null;
  /** Stop timers/listeners and release any held lease. Terminal. */
  stop(): void;
}

const DEFAULT_STORAGE_KEY = 'hakodb.localSession.v1';
const LEASE_TTL_MS = 10_000;
const LEASE_VERIFY_MS = 10;
const FOLLOW_WAIT_MS = 12_000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function randomId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isPermissionError(e: unknown): boolean {
  if (e !== null && typeof e === 'object' && (e as { status?: unknown }).status === 403) return true;
  return e instanceof Error && e.message.startsWith('Permission denied by security rules');
}

function isAuthRejected(e: unknown): boolean {
  if (e !== null && typeof e === 'object' && (e as { status?: unknown }).status === 401) return true;
  return e instanceof Error && /HTTP 401/.test(e.message);
}

/** Default adapter: localStorage when usable, in-memory otherwise (SSR/tests). */
function defaultStorage(key: string): { adapter: SessionStorageAdapter; shared: boolean } {
  let memory: LocalSessionTokens | null = null;
  const ls = (): Storage | null => {
    try {
      if (typeof window === 'undefined') return null;
      return window.localStorage;
    } catch {
      return null; // e.g. storage disabled / privacy mode
    }
  };
  const adapter: SessionStorageAdapter = {
    load: () => {
      const store = ls();
      if (!store) return memory;
      try {
        const raw = store.getItem(key);
        return raw ? (JSON.parse(raw) as LocalSessionTokens) : null;
      } catch {
        return memory;
      }
    },
    save: (tokens) => {
      memory = tokens;
      try {
        ls()?.setItem(key, JSON.stringify(tokens));
      } catch {
        // memory copy above is the fallback
      }
    },
    clear: () => {
      memory = null;
      try {
        ls()?.removeItem(key);
      } catch {
        // already clear in memory
      }
    },
    subscribe: (cb) => {
      if (typeof window === 'undefined') return () => {};
      const onStorage = (e: StorageEvent) => {
        if (e.key === key) cb();
      };
      window.addEventListener('storage', onStorage);
      return () => window.removeEventListener('storage', onStorage);
    },
  };
  return { adapter, shared: typeof window !== 'undefined' && ls() !== null };
}

/**
 * Create the manager. SSR-safe: with no window, timers/listeners/lease are
 * inert and only the in-memory pair + manual `refreshNow`/`ensureFresh`
 * work.
 *
 * Residual risk (inherent to rotation, documented honestly): if the
 * lease leader dies after the server rotated the refresh token but
 * before persisting the new pair, the stored pair is stale and the next
 * presentation trips reuse-detection. The leader persists immediately on
 * refresh response and holds the lease across the call to shrink this
 * window; it cannot be eliminated client-side without a server grace
 * period, which this helper deliberately does not ask for.
 */
export function createLocalSessionManager(opts: LocalSessionManagerOptions): LocalSessionManager {
  const {
    client,
    initial,
    onTokens,
    onExpired,
    refreshLeadSec = 120,
    checkIntervalMs = 60_000,
  } = opts;
  // #76: default storage key is namespaced per backend (discovery name or
  // explicit-baseUrl origin) so rotating pairs for different backends can
  // never cross-contaminate. Env-default clients keep the plain key.
  const storageNamespace =
    typeof client.sessionStorageNamespace === 'function' ? client.sessionStorageNamespace() : '';
  const storageKey =
    opts.storageKey ??
    (storageNamespace ? `${DEFAULT_STORAGE_KEY}:${storageNamespace}` : DEFAULT_STORAGE_KEY);
  const fallback = defaultStorage(storageKey);
  const storage = opts.storage ?? fallback.adapter;
  // The cross-tab lease lives in localStorage itself, so it only
  // coordinates when tokens are also shared that way (default adapter).
  const leaseShared = opts.storage ? false : fallback.shared;

  const tabId = randomId();
  const leaseKey = `${storageKey}:lease`;

  let current: LocalSessionTokens | null = null;
  let inflight: Promise<boolean> | null = null;
  let stopped = false;
  let expiredNotified = false;
  const subscribers = new Set<() => void>();

  const notify = () => subscribers.forEach((cb) => cb());

  function adopt(tokens: LocalSessionTokens, persist: boolean): void {
    current = tokens;
    if (persist) {
      try {
        storage.save(tokens);
      } catch {
        // persistence is best-effort; the in-memory pair still works
      }
    }
    notify();
    onTokens?.(tokens);
  }

  function expire(): void {
    current = null;
    try {
      storage.clear();
    } catch {
      // best-effort
    }
    notify();
    if (!expiredNotified) {
      expiredNotified = true;
      onExpired?.();
    }
  }

  // ---- cross-tab lease (localStorage) ----

  function readLease(): { owner: string; expiresAt: number } | null {
    try {
      const raw = window.localStorage.getItem(leaseKey);
      return raw ? (JSON.parse(raw) as { owner: string; expiresAt: number }) : null;
    } catch {
      return null;
    }
  }

  async function acquireLease(): Promise<boolean> {
    if (!leaseShared) return true;
    const cur = readLease();
    if (cur && cur.owner !== tabId && cur.expiresAt > Date.now()) return false;
    try {
      window.localStorage.setItem(leaseKey, JSON.stringify({ owner: tabId, expiresAt: Date.now() + LEASE_TTL_MS }));
    } catch {
      return true; // storage unusable mid-flight: fall back to in-tab flight
    }
    // Yield so a same-moment competitor's write lands before verifying —
    // whoever's id survives the re-read is the single leader.
    await sleep(LEASE_VERIFY_MS);
    return readLease()?.owner === tabId;
  }

  function releaseLease(): void {
    if (!leaseShared) return;
    try {
      if (readLease()?.owner === tabId) window.localStorage.removeItem(leaseKey);
    } catch {
      // best-effort
    }
  }

  // ---- core refresh (single-flight) ----

  async function waitForAdoption(fromIssuedAt: number): Promise<boolean> {
    const deadline = Date.now() + FOLLOW_WAIT_MS;
    while (Date.now() < deadline && !stopped) {
      let loaded: LocalSessionTokens | null = null;
      try {
        loaded = storage.load();
      } catch {
        loaded = null;
      }
      if (loaded && loaded.issuedAt > fromIssuedAt) {
        adopt(loaded, false);
        return true;
      }
      await sleep(100);
    }
    return false;
  }

  async function doRefresh(): Promise<boolean> {
    if (stopped || !current) return false;
    const snapshot = current;
    if (!(await acquireLease())) {
      // Follower: another tab is rotating; adopt its pair, never present ours.
      return waitForAdoption(snapshot.issuedAt);
    }
    try {
      const issuance = (await client.refresh(snapshot.refreshToken)) as LocalSessionIssuance;
      if (!issuance || typeof issuance.access_token !== 'string') return false;
      const next: LocalSessionTokens = {
        accessToken: issuance.access_token,
        refreshToken: issuance.refresh_token ?? snapshot.refreshToken,
        expiresInSec: issuance.expires_in ?? snapshot.expiresInSec,
        issuedAt: Date.now(),
      };
      expiredNotified = false;
      adopt(next, true);
      return true;
    } catch (e) {
      if (isAuthRejected(e)) {
        expire();
      }
      return false;
    } finally {
      releaseLease();
    }
  }

  function refreshOnce(): Promise<boolean> {
    if (!inflight) {
      inflight = doRefresh().finally(() => {
        inflight = null;
      });
    }
    return inflight;
  }

  // ---- proactive checks ----

  function maybeAdoptStored(): void {
    if (current) return;
    let loaded: LocalSessionTokens | null = null;
    try {
      loaded = storage.load();
    } catch {
      loaded = null;
    }
    if (loaded) {
      adopt(loaded, false);
      return;
    }
    // #76 legacy fallback (default adapter only): a pair stored under the
    // plain pre-namespacing key is adopted once and re-persisted under the
    // namespaced key, so adopting a per-backend `baseUrl` does not orphan
    // the existing session. The legacy copy is left in place.
    if (!opts.storage && storageKey !== DEFAULT_STORAGE_KEY && typeof window !== 'undefined') {
      try {
        const raw = window.localStorage.getItem(DEFAULT_STORAGE_KEY);
        const legacy = raw ? (JSON.parse(raw) as LocalSessionTokens) : null;
        if (legacy && typeof legacy.accessToken === 'string' && typeof legacy.refreshToken === 'string') {
          adopt(legacy, true);
        }
      } catch {
        // no legible legacy pair — stay sessionless
      }
    }
  }

  async function tick(): Promise<void> {
    if (stopped) return;
    maybeAdoptStored();
    if (!current) return;
    const remainingMs = current.issuedAt + current.expiresInSec * 1000 - Date.now();
    if (remainingMs <= refreshLeadSec * 1000) {
      await refreshOnce();
    }
  }

  // ---- initial state ----

  if (initial && typeof initial.access_token === 'string') {
    adopt(
      {
        accessToken: initial.access_token,
        refreshToken: initial.refresh_token ?? '',
        expiresInSec: initial.expires_in ?? 600,
        issuedAt: Date.now(),
      },
      true,
    );
  } else {
    maybeAdoptStored();
  }

  // Cross-tab adoption: storage changes from other tabs land here.
  const unsubscribeStorage = storage.subscribe?.(() => {
    if (stopped) return;
    let loaded: LocalSessionTokens | null = null;
    try {
      loaded = storage.load();
    } catch {
      loaded = null;
    }
    if (loaded && (!current || loaded.issuedAt > current.issuedAt)) {
      adopt(loaded, false);
    }
  });

  const hasWindow = typeof window !== 'undefined';
  const interval = hasWindow ? setInterval(() => void tick(), checkIntervalMs) : null;
  const onVisibility = () => {
    if (document.visibilityState === 'visible') void tick();
  };
  if (hasWindow) {
    window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', onVisibility);
  }
  // Expired-on-load tokens refresh immediately instead of at first tick.
  void tick();

  const tokenSource: TokenSource = {
    getToken: async () => current?.accessToken ?? null,
    subscribe: (cb) => {
      subscribers.add(cb);
      return () => {
        subscribers.delete(cb);
      };
    },
  };

  const refreshNow = async (): Promise<boolean> => {
    if (stopped) return false;
    maybeAdoptStored();
    if (!current) return false;
    return refreshOnce();
  };

  return {
    tokenSource,
    async ensureFresh() {
      if (stopped) return current?.accessToken ?? null;
      maybeAdoptStored();
      if (!current) return null;
      const remainingMs = current.issuedAt + current.expiresInSec * 1000 - Date.now();
      if (remainingMs > refreshLeadSec * 1000) return current.accessToken;
      await refreshOnce();
      return current?.accessToken ?? null;
    },
    refreshNow,
    async retryOn403<T>(fn: () => Promise<T>): Promise<T> {
      try {
        return await fn();
      } catch (e) {
        if (!isPermissionError(e)) throw e;
        const ok = await refreshNow();
        if (!ok) throw e;
        return fn();
      }
    },
    getTokens: () => current,
    stop() {
      stopped = true;
      if (interval !== null) clearInterval(interval);
      if (hasWindow) {
        window.removeEventListener('focus', tick);
        document.removeEventListener('visibilitychange', onVisibility);
      }
      unsubscribeStorage?.();
      releaseLease();
    },
  };
}
