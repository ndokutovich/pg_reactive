---
name: pgstack-auth-isolation
description: Keep multi-tenant and per-user data from leaking when a live query, REST endpoint or guest session is involved. Use when adding auth, RLS policies, a tenant-scoped feature, or an audience predicate — and before shipping anything a guest can reach.
---

# Auth and isolation

Three different mechanisms decide what a caller sees, and they do not cover
for each other. Confusing them is how data leaks.

| Mechanism | Applies to | Does NOT apply to |
|---|---|---|
| Row-Level Security | REST, storage, RPC | **live-query results** |
| Subscription SQL scope (`WHERE user_id = %L`) | the query the delta is computed from | REST |
| `audience` predicate | who may *receive* a delta | what the query returns |

## RLS does not filter subscriptions

A subscription's stored SQL is executed later inside a `SECURITY DEFINER`
trigger. That runs with the definer's rights, so **row-level policies are not
applied**. A query registered as `SELECT ... FROM public.orders` returns every
tenant's rows, whatever RLS says about the connection that subscribes.

Two consequences:

1. **Bake the scope into the query text**, inside the registration wrapper:
   `WHERE user_id = %L` with the value taken from verified identity, never
   from a caller-supplied argument.
2. **`audience` is not a substitute for scoping.** It gates delivery of the
   whole result to a JWT whose claims match; it cannot hide rows inside it.
   A subscription that returns three tenants' rows and is delivered under one
   tenant's audience is a leak, not a filter.

## Roles

Four tiers, and they are not interchangeable:

- `anon` — no token at all. Sees only what is granted to `anon`.
- `anonymous` — a signed-in guest with a real, stable id. `anon ⊆ anonymous`.
- `authenticated` — a user who proved identity.
- `service_role` — trusted backend. **Bypasses the audience check**; never
  hand this key to a client or an edge function that takes user input.

Guest traffic is public traffic. Treat `anonymous` as untrusted in policies and
in audience predicates alike; a guest JWT that matches a broad audience will
receive that feed.

## Still write RLS

Subscriptions bypass it; REST does not. Every table exposed through the REST
endpoint needs policies for exactly the roles that should reach it, with
`USING` for existing rows and `WITH CHECK` for proposed ones. Ownership comes
from `auth.uid()`, never from a column the client can set.

## Checklist before shipping a tenant-scoped feature

- [ ] The registration wrapper derives the scope from `auth.uid()` or verified
      claims, and quotes it into the SQL.
- [ ] The subscription's SQL cannot return another tenant's rows even if the
      audience were removed.
- [ ] `audience` is set on every non-public subscription.
- [ ] RLS policies exist for the same table on the REST path.
- [ ] A guest token and a second tenant's token both get nothing they should
      not — verified by actually trying, not by reading the policy.
