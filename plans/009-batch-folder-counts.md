# Plan 009: The Folders options panel reads all Folder counts in one request

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before the next step.
> If anything in "STOP conditions" occurs, stop and report. Do not improvise.
> When done, update the status row for this plan in `plans/README.md`, unless
> a reviewer dispatched you and said they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat eb38582..HEAD -- src/options/FoldersOptions.tsx src/options/folders-client.ts src/core/protocol/collections.ts src/background/data-lifecycle/collections.ts`
> and `git status --short` for the same paths. At planning time
> `src/options/FoldersOptions.tsx` had uncommitted edits from another session.
> If `git status --short` still lists it, STOP: wait until that work is
> committed, then compare the excerpts below with the live code.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: LOW
- **Depends on**: none (blocked while `src/options/FoldersOptions.tsx` has uncommitted edits)
- **Category**: perf
- **Planned at**: commit `eb38582`, 2026-11-16

## Why this matters

The Options page lists the user's Folders, up to 200. Each row asks the
service worker for its own post count with a separate message. The rows ask
again whenever the panel's data version changes, which happens after every
write, refresh, and sync, and once more after the automatic sync on open.
Opening Options with 200 Folders sends about 400 messages. After this plan,
the panel sends one request that returns every count, and each row receives
its count as a prop.

## Current state

- `src/options/FoldersOptions.tsx:776-794` — the per-row request:

```tsx
  useEffect(() => {
    // (existing comment kept)
    let active = true;
    client
      .countFolder(folder.folderId)
      .then((c) => {
        if (active) setRowCount(c);
      })
      .catch(() => {
        // (existing comment kept)
      });
    return () => {
      active = false;
    };
  }, [client, folder.folderId, refreshVersion]);
```

  The row state is `const [rowCount, setRowCount] = useState<number | null>(null);`
  at line 768, and the row renders
  `{rowCount !== null ? `${rowCount} posts` : "…"}` at line 851.
- `src/options/FoldersOptions.tsx:481-523` — the `useFoldersDraft` hook. It
  already loads the list and the totals together:
  `Promise.all([client.listFolders(), client.counts()])` at lines 497 and 519.
  It exposes `counts` and `dataVersion`.
- `src/options/folders-client.ts:164-171` — the client method:

```ts
    async countFolder(folderId) {
      const response = (await requestCollections({
        type: TYPE,
        operation: "count-folder",
        folderId,
      })) as { count: number };
      return response.count;
    },
```

- `src/core/protocol/collections.ts` — the message protocol. Every operation
  appears in five places. For `count-folder` they are:
  - line 95: the operation name union
  - line 174: the request type `{ type: typeof TYPE; operation: "count-folder"; folderId: string }`
  - line 248: the success type `| { count: number }`
  - line 360: the exact key set `"count-folder": ["type", "operation", "folderId"]`
  - line 437: the validator `case "count-folder":`
  The no-argument operation `counts` (lines 97, 177, 362, 398) is the model
  for a request without parameters.
- `src/background/data-lifecycle/collections.ts:293-294` — the worker handler:

```ts
      case "count-folder":
        return { count: await db.countFolder({ folderId: request.folderId }) };
```

- `db.countFolder` (`src/packages/folders/lib/local-store.ts:357`) is one
  indexed IndexedDB count. Calling it N times inside the worker is cheap. The
  cost today is the N messages.

Constraint from the protocol file's header comment: the collections protocol
is account-free. "No request or response carries an Owner, an `ownerUserId`
or a screen name." The new operation carries Folder ids and numbers only.

Conventions that apply:

- Use `bun` and `bunx`. `npm` and `npx` are prohibited in this repo.
- Do not add code comments. Do not edit or delete an existing comment unless
  you delete the code it describes. A hook named `doc-lock` blocks comment and
  Markdown edits. If it blocks your `plans/README.md` edit, report the status
  in your final message instead.
- Use the project word "Folder" (capitalised) in user-visible strings and type
  names, as the surrounding code does.

## Commands you will need

From `package.json` and CI. The advisor did not run them at the planned commit.

| Purpose | Command | Expected on success |
|---|---|---|
| Install | `bun install --frozen-lockfile` | exit 0 |
| Target tests | `bunx vitest run tests/core/protocol-collections.test.ts tests/core/protocol-coverage.test.ts tests/background/collections.test.ts tests/options/folders-client.test.ts tests/options/FoldersOptions.test.tsx` | all pass |
| All tests | `bun run test` | all pass |
| Typecheck | `bun run typecheck` | exit 0 |
| Lint | `bun run lint` | exit 0 |
| Boundaries | `bun run lint:boundaries` | exit 0 |
| Format check | `bun run format:check` | exit 0 (run `bun run format` to fix) |

## Scope

**In scope**:

- `src/core/protocol/collections.ts`
- `src/background/data-lifecycle/collections.ts`
- `src/background/message-policy.ts` (only if it lists collections operations by name)
- `src/options/folders-client.ts`
- `src/options/FoldersOptions.tsx`
- `tests/core/protocol-collections.test.ts`, `tests/core/protocol-coverage.test.ts`
- `tests/background/collections.test.ts`
- `tests/options/folders-client.test.ts`, `tests/options/FoldersOptions.test.tsx`
- `plans/README.md` (status row only)

**Out of scope** (do NOT touch):

- `src/packages/folders/**` — the store interface does not change.
- The `count-folder` and `count-folder-shared` operations. They stay. The
  delete confirmation still uses `countFolderForDelete`.
- Visual styling in `FoldersOptions.tsx`.

## Git workflow

This checkout is a Jujutsu workspace (`.jj` exists). Do not commit, push, or
create a branch or bookmark unless the operator tells you to. If asked to
commit, use the repo style, for example
`perf(options): read Folder counts in one request`.

## Steps

### Step 1: Add the protocol operation, test first

1. In `tests/core/protocol-collections.test.ts`, find the tests for the
   `counts` operation. Add the same tests for a new operation `count-folders`:
   a request `{ type, operation: "count-folders" }` is valid, and a request
   with an extra key is rejected.
2. Run the file. The new tests must fail.
3. In `src/core/protocol/collections.ts`, add `count-folders` in the five
   places listed in "Current state", modelled on `counts`:
   - the operation union
   - the request type `{ type: typeof TYPE; operation: "count-folders" }`
   - the success type `| { folderCounts: Record<string, number> }`
   - the key set `"count-folders": ["type", "operation"]`
   - the validator case, next to `case "counts":`

**Verify**: `bunx vitest run tests/core/protocol-collections.test.ts tests/core/protocol-coverage.test.ts`
→ all pass. If `protocol-coverage.test.ts` fails, it lists what a new
operation must also register. Follow its message.

### Step 2: Add the worker handler, test first

1. In `tests/background/collections.test.ts`, add a test modelled on the
   existing `count-folder` test: create two Folders, save one post into the
   first, send `count-folders`, and expect
   `{ folderCounts: { [firstId]: 1, [secondId]: 0 } }`.
2. Run the file. The new test must fail.
3. In `src/background/data-lifecycle/collections.ts`, add next to
   `case "count-folder":`

```ts
      case "count-folders": {
        const folders = await db.listFolders({});
        const entries = await Promise.all(
          folders.map(
            async (folder) =>
              [folder.folderId, await db.countFolder({ folderId: folder.folderId })] as const,
          ),
        );
        return { folderCounts: Object.fromEntries(entries) };
      }
```

   `db.listFolders({})` returns live Folders only. The same file uses that
   call at line 163 (`const live = await db.listFolders({});`).
4. If `src/background/message-policy.ts` names collections operations per
   capability, give `count-folders` the same capabilities as `counts`.

**Verify**: `bunx vitest run tests/background` → all pass.

### Step 3: Add the client method, test first

1. In `tests/options/folders-client.test.ts`, add a test modelled on the
   `countFolder` test: `countFolders()` sends
   `{ type, operation: "count-folders" }` and returns the `folderCounts` map.
2. In `src/options/folders-client.ts`, add `countFolders()` to the client
   interface and its implementation, next to `counts()`:

```ts
    async countFolders() {
      const response = (await requestCollections({
        type: TYPE,
        operation: "count-folders",
      })) as { folderCounts: Record<string, number> };
      return response.folderCounts;
    },
```

**Verify**: `bunx vitest run tests/options/folders-client.test.ts` → all pass.

### Step 4: Use it in the panel, test first

1. In `tests/options/FoldersOptions.test.tsx`, add a test: render the panel
   with a fake client that has 3 Folders. After the list renders, expect
   `countFolders` to have been called and `countFolder` to have been called
   0 times. Expect each row to show its count text.
2. Run the file. The new test must fail.
3. In `src/options/FoldersOptions.tsx`:
   - In `useFoldersDraft`, add `client.countFolders()` to both `Promise.all`
     calls (lines 497 and 519). Keep the result in a new state
     `folderCounts: Record<string, number> | null` and expose it from the hook.
     If `countFolders` rejects, keep the previous value. The list must still
     render.
   - Pass `count={draft.folderCounts?.[folder.folderId] ?? null}` to each
     `FolderRow`.
   - In `FolderRow`, add the prop `count: number | null`. Delete the
     `rowCount` state and the whole `useEffect` at lines 776-794, including
     its two comments, because the code they describe is gone. Render `count`
     where `rowCount` was rendered.
   - Remove the `refreshVersion` prop from `FolderRow` only if nothing else in
     the row uses it.

**Verify**: `bunx vitest run tests/options/FoldersOptions.test.tsx` → all pass.

### Step 5: Run the full gates

**Verify**: `bun run typecheck`, `bun run lint`, `bun run lint:boundaries`,
`bun run format:check`, and `bun run test` → all exit 0.

## Test plan

One new test per layer, listed in steps 1 to 4. The panel test in step 4 is
the regression test for the N+1.

## Done criteria

- [ ] `rg -n "countFolder\(" src/options/FoldersOptions.tsx` returns no matches
- [ ] `rg -n "count-folders" src` returns matches in the protocol, the worker, and the client
- [ ] `bun run typecheck`, `bun run lint`, `bun run lint:boundaries`, `bun run format:check`, `bun run test` exit 0
- [ ] `git status --short` lists only in-scope files
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report if:

- `git status --short -- src/options/FoldersOptions.tsx` shows uncommitted
  edits that you did not make.
- The excerpts in "Current state" do not match the live code.
- `protocol-coverage.test.ts` requires a registration in a file that is not in
  scope.
- The worker has no way to list live Folders without a token or an account
  field.
- A step's verification fails twice.

## Maintenance notes

- `countFolder` on the client now has no caller in the panel. Keep it if
  another surface uses it (`rg -n "countFolder\b" src`). If nothing does,
  report it as a removal candidate. Do not remove the protocol operation in
  this plan.
- The count map is refreshed with the list, so a count can lag by one refresh
  after a save from another tab. The old per-row request had the same lag.
