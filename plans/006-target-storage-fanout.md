# Plan 006: Storage changes are sent only to tabs that run a Lasso content script

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before the next step.
> If anything in "STOP conditions" occurs, stop and report. Do not improvise.
> When done, update the status row for this plan in `plans/README.md`, unless
> a reviewer dispatched you and said they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat eb38582..HEAD -- src/background/storage-change-fanout.ts src/background/index.ts tests/background/storage-change-fanout.test.ts`
> and `git status --short` for the same paths. If either shows a change,
> compare the "Current state" excerpts with the live code. A mismatch is a
> STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: MED
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `eb38582`, 2026-11-16

## Why this matters

Lasso's service worker owns Chrome storage. When a reactive key changes (the
Filter state, Settings, Mirror status), the worker relays the change to
content scripts by message. Today it queries every tab in the browser and
sends the message to each one. A user with 80 tabs and 2 x.com tabs causes 80
sends per filter click. 78 of them reject because no listener exists. Each
send clones the old and the new value. After this plan, the worker asks Chrome
only for tabs whose URL matches a Lasso content script.

This plan has one open risk. The manifest has no `tabs` permission and no host
permission for x.com. Chrome may ignore or reject a URL filter in
`tabs.query` in that case. The real-extension end-to-end test decides. Read
"STOP conditions" before you start.

## Current state

- `src/background/storage-change-fanout.ts` — the relay.

```ts
// src/background/storage-change-fanout.ts:3-15
export interface StorageChangeFanoutDeps {
  runtime: {
    sendMessage(message: StorageChangedMessage): Promise<unknown>;
  };
  tabs: {
    query(queryInfo: chrome.tabs.QueryInfo): Promise<chrome.tabs.Tab[]>;
    sendMessage(
      tabId: number,
      message: StorageChangedMessage,
      options: { frameId: number },
    ): Promise<unknown>;
  };
}
```

```ts
// src/background/storage-change-fanout.ts:40-51
  async function deliver(change: StorageChangedMessage): Promise<void> {
    await bestEffort(() => deps.runtime.sendMessage(change));
    const tabs = (await bestEffort(() => deps.tabs.query({}))) ?? [];
    await Promise.allSettled(
      tabs.flatMap((tab) => {
        const tabId = tab.id;
        return isTabId(tabId)
          ? [Promise.resolve().then(() => deps.tabs.sendMessage(tabId, change, { frameId: 0 }))]
          : [];
      }),
    );
  }
```

- `src/background/index.ts` — builds the fanout with `tabs: chrome.tabs`
  (line 53) and publishes changes at lines 64-78.
- `src/manifest.config.ts` — content script matches. Line 40:
  `matches: ["https://x.com/*"]`. Lines 45-51: the Threads and Instagram
  hosts (`https://threads.com/*`, `https://www.threads.com/*`,
  `https://threads.net/*`, `https://www.threads.net/*`,
  `https://instagram.com/*`, `https://www.instagram.com/*`). Line 30:
  `permissions: ["storage", "webNavigation"]`.
- `deps.runtime.sendMessage(change)` reaches extension pages (popup, options).
  It stays unchanged.

Conventions that apply:

- Use `bun` and `bunx`. `npm` and `npx` are prohibited in this repo.
- Do not add code comments. Do not edit or delete an existing comment unless
  you delete the code it describes. A hook named `doc-lock` blocks comment and
  Markdown edits. If it blocks your `plans/README.md` edit, report the status
  in your final message instead.
- Do not add a permission to the manifest. A new permission changes the
  install prompt, and that is the owner's decision.

## Commands you will need

From `package.json` and CI. The advisor did not run them at the planned commit.

| Purpose | Command | Expected on success |
|---|---|---|
| Install | `bun install --frozen-lockfile` | exit 0 |
| Target tests | `bunx vitest run tests/background/storage-change-fanout.test.ts tests/background/index.test.ts` | all pass |
| All tests | `bun run test` | all pass |
| Typecheck | `bun run typecheck` | exit 0 |
| Lint | `bun run lint` | exit 0 |
| Format check | `bun run format:check` | exit 0 (run `bun run format` to fix) |
| Browser install | `bun run e2e:install` | exit 0 |
| End-to-end | `bun run e2e` | all pass (builds, then runs Playwright) |

## Scope

**In scope**:

- `src/background/storage-change-fanout.ts`
- `src/background/index.ts` (the fanout construction only)
- `tests/background/storage-change-fanout.test.ts`
- `tests/background/index.test.ts` (only if it asserts the fanout deps)
- `plans/README.md` (status row only)

**Out of scope** (do NOT touch):

- `src/manifest.config.ts` — no permission change.
- The wire message shape. `oldValue` stays in the message. The comment at
  `src/background/index.ts:72-73` says to keep the event complete.
- `src/core/storage-sync.ts` — receivers do not change.

## Git workflow

This checkout is a Jujutsu workspace (`.jj` exists). Do not commit, push, or
create a branch or bookmark unless the operator tells you to. If asked to
commit, use the repo style, for example
`perf(background): relay storage changes to content tabs only`.

## Steps

### Step 1: Record the end-to-end baseline

Run `bun run e2e:install`, then `bun run e2e`.

**Verify**: all specs pass, including `e2e/mv3-smoke.spec.ts`. That spec loads
the built extension in Chromium and opens `https://x.com/home` and the Options
page. If `bun run e2e` cannot run in your environment, or fails before any
change, STOP. Without this baseline the plan cannot be verified.

### Step 2: Write the failing unit test

In `tests/background/storage-change-fanout.test.ts`, the `harness()` helper
builds the deps. Add a `tabUrlPatterns` value to it, for example
`["https://x.com/*"]`, passed as a new dep (see step 3).

Add a test: publish one change, flush, and expect `queryTabs` to have been
called with `{ url: ["https://x.com/*"] }`.

**Verify**: `bunx vitest run tests/background/storage-change-fanout.test.ts`
→ the new test fails, because `query` is called with `{}`.

### Step 3: Query by URL pattern

1. In `src/background/storage-change-fanout.ts`, add to
   `StorageChangeFanoutDeps`: `tabUrlPatterns: readonly string[];`.
2. In `deliver`, replace `deps.tabs.query({})` with
   `deps.tabs.query({ url: [...deps.tabUrlPatterns] })`.
3. In `src/background/index.ts`, pass the patterns where the fanout is built.
   Derive them from the manifest at runtime so that they cannot drift:

```ts
const contentTabUrlPatterns = [
  ...new Set(
    (chrome.runtime.getManifest().content_scripts ?? []).flatMap((script) => script.matches ?? []),
  ),
];
```

   Pass `tabUrlPatterns: contentTabUrlPatterns`.

**Verify**: `bunx vitest run tests/background` → all pass. Fix
`tests/background/index.test.ts` only if its chrome fake lacks
`runtime.getManifest`; add the smallest fake that returns the manifest shape.

### Step 4: Prove delivery in the real extension

Run `bun run e2e`.

**Verify**: all specs pass, the same set as in step 1. `mv3-smoke.spec.ts`
changes the Filter from the Options page and checks the x.com tab. If that
spec fails now and passed in step 1, Chrome did not match the tab. Revert
every source change from step 3 and step 2, and STOP with status BLOCKED.

### Step 5: Run the full gates

**Verify**: `bun run typecheck`, `bun run lint`, `bun run format:check`, and
`bun run test` → all exit 0.

## Test plan

- New unit test from step 2.
- `e2e/mv3-smoke.spec.ts` is the only proof that a URL-filtered query still
  reaches x.com tabs. A green unit suite alone does not complete this plan.

## Done criteria

- [ ] `rg -n "tabs.query\(\{\}\)" src/background` returns no matches
- [ ] `bun run e2e` exits 0 after the change
- [ ] `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run test` exit 0
- [ ] `git status --short` lists only in-scope files
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report if:

- The excerpts in "Current state" do not match the live code.
- `bun run e2e` cannot run, or fails before your change (step 1).
- `mv3-smoke.spec.ts` fails after your change (step 4). Revert first.
- No spec in `e2e/` checks that a change made in an extension page reaches an
  open x.com tab. Search `e2e/mv3-smoke.spec.ts` for the Options page flow
  near line 240. If it does not assert the x.com tab's state, report that the
  plan has no valid gate.
- The fix needs a manifest permission.

## Maintenance notes

- Chrome's behaviour without the `tabs` permission is the open question. If
  Chrome ignores the `url` filter, this change is harmless but gains nothing.
  A reviewer should confirm the gain once: add a temporary log of `tabs.length`
  in a local build with many tabs open, then remove it.
- If a new content script is added to the manifest, its matches are picked up
  at runtime with no change here.
- Deferred: the message still carries `oldValue` and `newValue`. Production
  receivers read only `newValue`.
