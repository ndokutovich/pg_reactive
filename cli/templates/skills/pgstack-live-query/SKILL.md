---
name: pgstack-live-query
description: Add or debug a live query — register a SELECT in PostgreSQL as a subscription, subscribe to it from the SDK by name, and handle deltas, overflow, restarts and per-user scoping. Use when asked to make a screen update in real time, add realtime to a table, or when a delta never arrives.
---

# Live queries

A live query is registered **in the database** and subscribed to **by name**.
The client never sends SQL. The database computes what changed and pushes a
delta; nothing polls.

## Step 1 — register the query with a wrapper

`pgr.subscribe(query_id, sql, mode, audience)` stores the SQL and replays it
from `SECURITY DEFINER` triggers. It must not be callable by an application
role. Wrap it:

```sql
CREATE OR REPLACE FUNCTION public.subscribe_my_todos()
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_qid text;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'auth required' USING ERRCODE = '28000'; END IF;
  v_qid := 'todos_' || v_uid::text;
  PERFORM pgr.subscribe(
    v_qid,
    format('SELECT id, text, done FROM public.todos
            WHERE user_id = %L ORDER BY created_at DESC', v_uid),
    'delta',
    jsonb_build_object('sub', v_uid::text)   -- audience: who may receive it
  );
  RETURN v_qid;
END;
$$;

GRANT EXECUTE ON FUNCTION public.subscribe_my_todos() TO authenticated, anonymous;
```

The three things that must be there: `SECURITY DEFINER`, a pinned
`search_path = pg_catalog, pg_temp`, and fully-qualified object names. Missing
any one is a privilege-escalation bug, not a style issue.

The **audience** is a JSON predicate matched against the connection's JWT
claims at delivery time. It scopes who receives the delta without multiplying
subscriptions.

**Audience is not row security.** The subscription's SQL runs inside a
`SECURITY DEFINER` trigger, so RLS does not filter it: the query returns what
it returns. The row scope has to be written into the query text (`WHERE
user_id = %L` from `auth.uid()`), and `audience` only decides whose connection
the result is delivered to. A query that returns three tenants' rows and is
delivered under one tenant's audience is a leak. See the
`pgstack-auth-isolation` skill.

## Step 2 — subscribe from the client

```ts
import { createClient } from "@pgstack/sdk";

const client = createClient({ url: "ws://127.0.0.1:8080", token });
const live = client.subscribe("todos_<uid>");     // the query_id, not SQL

live.on((event, data) => {
  if (event === "delta") applyDelta(data);
  if (event === "overflow") refetchFromRest();    // payload exceeded 8 KB
});
```

## Step 3 — apply deltas correctly

A delta is `{query_id, seq, gen, inserted: [...], deleted: [...]}`.

- An **update** arrives as the same row in both arrays. Apply the delete, then
  the insert — or the row duplicates.
- `seq` is per-query. A gap means a notification was missed: refetch.
- `gen` is the subscription generation. The proxy drops messages that do not
  match the connection's generation, so a re-registered subscription cannot
  leak old data. Client code does not need to handle it.

## When a delta does not arrive

Check in this order — these cover almost every report:

| Symptom | Cause |
|---|---|
| Nothing at all, ever | the database restarted: run `SELECT pgr.restore_subscriptions();` |
| Nothing after an UPDATE | the changed column is not read by the query — column masks make this a no-op by design |
| `overflow`, not a delta | the payload passed ~7.9 KB (the NOTIFY limit). Refetch the result |
| Subscription rejected with 403 | JWT claims do not satisfy the audience |
| Nothing after DISABLE/DROP | the DDL hook auto-unsubscribed the query |

## Choosing the mode

- `mode='delta'` (default) — the client gets exact rows and never re-queries.
  Costs one recompute per change, shared by all subscribers of that query.
- `mode='notify'` — a lightweight invalidation; the client refetches on its
  own schedule. Use it when the result is large, when deltas are heavy, or
  when there is one consumer.

## The shape that loses

One subscription per user predicate (`WHERE user_id = 'x'` for every user) is
expensive: dependencies are tracked per table and column, not per row, so a
write to one user's row invalidates every subscription reading that table —
measured at ~25x the cost of simply re-querying. Prefer one subscription shape
plus `audience`, or `mode='notify'`.
