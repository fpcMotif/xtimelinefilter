import { afterEach, describe, expect, it } from "bun:test";

import * as fc from "fast-check";

import { createSocialPostAdapter, type SocialPlatform } from "@/content/social-posts";
import { present } from "@/core/narrow";

interface Post {
  code: string;
  user: string;
  reel: boolean;
  sublinks: string[];
  sublinksFirst: boolean;
}

const code = fc.stringMatching(/^[A-Za-z0-9_]{4,11}$/);
const user = fc.stringMatching(/^[a-z][a-z0-9_.]{2,14}$/);

const post = (platform: SocialPlatform) =>
  fc.record({
    code,
    user,
    reel: fc.boolean(),
    sublinks: fc.array(
      fc.constantFrom(
        ...(platform === "instagram"
          ? ["liked_by/", "comments/", "audio/", "c/123/"]
          : ["media", "likes", "reposts"]),
      ),
      { maxLength: 3 },
    ),
    sublinksFirst: fc.boolean(),
  });

function canonicalPath(platform: SocialPlatform, value: Post): string {
  if (platform === "threads") return `/@${value.user}/post/${value.code}`;
  return `/${value.reel ? "reel" : "p"}/${value.code}/`;
}

function canonicalPermalink(platform: SocialPlatform, value: Post): string {
  const host = platform === "threads" ? "https://www.threads.com" : "https://www.instagram.com";
  return `${host}${canonicalPath(platform, value)}`;
}

function mount(platform: SocialPlatform, posts: Post[]): void {
  const main = document.createElement("main");
  for (const value of posts) {
    const cell = document.createElement("div");
    const path = canonicalPath(platform, value);
    const separator = platform === "threads" ? "/" : "";
    const sublinks = value.sublinks.map(
      (segment) => `<a href="${path}${separator}${segment}">${segment}</a>`,
    );
    const permalink = `<a href="${path}"><time datetime="2026-08-01T10:00:00Z">1h</time></a>`;
    const links = value.sublinksFirst ? [...sublinks, permalink] : [permalink, ...sublinks];
    cell.innerHTML = `${links.join("")}<p>A post body long enough to count as content.</p>`;
    main.appendChild(cell);
  }
  document.body.appendChild(main);
}

function sublinkProperty(platform: SocialPlatform) {
  return fc.property(
    fc.uniqueArray(post(platform), { minLength: 1, maxLength: 4, selector: (value) => value.code }),
    (posts) => {
      document.body.innerHTML = "";
      mount(platform, posts);
      const adapter = createSocialPostAdapter(platform);
      const found = adapter.posts(document);

      expect(found.map((entry) => entry.key).toSorted()).toEqual(
        posts.map((value) => `${platform}:${value.code}`).toSorted(),
      );
      for (const entry of found) {
        const value = present(
          posts.find((candidate) => entry.key === `${platform}:${candidate.code}`),
        );
        expect(entry.permalink).toBe(canonicalPermalink(platform, value));
        expect(adapter.capture(entry.root).permalink).toBe(canonicalPermalink(platform, value));
      }
    },
  );
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("bug aee8c40: action sublinks never stand in for a post's permalink", () => {
  it("Instagram posts keep their canonical identity and permalink whatever sublinks sit beside them", () => {
    fc.assert(sublinkProperty("instagram"), { numRuns: 80 });
  });

  it("Threads posts keep their canonical identity and permalink whatever sublinks sit beside them", () => {
    fc.assert(sublinkProperty("threads"), { numRuns: 80 });
  });
});
