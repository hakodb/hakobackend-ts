// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HakoBackendClient } from './client';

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
  FakeWebSocket.instances = [];
});

describe('ConnectionManager reconnect/resubscribe (#25)', () => {
  it('resubscribes on open and again after reconnect', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket as any);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, json: async () => [] }) as any),
    );
    const client = new HakoBackendClient();
    try {
      const stop = client.onSnapshot(client.collection('m'), () => {});
      expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1);
      const first = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
      first.open();
      const frames1 = first.sent.map((s) => JSON.parse(s));
      expect(frames1.some((f) => f.type === 'subscribe' && f.collection === 'm')).toBe(true);
      // Server closes: backoff (1s) then a fresh socket + resubscribe.
      const before = FakeWebSocket.instances.length;
      first.close();
      const deadline = Date.now() + 4000;
      while (FakeWebSocket.instances.length <= before && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(FakeWebSocket.instances.length).toBeGreaterThan(before);
      const second = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
      second.open();
      const frames2 = second.sent.map((s) => JSON.parse(s));
      expect(frames2.some((f) => f.type === 'subscribe' && f.collection === 'm')).toBe(true);
      stop();
    } finally {
      client.dispose();
    }
  }, 15000);
});
