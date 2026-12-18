// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HakoBackendClient, type ReconnectInfo } from './client';

class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  url: string;
  readyState = 0;
  sent: string[] = [];
  onopen: ((ev: any) => void) | null = null;
  onmessage: ((ev: any) => void) | null = null;
  onclose: ((ev: any) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ type: 'close' });
  }
  open() {
    this.readyState = 1;
    this.onopen?.({ type: 'open' });
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  FakeWebSocket.instances = [];
});

/**
 * A client with the socket + fetch seams stubbed. The fake socket is
 * opened by the caller; the clock is faked so the backoff is advanced
 * explicitly — the assertions never race a wall-clock deadline (#63).
 */
function makeClient() {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeWebSocket as any);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, status: 200, json: async () => [] }) as any),
  );
  return new HakoBackendClient();
}

describe('ConnectionManager reconnect/resubscribe (#25, #63)', () => {
  it('resubscribes on open and again after reconnect', async () => {
    const client = makeClient();
    try {
      const stop = client.onSnapshot(client.collection('m'), () => {});
      expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1);
      const first = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];

      // The very first connect is not a reconnect: no signal (#63).
      let firstOpenReports = 0;
      const offFirst = client.onReconnect(() => {
        firstOpenReports += 1;
      });
      first.open();
      expect(firstOpenReports).toBe(0);
      offFirst();

      const frames1 = first.sent.map((s) => JSON.parse(s));
      expect(frames1.some((f) => f.type === 'subscribe' && f.collection === 'm')).toBe(true);

      // The reconnect signal — awaited, never raced against a wall clock
      // (#63): the test asserts what the client was told, not how long it
      // took.
      let off: (() => void) | undefined;
      const reconnected = new Promise<ReconnectInfo>((resolve) => {
        off = client.onReconnect(resolve);
      });

      // Server closes: the backoff (1s) then a fresh socket + resubscribe.
      const before = FakeWebSocket.instances.length;
      first.close();
      await vi.advanceTimersByTimeAsync(1000);
      expect(FakeWebSocket.instances.length).toBeGreaterThan(before);
      const second = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
      second.open();

      const info = await reconnected;
      expect(info.attempt).toBe(1);
      expect(info.delayMs).toBe(1000);
      expect(info.subscriptions).toBe(1);

      const frames2 = second.sent.map((s) => JSON.parse(s));
      expect(frames2.some((f) => f.type === 'subscribe' && f.collection === 'm')).toBe(true);
      off?.();
      stop();
    } finally {
      client.dispose();
    }
  });

  it('stops reporting once the listener unsubscribes', async () => {
    const client = makeClient();
    try {
      const stop = client.onSnapshot(client.collection('m'), () => {});
      const first = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
      first.open();

      let calls = 0;
      const off = client.onReconnect(() => {
        calls += 1;
      });
      off();

      first.close();
      await vi.advanceTimersByTimeAsync(1000);
      const second = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
      second.open();
      expect(calls).toBe(0);
      stop();
    } finally {
      client.dispose();
    }
  });

  it('counts every attempt until the socket is back', async () => {
    const client = makeClient();
    try {
      const first = FakeWebSocket.instances[0];
      first.open();

      const infos: ReconnectInfo[] = [];
      const off = client.onReconnect((info) => infos.push(info));

      // The socket drops twice before it opens: the backoff grows 1s -> 2s.
      first.close();
      await vi.advanceTimersByTimeAsync(1000);
      const second = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
      second.close();
      await vi.advanceTimersByTimeAsync(2000);
      const third = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
      third.open();

      expect(infos).toHaveLength(1);
      expect(infos[0].attempt).toBe(2);
      expect(infos[0].delayMs).toBe(2000);
      off();
    } finally {
      client.dispose();
    }
  });
});
