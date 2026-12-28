// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createLocalSessionManager,
  type LocalSessionTokens,
  type SessionStorageAdapter,
} from './local-session';

const INITIAL = { access_token: 'tok1', refresh_token: 'ref1', expires_in: 600 };
const ROTATED = { access_token: 'tok2', refresh_token: 'ref2', expires_in: 600 };

function mockClient(refreshImpl: (rt?: string) => Promise<any>) {
  return { refresh: vi.fn(refreshImpl) } as any;
}

function memoryStorage(): SessionStorageAdapter & { dump(): LocalSessionTokens | null } {
  let value: LocalSessionTokens | null = null;
  return {
    load: () => value,
    save: (t) => {
      value = t;
    },
    clear: () => {
      value = null;
    },
    dump: () => value,
  };
}

function httpError(status: number, message: string): Error {
  const e = new Error(message) as Error & { status?: number };
  e.status = status;
  return e;
}

beforeEach(() => {
  window.localStorage.clear();
});
afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('createLocalSessionManager', () => {
  it('adopts the initial pair and exposes it through the TokenSource', async () => {
    const client = mockClient(async () => ROTATED);
    const m = createLocalSessionManager({ client, initial: INITIAL, storage: memoryStorage() });
    try {
      expect(await m.tokenSource.getToken()).toBe('tok1');
      expect(m.getTokens()?.refreshToken).toBe('ref1');
      // Fresh token: ensureFresh must not call the server.
      expect(await m.ensureFresh()).toBe('tok1');
      expect(client.refresh).not.toHaveBeenCalled();
    } finally {
      m.stop();
    }
  });

  it('refreshes via ensureFresh inside the lead window and notifies subscribers', async () => {
    const client = mockClient(async () => ROTATED);
    const storage = memoryStorage();
    const seen: Array<string | null> = [];
    const m = createLocalSessionManager({
      client,
      storage,
      initial: { ...INITIAL, expires_in: 60 }, // remaining 60s < default lead 120s
    });
    const unsub = m.tokenSource.subscribe(() => {
      void m.tokenSource.getToken().then((t) => seen.push(t));
    });
    try {
      expect(await m.ensureFresh()).toBe('tok2');
      expect(client.refresh).toHaveBeenCalledTimes(1);
      expect(client.refresh).toHaveBeenCalledWith('ref1');
      expect(m.getTokens()?.refreshToken).toBe('ref2');
      expect(storage.dump()?.accessToken).toBe('tok2');
      await new Promise((r) => setTimeout(r, 0));
      expect(seen).toContain('tok2');
    } finally {
      unsub();
      m.stop();
    }
  });

  it('single-flights concurrent refreshes within one tab', async () => {
    const client = mockClient(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return ROTATED;
    });
    const m = createLocalSessionManager({ client, initial: INITIAL, storage: memoryStorage() });
    try {
      const results = await Promise.all([m.refreshNow(), m.refreshNow(), m.refreshNow()]);
      expect(results).toEqual([true, true, true]);
      expect(client.refresh).toHaveBeenCalledTimes(1);
    } finally {
      m.stop();
    }
  });

  it('single-flights across two managers sharing localStorage (one refresh total)', async () => {
    const refresh = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return ROTATED;
    });
    const a = createLocalSessionManager({ client: { refresh } as any, initial: INITIAL });
    const b = createLocalSessionManager({ client: { refresh } as any, initial: INITIAL });
    try {
      const [ra, rb] = await Promise.all([a.refreshNow(), b.refreshNow()]);
      expect(ra).toBe(true);
      expect(rb).toBe(true);
      expect(refresh).toHaveBeenCalledTimes(1);
      // Neither manager may present the pre-rotation refresh token twice:
      // the follower adopted the leader's rotated pair.
      expect(a.getTokens()?.accessToken).toBe('tok2');
      expect(b.getTokens()?.accessToken).toBe('tok2');
      expect(a.getTokens()?.refreshToken).toBe('ref2');
      expect(b.getTokens()?.refreshToken).toBe('ref2');
    } finally {
      a.stop();
      b.stop();
    }
  });

  it('expires exactly once when the server rejects the refresh token (401)', async () => {
    const client = mockClient(async () => {
      throw httpError(401, 'Refresh failed (HTTP 401: invalid refresh token)');
    });
    const onExpired = vi.fn();
    const storage = memoryStorage();
    const m = createLocalSessionManager({ client, initial: INITIAL, storage, onExpired });
    try {
      expect(await m.refreshNow()).toBe(false);
      expect(onExpired).toHaveBeenCalledTimes(1);
      expect(m.getTokens()).toBeNull();
      expect(storage.dump()).toBeNull();
      expect(await m.tokenSource.getToken()).toBeNull();
      // A second attempt cannot re-fire onExpired.
      expect(await m.refreshNow()).toBe(false);
      expect(onExpired).toHaveBeenCalledTimes(1);
    } finally {
      m.stop();
    }
  });

  it('keeps the session on transient refresh failure (500)', async () => {
    const client = mockClient(async () => {
      throw httpError(500, 'Refresh failed (HTTP 500: boom)');
    });
    const onExpired = vi.fn();
    const m = createLocalSessionManager({ client, initial: INITIAL, storage: memoryStorage(), onExpired });
    try {
      expect(await m.refreshNow()).toBe(false);
      expect(onExpired).not.toHaveBeenCalled();
      expect(m.getTokens()?.accessToken).toBe('tok1');
    } finally {
      m.stop();
    }
  });

  it('retryOn403 refreshes once and retries exactly once', async () => {
    const client = mockClient(async () => ROTATED);
    const m = createLocalSessionManager({ client, initial: INITIAL, storage: memoryStorage() });
    try {
      let calls = 0;
      const out = await m.retryOn403(async () => {
        calls += 1;
        if (calls === 1) throw httpError(403, 'Permission denied by security rules (claim missing)');
        return 'ok';
      });
      expect(out).toBe('ok');
      expect(calls).toBe(2);
      expect(client.refresh).toHaveBeenCalledTimes(1);

      // Second failure propagates without another refresh.
      let calls2 = 0;
      await expect(
        m.retryOn403(async () => {
          calls2 += 1;
          throw httpError(403, 'Permission denied by security rules (still denied)');
        }),
      ).rejects.toThrow('still denied');
      expect(calls2).toBe(2);
      expect(client.refresh).toHaveBeenCalledTimes(2);

      // Non-403 errors are not retried and trigger no refresh.
      let calls3 = 0;
      await expect(
        m.retryOn403(async () => {
          calls3 += 1;
          throw httpError(500, 'set document failed (HTTP 500: boom)');
        }),
      ).rejects.toThrow('boom');
      expect(calls3).toBe(1);
      expect(client.refresh).toHaveBeenCalledTimes(2);
    } finally {
      m.stop();
    }
  });

  it('stop() is terminal: no further refreshes', async () => {
    const client = mockClient(async () => ROTATED);
    const m = createLocalSessionManager({ client, initial: INITIAL, storage: memoryStorage() });
    m.stop();
    expect(await m.refreshNow()).toBe(false);
    expect(client.refresh).not.toHaveBeenCalled();
  });
});
