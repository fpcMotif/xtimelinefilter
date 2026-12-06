import { REBUILT_APP, Selectors } from "@/content/selectors";
import type { TweetAuthor } from "@/core/selection-store";

import { handleFromAvatarContainer, readCollapsedText } from "./dom";
import { parsePermalink, pathnameOf, rebuiltPermalink } from "./status";

export type TweetType = "tweet" | "retweet" | "promoted";

/**
 * Pure, ISOLATED-world-safe extraction of the author from a tweet article.
 * Leaves userId undefined because X does not reliably expose numeric `rest_id`
 * in the tweet DOM (it is resolved later via UserByScreenName when needed).
 */
export function author(article: Element): TweetAuthor | null {
  if (!isTweet(article)) return null;
  if (getTweetType(article) === "promoted") return null; // skip ads

  const nameBlock = article.querySelector(Selectors.USER_NAME);
  const authorLink =
    nameBlock?.querySelector('a[href*="/status/"]') ??
    article.querySelector("time")?.closest('a[href*="/status/"]') ??
    null;
  const pl = (authorLink ? parsePermalink(authorLink) : null) ?? rebuiltPermalink(article);

  const screenName =
    pl?.screenName ?? handleFromAvatarContainer(article.querySelector(Selectors.AVATAR_CONTAINER));
  if (!screenName) return null;

  return {
    screenName,
    tweetId: pl?.tweetId,
    displayName: readDisplayName(article, screenName),
    avatarUrl: readAvatar(article),
    userId: undefined,
  };
}

export function getTweetType(article: Element): TweetType {
  if (article.closest(Selectors.PROMOTED_ANCESTOR)) return "promoted";
  const social = article.querySelector(Selectors.SOCIAL_CONTEXT);
  if (!social) return "tweet";
  return /promoted/i.test(social.textContent ?? "") ? "promoted" : "retweet";
}

function isTweet(el: Element | null): el is Element {
  return !!el && el.matches(Selectors.TWEET);
}

function readDisplayName(article: Element, screenName: string): string | undefined {
  // A rebuilt-app focal post has no header group; its own links are the fallback.
  const block =
    article.querySelector(Selectors.USER_NAME) ??
    (article.matches(`${REBUILT_APP} article`) ? article : null);
  if (!block) return undefined;
  // The rebuilt app links the avatar to the same profile path; skip it.
  const nameLink = [...block.querySelectorAll("a")].find(
    (a) => pathnameOf(a) === `/${screenName}` && !a.querySelector(".x-avatar"),
  );
  return readCollapsedText(nameLink ?? block);
}

function readAvatar(article: Element): string | undefined {
  const img = article.querySelector<HTMLImageElement>(Selectors.AVATAR_IMG);
  return img?.getAttribute("src") ?? undefined;
}
