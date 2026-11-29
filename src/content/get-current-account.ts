import { Selectors } from "@/content/selectors";
import type { Owner } from "@/packages/membership-store/types";

export interface CurrentAccountDeps {
  /** Defaults to document.cookie. */
  cookie?: string;
  /** Best-effort current handle href ("/jane"); defaults to reading the profile link. */
  profileHref?: () => string | null;
}

/**
 * The logged-in Owner, read at action time (ADR-0009). `userId` comes from the
 * `twid` cookie — verified readable from `document.cookie` on x.com 2026-06-13
 * (NOT HttpOnly), raw `twid=u%3D<id>`. `screenName` is best-effort from the
 * profile-link href and may be "" before hydration. Returns null when not logged
 * in (no twid), so callers skip the Mirror rather than mis-attributing a record.
 */
export function getCurrentAccount(deps: CurrentAccountDeps = {}): Owner | null {
  const cookie = deps.cookie ?? (typeof document !== "undefined" ? document.cookie : "");
  const userId = parseTwid(cookie);
  if (userId === null) return null;
  const href = deps.profileHref ? deps.profileHref() : readProfileHref();
  return { userId, screenName: handleFromHref(href) };
}

/** Extract the numeric userId from the `twid` cookie (`u=<id>`, URL-encoded). */
function parseTwid(cookie: string): string | null {
  const m = cookie.match(/(?:^|;\s*)twid=([^;]+)/);
  const encoded = m?.[1];
  if (encoded === undefined) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    return null;
  }
  return decoded.match(/u=(\d+)/)?.[1] ?? null;
}

function readProfileHref(): string | null {
  if (typeof document === "undefined") return null;
  return document.querySelector(Selectors.CURRENT_USER_PROFILE_LINK)?.getAttribute("href") ?? null;
}

/** "/jane_doe" -> "jane_doe"; null/empty -> "". */
function handleFromHref(href: string | null): string {
  if (!href) return "";
  const rest = href.replace(/^\//, "");
  const sep = rest.search(/[/?#]/);
  return sep === -1 ? rest : rest.slice(0, sep);
}
