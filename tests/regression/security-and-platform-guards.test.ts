import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Source-level structural guards enforcing security, isolation, and Chrome 106
 * platform-floor invariants across `src/`.
 *
 * Comments are stripped before matching so rationale docstrings explaining why
 * a surface avoids an API never trip a guard, while any real code reference
 * (including string literals for headers/cookies/origins) is caught.
 */

interface GuardRule {
  label: string;
  pattern: RegExp;
  bad: string;
  fine: string;
}

const SRC_ROOT = join(__dirname, "../../src");
const BACKGROUND_DIR = join(SRC_ROOT, "background");
const CORE_DIR = join(SRC_ROOT, "core");
const MAIN_WORLD_FILE = join(SRC_ROOT, "content/main-world.ts");
const LOCAL_STORE_FILE = join(SRC_ROOT, "packages/folders/lib/local-store.ts");

function nonTestSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "tests" || entry.name === "__tests__") return [];
      return nonTestSourceFiles(path);
    }
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) return [];
    return [path];
  });
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

function relSrcPath(file: string): string {
  const index = file.indexOf("src/");
  return index >= 0 ? file.slice(index) : file;
}

function findOffenders(files: readonly string[], rules: readonly GuardRule[]): string[] {
  return files.flatMap((file) => {
    const code = stripComments(readFileSync(file, "utf8"));
    return rules
      .filter(({ pattern }) => pattern.test(code))
      .map(({ label }) => `${relSrcPath(file)}: ${label}`);
  });
}

const DOM_INJECTION_AND_EVAL_RULES: readonly GuardRule[] = [
  {
    label: "innerHTML",
    pattern: /(?<![.\w])innerHTML\b|\.\s*innerHTML\b/,
    bad: 'el.innerHTML = "<b>x</b>"',
    fine: 'el.textContent = "safe text"',
  },
  {
    label: "outerHTML",
    pattern: /(?<![.\w])outerHTML\b|\.\s*outerHTML\b/,
    bad: 'el.outerHTML = "<div>x</div>"',
    fine: "el.replaceWith(node)",
  },
  {
    label: "insertAdjacentHTML",
    pattern: /\binsertAdjacentHTML\s*\(/,
    bad: 'el.insertAdjacentHTML("beforeend", markup)',
    fine: "el.appendChild(node)",
  },
  {
    label: "document.write",
    pattern: /\bdocument\s*\.\s*write\s*\(/,
    bad: 'document.write("<script>")',
    fine: "storage.write(nextState)",
  },
  {
    label: "dangerouslySetInnerHTML",
    pattern: /\bdangerouslySetInnerHTML\b/,
    bad: "<div dangerouslySetInnerHTML={{ __html: html }} />",
    fine: "<div>{label}</div>",
  },
  {
    label: "eval()",
    pattern: /(?<![.\w])eval\s*\(/,
    bad: 'eval("1 + 1")',
    fine: "const result = evaluate(expr)",
  },
  {
    label: "new Function",
    pattern: /\bnew\s+Function\b/,
    bad: 'const fn = new Function("return 1")',
    fine: "const fn = () => 1",
  },
];

const POST_MESSAGE_WILDCARD_RULES: readonly GuardRule[] = [
  {
    label: 'postMessage(..., "*")',
    pattern: /\bpostMessage\s*\((?:[^()]|\([^()]*\))*,\s*["'`]\*["'`]/,
    bad: 'window.postMessage(payload, "*")',
    fine: "window.postMessage(payload, window.location.origin)",
  },
];

const BACKGROUND_ISOLATION_RULES: readonly GuardRule[] = [
  {
    label: "chrome.cookies",
    pattern: /\bchrome\s*\.\s*cookies\b/,
    bad: 'await chrome.cookies.get({ url, name: "ct0" })',
    fine: "await chrome.storage.local.get(key)",
  },
  {
    label: "chrome.webRequest",
    pattern: /\bchrome\s*\.\s*webRequest\b/,
    bad: "chrome.webRequest.onBeforeSendHeaders.addListener(fn)",
    fine: "chrome.webNavigation.onHistoryStateUpdated.addListener(fn)",
  },
  {
    label: "document access",
    pattern: /(?<![.\w])document\s*[.[]/,
    bad: 'document.querySelector("article")',
    fine: "const documented = true",
  },
  {
    label: "window access",
    pattern: /(?<![.\w])window\s*[.[]/,
    bad: "window.setTimeout(fn, 10)",
    fine: "setTimeout(fn, 10)",
  },
  {
    label: "fetch()",
    pattern: /(?<![.\w])fetch\s*\(/,
    bad: 'await fetch("https://x.com/i/api/graphql")',
    fine: "const prefetched = cache.get(key)",
  },
  {
    label: "x-csrf-token",
    pattern: /\bx-csrf-token\b/i,
    bad: 'headers["x-csrf-token"] = token',
    fine: 'headers["content-type"] = "application/json"',
  },
  {
    label: "auth_token",
    pattern: /\bauth_token\b/i,
    bad: 'const cookie = "auth_token=abc"',
    fine: "const configId = settings.mirrorConfigId",
  },
  {
    label: "ct0",
    pattern: /\bct0\b/i,
    bad: 'const csrf = cookies["ct0"]',
    fine: "const count = 0",
  },
];

const MAIN_WORLD_ISOLATION_RULES: readonly GuardRule[] = [
  {
    label: "fetch",
    pattern: /(?<![.\w])fetch\b/,
    bad: 'await fetch("/i/api/1.1/lists/members/create.json")',
    fine: "const action = readAction()",
  },
  {
    label: "XMLHttpRequest",
    pattern: /\bXMLHttpRequest\b/,
    bad: "const xhr = new XMLHttpRequest()",
    fine: "const req = payload.requestId",
  },
  {
    label: "document.cookie",
    pattern: /\bdocument\s*\.\s*cookie\b/,
    bad: "const raw = document.cookie",
    fine: "const root = document.documentElement",
  },
  {
    label: "x-client-transaction-id",
    pattern: /\bx-client-transaction-id\b/i,
    bad: 'const h = "x-client-transaction-id"',
    fine: 'const type = "lasso:dispatch"',
  },
  {
    label: "Authorization",
    pattern: /\bAuthorization\b/,
    bad: 'headers.set("Authorization", bearer)',
    fine: "const author = readAuthor()",
  },
  {
    label: "chrome API",
    pattern: /(?<![.\w])chrome\s*[.[]/,
    bad: "chrome.runtime.sendMessage(msg)",
    fine: "window.postMessage(msg, targetOrigin)",
  },
];

const CORE_DOM_FREE_RULES: readonly GuardRule[] = [
  {
    label: "document access",
    pattern: /(?<![.\w])document\s*[.[]/,
    bad: "document.createElement('div')",
    fine: "const docId = 'abc'",
  },
  {
    label: "window access",
    pattern: /(?<![.\w])window\s*[.[]/,
    bad: "window.setTimeout(cb, 100)",
    fine: "setTimeout(cb, 100)",
  },
];

const CHROME_106_FLOOR_RULES: readonly GuardRule[] = [
  {
    label: ".toSorted() (Chrome 110+)",
    pattern: /\.\s*toSorted\s*\(/,
    bad: "items.toSorted((a, b) => a - b)",
    fine: "[...items].sort((a, b) => a - b)",
  },
  {
    label: ".toReversed() (Chrome 110+)",
    pattern: /\.\s*toReversed\s*\(/,
    bad: "items.toReversed()",
    fine: "[...items].reverse()",
  },
  {
    label: ".toSpliced() (Chrome 110+)",
    pattern: /\.\s*toSpliced\s*\(/,
    bad: "items.toSpliced(0, 1)",
    fine: "items.slice(1)",
  },
  {
    label: "URL.canParse (Chrome 120+)",
    pattern: /\bURL\s*\.\s*canParse\s*\(/,
    bad: "if (URL.canParse(raw)) return raw",
    fine: "try { new URL(raw); } catch { return null; }",
  },
];

const SAVED_POSTS_CURSOR_RULES: readonly GuardRule[] = [
  {
    label: "objectStore(Stores.SAVED_POSTS).getAll()",
    pattern:
      /\bobjectStore\s*\(\s*(?:Stores\s*\.\s*SAVED_POSTS|["'`]savedPosts["'`])\s*\)(?:\s*\.\s*index\s*\([^)]*\))?\s*\.\s*getAll\s*\(/,
    bad: "const req = tx.objectStore(Stores.SAVED_POSTS).getAll()",
    fine: "const req = tx.objectStore(Stores.SAVED_POSTS).openCursor()",
  },
  {
    label: "SAVED_POSTS store variable .getAll()",
    pattern:
      /\b(?:const|let|var)\s+(\w+)\s*=\s*[^;\n]*\bobjectStore\s*\(\s*(?:Stores\s*\.\s*SAVED_POSTS|["'`]savedPosts["'`])\s*\)(?:(?!(?:const|let|var)\s+\1\b|\basync\b|\bprivate\b)[\s\S])*?\b\1(?:\s*\.\s*index\s*\([^)]*\))?\s*\.\s*getAll\s*\(/,
    bad: "const posts = tx.objectStore(Stores.SAVED_POSTS);\nconst req = posts.getAll();",
    fine: "const posts = tx.objectStore(Stores.SAVED_POSTS);\nconst req = posts.openCursor();\nconst folders = tx.objectStore(Stores.FOLDERS);\nfolders.getAll();",
  },
];

describe("security and platform-floor structural guards", () => {
  it("every guard pattern catches its banned shape and spares its safe counterpart", () => {
    const allRules: readonly GuardRule[] = [
      ...DOM_INJECTION_AND_EVAL_RULES,
      ...POST_MESSAGE_WILDCARD_RULES,
      ...BACKGROUND_ISOLATION_RULES,
      ...MAIN_WORLD_ISOLATION_RULES,
      ...CORE_DOM_FREE_RULES,
      ...CHROME_106_FLOOR_RULES,
      ...SAVED_POSTS_CURSOR_RULES,
    ];
    for (const { label, pattern, bad, fine } of allRules) {
      expect(pattern.test(bad), `${label} should match: ${bad}`).toBe(true);
      expect(pattern.test(fine), `${label} should spare: ${fine}`).toBe(false);
    }
  });

  it("scans non-trivial file sets so guards can never pass vacuously", () => {
    expect(nonTestSourceFiles(SRC_ROOT).length).toBeGreaterThan(100);
    expect(nonTestSourceFiles(BACKGROUND_DIR).length).toBeGreaterThanOrEqual(8);
    expect(nonTestSourceFiles(CORE_DIR).length).toBeGreaterThanOrEqual(30);
    expect(readFileSync(MAIN_WORLD_FILE, "utf8").length).toBeGreaterThan(200);
    expect(readFileSync(LOCAL_STORE_FILE, "utf8").length).toBeGreaterThan(200);
  });

  it("bans DOM HTML injection sinks and dynamic code evaluation in non-test src/", () => {
    const offenders = findOffenders(nonTestSourceFiles(SRC_ROOT), DOM_INJECTION_AND_EVAL_RULES);
    expect(
      offenders,
      "never inject raw HTML or evaluate code strings in extension source — construct DOM/JSX nodes instead",
    ).toEqual([]);
  });

  it('bans wildcard postMessage(..., "*") in non-test src/', () => {
    const offenders = findOffenders(nonTestSourceFiles(SRC_ROOT), POST_MESSAGE_WILDCARD_RULES);
    expect(
      offenders,
      "postMessage must target an explicit same-origin targetOrigin, never '*'",
    ).toEqual([]);
  });

  it("keeps src/background/ free of cookies, webRequest, DOM globals, fetch, and X auth tokens", () => {
    const offenders = findOffenders(nonTestSourceFiles(BACKGROUND_DIR), BACKGROUND_ISOLATION_RULES);
    expect(
      offenders,
      "MV3 service worker must stay free of X credentials, raw fetch, cookies/webRequest, and DOM globals",
    ).toEqual([]);
  });

  it("keeps src/content/main-world.ts free of network/auth/chrome APIs", () => {
    const offenders = findOffenders([MAIN_WORLD_FILE], MAIN_WORLD_ISOLATION_RULES);
    expect(
      offenders,
      "main-world bridge must stay strictly a DOM/React fiber bridge with zero network, cookie, or chrome.* access",
    ).toEqual([]);
  });

  it("keeps src/core/ free of document and window globals", () => {
    const offenders = findOffenders(nonTestSourceFiles(CORE_DIR), CORE_DOM_FREE_RULES);
    expect(
      offenders,
      "src/core/ must remain DOM-free so it runs identically in worker, content, popup, and options contexts",
    ).toEqual([]);
  });

  it("enforces the Chrome 106 JavaScript runtime floor across non-test src/", () => {
    const offenders = findOffenders(nonTestSourceFiles(SRC_ROOT), CHROME_106_FLOOR_RULES);
    expect(
      offenders,
      "manifest minimum_chrome_version is 106 — avoid post-106 array/URL methods (toSorted, toReversed, toSpliced, URL.canParse)",
    ).toEqual([]);
  });

  it("bans unbounded SAVED_POSTS.getAll() reads in src/packages/folders/lib/local-store.ts", () => {
    const offenders = findOffenders([LOCAL_STORE_FILE], SAVED_POSTS_CURSOR_RULES);
    expect(
      offenders,
      "savedPosts queries in local-store.ts must stream via IDB cursors or keyed reads instead of loading the entire store with getAll()",
    ).toEqual([]);
  });
});
