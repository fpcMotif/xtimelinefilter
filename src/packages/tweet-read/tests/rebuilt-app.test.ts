import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { present } from "@/core/narrow";

import { author, capture, facets, identity } from "../index";

// Real logged-out SSR from X's rebuilt web app (Nov 2026), trimmed: scripts,
// comments, srcset and svg bodies removed. The app has no data-testid hooks.
const FIXTURES = join(import.meta.dir, "../../../../tests/fixtures/x-web-rebuild");
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), "utf8");

const posts = (): Element[] => [...document.querySelectorAll("article")];
const hosts = (): Element[] => posts().filter((a) => !a.parentElement?.closest("article"));

beforeEach(() => document.documentElement.setAttribute("data-app-version", "fixture"));
afterEach(() => {
  document.documentElement.removeAttribute("data-app-version");
  document.body.innerHTML = "";
});

describe("rebuilt X web app — timeline posts", () => {
  beforeEach(() => {
    document.body.innerHTML = fixture("profile-timeline.html");
  });

  it("reads each host post's author and permalink from its wrapper", () => {
    expect(hosts().map((a) => author(a))).toMatchObject([
      { screenName: "jack", tweetId: "2126560397104975877", displayName: "jack" },
      { screenName: "jack", tweetId: "2123103997343264909", displayName: "jack" },
      { screenName: "jack", tweetId: "1833951636005552366", displayName: "jack" },
    ]);
    expect(author(present(hosts()[0]))?.avatarUrl).toContain("pbs.twimg.com/profile_images/");
  });

  it("keeps a quoted post's identity separate from its host", () => {
    const quotes = posts().filter((a) => a.parentElement?.closest("article"));
    expect(quotes.map((q) => capture(q).permalink)).toEqual([
      "https://x.com/natanielruizg/status/2126523656524210321",
      "https://x.com/katarinabatina/status/2123089023963169120",
    ]);
    expect(quotes.map((q) => author(q)?.displayName)).toEqual(["Nataniel Ruiz", "Katarina Batina"]);
  });

  it("captures text, video and quote facets host-scoped", () => {
    const [quoteHost, videoHost, pinned] = hosts();
    expect(capture(present(pinned)).text).toBe(
      "We reject: kings, presidents, and voting. We believe in: rough consensus and running code. —David Clark, 1992",
    );
    expect(facets(present(quoteHost))).toMatchObject({
      hasText: true,
      hasQuote: true,
      lang: "en",
      liked: false,
    });
    expect(facets(present(pinned))).toMatchObject({ hasQuote: false, hasVideo: false });
    expect(facets(present(videoHost)).hasVideo).toBe(true);
    // The video belongs to the quoted post, so the host's capture does not list it.
    expect(capture(present(videoHost)).media).toEqual([]);
    const quotedVideo = present(videoHost).querySelector("article");
    const [video] = capture(present(quotedVideo)).media;
    expect(video?.kind).toBe("video");
    expect(video?.url).toContain("amplify_video_thumb");
    expect(hosts().map((a) => identity(a))).toEqual([
      "2126560397104975877",
      "2123103997343264909",
      "1833951636005552366",
    ]);
  });
});

describe("rebuilt X web app — status page focal post", () => {
  it("reads the focal post, which has no link wrapper and no header group", () => {
    document.body.innerHTML = fixture("status-focal.html");
    const [focal] = posts();
    expect(author(present(focal))).toMatchObject({
      screenName: "jack",
      tweetId: "20",
      displayName: "jack",
    });
    expect(capture(present(focal))).toMatchObject({
      statusId: "20",
      permalink: "https://x.com/jack/status/20",
      text: "just setting up my twttr",
    });
  });
});

const post = (body: string): string => `
  <div role="link" data-href="/amy/status/7"><article>
    <div class="x-middot-group"><a href="/amy"><div class="x-avatar"><img alt="@amy" src="https://pbs.twimg.com/profile_images/1/a_normal.jpg"></div></a>
      <a href="/amy"><div dir="auto">Amy</div></a><a href="/amy/status/7">1h</a></div>
    <div class="whitespace-pre-wrap" dir="auto" lang="fr">bonjour</div>${body}
  </article></div>`;

describe("rebuilt X web app — inferred hooks", () => {
  it("reads photos and the liked state", () => {
    document.body.innerHTML = post(`
      <img src="https://pbs.twimg.com/media/ABC.jpg" alt="Image">
      <div data-engagement-action="like"><button aria-pressed="true"></button></div>`);
    const [a] = posts();
    expect(facets(present(a))).toMatchObject({ hasPhoto: true, liked: true, lang: "fr" });
    expect(capture(present(a)).media).toEqual([
      { kind: "photo", url: "https://pbs.twimg.com/media/ABC.jpg" },
    ]);
  });

  it("falls back to the avatar alt when the permalink is unreadable", () => {
    document.body.innerHTML = `<article><div class="x-avatar"><img alt="@amy" src="x"></div></article>`;
    expect(author(present(posts()[0]))?.screenName).toBe("amy");
  });
});

describe("legacy X web app", () => {
  it("does not treat bare articles as posts without the rebuilt-app marker", () => {
    document.documentElement.removeAttribute("data-app-version");
    document.body.innerHTML = fixture("profile-timeline.html");
    expect(posts().map((a) => author(a))).toEqual(posts().map(() => null));
    expect(capture(present(posts()[0])).statusId).toBeNull();
  });
});
