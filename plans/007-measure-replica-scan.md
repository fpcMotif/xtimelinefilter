# Plan 007: Measure the cost of the Folder replica scan before any redesign

> **Executor instructions**: This is a measurement plan. You change no source
> file. Follow the steps, run every verification command, and report the
> numbers. If anything in "STOP conditions" occurs, stop and report. When
> done, update the status row for this plan in `plans/README.md`, unless a
> reviewer dispatched you and said they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat eb38582..HEAD -- src/packages/folders/lib/replica-store.ts src/background/data-lifecycle.ts`
> and `git status --short` for the same paths. If either shows a change,
> compare the "Current state" excerpts with the live code. A mismatch is a
> STOP condition.

## Status

- **Priority**: P3
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `eb38582`, 2026-11-16

## Why this matters

Lasso stores Folders and Saved Posts in IndexedDB in the service worker. When
a Convex replica is configured, every Folder write schedules a sync. Each sync
loads every Folder, Saved Post, membership, and evidence row, computes a
fingerprint for each one, and compares it with a stored copy. The cost grows
with everything the user has ever saved, and it is paid on every save. The
code comment records the scan as a deliberate choice that keeps replication
bookkeeping out of the public store. A redesign (per-key dirty tracking) is
several days of work with a risk of silent sync loss. This plan produces the
numbers that decide whether that redesign is worth it.

## Current state

- `src/background/data-lifecycle.ts:256-260` — every tokened collections
  request schedules a sync:

```ts
  const runCollections = async (request: CollectionsRequest): Promise<CollectionsSuccess> => {
    const response = await collections.run(request);
    if (request.operation !== "begin" && "token" in request) scheduleReplicaSync();
    return response;
  };
```

- `src/packages/folders/lib/replica-store.ts:164-168` — the recorded choice:

```ts
/**
 * Private replica state co-located with the worker-owned Folders database.
 * It scans the public records before each sync instead of leaking replication
 * bookkeeping into the account-free Collection Store interface.
 */
```

- `src/packages/folders/lib/replica-store.ts:233-250` — the scan:

```ts
  private async prepareOutbox(config: CollectionReplicaConfig): Promise<void> {
    const [entities, states] = await Promise.all([
      this.publicEntities(),
      this.entityStates(config.configurationId),
    ]);
    const current = new Map(entities.map((entity) => [entity.key, entity]));
    const prior = new Map(states.map((row) => [row.key, row]));
    ...
    for (const entity of current.values()) {
      const priorState = prior.get(entity.key);
      const currentFingerprint = fingerprint(entity);
      if (priorState?.fingerprint === currentFingerprint) continue;
```

- `publicEntities()` (lines 179-209) calls `getAll()` on four object stores.
  Each stored state row also holds a full copy of its entity (lines 251-258).
- Existing tests that drive a replica sync against `fake-indexeddb`:
  `tests/background/collections-replica.test.ts` and
  `src/packages/folders/tests/convex-replica.test.ts`.

Conventions that apply:

- Use `bun` and `bunx`. `npm` and `npx` are prohibited in this repo.
- Package rule (`src/packages/README.md`): tests import a package's entry
  points only (the files at the package root), never its `lib/` folder.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Install | `bun install --frozen-lockfile` | exit 0 |
| Existing replica tests | `bunx vitest run tests/background/collections-replica.test.ts` | all pass |
| Your benchmark | `bunx vitest run <path to your scratch file>` | prints timings |

## Scope

**In scope**:

- One scratch benchmark file outside the repository tree, or under a
  directory that `.gitignore` already ignores. It must not remain in
  `git status` when you finish.
- `plans/README.md` (status row only)

**Out of scope** (do NOT touch):

- Every file under `src/`, `tests/`, and `convex/`. This plan changes no code.

## Git workflow

No commit. The working copy must be unchanged when you finish, except the
status row in `plans/README.md`.

## Steps

### Step 1: Confirm the existing replica tests run

**Verify**: `bunx vitest run tests/background/collections-replica.test.ts`
→ all pass.

### Step 2: Write a scratch benchmark

Copy the setup of `tests/background/collections-replica.test.ts` into a
scratch test file. Keep its fake replica transport. Then:

1. Seed N Saved Posts into one Folder through the same public operations the
   test already uses. Use a post text of 500 characters.
2. Run one full sync so that every entity has a stored state.
3. Change one post (for example set a note), run a sync, and measure the wall
   time of that sync with `performance.now()`.
4. Repeat for N = 100, 1 000, and 5 000. Run each size 5 times and record the
   median.
5. For N = 5 000, also record `process.memoryUsage().heapUsed` before and
   after the measured sync.

**Verify**: the file prints one line per size, for example
`N=1000 median=42.1ms`.

### Step 3: Report

Put this table in your final message. Do not write it to a file.

| N | Median sync time (ms) | Heap delta (MB, N=5000 only) |
|---|---|---|

Add one sentence that states the growth: for example "time grows linearly,
about X ms per 1 000 posts".

State the limit of the method: `fake-indexeddb` runs in Node and is slower or
faster than Chrome's IndexedDB by an unknown factor. The growth shape is
reliable. The absolute numbers are not.

### Step 4: Clean up

Delete the scratch file.

**Verify**: `git status --short` shows no new or changed file except
`plans/README.md`.

## Test plan

None. This plan adds no test to the repository.

## Done criteria

- [ ] The final message contains the table with 3 sizes
- [ ] `git status --short` shows no change outside `plans/README.md`
- [ ] `plans/README.md` status row updated to DONE with the 5 000-post median in the row

## STOP conditions

Stop and report if:

- The excerpts in "Current state" do not match the live code.
- The existing replica tests fail before you add anything.
- Seeding 5 000 posts through the public operations takes more than 10
  minutes. Report the largest size that completed.
- The benchmark needs an import from a package's `lib/` folder.

## Maintenance notes

- Decision rule for the owner: if the median at 5 000 posts is under 50 ms,
  close the finding. If it is over 200 ms, plan per-key dirty tracking: each
  store write records its key in the same IndexedDB transaction, and the sync
  reads only those keys. Between the two values, measure once in Chrome.
- The redesign would also let the state rows drop their full entity copy,
  which halves the stored size.
