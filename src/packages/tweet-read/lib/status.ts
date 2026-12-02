import { PERMALINK_RE, REBUILT_APP, Selectors, X_PERMALINK_HOST_RE } from "@/content/selectors";

/**
 * The shared status-anchor / permalink parsing core for the tweet-read module —
 * the one place author() (it needs {screenName, tweetId}), identity() (it needs a
 * recycle-safe per-cell key) and capture() (it needs a permalink it can write
 * down) all reach the /status/ permalink. Private to tweet-read; never
 * re-exported from index.ts.
 *
 * The three reads want different strictness, which is the point of keeping them
 * side by side: statusId() is deliberately loose, parsePermalink() is anchored,
 * and parseHostedPermalink() also checks the origin.
 */

/** URL-safe pathname of an anchor's href (robust against happy-dom base-URL quirks). */
export function pathnameOf(a: Element): string {
  try {
    return new URL(a.getAttribute("href") ?? "", "https://x.com").pathname;
  } catch {
    return "";
  }
}

/** Strict permalink parse — /<screenName>/status/<id>. Used by author(). */
export function parsePermalink(a: Element): { screenName: string; tweetId: string } | null {
  return permalinkParts(pathnameOf(a).match(PERMALINK_RE));
}

function permalinkParts(
  match: RegExpMatchArray | null,
): { screenName: string; tweetId: string } | null {
  const screenName = match?.[1];
  const tweetId = match?.[2];
  return screenName === undefined || tweetId === undefined ? null : { screenName, tweetId };
}

/**
 * Anchored permalink parse that also checks the ORIGIN. Used by capture(), which
 * must not accept somebody else's link: normalizing an href to a pathname throws
 * the host away, so `/handle/status/123` on a foreign host would otherwise read
 * as one of X's own.
 */
export function parseHostedPermalink(a: Element): { screenName: string; tweetId: string } | null {
  try {
    const url = new URL(a.getAttribute("href") ?? "", "https://x.com");
    if (!X_PERMALINK_HOST_RE.test(url.hostname)) return null;
    return permalinkParts(url.pathname.match(PERMALINK_RE));
  } catch {
    return null;
  }
}

/**
 * The rebuilt X app has no <time> or User-Name block. A timeline post sits in
 * a `div[role="link"][data-href="/<handle>/status/<id>"]` wrapper (a quote has
 * its own); the focal post of a status page has none, so fall back to the first
 * status link whose nearest post is this one.
 */
export function rebuiltPermalink(article: Element): { screenName: string; tweetId: string } | null {
  if (!article.matches(`${REBUILT_APP} article`)) return null;
  const wrapper = article.parentElement;
  const href = wrapper?.matches('[role="link"][data-href]')
    ? wrapper.getAttribute("data-href")
    : null;
  if (href) {
    const fromWrapper = permalinkParts(href.match(PERMALINK_RE));
    if (fromWrapper) return fromWrapper;
  }
  for (const a of article.querySelectorAll('a[href*="/status/"]')) {
    if (a.closest(Selectors.TWEET) !== article) continue;
    const pl = parseHostedPermalink(a);
    if (pl) return pl;
  }
  return null;
}

/** Loose status id from the first /status/ anchor (digits only). Used by identity(). */
export function statusId(article: Element): string | null {
  const href = article.querySelector('a[href*="/status/"]')?.getAttribute("href") ?? "";
  const m = /\/status\/(\d+)/.exec(href);
  return m?.[1] ?? null;
}
