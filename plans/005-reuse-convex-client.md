# Plan 005: Picker opens share one Convex WebSocket per tab

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before the next step.
> If anything in "STOP conditions" occurs, stop and report. Do not improvise.
> When done, update the status row for this plan in `plans/README.md`, unless
> a reviewer dispatched you and said they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat eb38582..HEAD -- src/packages/membership-store/convex-client.ts src/packages/membership-store/tests/convex-client.test.ts`
> and `git status --short` for the same paths. If either shows a change,
> compare the "Current state" excerpts with the live code. A mismatch is a
> STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `eb38582`, 2026-11-16

## Why this matters

Lasso can mirror X List membership to a Convex backend (the "Mirror"). When
the Mirror is configured, every open of the List Picker creates a new
`ConvexClient`. Each new client opens a WebSocket, performs a handshake, and
runs two cold queries. Closing the picker closes the socket. A user who files
ten authors in a row pays ten handshakes, and the "already in" marks arrive
late on each open. After this plan, one client serves every picker open in a
tab. It closes after a period with no observer.

## Current state

`src/packages/membership-store/convex-client.ts` — the only file that imports
the Convex SDK. `buildConvexMembershipStore` builds the store.

```ts
// src/packages/membership-store/convex-client.ts:43-59
export function buildConvexMembershipStore(cfg: {
  url: string;
  deviceKey: string;
}): MembershipStore {
  const http = new ConvexHttpClient(cfg.url);
  const calls: ConvexCalls = {
    mutation: (ref, args) => http.mutation(ref as FunctionReference<"mutation">, args),
    query: (ref, args) => http.query(ref as FunctionReference<"query">, args),
  };
  const observe: MirrorObserver = (subject, emit) => {
    const client = new ConvexClient(cfg.url);
    let catalog: ReturnType<typeof catalogGroups> = [];
    let memberships: MembershipHit[] = [];
    let active = true;
    const publish = (): void => {
      if (active) emit({ catalog, memberships });
    };
```

```ts
// src/packages/membership-store/convex-client.ts:81-90
    return () => {
      if (!active) return;
      active = false;
      stopCatalog();
      stopMemberships();
      void client.close();
    };
  };
  return new ConvexMembershipStore(calls, api.membership, cfg.deviceKey, observe);
}
```

Between those two excerpts, the function calls `client.onUpdate(...)` twice
(lines 60-80). Those calls stay unchanged.

Decisions that this plan must respect:

- ADR-0009 (`docs/adr/0009-convex-membership-mirror.md`): "The reactive
  Convex WebSocket remains in content because MV3 workers are short-lived."
  The client stays in this file and in the content script.
- ADR-0009: "a Mirror failure never blocks or alters the X flow". Every new
  code path must be fail-open: a throw from the client must not escape
  `observe` in a new way.
- Package rule (`src/packages/README.md`): "A package's tests import its entry
  points ... never the package's internals". `convex-client.ts` is a root
  file, so it is an entry point and tests may import it.

Conventions that apply:

- Use `bun` and `bunx`. `npm` and `npx` are prohibited in this repo.
- Do not add code comments. Do not edit or delete an existing comment unless
  you delete the code it describes. A hook named `doc-lock` blocks comment and
  Markdown edits. If it blocks your `plans/README.md` edit, report the status
  in your final message instead.

## Commands you will need

From `package.json` and CI. The advisor did not run them at the planned commit.

| Purpose | Command | Expected on success |
|---|---|---|
| Install | `bun install --frozen-lockfile` | exit 0 |
| Target tests | `bunx vitest run src/packages/membership-store/tests` | all pass |
| All tests | `bun run test` | all pass |
| Typecheck | `bun run typecheck` | exit 0 |
| Lint | `bun run lint` | exit 0 |
| Boundaries | `bun run lint:boundaries` | exit 0 |
| Format check | `bun run format:check` | exit 0 (run `bun run format` to fix) |

## Scope

**In scope**:

- `src/packages/membership-store/convex-client.ts`
- `src/packages/membership-store/tests/convex-client.test.ts`
- `plans/README.md` (status row only)

**Out of scope** (do NOT touch):

- `src/core/picker-controller.ts` — it calls `store.observe` on each open and
  disposes on close. That contract stays.
- `convex/**` — server functions do not change.
- `src/packages/membership-store/convex.ts`, `live.ts`, `factory.ts`.

## Git workflow

This checkout is a Jujutsu workspace (`.jj` exists). Do not commit, push, or
create a branch or bookmark unless the operator tells you to. If asked to
commit, use the repo style, for example
`perf(mirror): share one Convex client across picker opens`.

## Steps

### Step 1: Write the failing tests

Read `src/packages/membership-store/tests/convex-client.test.ts` first. Reuse
its way of mocking `convex/browser`. If it does not mock `ConvexClient`, add a
`vi.mock("convex/browser", ...)` whose `ConvexClient` is a class that records
each construction, returns a `vi.fn()` unsubscribe from `onUpdate`, and has a
`close = vi.fn(async () => {})`. Keep `ConvexHttpClient` mocked as the file
already does.

Add three tests. Use `vi.useFakeTimers()` in the tests that need time, and
restore real timers afterwards.

1. **Two observers share one client.** Build one store. Call
   `store.observe({ kind: "bulk" }, emit)` twice. Expect `ConvexClient` to have
   been constructed 1 time.
2. **The client survives a quick reopen.** Observe, dispose, advance timers by
   10 000 ms, observe again. Expect 1 construction and 0 `close` calls.
3. **The client closes after the idle period.** Observe, dispose, advance
   timers by 60 000 ms. Expect `close` to have been called 1 time. Observe
   again. Expect 2 constructions in total.

**Verify**: `bunx vitest run src/packages/membership-store/tests/convex-client.test.ts`
→ tests 1 and 2 fail on the construction count. Test 3 may pass or fail.

### Step 2: Share the client with an idle close

In `src/packages/membership-store/convex-client.ts`, inside
`buildConvexMembershipStore`, before `const observe`:

```ts
  const IDLE_CLOSE_MS = 30_000;
  let shared: ConvexClient | null = null;
  let observers = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const acquire = (): ConvexClient => {
    clearTimeout(idleTimer);
    idleTimer = undefined;
    shared ??= new ConvexClient(cfg.url);
    observers += 1;
    return shared;
  };
  const release = (): void => {
    observers -= 1;
    if (observers > 0) return;
    idleTimer = setTimeout(() => {
      const idle = shared;
      shared = null;
      idleTimer = undefined;
      void idle?.close();
    }, IDLE_CLOSE_MS);
  };
```

Move `IDLE_CLOSE_MS` to module level if the linter asks for it.

Then, in `observe`:

1. Replace `const client = new ConvexClient(cfg.url);` with
   `const client = acquire();`.
2. In the returned disposer, replace `void client.close();` with `release();`.
3. If either `client.onUpdate` call throws, the observer count must not leak.
   Wrap the two `onUpdate` registrations in `try { ... } catch (error) { release(); throw error; }`.

**Verify**: `bunx vitest run src/packages/membership-store/tests` → all pass.

### Step 3: Run the full gates

**Verify**: `bun run typecheck`, `bun run lint`, `bun run lint:boundaries`,
`bun run format:check`, and `bun run test` → all exit 0.

## Test plan

The three tests from step 1. Existing tests in
`src/packages/membership-store/tests/` must stay green. They cover snapshot
delivery and dispose behaviour.

## Done criteria

- [ ] `rg -n "new ConvexClient" src/packages/membership-store/convex-client.ts` returns 1 match
- [ ] `bun run typecheck`, `bun run lint`, `bun run lint:boundaries`, `bun run format:check`, `bun run test` exit 0
- [ ] `git status --short` lists only in-scope files
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report if:

- The excerpts in "Current state" do not match the live code.
- An existing test asserts that dispose calls `client.close()` at once, and
  the test encodes a documented requirement and not only the old mechanism.
- `ConvexClient.onUpdate` on a shared client delivers one observer's results
  to another observer in the tests.
- A step's verification fails twice.

## Maintenance notes

- The idle timer runs in the content script, so a navigating tab drops it with
  the page. No cleanup hook is needed.
- Deferred, each with its reason:
  - Every picker open still calls `replaceCatalog` and `reconcileAuthor`
    (`src/core/picker-controller.ts:446,463`), and the server patches rows
    even when nothing changed (`convex/membership.ts`). Skipping equal writes
    must keep the Owner generation fencing, so it needs its own plan.
  - Every picker open still refetches all Lists from X
    (`src/core/list-cache.ts:158-180`). A freshness interval changes what
    "live" means in the picker.
  - `recentIds` reads all of `chrome.storage.local`
    (`src/background/data-lifecycle.ts:167`). A fix changes the stored key
    layout, which the privacy clear also enumerates.
