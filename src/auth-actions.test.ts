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

describe('account linking (#169 parity)', () => {
  it('linkAccount posts the provider token and returns the link result', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ success: true, linked: 'github:7', already: false });
      expect(await client.linkAccount('gh-token')).toEqual({ success: true, linked: 'github:7', already: false });
      expect(calls[0].url).toContain('/api/auth/link');
      expect(calls[0].init.method).toBe('POST');
      expect(JSON.parse(calls[0].init.body)).toEqual({ token: 'gh-token' });
    } finally {
      client.dispose();
    }
  });

  it('unlinkAccount and listLinks hit their endpoints', async () => {
    const client = new HakoBackendClient();
    try {
      let calls = stubFetch({ success: true });
      expect(await client.unlinkAccount('github:7')).toEqual({ success: true });
      expect(calls[0].url).toContain('/api/auth/unlink');
      expect(JSON.parse(calls[0].init.body)).toEqual({ provider_uid: 'github:7' });
      calls = stubFetch([{ provider_uid: 'oidc:x', provider: 'oidc', linked_at: 123 }]);
      expect(await client.listLinks()).toEqual([{ provider_uid: 'oidc:x', provider: 'oidc', linked_at: 123 }]);
      expect(calls[0].url).toContain('/api/auth/links');
    } finally {
      client.dispose();
    }
  });

  it('link conflict surfaces as a thrown error', async () => {
    const client = new HakoBackendClient();
    try {
      stubFetch({ error: 'provider identity already linked to another account' }, false, 409);
      await expect(client.linkAccount('gh-token')).rejects.toThrow(/already linked/);
    } finally {
      client.dispose();
    }
  });
});

describe('email verification + password reset (#170 parity)', () => {
  it('requestEmailVerification ack carries no token for self callers (M2)', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ success: true, uid: 'alice' });
      const res = await client.requestEmailVerification();
      expect(res).toEqual({ success: true, uid: 'alice' });
      expect(res.token).toBeUndefined();
      expect(calls[0].url).toContain('/api/auth/verify-email/request');
    } finally {
      client.dispose();
    }
  });

  it('requestEmailVerification posts optionally-targeted uid and returns the token', async () => {
    const client = new HakoBackendClient();
    try {
      let calls = stubFetch({ token: 'vtok', exp: 999, uid: 'alice' });
      expect(await client.requestEmailVerification()).toEqual({ token: 'vtok', exp: 999, uid: 'alice' });
      expect(calls[0].url).toContain('/api/auth/verify-email/request');
      expect(JSON.parse(calls[0].init.body)).toEqual({});
      calls = stubFetch({ token: 'vtok2', exp: 999, uid: 'bob' });
      await client.requestEmailVerification('bob');
      expect(JSON.parse(calls[0].init.body)).toEqual({ uid: 'bob' });
    } finally {
      client.dispose();
    }
  });

  it('confirmEmailVerification posts the delivered token', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ success: true });
      expect(await client.confirmEmailVerification('vtok')).toEqual({ success: true });
      expect(calls[0].url).toContain('/api/auth/verify-email/confirm');
      expect(JSON.parse(calls[0].init.body)).toEqual({ token: 'vtok' });
    } finally {
      client.dispose();
    }
  });

  it('requestPasswordReset returns uniform ack without token for anonymous flow', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ success: true });
      const res = await client.requestPasswordReset('alice@example.com');
      expect(res).toEqual({ success: true });
      expect(res.token).toBeUndefined();
      expect(calls[0].url).toContain('/api/auth/password-reset/request');
      expect(JSON.parse(calls[0].init.body)).toEqual({ login: 'alice@example.com' });
    } finally {
      client.dispose();
    }
  });

  it('confirmPasswordReset posts token + password', async () => {
    const client = new HakoBackendClient();
    try {
      const calls = stubFetch({ success: true });
      expect(await client.confirmPasswordReset('rtok', 'newpassword123')).toEqual({ success: true });
      expect(calls[0].url).toContain('/api/auth/password-reset/confirm');
      expect(JSON.parse(calls[0].init.body)).toEqual({ token: 'rtok', password: 'newpassword123' });
    } finally {
      client.dispose();
    }
  });
});
