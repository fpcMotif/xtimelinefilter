import type { FilterScope } from "@/core/filter-types";

/** A List timeline; the capture is the `listId` a binding is keyed by. */
const LIST_PATH = /^\/i\/lists\/(\d+)(?:\/|$)/;

/**
 * Bookmarks and its folders. A positive match, not a deny-list edit: `i` and
 * `bookmarks` must stay reserved roots so bare `/<handle>` profile detection
 * keeps rejecting them. Unlike {@link LIST_PATH} it end-anchors (bookmark
 * folders have no sub-tabs), so a deeper `/i/bookmarks/<id>/…` path stays out.
 */
const BOOKMARKS_PATH = /^\/i\/bookmarks(?:\/\d+)?\/?$/;

/**
 * X's History hub (rolled out May 2026), which replaced the Bookmarks nav
 * entry: `/i/bookmarks` now client-redirects here (live-verified via CDP
 * 2026-08-23). The bare path is the Bookmarks tab; known sibling tabs are
 * `likes` (live-verified) and `videos`/`articles` (announced but not yet
 * live on web for any account checked so far — matched pre-emptively since
 * an unmatched route is the harmful case, not an over-matched one: see the
 * {@link RESERVED_ROOTS} doc). A trailing numeric segment is matched too on
 * the same speculative-folder theory as {@link BOOKMARKS_PATH}, since no
 * account checked so far has a real folder to confirm its shape under this
 * path.
 */
const HISTORY_PATH = /^\/i\/history(?:\/(?:likes|videos|articles|\d+))?\/?$/;

/**
 * Which timeline this path is, or null when the Filter must not run here — the
 * timelines of spec §3: Home, a List, Bookmarks, History, or a profile. Each
 * uses the same virtualized `cellInnerDiv` / `article[data-testid="tweet"]`
 * structure (research 03 §1), so the applier and facet extraction work
 * unchanged — the route is the only gate.
 *
 * Reading the path is content's job; what a scope *means* is the domain's, so
 * {@link FilterScope} and its binding key live in `core/`.
 * x.com is a SPA, so callers re-evaluate on route change, not just page load.
 */
export function resolveScope(pathname: string): FilterScope | null {
  if (pathname === "/home") return { kind: "home" };
  const listId = LIST_PATH.exec(pathname)?.[1];
  if (listId !== undefined) return { kind: "list", listId };
  if (BOOKMARKS_PATH.test(pathname)) return { kind: "bookmarks" };
  if (HISTORY_PATH.test(pathname)) return { kind: "history" };
  const handle = profileHandle(pathname);
  return handle === null ? null : { kind: "profile", handle };
}

/** Whether the Filter may run here at all — derived from {@link resolveScope}. */
export function isInScope(pathname: string): boolean {
  return resolveScope(pathname) !== null;
}

/**
 * x.com top-level paths that are NOT a profile: a bare `/<seg>` route only means
 * a profile when the first segment isn't one of X's own reserved routes. Kept
 * ahead of an X redesign that adds nav destinations (ADR-0004 spirit) — an
 * unknown route here only mis-mounts the filter UI on a page with no tweet cells
 * (a harmless no-op; the applier finds nothing to hide), never breaks anything.
 */
const RESERVED_ROOTS = new Set([
  "home",
  "explore",
  "notifications",
  "messages",
  "compose",
  "search",
  "settings",
  "i",
  "bookmarks",
  "history",
  "lists",
  "communities",
  "hashtag",
  "jobs",
  "premium",
  "verified_choose",
  "account",
  "personalization",
  "intent",
  "share",
  "login",
  "logout",
  "signup",
  "flow",
  "tos",
  "privacy",
  "rules",
  "about",
  "download",
  "topics",
  "connect_people",
  "follower_requests",
]);

/**
 * Profile sub-tabs that are still post timelines (`with_replies`, `likes`) or
 * harmless grids the applier just no-ops over (`media`, `highlights`, …). Listing
 * them — rather than allowing any 2nd segment — keeps `/<handle>/status/<id>` and
 * the `/photo` lightbox out of scope.
 */
const PROFILE_TABS = new Set([
  "with_replies",
  "media",
  "likes",
  "highlights",
  "articles",
  "affiliates",
  "superfollows",
]);

/**
 * A profile timeline is `/<handle>` or `/<handle>/<tab>`: handle is X's
 * `[A-Za-z0-9_]{1,15}` and not a reserved root; the optional 2nd segment must be
 * a known profile tab. Returns the case-folded handle so `/Jack` and `/jack` are
 * one scope, or null when the path is not a profile timeline.
 */
function profileHandle(pathname: string): string | null {
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length === 0 || segments.length > 2) return null;
  const [handle, tab] = segments;
  if (handle === undefined || !/^[A-Za-z0-9_]{1,15}$/.test(handle)) return null;
  const folded = handle.toLowerCase();
  if (RESERVED_ROOTS.has(folded)) return null;
  if (segments.length === 2 && (tab === undefined || !PROFILE_TABS.has(tab))) return null;
  return folded;
}

/**
 * Fire `cb` on SPA navigations (pushState/replaceState/popstate). Returns an
 * unsubscribe. Patches history once; multiple subscribers share the patch.
 */
let patched = false;
const listeners = new Set<() => void>();

function ensurePatched(): void {
  if (patched) return;
  patched = true;
  const originalPushState = history.pushState;
  const originalReplaceState = history.replaceState;
  history.pushState = function patchedPushState(
    this: History,
    ...args: Parameters<History["pushState"]>
  ) {
    const result = originalPushState.apply(this, args);
    for (const cb of listeners) cb();
    return result;
  };
  history.replaceState = function patchedReplaceState(
    this: History,
    ...args: Parameters<History["replaceState"]>
  ) {
    const result = originalReplaceState.apply(this, args);
    for (const cb of listeners) cb();
    return result;
  };
  window.addEventListener("popstate", () => {
    for (const cb of listeners) cb();
  });
}

export function onRouteChange(cb: () => void): () => void {
  ensurePatched();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function onPathChange(cb: () => void): () => void {
  let lastPath = location.pathname;
  return onRouteChange(() => {
    const path = location.pathname;
    if (path === lastPath) return;
    lastPath = path;
    cb();
  });
}
