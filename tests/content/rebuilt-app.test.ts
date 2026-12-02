import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { getFocusedTweet } from "@/content/get-focused-tweet";
import { outermostTweet } from "@/content/outermost-tweet";
import { isRebuiltApp, Selectors } from "@/content/selectors";
import { createTweetScanner } from "@/content/tweet-scanner";

const timeline = readFileSync(
  join(import.meta.dir, "../fixtures/x-web-rebuild/profile-timeline.html"),
  "utf8",
);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => document.documentElement.setAttribute("data-app-version", "fixture"));
afterEach(() => {
  document.documentElement.removeAttribute("data-app-version");
  document.body.innerHTML = "";
});

describe("content hooks on X's rebuilt web app", () => {
  it("detects which app the page runs", () => {
    expect(isRebuiltApp()).toBe(true);
    document.documentElement.removeAttribute("data-app-version");
    expect(isRebuiltApp()).toBe(false);
  });

  it("scans SSR posts and posts streamed in later, including quotes", async () => {
    const seen: Element[] = [];
    document.body.innerHTML = timeline;
    const scanner = createTweetScanner(document, (article) => seen.push(article));
    scanner.start();
    expect(seen).toHaveLength(5); // 3 hosts + 2 quoted posts

    const list = document.querySelector("ul");
    const extra = document.createElement("li");
    extra.innerHTML = '<div role="link" data-href="/amy/status/9"><article></article></div>';
    list?.append(extra);
    await tick();
    expect(seen).toHaveLength(6);
    scanner.stop();
  });

  it("climbs from a quoted post to its host's timeline cell", () => {
    document.body.innerHTML = timeline;
    const quote = document.querySelector('[data-slot="embedded-tweet-frame"] article');
    const host = outermostTweet(quote);
    expect(host).not.toBe(quote);
    expect(host?.parentElement?.getAttribute("data-href")).toBe("/jack/status/2126560397104975877");
    expect(host?.closest(Selectors.CELL)?.tagName).toBe("LI");
  });

  it("finds the header More menu, not the repost or share menus", () => {
    document.body.innerHTML = timeline;
    const host = document.querySelector("ul > li article");
    const caret = host?.querySelector(Selectors.TWEET_CARET);
    expect(caret?.getAttribute("aria-label")).toBe("More");
    const carets = [...document.querySelectorAll(Selectors.TWEET_CARET)];
    expect(carets.every((button) => button.getAttribute("aria-label") === "More")).toBe(true);
  });

  it("resolves the focused post through the union selector", () => {
    document.body.innerHTML = timeline;
    const button = document.querySelector<HTMLElement>("ul > li article button");
    button?.focus();
    expect(getFocusedTweet(document)).toBe(button?.closest("article") ?? null);
  });

  it("matches nothing on legacy pages that only have bare articles", () => {
    document.documentElement.removeAttribute("data-app-version");
    document.body.innerHTML = timeline;
    expect(document.querySelectorAll(Selectors.TWEET)).toHaveLength(0);
    expect(document.querySelectorAll(Selectors.CELL)).toHaveLength(0);
  });
});
