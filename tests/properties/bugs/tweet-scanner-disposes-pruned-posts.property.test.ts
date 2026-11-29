import { afterEach, describe, expect, it } from "bun:test";

import * as fc from "fast-check";

import { Selectors } from "@/content/selectors";
import { createTweetScanner } from "@/content/tweet-scanner";
import { present } from "@/core/narrow";

type Step =
  | { kind: "mount"; cell: number }
  | { kind: "unmount"; cell: number }
  | { kind: "move"; cell: number }
  | { kind: "flush" };

type ScannerFactory = (
  root: Element,
  onTweet: (article: Element) => void,
  opts: { onTweetRemoved: (article: Element) => void },
) => { start: () => void; stop: () => void };

const CELLS = 4;

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const cellIndex = fc.integer({ min: 0, max: CELLS - 1 });
const step: fc.Arbitrary<Step> = fc.oneof(
  cellIndex.map((cell) => ({ kind: "mount" as const, cell })),
  cellIndex.map((cell) => ({ kind: "unmount" as const, cell })),
  cellIndex.map((cell) => ({ kind: "move" as const, cell })),
  fc.constant({ kind: "flush" as const }),
);

function tweetCell(index: number): { cell: HTMLElement; article: Element } {
  const cell = document.createElement("div");
  cell.innerHTML = `<article data-testid="tweet" role="article"><div data-testid="User-Name"><a href="/user${index}/status/${index + 1}"><time>1h</time></a></div></article>`;
  return { cell, article: present(cell.querySelector("article")) };
}

function lifecycleProperty(create: ScannerFactory) {
  return fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 20 }), async (plan) => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const cells = Array.from({ length: CELLS }, (_, index) => tweetCell(index));
    const live = new Map<Element, number>();
    const scanner = create(root, (article) => live.set(article, (live.get(article) ?? 0) + 1), {
      onTweetRemoved: (article) => live.set(article, (live.get(article) ?? 0) - 1),
    });
    scanner.start();

    const check = () => {
      for (const { cell, article } of cells) {
        expect(live.get(article) ?? 0).toBe(root.contains(cell) ? 1 : 0);
      }
    };

    try {
      for (const next of [...plan, { kind: "flush" as const }]) {
        if (next.kind === "flush") {
          await tick();
          check();
          continue;
        }
        const { cell } = present(cells[next.cell]);
        if (next.kind === "mount" && !root.contains(cell)) root.appendChild(cell);
        if (next.kind === "unmount" && root.contains(cell)) cell.remove();
        if (next.kind === "move" && root.contains(cell)) root.appendChild(cell);
      }
    } finally {
      scanner.stop();
      root.remove();
    }
  });
}

const preFixScanner: ScannerFactory = (root, onTweet) => {
  const seen = new WeakSet<Element>();
  const handle = (article: Element) => {
    if (seen.has(article)) return;
    seen.add(article);
    onTweet(article);
  };
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches(Selectors.TWEET)) handle(node);
        for (const article of node.querySelectorAll(Selectors.TWEET)) handle(article);
      }
    }
  });
  return {
    start() {
      for (const article of root.querySelectorAll(Selectors.TWEET)) handle(article);
      observer.observe(root, { childList: true, subtree: true });
    },
    stop: () => observer.disconnect(),
  };
};

afterEach(() => {
  document.body.innerHTML = "";
});

describe("bug ab7c07b: per-post resources are released when X virtualizes a post away", () => {
  it("every post is live exactly while it is in the timeline, across mounts, prunes and moves", async () => {
    await fc.assert(lifecycleProperty(createTweetScanner), { numRuns: 60 });
  });

  it("red proof: the property fails against the pre-fix scanner that never reported removal", async () => {
    await expect(fc.assert(lifecycleProperty(preFixScanner), { numRuns: 60 })).rejects.toThrow();
  });
});
