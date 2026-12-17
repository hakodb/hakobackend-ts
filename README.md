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

## Consumer migration notes (0.1.x → 0.2.x/0.3.x)

Wire breaks that fail at runtime (document data is `any`, so typecheck
won't catch them):

- **Timestamps are strings now.** ≤0.1.x hydrated ISO strings into
  `{toDate, toMillis, toISOString}` objects; ≥0.2.x passes ISO strings
  through. Guard reads: `typeof v === 'string' ? new Date(v) : v.toDate()`.
  For writes use `Timestamp.fromDate(d)` (serializes to ISO) or
  `serverTimestamp()` for a server stamp.
- **Merge is a method, not a flag.** `merge:true` → `PATCH`, else `PUT`;
  `updateDoc` is always `PATCH`. A 0.1.x client has no `?merge=` flag
  server-side — merge writes risk full-replace. Upgrade the client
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

## Support matrix

| Lib | Backend features covered |
|---|---|
| 0.1.x | core CRUD/queries/batch/tx/aggregates, WS realtime, local auth |
| 0.2.x | + FieldValue/Timestamp sentinels, `?db=`, managed files, `POST /api/indexes`, pass-through hydration |
| 0.3.x | + token bridge, watch engine, React entry (`@hakodb/backend/react`), archive (`relocateDocs`/`load`/`unload`/`unloaded`, `getField`), vector (`vectorIndexCreate`/`vectorSearch` KNN), doc `onSnapshot` overload |
| 0.4.x | + full query parity (15 newer ops, `offset`, or/not/elemMatch, composite cursors), filtered/batch vector + readiness, graph predicates/simple-paths/analytics, bulk mutate, min/max/groupBy aggregates, `explain`, `?expand=`, index lifecycle + engine admin, auth completion (`refresh`, `credentials`, GitHub login URL); text search via server embedder (`vectorSearchText`/`hybridSearchText`, server `[embed]`) — pairs with hakobackend ≥ 0.12 |
| 0.4.3 | + engine `join` (keyed/hash/reference), collection schemas (`setSchema`/`getSchema`/`clearSchema`/`listSchemas`), `not_or_groups` (`NotOrGroupConstraint`), `ready()` probe — pairs with hakobackend ≥ 0.13 |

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
/// the lib never imports an auth SDK):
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
