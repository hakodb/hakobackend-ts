/**
 * Auth-token bridge (framework-free, vendor-free).
 *
 * The client speaks bearer tokens (`setIdentity`) but never fetches them:
 * identity comes from the app's auth system (Firebase, local, OIDC —
 * anything that can produce a token). The app provides a TokenSource;
 * this module wires it into the WS layer and, optionally, a fetch
 * interceptor for the REST calls. The lib never imports an auth SDK.
 */

import type { HakoBackendClient } from './client';

/** Token provider owned by the app. `subscribe` fires on identity change. */
export interface TokenSource {
  getToken(): Promise<string | null>;
  subscribe(cb: () => void): () => void;
}

export interface BindOptions {
  /**
   * Patch `window.fetch` to attach the bearer token (default true).
   * Default scoping (#42 M2): only same-origin URLs and the client's
   * backend origin receive the bearer — a third-party URL that merely
   * contains `/api/` never leaks the token. Passing `matchUrls`
   * replaces the default with explicit regexes (app responsibility).
   * SSR-safe (no window = no patch, WS identity still binds).
   */
  interceptFetch?: boolean;
  matchUrls?: RegExp[];
  /** Push the token into the WS layer (default true). */
  bindSocket?: boolean;
}

const DEFAULT_MATCH: RegExp[] | undefined = undefined;

/**
 * Bind a token source to a client. Explicit opt-in (call once at app
 * boot); returns an unbind that restores `fetch` and clears identity.
 */
export function bindTokenSource(
  client: HakoBackendClient,
  source: TokenSource,
  opts: BindOptions = {},
): () => void {
  const { interceptFetch = true, matchUrls, bindSocket = true } = opts;

  let stopped = false;
  const push = () => {
    if (stopped) return;
    void source.getToken().then((t) => {
      if (!stopped) client.setIdentity(t ? { token: t } : null);
    });
  };
  const stopSource = source.subscribe(push);
  if (bindSocket) push();

  let restoreFetch: (() => void) | null = null;
  if (interceptFetch && typeof window !== 'undefined' && typeof window.fetch === 'function') {
    // ponytail: keep the original REFERENCE for restore (a bound copy
    // would fail identity checks); call it with explicit receiver.
    const originalFetch = window.fetch;
    const backendOrigin = client.backendOrigin();
    const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      let matched: boolean;
      if (matchUrls) {
        matched = matchUrls.some((re) => re.test(url));
      } else {
        // Default scoping (#42 M2): same-origin, or the configured
        // backend origin — never arbitrary third-party /api/ URLs.
        try {
          const u = new URL(url, window.location.href);
          matched = u.origin === window.location.origin || (!!backendOrigin && u.origin === backendOrigin);
        } catch {
          matched = false;
        }
      }
      // Stopped bindings never attach (#42 L2), even if a stale wrapper
      // survives in a stacked patch chain.
      if (!stopped && matched) {
        try {
          const token = await source.getToken();
          if (token) {
            init = init || {};
            // Seed from a Request input's own headers (#42 L3) so an
            // explicit Authorization there is honored, not clobbered.
            const headers = new Headers(input instanceof Request ? input.headers : undefined);
            if (init.headers) new Headers(init.headers).forEach((v, k) => headers.set(k, v));
            if (!headers.has('Authorization')) {
              headers.set('Authorization', `Bearer ${token}`);
            }
            init.headers = headers;
          }
        } catch {
          // Token fetch failed: proceed unauthenticated (server decides).
        }
      }
      return originalFetch.call(window, input, init);
    }) as typeof window.fetch;
    window.fetch = wrapped;
    restoreFetch = () => {
      // Stack-safe restore (#42 L2): only unwrap when this binding's
      // wrapper is still on top; never clobber a later binding.
      if (window.fetch === wrapped) {
        window.fetch = originalFetch;
      }
    };
  }

  return () => {
    stopped = true;
    stopSource();
    restoreFetch?.();
    // Doc promise kept (#24): identity does not outlive the binding.
    client.setIdentity(null);
  };
}
