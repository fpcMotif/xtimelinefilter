# Lasso state machines

## At a glance

Lasso holds its state in about twenty-five small machines, and most of them are implicit. Audits on 2026-11-16 and 2026-11-17 found ten reachable invalid states, and each one now has a fix and a regression test. No confirmed finding stays open, and no persisted format or wire message changed.

Two mechanisms caused eight of them. A later action re-armed or overwrote a shared slot, or async work resumed and did not check its gate again. One was a settings write outside the worker storage queue. One was a quoted post that decided the filter verdict of its host post.

This file describes the current code. When a machine changes, change its section in place.

## How to read this file

- **State** is a value the code can hold. **Invariant** is a rule that must hold in every state. **Transition** is one event that moves the machine.
- "Explicit" means the code names the states in a type. "Implicit" means the states exist only as a combination of variables.
- Evidence names a file and a function. Line numbers drift, so the function name is the anchor.

### Audit coverage

| Depth | Machines |
| --- | --- |
| Read in full, transitions traced, races tried | W1 to W8, C1 to C13, O1 to O3, X1, X2, S1 |
| Catalogued from outlines only | W9 |

A catalogued machine can hold a defect that this audit did not see.

## Findings

Impact orders the table. "Fixed" means a test failed before the change and passes after it.

| ID | Impact | Invalid state or transition | Mechanism | Status | Regression test |
| --- | --- | --- | --- | --- | --- |
| F1 | High. A click reverses the wrong action. | A toast Undo button ran the newest armed undo, not the undo for its own toast. | Shared slot (C4) | Fixed | `tests/core/undo.test.ts`, `tests/content/controller.test.ts` |
| F2 | High. A click does nothing, or a modal stays open and inert. | An assignment chosen while an Undo ran left the List Picker open with its one choice spent. An Undo clicked while a run was active removed nothing. | Lock checked after the point of no return (C3) | Fixed | `tests/content/controller.test.ts` |
| F3 | Medium. Two modals open, or a run starts behind a modal. | The default-list command opened the Picker after another modal opened. | Stale resume (C8) | Fixed | `tests/content/controller.test.ts` |
| F4 | Medium. The timeline flashes an older filter. | The storage echo of command A replaced the optimistic result of command B. | Stale resume (C10) | Fixed | `tests/core/filter-store.test.ts` |
| F5 | Low. Options shows "Syncing" with no sync. Options starts a sync on open, which hid it. | A cancelled sync or a killed worker left the status row at `syncing`. | Persisted transient state (W6) | Fixed | `tests/background/collections-replica-interrupted.test.ts` |
| F6 | Low. A settings change is lost. Needs settings from an older build. | The background sync wrote a stale settings blob over a concurrent `patchSettings`. | Unserialized read-modify-write (W2, W5) | Fixed | `tests/background/collections-replica-settings-queue.test.ts` |
| F7 | Low. First run only. | The welcome card opened over a Picker. | Stale resume (C2) | Fixed | `tests/content/main.test.tsx` |
| F10 | Medium. A quote post is hidden or shown against the user's filter, or a post the user chose to show hides again. | The quoted article decided the cell verdict, and it dropped the host's show override. | Wrong identity for a nested article (C11) | Fixed | `tests/content/filter-applier.test.ts` |
| F8 | Low. A settings change is lost with no error. | A failed write that a later write superseded showed no "Could not save settings" alert. | Error tied to the newest write only (O1) | Fixed | `tests/options/use-settings-draft.test.tsx` |
| F9 | Low. One extra failed GraphQL call, then a refresh. | A cache read that began before a refresh replaced the refreshed catalog with older query IDs. | Stale resume overwrites a shared slot (X2) | Fixed | `src/packages/x-client/tests/graphql-ops.test.ts` |

### Evidence

**F1.** Before the fix, every toast action called `undo.trigger()`, and `arm()` replaced the one slot. Toasts stack, so two Undo buttons were visible together. The red test saved posts `111` and `222`, clicked Undo on the first toast, and got `expected [ '222' ] to deeply equal [ '111' ]`. A filter key also re-arms the slot without a toast. In that case the assign toast's Undo restored the filter and left the authors on the List.

**F2.** `runAssign` returned at `activeAssignment || activeUndo` before `app.pickerOpen.value = false`. `PickerController.act("choose")` had already set `choiceConsumed`. The Picker then refused every row until Escape. `command()` blocks keys only during an assignment, so the path was open during an Undo. The mirror case: `undoAdds` returned at the same check, after the registry had spent the undo.

**F3.** `addToDefaultList` awaits `settings.get()`, a worker round trip. A cold MV3 worker makes that wait long enough for a second key. The red test pressed Help during the wait and found `shortcutsOpen` and `pickerOpen` both true.

**F4.** The worker applies command A, emits a storage event, and replies. The tab sends command B after the reply to A. The event for A reaches the tab while B is pending. `adopt()` then set the visible state to A. The red test got `{ 'kind:video': 'only' }` where the user had already set `hide`.

Three more orders came from the same cause. Replies and storage events travel separate lanes, and only the event lane keeps storage order. Each order had a red test:

- An echo of command A arrived after the last reply. The tab showed `only` again after the user set `hide`.
- An external change landed after command A but before A's reply. The reply then hid that change until the next event.
- The fan-out dropped an echo. The tab had no way to learn that an ignored event was newer.

The store now places each reply by its own echo. A reply's echo splits the events seen during a command into older and newer. After the last reply, the store ignores events until that reply's echo arrives. If the echo does not arrive within `FILTER_ECHO_GRACE_MS` (1 s) and the store ignored an event, it reads authority from the worker.

**F5.** `synchronize` wrote `state: "syncing"` first. `ReplicaSyncCancelled` returned without a second write, and a killed worker never reaches one. The red test started a sync with a stalled remote, opened a second worker over the same storage, and read `syncing`.

**F6.** The sync body read its connection through `settings.read()`. That function writes when the stored blob is not canonical. The sync body runs outside `serializeWorkerStorage`, so its write landed after a serialized `patchSettings` that it did not see. A folder write does not read settings, so settings from an older build stay non-canonical until the sync reads them. The red test held that read, applied `highContrast: true`, and read `false` afterwards. The sync body now calls `queuedConnection()`, which enters the queue.

**F7.** `install()` in `src/content/main.tsx` awaits `coach.isOnboarded()` after the keyboard layer is live. It then set `welcomeOpen` without a look at `modalOpen()`. The red test opened a Picker during the read and found `welcomeOpen` and `pickerOpen` both true. The card now opens only when no modal is open.

**F8.** Options sends each patch as its own `set`. When patch P1 fails while P2 is pending, the worker applies P2 to authority without P1. The worker store publishes that result as a `local` event, and the draft resyncs the form to it. P1's change disappears. `reject` showed the alert only for the newest write, so the user saw no error. The red test failed P1, acknowledged P2, and read `saveError` as `false`. The draft now records a lost superseded write and reports it at the next acknowledgement.

**F9.** `resolve()` awaits `cache.read()` while `memo` is empty. Two GraphQL calls can start in that window. The first call can fail, refresh, and set `memo` to new IDs. The second call's read then returns the older row and assigned it to `memo`. The next mutation used the stale IDs, failed once, and refreshed again. The red test held the read across a refresh and got the old IDs. `resolve()` now keeps a `memo` that a refresh set during the read.

**F10.** A quoted post nests a second `article[data-testid="tweet"]` inside the host article. The tweet scanner reports both articles in document order, so `classify` ran for the host and then for the quoted post. The second call decided the whole cell from the quoted post alone. The hydration observer had the same fault. A video that hydrated inside the quoted post called `classify` with the quoted article. Its identity differed from the host's `shownFor`, so the override dropped and the cell hid again. Impact is medium because quote posts are common and the user sees the wrong posts. The red tests used a host with a video that quotes a text post. Under "video only" the cell was stubbed, and after Show plus a quoted video under "video hide" the cell was stubbed again. `classify` now climbs to the outermost tweet first, as quick actions already do.

### Issue groups

| Issue | Findings | Change |
| --- | --- | --- |
| 1. Undo belongs to its action | F1 | `src/core/undo.ts`, toast actions in `src/content/controller.ts` |
| 2. The List-mutation slot never drops spent work | F2 | `runAssign`, `undoAdds` in `src/content/controller.ts` |
| 3. A resumed command checks its gate again | F3, F7 | `resolveDefaultList` in `src/content/controller.ts`, `install()` in `src/content/main.tsx` |
| 4. Filter replies are placed by their own echoes | F4 | `src/core/filter-store.ts` |
| 5. Replica status tells the truth after an interruption | F5 | `src/packages/folders/lib/replica-store.ts` |
| 6. Settings reads stay inside the storage queue | F6 | `queuedConnection` in `src/background/data-lifecycle.ts` and `src/background/data-lifecycle/collections.ts` |
| 7. A lost settings change always reports | F8 | `lostWrite` and `acknowledge` in `src/options/use-settings-draft.ts` |
| 8. The catalog memo only moves forward | F9 | `resolve` in `src/packages/x-client/graphql-ops.ts` |
| 9. A quote post is filtered as its host | F10 | `classify` in `src/content/filter-applier.ts` |

### Unconfirmed candidates

| Machine | Candidate | Why it stays open |
| --- | --- | --- |
| C11 | A cell keeps `data-lasso-filtered` if X swaps its post for a non-post node in place. `reapplyAll` skips a cell with no post, so the stub stays and hides the new content. | The verified DOM notes say X mounts new cell nodes and does not reuse a node in place. No live trace shows an in-place swap. |
| O1 | If a store resolves P2's reply before its storage event, the event looks external and clears the F8 alert. | The production worker store publishes the event before it resolves the reply. Only test stores can use the other order. |
| O2 | A `client` prop change during a sync leaves the new client's first sync refused by `syncInFlight`. | Options passes one client for the page's lifetime. |

The `tbd` tracker could not record these issues. It resolves its root to `~/devv`, which is not a Git repository.

## Service worker

The worker owns all durable state. Chrome can stop it at any await.

### W1. Settings migration (explicit, persisted)

Source: `src/background/data-lifecycle/settings-authority.ts`. Key: `settingsMigration` in local storage.

| State | Meaning |
| --- | --- |
| absent | No migration ran. |
| `pending` | A migration started and did not finish. |
| `complete` | Legacy synced settings moved to local storage. |
| `cleared` | Privacy Clear ran. Terminal. |

| From | Event | To |
| --- | --- | --- |
| absent, `pending` | `migrate()` succeeds | `complete` |
| absent, `pending` | `migrate()` throws | `pending` or unchanged. The next wake retries. |
| any | Privacy Clear | `cleared` |
| `complete`, `cleared` | `migrate()` | unchanged |

Invariants: `cleared` never leaves. A migration never runs after a Clear, so cleared settings cannot return from synced storage. Every settings read or patch first requires a finished migration.

### W2. Worker storage queue (implicit)

Source: `src/background/storage-queue.ts`, `src/background/data-lifecycle.ts`.

One promise tail per storage area orders every composite operation. The states are "idle" and "busy with a tail".

Invariants:

- One operation runs at a time for each area. A rejected operation does not stop the queue.
- Settings, filter, coach, cache, List usage, Mirror status, collections, and Clear all enter through this queue.
- One exception exists by design: the body of a replica sync (W5). The network part must not hold the queue.
- The sync body still reads settings through the queue (F6). It enters the queue for that read and leaves before the network part.
- The queue is not reentrant. Code that already holds it calls `connection()`, never `queuedConnection()`.

### W3. Cache observation clock (explicit, persisted)

Source: `src/core/cache-observation.ts`. Consumers: `observed-x-cache.ts`, `collections.ts`.

State: `{ schema: 1, epoch: UUID, sequence: integer }`. A token is `{ epoch, sequence }`.

| Event | Effect |
| --- | --- |
| `begin` | `sequence + 1`. At the maximum sequence, a new epoch starts at 1. The token is the new value. |
| Privacy Clear | New epoch, sequence 0. |
| Malformed stored clock | New epoch, sequence 0. |

Decision for a write with token T against stored row R:

| Condition | Result |
| --- | --- |
| T is malformed, from another epoch, or ahead of the clock | Refuse. Return the current row or nothing. |
| R is current and newer than T | Keep R. |
| Otherwise | Write. |

Invariants: a write that began before a Clear never lands after it. A slow older response never replaces a newer row. A collections write uses the same fence with no stored row, so only the epoch decides.

### W4. Collections store handle (implicit)

Source: `createCollections` in `src/background/data-lifecycle/collections.ts`.

| State | Variables |
| --- | --- |
| unopened | `pending === null` |
| opening or open | `pending` holds the open promise |

| From | Event | To |
| --- | --- | --- |
| unopened | any operation | opening |
| opening | open fails | unopened. The failure is not cached. |
| open | `destroy()` | unopened. The connection closes, then the database is deleted. |

Invariants: one worker owns one connection. `destroy()` runs inside the storage queue. A blocked delete reports failure and never waits forever.

### W5. Replica sync loop (implicit)

Source: `runReplicaSync`, `scheduleReplicaSync`, `invalidateReplicaSync` in `src/background/data-lifecycle.ts`.

Variables: `replicaSyncInFlight`, `replicaSyncRequested`, `replicaSyncScheduled`, `replicaGeneration`, `replicaSyncController`.

| State | Variables |
| --- | --- |
| idle | no in-flight promise, nothing scheduled |
| scheduled | a microtask is queued for the current generation |
| running | an in-flight promise exists |
| running, rerun requested | in-flight and `replicaSyncRequested` |

| From | Event | To |
| --- | --- | --- |
| idle | a fenced collections write completes | scheduled |
| idle | Options sends `sync-now` | running |
| scheduled | microtask, same generation | running |
| scheduled | microtask, older generation | idle |
| running | any new request | running, rerun requested |
| running, rerun requested | the pass ends | running. The loop reads the current abort signal again. |
| running | the pass ends with no request | idle |
| any | Convex settings patch | generation + 1, old signal aborted, request flag cleared, then scheduled |
| any | Privacy Clear | generation + 1, old signal aborted, request flag cleared |

Invariants:

- At most one sync body runs.
- An aborted pass resolves. It does not reject, so the loop can run the next pass with the new settings.
- After a Clear, only a serialized operation can request a sync. That operation runs after the erase.
- A pass that began before a Clear holds the closed connection and cannot write to the new database.

### W6. Replica status and outbox (explicit, persisted in IndexedDB)

Source: `src/packages/folders/lib/replica-store.ts`.

Status states: `local-only`, `syncing`, `current`, `offline`, `failed`, `conflict`.

| From | Event | To |
| --- | --- | --- |
| any | `synchronize` starts | `syncing` |
| `syncing` | push and pull finish, no conflicts | `current` |
| `syncing` | push and pull finish, conflicts remain | `conflict` |
| `syncing` | a `TypeError` (network or timeout) | `offline` |
| `syncing` | any other error | `failed` |
| `syncing` | abort, or the worker stops | the row stays `syncing` |

Invariant: `status()` reports `syncing` only while this instance runs that sync. For a leftover row it reports `failed` with "The last Folder sync did not finish." (F5).

Outbox row states: `pending`, `accepted`, `conflict`.

| From | Event | To |
| --- | --- | --- |
| none | the entity fingerprint differs from the last synced state | `pending` |
| `pending` | the remote accepts | `accepted` |
| `pending` | the remote reports a conflict | `conflict` |
| `accepted` | the pull delivers the same operation | row deleted |
| `conflict` | the user changes the entity again | `pending`, new operation |

Invariants: a `conflict` row is not sent again. A reorder group is sent whole or not at all. A remote change never replaces an entity that changed locally since the last sync. The pull cursor only moves forward.

### W7. Tab badge writer (implicit)

Source: `src/background/tab-badge-writer.ts`.

One promise tail per tab orders badge writes. A publish carries the document id of its sender.

Invariants: a publish from a document that is no longer the top document writes nothing. A committed navigation clears the badge. A queued publish either precedes that clear or fails its document check.

### W8. Storage change fan-out (implicit)

Source: `src/background/storage-change-fanout.ts`.

One promise tail per area and key. Invariant: events for one key arrive in storage order. Delivery is best effort, so a consumer must not depend on an event for correctness. C10 depends on this rule.

### W9. Coach (explicit, persisted)

Source: `src/core/coach-domain.ts`.

State: `{ onboarded, installedAt?, assignCount 0..5, tips: 0..3 for each tip }`.

| Command | Effect |
| --- | --- |
| `mark-onboarded` | `onboarded = true` |
| `record-assign` | `assignCount + 1`, capped at 5 |
| `hints-active` | Stamps `installedAt` if absent or in the future. |
| `try-show-tip` | If hints are active and the tip is under its limit, count + 1 and show. A refused tip does not stamp. |
| `replay-intro` | Reset to a fresh install. |

Invariants: hints are active only for 7 days and fewer than 5 assigns. Each command sees the result of the one before it, because the worker queue orders them.

## Content script

### C1. Activation (explicit)

Source: `src/content/content-activation.ts`.

| State | Meaning |
| --- | --- |
| `idle` | Dormant. Only the select-mode key listens. |
| `booting` | One install is running. |
| `awake` | The controller is installed. |

| From | Event | To |
| --- | --- | --- |
| `idle` | `activate(intent)` | `booting` |
| `booting` | `activate(intent)` | `booting`. The intent is stored. The same promise returns. |
| `booting` | install resolves | `awake`. Stored intents run once. |
| `booting` | install rejects | `idle`. Stored intents drop. The install rolls back. |
| `awake` | `activate` | `awake` |

Invariants: one install runs at a time. `awake` never returns to `idle`. A startup read that finishes after a user wake does not start a second install. BFCache and prerender restores publish the badge again.

### C2. Modal surfaces (implicit)

Source: `src/content/app-state.ts`, `command()` in `src/content/controller.ts`.

Five booleans: `welcomeOpen`, `shortcutsOpen`, `pickerOpen`, `folderPickerOpen`, `reviewOpen`. The first four are modals.

Invariants:

- At most one modal is open.
- While a modal is open, every Lasso key except Escape and Help is consumed and does nothing.
- Escape closes one surface in this order: welcome, shortcuts, List Picker, Folder Picker, review, select mode, selection.
- A pointer cannot open a second modal. Each Picker draws a full-viewport backdrop.

The code does not enforce "at most one" in the type. Each opener must check `modalOpen()`. F3 and F7 were openers that skipped the check after an await.

### C3. List-mutation slot (implicit)

Source: `runAssign`, `undoAdds` in `src/content/controller.ts`.

Variables: `activeAssignment`, `activeUndo`, `stopRequested`, `slotReleased`.

| State | Variables |
| --- | --- |
| idle | both flags false |
| assigning | `activeAssignment` |
| undoing | `activeUndo` |

| From | Event | To |
| --- | --- | --- |
| idle | Picker choice, default-list key, Retry | assigning |
| idle | Undo for an assignment | undoing |
| assigning | Picker choice, Retry | refused. The Picker still closes. |
| assigning | Undo | waits, then undoing |
| undoing | Picker choice | waits, then assigning |
| undoing | Undo | waits, then undoing |
| assigning | Stop, Owner change, rate limit, or end of list | idle |
| undoing | Owner change, rate limit, or end of list | idle |

Invariants:

- The two flags are never true together.
- One X List mutation is in flight at a time.
- While assigning, selection toggles and all keys except Escape and Help do nothing.
- A run uses one backend adapter from start to end.
- A spent Undo or a spent Picker choice either runs or is refused with the Picker closed. It is never dropped with the Picker open (F2).
- A waiter checks the Owner again after the wait.

A Retry pressed during another run is still refused without a message. That is the existing contract.

### C4. Undo registry (implicit)

Source: `src/core/undo.ts`.

Each `arm()` creates one entry with its own timer and returns a handle.

| Entry state | Meaning |
| --- | --- |
| armed, latest | `Z` and the handle both reach it. |
| armed, superseded | Only its handle reaches it. |
| spent | It ran, or its window ended. |

| From | Event | To |
| --- | --- | --- |
| none | `arm` | armed, latest |
| armed, latest | another `arm` | armed, superseded |
| armed (either) | its handle runs | spent |
| armed, latest | `trigger()` or `disarm()` | spent |
| armed (either) | its window ends | spent |

Invariants: an entry runs at most once. `Z` reaches only the latest entry and never falls back to an older one. A toast button runs the entry for its own action (F1). A callback that throws is logged and does not reach the keyboard layer.

### C5. Toasts (explicit)

Source: `src/core/toast-store.ts`.

A list of active toasts, each with an optional timer. Success and info toasts end after 4 s, or after the Undo window when they carry Undo. Danger toasts stay until dismissed. An action dismisses its toast, then runs. Several toasts can be visible together, which is why C4 binds each Undo to its action.

### C6. List Picker (explicit status, implicit generation)

Source: `src/core/picker-controller.ts`.

Status: `loading`, `ready`, `empty`, `error`. `empty` is `ready` with no rows and no query.

| From | Event | To |
| --- | --- | --- |
| any | `open(authors)` | `loading`, generation + 1, choice not consumed |
| `loading` | the cached catalog arrives | `ready` (cached) |
| `loading`, `ready` (cached) | the live catalog arrives | `ready` (live) |
| `loading` | the live fetch fails and no cache exists | `error` |
| `error` | Retry | a new `open` |
| any | the Owner differs at any check | a new `open` with the same authors |
| any | `close` | generation + 1, choice consumed, Mirror observer stopped |
| `ready` | `choose` on a writable row, same Owner | choice consumed. One `chosen` effect. |

Invariants: a result from an older generation never publishes. A cached catalog never replaces a live one. One `open` yields at most one `chosen` effect. A read-only row never yields an effect. After `chosen`, the caller must close the Picker (C3).

### C7. Folder Picker (explicit status, implicit generation)

Source: `src/core/folder-picker-controller.ts`.

Status: `loading`, `ready`, `empty`, `error`. It follows C6 without Owners, scopes, or a Mirror. The capture is taken before `open` and is the one that `chosen` returns.

Escape closes the surface through `handleEscape()` and does not send `close` to this controller. The next `open` resets it, so no stale row is reachable.

### C8. Default-list command (implicit)

Source: `addToDefaultList`, `resolveDefaultList` in `src/content/controller.ts`.

| State | Meaning |
| --- | --- |
| idle | `resolvingDefaultList` false |
| resolving | settings and List cache lookups are in flight |

| From | Event | To |
| --- | --- | --- |
| idle | key with a target author | resolving |
| resolving | the same key | ignored |
| resolving | a default List is found, gate still open | assigning (C3) |
| resolving | no default, Owner changed, or lookup failed, gate still open | List Picker opens |
| resolving | a modal opened or a run started during the lookup | idle. Nothing opens. |

Invariant: the command acts only if the gate that `command()` checked is still open after each await (F3).

### C9. Keyboard layer (implicit)

Source: `src/content/keyboard.ts`.

Two timers: `chordArmedUntil` (1000 ms after a bare `g`) and `selectTapUntil` (400 ms after `s`).

Invariants: the key after `g` belongs to X. A second `s` inside the window keeps the author selected and opens the List Picker. Any other bound key ends the double-tap window. A typing target receives its keys, except a modified key while a Lasso modal is open. A handler that returns false leaves the event for X.

### C10. Filter store (implicit)

Source: `src/core/filter-store.ts`.

Variables: `state` (visible), `confirmed` (last authority), `revealed`, `pendingWorkerCommands`, `eventsWhilePending`, `unechoedReply`, `awaitedEcho`, and a promise tail that orders commands and reads.

| State | Variables |
| --- | --- |
| settled | no command pending, no awaited echo |
| pending | one or more commands in flight |
| awaiting echo | no command pending, `awaitedEcho` holds the last reply |

| From | Event | To |
| --- | --- | --- |
| any | local command | pending. `state` becomes the optimistic result. |
| pending | storage event | pending. The event joins `eventsWhilePending` and becomes `confirmed`. |
| pending | reply, its echo was seen | Events up to the echo drop. `confirmed` becomes the newest later event, or the reply. |
| pending | reply, its echo was not seen | All seen events drop as older. `confirmed` becomes the reply. |
| pending | last reply, echo owed | awaiting echo. `state` follows if this command's result is still visible. |
| pending | last reply, no echo owed | settled. `state` follows if this command's result is still visible. |
| pending | reply, failure | `state` returns to `confirmed` only if this command's result is still visible. |
| awaiting echo | event that equals `awaitedEcho` | settled. The event is adopted. |
| awaiting echo | any other event | awaiting echo. The event is ignored as older. |
| awaiting echo | 1 s passes | settled. If an event was ignored, the store reads authority. |
| settled | storage event | settled. `state` and `confirmed` become the event value. |
| any | a selection change from any source | `revealed` becomes false. |

A reply owes an echo only when it differs from the last known authority. Chrome writes nothing for an unchanged value, so it sends no event.

Invariants: the visible state never moves back to an older local command or an older echo. An external change that landed after a command survives that command's reply. A failed command restores authority, never an older optimistic value. `revealed` is true only while the filter is enabled.

Limit: equality decides which event is a reply's echo. If an older state equals a newer one, an event can be placed one step early. Both values are the same, so the visible state stays correct.

### C11. Filter cell (implicit)

Source: `src/content/filter-applier.ts`. State lives on the cell element and in a `WeakMap` keyed by the cell. The map holds `stubbedFor` and `shownFor`, each a post identity.

| State | Variables |
| --- | --- |
| visible | no `data-lasso-filtered`, no `shownFor` |
| stubbed | `data-lasso-filtered`, one stub, `stubbedFor` is the current post |
| shown by user | `data-lasso-show`, `shownFor` is the current post |

| From | Event | To |
| --- | --- | --- |
| visible, stubbed | `classify`, verdict hide | stubbed. A stub for the same post is kept. A stub for another post is replaced. |
| stubbed | `classify`, verdict show | visible |
| stubbed | stub click or Enter or Space, same post | shown by user |
| stubbed | stub click, the cell now holds another post | stubbed. The click does nothing. |
| shown by user | `classify`, same post | shown by user |
| shown by user | `classify`, another post | `shownFor` drops, then the verdict decides |
| any | filter off, out of scope, or reveal | visible. `shownFor` stays. |
| any | `restoreAll` | visible. `shownFor` drops. |
| any | `classify` throws | visible (fail open) |

Triggers: the scanner calls `classify` for each new post. A store effect calls `reapplyAll`. A hydration observer re-classifies a post when its video player or its like button appears. The scanner and the observer can report a quoted article, which nests inside its host article. `classify` climbs to the outermost tweet first, so "post" in this table is always the host post (F10).

Invariants: the host post decides its cell, and a quoted post never does. A cell has at most one stub. A stub acts only for the post that it hides. An override never moves to another post. An error never hides a post. `reapplyAll` visits only cells that hold a post (see the C11 row in Unconfirmed candidates).

### C12. Live Mirror store (implicit)

Source: `src/packages/membership-store/live.ts`.

| State | Variables |
| --- | --- |
| unconfigured | no URL or no device key |
| loading | `loading` holds the build promise |
| active | `active` holds the adapter |
| unavailable | the build failed |
| disposed | terminal |

Every settings change with a different configuration adds 1 to `revision`, disconnects each observer, and publishes an empty snapshot. Invariants: a build from an older revision never becomes active. A write that waited across a revision change fails. An observer callback from an older revision publishes nothing. The Mirror never blocks or changes an X action.

### C13. Selection and scanner health (explicit, small)

`src/core/selection-store.ts` holds a map keyed by lower-case screen name, plus `selectMode`. Leaving select mode keeps the selection. Every change replaces the map in one synchronous step, so no await can split a transition. `add` keeps the first screen-name casing and fills unknown fields. `toggle` does not merge.

`src/content/scanner-health.ts` counts mutations and reports breakage once, after more than 200 mutations with no post match. One match ever disarms it for the life of the page.

## Options and shared stores

### O1. Settings draft (implicit)

Source: `src/options/use-settings-draft.ts`.

Variables: `current` (shown), `latest` and `authority` (confirmed), `pendingWrites`, `writeSequence`, `acceptedWrite`, `externalEpoch`, `pendingClear`, `lostWrite`, `generation`, and `revision`.

| State | Variables |
| --- | --- |
| loading | `current` is null |
| settled | no pending write, no pending clear |
| writing | one or more pending writes |
| clearing | `pendingClear` is set |

| From | Event | To |
| --- | --- | --- |
| loading | initial read, no event since it started | settled |
| loading | storage event | settled. The read result drops. |
| any | `patch` | writing. `current` becomes the merge of the newest pending write in this epoch. |
| writing | event equal to a pending write | that write and older ones are acknowledged |
| writing | `local` event equal to no pending write | the oldest write in this epoch is acknowledged. `latest` resyncs. |
| writing | other event | external epoch + 1. Older writes cannot acknowledge. |
| writing | the newest write fails | `current` returns to authority. Alert shown. |
| writing | a superseded write fails | `lostWrite`. The next acknowledgement shows the alert (F8). |
| any | `beginClear` | clearing, external epoch + 1 |
| clearing | an event equal to the defaults | settled on defaults |
| clearing | any other external event | the clear is superseded. `finish()` returns false. |
| any | `retry` or a new store | generation + 1. Everything resets. |

Invariants: a result from an older generation or epoch never changes the form. Only the newest write calls `onSaved`. A failed write always ends in the alert, unless a later external change replaced it. An acknowledgement never overwrites a newer optimistic value.

### O2. Folder sync panel (implicit)

Source: `FoldersOptions` in `src/options/FoldersOptions.tsx`. `syncInFlight` allows one `sync-now` at a time. A press during a sync does nothing. The panel reads the status once on open and then starts a sync. That start is why F5 was rarely visible. Every result checks `replicaMounted` before it touches state.

### O3. Popup (implicit)

Source: `src/popup/PopupApp.tsx`, `src/popup/main.tsx`.

Tab state: `loading`, `active`, `asleep`, `off-x`.

| From | Event | To |
| --- | --- | --- |
| `loading` | `lasso:status` says awake | `active` |
| `loading` | it says asleep | `asleep` |
| `loading` | no tab, no content script, or an error | `off-x` |
| `asleep` | Wake succeeds | `active` |
| `asleep` | Wake fails | `asleep` |

Invariants: two Wake presses send two `lasso-activate` messages, and C1 joins them into one install. A settings or Mirror event that arrives before the first read wins over that read. The popup changes the filter only through the worker filter store (C10).

### S1. Synced store (implicit, non-worker hosts)

Source: `src/core/synced-store.ts`. Production contexts use worker commands. Tests and non-extension hosts use this store.

It tracks `confirmed`, a list of pending writes, an external epoch, and a confirmed revision. Invariants: a storage echo of a superseded value is ignored. A different external value supersedes every queued local write. A failed write restores confirmed authority. A read that began before a confirmed write cannot replace it.

## X client

### X1. DOM page driver (implicit)

Source: `src/packages/x-client/dom-page-driver.ts`, called by `DomXListApi` in `dom-api.ts`.

Variables: `activeMenu`, `activeDialog`.

| From | Event | To |
| --- | --- | --- |
| idle | `openListsDialog` | menu open. Open menus are dismissed first. The caret is clicked. |
| menu open | X shows a new or changed menu with a Lists item | dialog open |
| menu open | no Lists item, the menu changes, or 4 s pass | error. `activeMenu` stays for `close`. |
| dialog open | `toggleList`, then `isChecked` matches | toggled |
| toggled | `commit`, no explicit control | done (`immediate`) |
| toggled | `commit`, explicit control, the dialog closes | done (`explicit`) |
| toggled | an unowned confirmation appears, or 4 s pass | error |
| any | `close` | idle. Escape goes only to the surface this run owns. |

Invariants: `DomXListApi` calls `close` in a `finally`, so every run ends idle. C3 allows one run at a time, so the two variables have one owner. A row is chosen by List id first, and by name only when no row carries an id. An ambiguous row is an error, never a guess.

### X2. GraphQL catalog resolver (implicit)

Source: `createGraphqlCatalogResolver` in `src/packages/x-client/graphql-ops.ts`. Persistence goes through the worker cache with the W3 fence.

Variables: `memo` (null, a scraped or cached catalog, or the fallback) and `activeScrapes`.

| From | Event | To |
| --- | --- | --- |
| empty | `resolve`, a fresh compatible cache row | cached |
| empty | `resolve`, no usable row | a scrape |
| any | `refresh` | a scrape |
| a scrape | success | `memo` is the fenced cache winner, or this scrape |
| a scrape | failure, the only scrape | `memo` is the old memo, or the fallback |
| a scrape | failure, another scrape runs | `memo` unchanged |
| any | a `resolve` read ends after a refresh set `memo` | `memo` unchanged (F9) |

Invariants: while the worker cache answers `begin`, `memo` never moves back to older query IDs. Without a token, an older scrape that ends last still wins. A failed scrape never replaces a successful one. The resolver pairs cached IDs only with this build's feature flags. `GraphqlXListApi.withCatalogRetry` refreshes at most once for each call.
