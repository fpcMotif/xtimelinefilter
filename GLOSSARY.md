# Lasso glossary

These terms define the product. Architecture lives in
[ARCHITECTURE.md](docs/ARCHITECTURE.md). Decisions live in [adr/](docs/adr/).

## List assignment

- **Tweet** — a post in the X timeline; in the DOM, `article[data-testid="tweet"]`. List assignment uses it only to identify its Author. Filtering treats the Tweet itself as the subject.
- **Author / Account** — the person who posted a Tweet. The List member, never the operator. `screenName` is the handle without `@`; `userId` is X's numeric `rest_id` when resolved.
- **Owner** — one of the user's X accounts. Read from `twid` when an action runs. It owns the target List and is distinct from the Author. Live Owner-switch proof is pending.
- **List** — an X collection of Accounts, owned by one Owner and identified by `listId`.
- **Selection** — Authors currently picked. `SelectionStore` deduplicates case-insensitive handles.
- **Select mode** — the mode that enables bulk selection.
- **Assign** — add selected Authors to a target List.
- **Mutation outcome** — add: `added` or idempotent `already-member`; remove: `removed` or idempotent `already-absent`. Both may also be `protected`, `rate-limited`, or `failed`.
- **Mutation strategy** — one `XListApi` implementation. REST is the default; DOM and GraphQL are alternatives. The shared seam mutates membership only.
- **List discovery** — loading the active Owner's Lists. It is separate from mutation strategy.
- **Page driver** — the DOM adapter's narrow interface to X menus and dialogs. Tests replace it with a fake.
- **Selectors table** — the central X DOM-hook map in `content/selectors.ts`.
- **GraphQL catalog** — one atomic descriptor for each operation: query ID, features, and field toggles. Compatible bundle metadata may replace the static fallback.
- **Credentials** — `{csrf, bearer}`. `csrf` comes from the readable `ct0` cookie; the web bearer is public. Lasso never reads HttpOnly `auth_token`. Chrome documents content requests as made for the page origin; live authenticated mutation proof is still pending.

## Mirror

- **Mirror** — an optional personal Convex record of X answers and Lasso actions. X remains the source of truth.
- **Membership store** — the Mirror seam. Convex and null adapters share it; absent Mirror settings select the null adapter.
- **Membership snapshot** — the Mirror's lazy record of whether an Account belongs to a List. Numeric user ID wins; one Tweet ID is the conservative fallback. Handles are display data, not keys.
- **Audit event** — one append-only add/remove attempt with Owner, List, Account, outcome, evidence, and time.
- **Evidence** — `server-response` lets a direct outcome update Mirror facts. DOM `ui-state` is audit-only: a checked row or closed dialog is not server truth.
- **Reconcile** — refresh the Mirror from X's current answer.
- **Cross-account catalog** — Lists known for several Owners. Only the active Owner's Lists are writable; others show cached membership as of last use.
- **Device key** — the secret authorizing calls to the user's personal Convex deployment. It gates both the Membership Mirror and Folder Replica, but is never a Folder key, replica row, index, or collections response field.

## Filter

- **Filter** — a local, display-only timeline narrowing feature. It never calls or acts on X and never carries List-assignment correctness.
- **Filter scope** — the set of timelines the Filter may run on: Home, List, Bookmarks, History, and profile. `content/route.ts` rechecks scope after SPA navigation.
- **Resolved scope** — which of those timelines the user is on right now, identified: Home, one List, Bookmarks, History, or one profile. `content/route.ts` reads it from the path; what it means is domain, so the type lives in `core/`.
- **Bindable** — a Resolved scope that may carry its own Filter preference. Home, List, and profile are bindable; Bookmarks and History run the Filter but are deliberately not bindable yet. History is X's post-May-2026 hub (`/i/history`) that replaced the Bookmarks nav entry, tabbing Bookmarks/Likes/Videos/Articles under one root — it folds to the same non-bindable scope regardless of tab, same as a Bookmarks folder.
- **Preset** — a named snapshot of the active filter *selection*: tri-state criteria plus the language gate. Never link rules — applying a Preset leaves the user's host→destination mappings alone.
- **Binding** — the link from one bindable scope to one Preset. Arriving at that scope applies the Preset; it is a pointer, never a second copy of the criteria.
- **Binding key** — the stable string a Binding is stored under: `home`, `list:<listId>`, or `profile:<handle>` with the handle case-folded, so `@Jack` and `@jack` are one scope. A non-bindable scope has no key.
- **Facet** — a pure Tweet property: text, photo, video, quote, link destination, role, language, or liked state.
- **Family** — a related group of filter criteria.
- **Criterion** — one selectable Facet rule.
- **Filter mode** — `off`, `only`, or `hide`.
- **Filter projection** — the derived badge count and palette catalog in `core/filter-projection.ts`. Surfaces consume one policy.
- **Filter command** — a temporary, reversible in-page action. The controller conducts it behind a fail-open wall and may arm shared Undo.
- **Filter preference** — durable configuration: criteria, link rules, languages, presets, scope bindings, surfaces, compact mode, and the master toggle.
- **Hidden cell** — a filtered timeline cell collapsed to a reversible stub, never removed. Its overlay and pointer/keyboard targets are inert until shown.
- **Compact mode** — the opt-in mode that also hides the stub. It remains experimental pending live X verification.

## Folders

- **Folder** — a user-named collection of saved posts that Lasso owns. It has no Owner: the same Folders are present whichever X account is signed in, and they are readable and writable with no X session at all. Explicitly *not* an X Premium bookmark folder — Lasso never reads or writes X's own folder structure, and a Folder may hold a post whether or not X bookmarked it. Membership is many-to-many.
- **Saved Post** — one post the user kept, keyed by X status id and by nothing else. Filing it again, filing it into a second Folder, and bookmarking it from a second account all resolve to that one row, so a note written on it stays in one place. Carries the durable capture plus when Lasso first filed it, the user's note and tags, and zero or more bookmark-evidence rows — the one place an X account legitimately appears, as an attribute of an observation rather than part of a key.
- **Destination** — an optional, user-configured place Saved Posts are pushed to. Notion, Airtable, and future third parties are one-way and never load-bearing — a failing Destination never blocks or alters a save. **Convex Folder Replica** is the deliberate exception: it is an optional, device-key-authorized bidirectional replica of the whole account-free Folder collection, not a generic Destination read capability.
- **Collection Store** — the local Folders storage seam: one account-free contract with a durable IndexedDB implementation and a null object. It owns Folders and Saved Posts, not remote scheduling or transport; no operation on it takes an account.
- **Convex Folder Replica** — the optional personal Convex collection shared by Chrome installations configured with the same deployment URL and device key. Local IndexedDB remains the immediate offline replica; Convex orders accepted changes for convergence and never drives X.
- **Replica cursor** — the last Convex revision durably applied to one configuration-scoped local replica. A pull resumes strictly after it, so a worker restart cannot skip or replay a change as new.
- **Replica outbox** — durable, idempotent local entity changes awaiting or awaiting confirmation from Convex. It is private worker metadata and never reaches a surface response.
- **Replica tombstone** — a replicated absent/deleted entity state that prevents a stale outbox from reviving a Folder, Saved Post, membership, or bookmark evidence.
- **Replica sync state** — `local-only`, `syncing`, `current`, `offline`, `failed`, or `conflict`, rendered by the Options Folders workshop without blocking cached data.
- **Save gesture** — files the post under the cursor into a Folder. The post is the hovered one, falling back to the j/k-focused one, and the gesture climbs to the outermost post first, so a cursor inside a quoted post files the host and a repost files the underlying post. **Alt+Shift+B** files into the **Default Folder** in one worker operation, with no picker. **Alt+B** opens the **Folder Picker** so the user chooses a Folder. The per-post **Save** control on the tweet overlay binds the article directly when hover/j/k focus is awkward (e.g. status main tweet). Undo is armed only when the gesture actually wrote: re-filing a post a Folder already holds says so and arms nothing, because evicting a useful Undo to offer one that reverses nothing is worse than offering none. Bare `b` is left unbound and still reaches X's own bookmark. Live proof after rebuild/reload: `docs/research/verify-folder-save-gestures.md`.
- **Default Folder** — the target the no-picker save gesture files into: either a bare Folder id, or the `ALWAYS_ASK` marker recording that the user explicitly asked to be asked. Never never-set and an id at once, and never an Owner-qualified tuple like `defaultList` — a Folder has no Owner, so the setting carries none.
- **Folder Picker** — content-script modal that lists live Folders for one captured post, marks which already hold it, and saves into the chosen Folder. Account-free; same Collections family as the workshop.
- **Saved summary** — The popup's entire collections grant (ADR-0013): a no-argument, account-free read carrying exactly two numbers — the live Folder count and the Saved-Post total, deduped by X status id regardless of how many Folders hold a post or which X accounts bookmarked it. It names no Destination configuration and carries no owner, token, endpoint, post text, permalink, or author; any surface receiving a superset of those two keys rejects the response whole rather than rendering the valid part.

## Post capture

- **Durable capture** — what a Tweet *is* and what it *said*, read from its article in a form safe to write down and return to weeks later: status id, canonical permalink, author, text, media references, and posted-at. Keyed by the status id alone — it carries no X account, Owner or session, so the same post captures identically whichever account is signed in. Its author data is denormalized display data, never identity. A null status id means the post cannot be saved; the capture says so rather than inventing an id. Distinct from the per-cell recycle key the scanner uses.

## Browser data

- **Worker authority** — the service worker serializes durable semantic commands. Settings are local; Filter preferences are sync.
- **Sender capability** — the extension surface allowed to submit a command. Unknown senders are rejected.
- **Storage fanout** — ordered change delivery per storage area/key to extension pages and top-level content.
- **Observation token** — an epoch and sequence attached to an async cache read. A newer token wins.
- **Clear epoch** — Privacy clear rotates the observation epoch. Work started before clear cannot restore old cache data.
- **Collections family** — the worker request family every surface reaches Folders through. Its operations mirror the Collection Store contract one-for-one plus index-backed count reads: a Folder's own membership count (every row pays this), how many of those posts another live Folder also holds (only a delete confirmation pays this, since it is O(posts-in-folder) rather than O(1)), and the global summary. Options alone may also read Folder-replica status and request Sync now; popup and content cannot. No request or response carries an Owner, an `ownerUserId` or a screen name; the one field in the family that may hold an X account id is the account on a bookmark-evidence write, where it is an attribute of an observation. Messages validate by exact key set, so an account field added under any name is rejected.
- **Direct adapter** — an injected or non-extension storage path. Production Settings and Filter use worker commands; direct adapters preserve testability without becoming browser authority.

## Interaction

- **Focused Tweet** — the Tweet selected by X's native `j`/`k` cursor. Lasso reads it but never moves it.
- **Combo** — a normalized keyboard binding.
- **Command** — an action invoked by a Combo or UI gesture.
- **Caret action** — a quick action driven through X's `...` menu, with bounded retry and cleanup.
- **Acceptance signal** — an observable X response proving X accepted an action. Dispatching an event is not proof.
- **Verified action** — act, wait for its acceptance signal, then fail honestly if it never arrives.
- **Feedback panel** — the replacement X renders after Not interested. Caret ownership, not `data-testid`, distinguishes it from a Tweet.
- **Main-world bridge** — the page-context click executor reached through a constrained `postMessage` handshake.
- **Action snapshot** — the backend captured at action start. Undo uses it and only reverses newly added Authors.

## Product surfaces

- **Controller** — the headless conductor for assignment, quick actions, Folder save gestures (default Folder and Folder Picker), per-post article-bound save, Undo, and fail-open Filter commands. `main.tsx` only composes dependencies.
- **Coach** — worker-persisted onboarding and hints. Hints decay after seven days or five assigns; Replay intro resets them.
- **Toast store / Undo registry** — visible outcomes plus one last-wins, ten-second Undo.
- **Picker controller** — cache-first List loading with loading, error, empty, no-match, and ready states.
- **Folder Picker controller** — cache-first Folder list for one pending capture, with holding marks and choose/close effects the Controller executes.
- **Folders workshop** — the Options section for full Folder management, replica status, and Sync now: create, rename, reorder, delete (with a disposition confirmation) and default-Folder nomination. It renders its local cache first, then refreshes a configured Convex Folder Replica and repeats its normal Folder/page reads. It remains usable with no x.com tab, no X session, no List catalog read, or no Convex connection — Folders belong to the installation's local replica, never an X account. A failed Folder or replica read leaves cached data visible with an honest error and Retry rather than an empty list.
- **Canonical strings** — shared user-facing copy in `core/strings.ts`, pinned by tests.

## Presentation & Styling

- **StyleX** — the primary styling engine (`@stylexjs/stylex`). Compiles atomic CSS rules at build time, eliminating runtime class resolution, specificity races, and class-clobbering bugs inside open Shadow DOM overlays. See ADR-0014.
- **Design tokens** — typed token definitions in `src/ui/tokens.stylex.ts` (`tokens.*`) referencing semantic CSS variables declared on `:root` and mirrored to `:host` in `src/ui/mount.tsx`.
- **Styling rollback contract** — the standing rollback design described in ADR-0014. Should future product requirements demand returning to Tailwind CSS v4, the architecture preserves backwards compatibility across component APIs (`class`/`className` via zero-dependency `cn`), shared CSS variables in `src/ui/styles.css`, and an isolated commit history tracked by bookmark `baseline/tailwindcss`.

## Extension runtime

- **Accepted Click** — A click whose target site processes the action and changes state. For the X caret menu, the menu closing or the tweet changing is stronger evidence than a JavaScript event firing.
- **Isolated World** — The Chrome extension content-script JavaScript environment. It can read and edit the DOM, but its synthetic events may not behave exactly like page-owned user events.
- **Main World** — The web page's own JavaScript environment. Code running here is closer to a userscript and can trigger page event handlers that may ignore isolated-world synthetic events.
- **Side Effect** — The observable result produced by the target site after an action, such as X replacing a tweet with a feedback panel after "Not interested".
