# Security policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately via
[GitHub Security Advisories](https://github.com/hakodb/hakobackend-ts/security/advisories/new)
on this repository — do not open a public issue for security reports.
Include affected versions, a minimal reproduction, and the impact you
observe. We aim to acknowledge within a few days and to ship a fix
before public disclosure whenever feasible.

## Scope notes for consumers

- This package has **zero runtime dependencies** and never persists
  tokens itself: identity is app-owned (`bindTokenSource` /
  `setIdentity`, in-memory only). Store refresh tokens in httpOnly
  cookies or your auth provider's secure storage, not in web storage
  readable by page scripts if you can avoid it.
- The fetch interceptor attaches the bearer only to same-origin URLs
  and the configured backend origin by default; passing custom
  `matchUrls` is an explicit opt-in with corresponding responsibility.
- WebSocket authentication rides subscribe frames, never the URL.
- `FieldValue` sentinels (`__type__` shapes) are resolved by the
  server; treat those shapes as reserved in document data.
