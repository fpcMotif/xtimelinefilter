/**
 * X runs two web apps side by side while it moves signed-in users over one
 * country at a time (and can move them back): legacy rweb, with `data-testid`
 * hooks, and the rebuilt app (React + XDS, Nov 2026), which has none. The
 * rebuilt app stamps `data-app-version` on <html>. Every rebuilt-app hook below
 * is prefixed with this ancestor, so each selector is a union that matches only
 * the app the current page is actually running — no runtime branching, and a
 * reload that lands on the other app just works.
 * Rebuilt-app hooks were read from logged-out SSR (tests/fixtures/x-web-rebuild).
 */
export const REBUILT_APP = "html[data-app-version]";
const rebuilt = (selector: string): string => `${REBUILT_APP} ${selector}`;

/** True when this document is X's rebuilt web app rather than legacy rweb. */
export const isRebuiltApp = (doc: Document = document): boolean =>
  doc.documentElement.hasAttribute("data-app-version");

/**
 * The single centralized table of x.com DOM hooks (ADR-0004). When X redesigns,
 * this is the one file to fix. Ratings in docs/research/03-tweet-extraction.md.
 * Entries are comma unions: wrap them in `:is(...)` before compounding.
 */
export const Selectors = {
  // Rebuilt app: every <article> is a post; a quote is an <article> nested in its host.
  TWEET: `article[data-testid="tweet"], ${rebuilt("article")}`,
  // Rebuilt app: the header "More" menu trigger. Repost carries aria-pressed and
  // Share carries data-engagement-action, so both are excluded.
  TWEET_CARET: `[data-testid="caret"], ${rebuilt('button[data-slot="xds-menu-trigger"][aria-haspopup="menu"]:not([aria-pressed]):not([data-engagement-action])')}`,
  CELL: `div[data-testid="cellInnerDiv"], ${rebuilt("ul > li")}`,
  PRIMARY_COLUMN: 'div[data-testid="primaryColumn"]',
  USER_NAME: `[data-testid="User-Name"], ${rebuilt(".x-middot-group")}`,
  STATUS_LINK_IN_NAME: `[data-testid="User-Name"] a[href*="/status/"], ${rebuilt('.x-middot-group a[href*="/status/"]')}`,
  AVATAR_CONTAINER: `[data-testid^="UserAvatar-Container-"], ${rebuilt(".x-avatar")}`,
  AVATAR_IMG: `[data-testid^="UserAvatar-Container-"] img[src], ${rebuilt(".x-avatar img[src]")}`,
  // AMBER — no rebuilt-app equivalent seen logged out (no reposts/ads in SSR).
  SOCIAL_CONTEXT: '[data-testid="socialContext"]',
  PROMOTED_ANCESTOR: '[data-testid="placementTracking"]',
  TWEET_TEXT: `[data-testid="tweetText"], ${rebuilt('div.whitespace-pre-wrap[dir="auto"]')}`,
  // Logged-in Owner's handle: href is `/<screenName>` (verified live 2026-06-13).
  CURRENT_USER_PROFILE_LINK: 'a[data-testid="AppTabBar_Profile_Link"]',
} as const;

export const AVATAR_CONTAINER_PREFIX = "UserAvatar-Container-";

/**
 * Hooks for the Filter capability's Facet extraction (tweet-read/facets.ts). The one
 * place to fix on an X redesign (ADR-0004). Reuse Selectors.TWEET_TEXT (the lang
 * attribute lives there), Selectors.SOCIAL_CONTEXT (repost) and Selectors.CELL.
 *
 * AMBER — every entry here is an ASSUMPTION until confirmed on live x.com
 * (verify-filter-dom.md, MISSION.md). QUOTE especially: a quoted post nests a
 * second tweet article, but the exact hook must be verified live.
 */
export const FacetSelectors = {
  PHOTO: `[data-testid="tweetPhoto"], ${rebuilt('img[src*="pbs.twimg.com/media/"]')}`,
  VIDEO: `[data-testid="videoPlayer"], [data-testid="videoComponent"], ${rebuilt("video")}`,
  CARD: '[data-testid="card.wrapper"]',
  QUOTE: `[data-testid="tweet"] [data-testid="tweet"], ${rebuilt('[data-slot="embedded-tweet-frame"]')}`, // AMBER — verify live
  OUTBOUND_LINK: 'a[href^="http"]',
  // Owner "liked" state: the action-bar like button's testid FLIPS to `unlike`
  // once liked. Present ⇒ already liked. Read host-scoped (facets.ts) so a quoted
  // post's bar can't leak. VERIFIED live 2026-06-27 (Home un-liked → 0/11, the
  // Bookmarks page → 11/11; aria "已喜歡"). NB: this build renders NO bookmark
  // button inline, so there is no "bookmarked" hook — see verify-filter-dom.md.
  // Rebuilt app: AMBER — the like button exposes aria-pressed (false when logged
  // out); "true" once liked is inferred, not yet seen signed in.
  LIKED: `[data-testid="unlike"], ${rebuilt('[data-engagement-action="like"] button[aria-pressed="true"]')}`,
} as const;

/**
 * Hooks the durable capture (`tweet-read`'s `capture()`) needs on top of the
 * tables above: the URL reference inside an already-matched media node, the
 * post's own timestamp, and the follow button. The media KIND still comes from
 * FacetSelectors.PHOTO / FacetSelectors.VIDEO — these locate a URL, they never
 * classify one.
 *
 * AMBER — every entry here is an ASSUMPTION until confirmed on live x.com
 * (verify-capture-dom.md).
 */
export const CaptureSelectors = {
  MEDIA_IMG: "img[src]",
  VIDEO_POSTER: "video[poster]",
  TIMESTAMP: "time",
  FOLLOW_BUTTON: "[data-testid$='-follow'], [data-testid$='-unfollow']",
} as const;

/**
 * Hooks for X's interactive menu and dialog surfaces driven by tweet-actions
 * and the DOM Lists backend (ADR-0004). Kept here so zero `[data-testid=...]`
 * selectors leak outside this table.
 */
export const DriverSelectors = {
  DROPDOWN: '[data-testid="Dropdown"]',
  SHEET: '[data-testid="sheetDialog"]',
  CONFIRM_BUTTON: '[data-testid="confirmationSheetConfirm"]',
  MENU: '[role="menu"]',
  MENUITEM: '[role="menuitem"]',
  DIALOG: '[role="dialog"]',
} as const;

/**
 * The follow button's testid is `<rest_id>-follow` / `<rest_id>-unfollow` — the
 * one place a tweet article exposes the numeric user id, and only when X renders
 * that button. Requiring an all-digit prefix keeps non-id testids out. Research
 * 03 §4 is otherwise right that `rest_id` is NOT a DOM attribute; the avatar CDN
 * path is NOT a source (its first segment is the image's id, not the user's).
 */
export const FOLLOW_BUTTON_USER_ID_RE = /^(\d+)-(?:un)?follow$/;

/** Hosts whose `/status/` paths are X's own. A relative href resolves here. */
export const X_PERMALINK_HOST_RE = /(?:^|\.)(?:x\.com|twitter\.com)$/i;

/**
 * Expando set on keyboard events that Lasso itself synthesizes (e.g. the
 * Escape that dismisses a stuck caret menu). The keyboard layer must ignore
 * these — otherwise driver-internal cleanup would exit select mode, clear the
 * selection, and swallow the event before X sees it.
 */
export const SYNTHETIC_EVENT_FLAG = "__lassoSyntheticEvent";

/** handle = [A-Za-z0-9_]{1,20}, status id = digits. Match against a pathname. */
export const PERMALINK_RE = /^\/([a-zA-Z\d_]{1,20})\/status\/(\d+)/;
