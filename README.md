# hakobackend-ts

> Part of [**HakoDB**](https://github.com/hakodb/hakodb) — embedded Firestore-style document DB in Rust. This repo holds the TypeScript client for [`hakobackend`](https://github.com/hakodb/hakobackend) (pairs with the HTTP + WebSocket wire, not the native FFI — that's `@hakodb/client`).

Port of the legacy `rethink-firestore/ui/src/lib/client.ts`, adapted to hakobackend.

## Install

```sh
npm i @hakodb/backend
```

```ts
import { HakoBackendClient } from "@hakodb/backend";

const client = new HakoBackendClient();
const snap = await client.getDocs(client.collection("users"));
for (const d of snap.docs) console.log(d.id, d.data());
```

Set `VITE_BACKEND_URL` (Vite) or `NEXT_PUBLIC_BACKEND_URL` (Next.js).

## Legacy mapping (what changed)

| Legacy | This client |
|---|---|
| `RethinkClient` | `HakoBackendClient` (same methods) |
| socket.io transport | native `WebSocket /ws` (auto-reconnect + resubscribe) |
| `setDoc(..., {merge:true})` via `PUT ?merge=` | `merge:true` → `PATCH`, else `PUT` |
| Errors as plain text | `{error, code?}` JSON parsed into messages |
| `getSystemInfo()` → `{status, type}` | mapped from `{status, db}` |
| aggregates | same calls; `count` reads `count_count` key |
| Firebase token in `setIdentity` | any bearer token (local JWT, etc.) |
| — | `+ register/login/logout/me` (local BFF) |
| — | `dispose()` to release the socket |

`id` is required on batch/transaction ops (400 otherwise). Unknown batch
`type` values are rejected — use `set/add/update/delete/get`.

## Legacy client migration notes

Wire breaks that fail at runtime (document data is `any`, so typecheck
won't catch them):

- **Timestamps are strings now.** Older clients hydrated ISO strings into
  `{toDate, toMillis, toISOString}` objects; current clients pass ISO strings
  through. Guard reads: `typeof v === 'string' ? new Date(v) : v.toDate()`.
  For writes use `Timestamp.fromDate(d)` (serializes to ISO) or
  `serverTimestamp()` for a server stamp.
- **Merge is a method, not a flag.** `merge:true` → `PATCH`, else `PUT`;
  `updateDoc` is always `PATCH`. Older clients that rely on a `?merge=` flag
  server-side risk full-replace writes. Upgrade the client
  together with the code that writes.
- **Realtime is native WS.** socket.io → `WebSocket /ws`
  (`{type:'subscribe',key,collection,options,group,db,token}`); the
  client resubscribes automatically, no app code needed.
- **Errors are JSON.** Plain-text bodies → `{error, code?}`; the client
  throws `Error` with the server message — catch and match on text,
  not status assumptions.
- **Sentinels key `__type__`** (double underscore): `FieldValue.*`
  shapes resolve gateway-side per HTTP_CONTRACT §4. Single-underscore
  payloads store as plain data with no error.

## Array predicates and sparse indexes

`array-contains-all` requires every listed value in the document array.
`array-all` takes an element predicate `{op, value}` and requires every
element to satisfy it. The predicate value may itself be another predicate
where the server supports nesting.

```ts
const q = new Query(client.collection("posts"), [
  new WhereConstraint("tags", "array-contains-all", ["typescript", "rust"]),
  new WhereConstraint("scores", "array-all", { op: ">", value: 0 }),
]);
const snapshot = await client.getDocs(q);
```

Create a sparse unique index when an optional identifier must be unique only
where present. `sparse` requires `unique: true`; absent and null values do not
claim uniqueness, while present duplicates are rejected. Creation backfills
existing documents and refuses historical duplicates.

```ts
await client.indexCreate("people", "nationalId", ["nationalId"], undefined, {
  unique: true,
  sparse: true,
});
```

## Server-side embedding (text search)

When the server is configured with `[embed]` (hakobackend.toml →
external embed-srv), search by raw text instead of shipping vectors:

```ts
await client.vectorSearchText("notes", "emb", "quick brown fox", 10);
await client.hybridSearchText("notes", "content", "quick fox", "emb", 10);
```

The server embeds once and dispatches through the usual vector lanes
(400 when `[embed]` is unset, 502 when the embed service is down).
The numeric `vectorSearch`/`hybridSearch` methods are unchanged for
client-side embedders.

## HQL

`client.hql(script, params?, db?)` executes an engine HQL script through the
gateway and resolves with the rows array. Statements are policy-gated
server-side before execution (reads by List/Get slots, mutations by their
write slots); field-scoped writes are refused — use the REST methods for
field-controlled writes. `params` is a named object (`$name`) or a
positional array (`$1`, `$2`, ...). Point reads use `FROM collection/id`;
absent projected fields are omitted from rows rather than null-filled.

```ts
const rows = await client.hql(
  "SELECT name, age FROM users WHERE age >= $min ORDER BY age DESC LIMIT 10",
  { min: 18 },
);
await client.hql("INSERT INTO users ID $id VALUES {name: $name}", { id: "u3", name: "Carol" });
```

## Credentials (cookie-mode local auth)

The local BFF (`register`/`login`/`refresh`/`me`) authenticates with
HttpOnly cookies. Same-origin deployments work by default
(`credentials: "same-origin"`). For a **cross-origin** backend URL,
construct the client with cookies included so they flow:

```ts
const client = new HakoBackendClient({ credentials: "include" });
```

The option applies to every REST call (including auth endpoints and
file uploads). Bearer-token flows are unaffected.

## Reconnect signal (`onReconnect`)

The live layer reconnects on its own: when the socket drops, the client
waits a backoff (1s → 2s → 4s … capped at 10s) and re-subscribes every
active watch. `onReconnect` tells the app when the feed is **back** — the
signal fires after the new socket opened **and** the subscriptions were
re-sent, so a UI can flip "reconnecting" to "live" without polling or
guessing:

```ts
const off = client.onReconnect(({ attempt, delayMs, subscriptions }) => {
  setLive(true);
  console.log(`back after ${delayMs}ms, attempt ${attempt}, ${subscriptions} subscriptions`);
});
```

`attempt` counts the reconnects since the last successful open (1 = the
first reconnect after the drop), `delayMs` is the backoff that was waited,
and `subscriptions` is how many watches were re-established.

The very first connect is **not** a reconnect: the listener fires only
after a drop. `onReconnect` returns the unsubscribe function, like
`onIdentityChange`.

## Response shapes (the contract)

Every response type is the server's own shape, measured against a live
server — not an assumption. The admin and engine surfaces return typed
answers (`Protocol.ReloadResult`, `Protocol.AdminConfig`,
`Protocol.EngineStats`, `Protocol.EffectiveConfig`,
`Protocol.CollectionStats`, `Protocol.DropCollectionReport`, …).

`reload()` is the one to know: the server has **no** `success` field. It
answers `ok` plus the split between the config keys applied in place and
the ones that need a restart:

```ts
const res = await client.reload();
if (!res.ok) throw new Error(res.message);
console.log(res.applied, res.requires_restart, res.watched);
```

The shapes are pinned by a generated fixture (`src/contract-shapes.fixture.ts`,
measured by the opt-in live probe in `src/parity-live.test.ts`) and checked
against the declared types by `src/contract-shapes.test.ts`, so a server-side
change fails in this repo instead of in a consumer.

## Capability matrix

| Area | Current client capabilities |
|---|---|
| Core data | CRUD, batches, serializable transactions, collection groups, field paths/projections, archive relocation and lazy residency, managed files |
| Query | legacy and word/text operators, presence/range ops, composite cursors, OR/NOT/elemMatch groups, `array-contains-all` and recursive `array-all` predicates, bulk patch/delete |
| Indexes | simple/composite/FTS/vector/traverse index lifecycle, unique + sparse creation with backfill, `explain`, index/engine readiness |
| Vector and graph | KNN, filtered and batch vector search, hybrid text/vector search (including server-side text embedding), graph traversal, simple paths, analysis, joins and schemas |
| Realtime | native WebSocket watch with reconnect/resubscribe and an `onReconnect` signal, SSE URL/subscription helpers, React hooks |
| Administration | engine stats/config/index readiness, collection lifecycle, backend config sections, policy evaluation, cluster info/health/promote, audit read |
| Auth and identity | local register/login/refresh/logout/me, token sources and cookie credentials, account linking, password reset, email verification, GitHub login URL |

Timestamps stay ISO strings client-side (parseable); the old object-wrapper
hydrator is gone — see `hydrate.test.ts` for the regression contract.

## React (`@hakodb/backend/react`)

Framework-free core stays dependency-free; React is a peer dependency.

```tsx
import { HakoBackendClient } from "@hakodb/backend";
import { HakoProvider, useCollection, useDoc } from "@hakodb/backend/react";
import { bindTokenSource } from "@hakodb/backend";

const client = new HakoBackendClient();

// Any auth system plugs in via a token source (Firebase, local, OIDC —
// the lib never imports an auth SDK):
const unbind = bindTokenSource(client, {
  getToken: () => auth.currentUser?.getIdToken() ?? Promise.resolve(null),
  subscribe: (cb) => auth.onAuthStateChanged(() => cb()),
});

function App() {
  return (
    <HakoProvider client={client}>
      <Posts />
    </HakoProvider>
  );
}

function Posts() {
  const { data, loading, error } = useCollection(client.collection("posts"));
  // ...
}
```

`useCollection(query | null)` and `useDoc(ref | null)` return
`{ data, loading, error, snapshot }`. Concurrent identical subscriptions
share one bootstrap fetch.

### Local sessions with rotating refresh tokens (opt-in)

Browser apps on the gateway's local issuer with
`local_token_response = true` get a short-lived access JWT plus a
rotating refresh token. `createLocalSessionManager` owns that pair for
you — proactive refresh before expiry, single-flight rotation within a
tab, and a lease so only one tab ever presents a refresh token (others
adopt the rotated pair) — without weakening the server's reuse-detection:

```ts
import { createLocalSessionManager } from "@hakodb/backend";

const session = createLocalSessionManager({
  client,
  initial: loginResponse, // { access_token, refresh_token, expires_in }
  onExpired: () => showLoginScreen(),
});
const unbind = bindTokenSource(client, session.tokenSource);
// Writes after a long-idle dashboard: retry once after a forced refresh.
await session.retryOn403(() => client.doc("banners/b1").set(data));
```

The manager is a `TokenSource`, so it composes with `bindTokenSource`
unchanged; storage defaults to localStorage and can be overridden with a
`SessionStorageAdapter`. See `src/local-session.ts` for the contract,
including the one residual risk inherent to rotation (a tab dying
between server rotation and local persist).

### Multiple backends and databases

One app can talk to several hakobackend instances (cross-application)
and several databases per instance (cross-database), each with its own
auth and policy. Name extra backends in env next to the main one —
`NEXT_PUBLIC_DOSEN_BACKEND_URL` (Next) or `VITE_DOSEN_BACKEND_URL`
(Vite) — then grab a full client handle by name:

```ts
const dosen = client.backend("dosen"); // cached; own identity + socket
const snap = await dosen.getDoc(dosen.doc("peg_dosen", id));
```

`backend('main')` returns the client itself; constructing
`new HakoBackendClient({ baseUrl })` directly works too. Within one
backend, `collection(name, db)` / `doc(coll, id, db)` / `useDatabase(db)`
select the database (`?db=`), with per-db policy enforced server-side.
Bind a token source (or a `createLocalSessionManager`) per backend —
session storage keys namespace automatically per backend.

## Auth actions and administration

Account linking is explicit and performed while authenticated as the target
identity. Provider identities are never merged by email inference.

```ts
await client.linkAccount(providerToken);
await client.unlinkAccount(providerUid);
const links = await client.listLinks();
```

For password reset and email verification, the application owns addresses
and delivery. The server owns the single-use token lifecycle. Verification
tokens are never returned merely because the caller asks for their own;
obtain them through the configured delivery webhook or a privileged flow.

```ts
await client.requestPasswordReset(login);
await client.confirmPasswordReset(token, newPassword);

await client.requestEmailVerification(uid);
await client.confirmEmailVerification(token);
```

Cluster administration is admin-gated. `epoch` orders promotions in-process;
it is not a fencing token. The audit read surface is also admin-gated and
supports exact event and actor filters plus a bounded limit.

```ts
const info = await client.clusterInfo();
const health = await client.clusterHealth();
const { epoch } = await client.clusterPromote(1);
const events = await client.adminAudit({ actor: "local:root", limit: 100 });
```

The native WebSocket watch is the primary realtime surface. For SSE
consumers, `collectionStreamUrl` builds the URL and `collectionStream`
creates an EventSource where the browser supports it (otherwise it returns
`null`). Cookie authentication works same-origin; use the `?token=` fallback
only over TLS because it places the token in the URL.

```ts
const url = client.collectionStreamUrl("posts", { group: "ui" });
const stream = client.collectionStream("posts", { group: "ui" }, {
  onChange: (doc) => console.log(doc),
});
stream?.close();
```
