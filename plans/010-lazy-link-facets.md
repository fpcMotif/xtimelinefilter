# Plan 010: A tweet's link hosts are read only when a filter criterion asks for them

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before the next step.
> If anything in "STOP conditions" occurs, stop and report. Do not improvise.
> When done, update the status row for this plan in `plans/README.md`, unless
> a reviewer dispatched you and said they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat eb38582..HEAD -- src/packages/tweet-read/lib/facets.ts src/packages/tweet-read/tests/facets.test.ts`
> and `git status --short` for the same paths. If either shows a change,
> compare the "Current state" excerpts with the live code. A mismatch is a
> STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: plans/003-filter-reapply-dedupe.md and plans/004-gate-filter-observer.md should land first (they touch the same classify path and remove most calls)
- **Category**: perf
- **Planned at**: commit `eb38582`, 2026-11-16

## Why this matters

When the Filter has a criterion set, Lasso reads a tweet's "Facets" (has
photo, has video, language, link hosts, and so on) for every tweet cell it
classifies. The link-host read is the most expensive part. It parses a URL
for every outbound anchor, and for a link card it reads `textContent` of every
nested `span` and `div`, so the cost grows with the square of the card's
depth. Most criteria (photo, video, repost, language) never look at link
hosts. After this plan, the link-host read runs on first access and at most
once per Facets object. A criterion that does not read it does not pay for it.

## Current state

`src/packages/tweet-read/lib/facets.ts` — builds the Facets for one article.

```ts
// src/packages/tweet-read/lib/facets.ts:51-69
function collectLinkHosts(article: Element): string[] {
  const hosts = new Set<string>();
  for (const a of article.querySelectorAll(FacetSelectors.OUTBOUND_LINK)) {
    const fromHref = hostFromHref(a.getAttribute("href"));
    if (fromHref) hosts.add(fromHref);
    else {
      const fromText = hostFromText(a.textContent);
      if (fromText) hosts.add(fromText);
    }
  }
  const card = article.querySelector(FacetSelectors.CARD);
  if (card) {
    for (const el of card.querySelectorAll("span, div")) {
      const h = hostFromText(el.textContent);
      if (h) hosts.add(h);
    }
  }
  return [...hosts];
}
```

```ts
// src/packages/tweet-read/lib/facets.ts:86-102
  const hasPhoto = has(FacetSelectors.PHOTO);
  const hasVideo = has(FacetSelectors.VIDEO);
  const hasQuote = has(FacetSelectors.QUOTE);
  const linkHosts = safe(() => collectLinkHosts(article), []);
  const hasCard = has(FacetSelectors.CARD);

  return {
    hasText: !!(tweetText && textOf(tweetText).trim()),
    hasPhoto,
    hasVideo,
    hasQuote,
    hasLink: hasCard || linkHosts.length > 0,
    linkHosts,
    role: has(Selectors.SOCIAL_CONTEXT) ? "repost" : null,
    lang: safe(() => tweetText?.getAttribute("lang") || null, null),
    liked: scopedHas(FacetSelectors.LIKED),
  };
```

- `safe(fn, fallback)` from `./guard` runs `fn` and returns `fallback` on a
  throw. Every read in this file goes through it. The file header says the
  function "NEVER throws (fail-open)".
- The consumer is `decide(facets, state)` in `src/core/timeline-filter.ts`. It
  calls each armed criterion's `matches(facets, state)`. A criterion reads
  only the Facets fields it needs.
- The `Facets` type is in `src/core/filter-types.ts`. `linkHosts` is
  `string[]` and `hasLink` is `boolean`. The type does not change.

Conventions that apply:

- Use `bun` and `bunx`. `npm` and `npx` are prohibited in this repo.
- Do not add code comments. Do not edit or delete an existing comment unless
  you delete the code it describes. A hook named `doc-lock` blocks comment and
  Markdown edits. If it blocks your `plans/README.md` edit, report the status
  in your final message instead.
- Package rule (`src/packages/README.md`): tests import the package entry
  point `@/packages/tweet-read`, never `lib/`.

## Commands you will need

From `package.json` and CI. The advisor did not run them at the planned commit.

| Purpose | Command | Expected on success |
|---|---|---|
| Install | `bun install --frozen-lockfile` | exit 0 |
| Target tests | `bunx vitest run src/packages/tweet-read/tests tests/content/filter-applier.test.ts tests/core/timeline-filter.test.ts` | all pass |
| All tests | `bun run test` | all pass |
| Typecheck | `bun run typecheck` | exit 0 |
| Lint | `bun run lint` | exit 0 |
| Boundaries | `bun run lint:boundaries` | exit 0 |
| Format check | `bun run format:check` | exit 0 (run `bun run format` to fix) |

## Scope

**In scope**:

- `src/packages/tweet-read/lib/facets.ts` (the `facets` function only)
- `src/packages/tweet-read/tests/facets.test.ts`
- `plans/README.md` (status row only)

**Out of scope** (do NOT touch):

- `collectLinkHosts`, `hostFromText`, and `hostFromHref`. What counts as a
  link host does not change.
- `src/core/filter-types.ts`, `src/core/timeline-filter.ts`, and the criteria.
- `src/packages/tweet-read/lib/capture.ts`.

## Git workflow

This checkout is a Jujutsu workspace (`.jj` exists). Do not commit, push, or
create a branch or bookmark unless the operator tells you to. If asked to
commit, use the repo style, for example
`perf(tweet-read): read link hosts on first access`.

## Steps

### Step 1: Write the failing tests

In `src/packages/tweet-read/tests/facets.test.ts`, reuse an existing fixture
article that has an outbound link. Import `FacetSelectors` from
`@/content/selectors`.

1. **No link read without access.** Create
   `const spy = vi.spyOn(article, "querySelectorAll")`. Call
   `const f = facets(article)` and read only `f.hasPhoto`. Expect `spy` not to
   have been called with `FacetSelectors.OUTBOUND_LINK`.
2. **One link read for many accesses.** With the same spy, read `f.linkHosts`
   twice and `f.hasLink` once. Expect `spy` to have been called with
   `FacetSelectors.OUTBOUND_LINK` exactly 1 time. Expect both `linkHosts`
   reads to return the same array object (`toBe`).
3. **Same values as before.** Expect `{ ...f }` to equal the plain object that
   an existing test in this file already expects for that fixture.

**Verify**: `bunx vitest run src/packages/tweet-read/tests/facets.test.ts`
→ test 1 fails. Tests 2 and 3 pass or fail; test 1 MUST fail.

### Step 2: Make the two link fields lazy

In `src/packages/tweet-read/lib/facets.ts`, in `facets`:

1. Replace `const linkHosts = safe(() => collectLinkHosts(article), []);` with
   a memoised reader:

```ts
  let linkHostsMemo: string[] | undefined;
  const readLinkHosts = (): string[] =>
    (linkHostsMemo ??= safe(() => collectLinkHosts(article), []));
```

2. In the returned object, replace the two fields with accessors:

```ts
    get hasLink() {
      return hasCard || readLinkHosts().length > 0;
    },
    get linkHosts() {
      return readLinkHosts();
    },
```

   Keep every other field and the field order. `hasCard` stays eager.

**Verify**: `bunx vitest run src/packages/tweet-read/tests tests/content/filter-applier.test.ts tests/core/timeline-filter.test.ts`
→ all pass.

### Step 3: Run the full gates

**Verify**: `bun run typecheck`, `bun run lint`, `bun run lint:boundaries`,
`bun run format:check`, and `bun run test` → all exit 0.

## Test plan

The three tests from step 1. Every existing test in
`src/packages/tweet-read/tests/facets.test.ts` must stay green without edits.
They prove that the values did not change.

## Done criteria

- [ ] `rg -n "get linkHosts\(\)" src/packages/tweet-read/lib/facets.ts` returns 1 match
- [ ] No existing assertion in `facets.test.ts` was edited (`git diff` shows additions only in that file)
- [ ] `bun run typecheck`, `bun run lint`, `bun run lint:boundaries`, `bun run format:check`, `bun run test` exit 0
- [ ] `git status --short` lists only in-scope files
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report if:

- The excerpts in "Current state" do not match the live code.
- An existing test fails because it compares a Facets object with `toEqual`
  or `toStrictEqual` and the accessors break the comparison. Report the test
  name. Do not rewrite its assertion.
- Any code sends a Facets object through `structuredClone`, `postMessage`, or
  `chrome.runtime.sendMessage` (`rg -n "facets\(" src` shows the callers).
  Accessors do not survive those paths as accessors.
- A step's verification fails twice.

## Maintenance notes

- The article can change between the `facets()` call and the first read of
  `linkHosts`. Today's only caller, `classify` in
  `src/content/filter-applier.ts`, reads the fields in the same task, so the
  result is the same.
- The other eight reads stay eager. Each is one `querySelector`. If a profile
  shows them, apply the same accessor pattern.
- Deferred: the card scan still reads `textContent` of every nested element.
  Narrowing it to leaf elements changes which cards match, so it needs fixture
  evidence from live x.com.
