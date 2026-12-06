import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { present } from "@/core/narrow";

/**
 * Mechanical UI, StyleX, DOM, and Selector invariants.
 *
 * Replaces prose checklists in ADRs 0004/0011/0012/0014 and UI design guides
 * with fast source-level guards. Every rule self-tests against both a `bad`
 * (must trigger) and `fine` (must spare) sample and asserts a non-empty file
 * scan so a moved directory or broken regex cannot turn a guard vacuously green.
 */

const REPO_ROOT = join(__dirname, "../..");
const SRC_DIR = join(REPO_ROOT, "src");

function collectFiles(dir: string, predicate: (relPath: string) => boolean): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) return collectFiles(abs, predicate);
    const rel = relative(REPO_ROOT, abs).replaceAll("\\", "/");
    return predicate(rel) ? [abs] : [];
  });
}

function relPath(abs: string): string {
  return relative(REPO_ROOT, abs).replaceAll("\\", "/");
}

function isNonTestTsFile(rel: string): boolean {
  return /\.(?:ts|tsx)$/.test(rel) && !rel.includes("/tests/") && !/\.test\.tsx?$/.test(rel);
}

function isUiStyleOrSourceFile(rel: string): boolean {
  return /\.(?:ts|tsx|css)$/.test(rel) && !rel.includes("/tests/") && !/\.test\.tsx?$/.test(rel);
}

/** Strip JS/TS block comments and line comments (preserving `://` URLs inside strings). */
function stripComments(source: string): string {
  return source.replaceAll(/\/\*[\s\S]*?\*\/|(?<!:)\/\/[^\n]*/g, "");
}

// ── 1. Single keyboard owner (ADR-0011) ──────────────────────────────────────

const DOCUMENT_KEYDOWN_LISTENER =
  /(?<![.\w])(?:document|doc|window|globalThis)\s*\.\s*addEventListener\s*\(\s*["'`]keydown["'`]/;

// ── 2. Trusted capture click guard ───────────────────────────────────────────

const CAPTURE_CLICK_LISTENER =
  /(?<![.\w])(?:document|doc|window|globalThis)\s*\.\s*addEventListener\s*\(\s*["'`]click["'`]\s*,[\s\S]*?(?:\{\s*[^}]*capture\s*:\s*true[^}]*\}|,\s*true\s*\))/;

function hasTrustedCaptureClickGuard(source: string): boolean {
  const code = stripComments(source);
  return (
    CAPTURE_CLICK_LISTENER.test(code) &&
    /\bisTrusted\b/.test(code) &&
    /\bSYNTHETIC_EVENT_FLAG\b/.test(code)
  );
}

// ── 3. Single high-contrast host writer (ADR-0012) ───────────────────────────

const DATA_HC_WRITER = /(?:set|toggle|remove)Attribute\s*\(\s*["'`]data-hc["'`]/;

// ── 4. Top-level z-index via UI_LAYER ────────────────────────────────────────

const MAX_INLINE_Z_INDEX = 50;
const RAW_Z_INDEX_RE = /\b(?:zIndex|z-index)\s*:\s*["']?(\d[\d_]*)["']?/g;

function findHighZIndexLiterals(source: string): string[] {
  const hits: string[] = [];
  for (const match of stripComments(source).matchAll(RAW_Z_INDEX_RE)) {
    const raw = present(match[1]);
    const numeric = Number(raw.replaceAll("_", ""));
    if (numeric > MAX_INLINE_Z_INDEX) hits.push(match[0]);
  }
  return hits;
}

// ── 5. StyleX token parity (ADR-0014) ────────────────────────────────────────

const VAR_REF_RE = /var\(\s*(--[a-z0-9-]+)\s*\)/g;
const CSS_VAR_DECL_RE = /(--[a-z0-9-]+)\s*:/g;

function findUndeclaredTokenVars(tokensSource: string, cssSource: string): string[] {
  const declared = new Set<string>();
  for (const match of cssSource.matchAll(CSS_VAR_DECL_RE)) {
    declared.add(present(match[1]));
  }
  const missing = new Set<string>();
  for (const match of tokensSource.matchAll(VAR_REF_RE)) {
    const name = present(match[1]);
    if (!declared.has(name)) missing.add(name);
  }
  return [...missing];
}

// ── 6. UI motion & polish invariants ─────────────────────────────────────────

const MAX_TRANSITION_MS = 300;

const MOTION_BANNED: Array<{ label: string; pattern: RegExp; bad: string; fine: string }> = [
  {
    label: 'transition "all"',
    pattern:
      /\btransitionProperty\s*:\s*["'`][^"'`]*\ball\b[^"'`]*["'`]|\btransition\s*:\s*["'`]?\s*all\b/,
    bad: 'transitionProperty: "all"',
    fine: 'transitionProperty: "transform, background-color"',
  },
  {
    label: 'will-change "all"',
    pattern: /\bwillChange\s*:\s*["'`][^"'`]*\ball\b[^"'`]*["'`]|\bwill-change\s*:\s*all\b/,
    bad: 'willChange: "all"',
    fine: 'willChange: "transform"',
  },
  {
    label: "ease-in timing curve",
    pattern: /(?<![-\w])ease-in(?:-out)?(?![-\w])/i,
    bad: 'transitionTimingFunction: "ease-in"',
    fine: "transitionTimingFunction: tokens.easeOut",
  },
  {
    label: "scale(0) entry animation",
    pattern: /\bscale\(\s*0(?:\.0+)?\s*(?:,\s*0(?:\.0+)?\s*)?\)/,
    bad: 'transform: "scale(0)"',
    fine: 'transform: "scale(0.96)"',
  },
];

const TRANSITION_DURATION_RE =
  /(?:\btransitionDuration|\btransition-duration)\s*:\s*["']?(\d+(?:\.\d+)?)(ms|s)\b|\btransition\s*:\s*["']?[^;\n}"']*?\b(\d+(?:\.\d+)?)(ms|s)\b/g;

function findSlowTransitions(source: string): string[] {
  const hits: string[] = [];
  for (const match of stripComments(source).matchAll(TRANSITION_DURATION_RE)) {
    const rawValue = match[1] ?? match[3];
    const unit = match[2] ?? match[4];
    if (!rawValue || !unit) continue;
    const ms = unit === "s" ? Number(rawValue) * 1000 : Number(rawValue);
    if (ms > MAX_TRANSITION_MS) hits.push(`${match[0]} (${ms}ms)`);
  }
  return hits;
}

// ── 7. No Tailwind or React-signals leftovers ────────────────────────────────

const LEFTOVER_PATTERNS: Array<{ label: string; pattern: RegExp; bad: string; fine: string }> = [
  {
    label: "tailwindcss",
    pattern: /\btailwindcss\b/,
    bad: '"tailwindcss": "^4.0.0"',
    fine: '"@stylexjs/stylex": "^0.19.1"',
  },
  {
    label: "@tailwindcss/vite",
    pattern: /@tailwindcss\/vite/,
    bad: 'import tailwindcss from "@tailwindcss/vite"',
    fine: 'import stylex from "@stylexjs/unplugin"',
  },
  {
    label: "@theme directive",
    pattern: /@theme\b/,
    bad: "@theme { --color-brand: oklch(0.6 0.1 50); }",
    fine: "@layer theme, base, components, utilities, stylex;",
  },
  {
    label: "sortTailwindcss",
    pattern: /\bsortTailwindcss\b/,
    bad: '"sortTailwindcss": true',
    fine: '"sortImports": true',
  },
  {
    label: '@preact/signals" (use @preact/signals-core)',
    pattern: /@preact\/signals["']/,
    bad: 'import { signal } from "@preact/signals"',
    fine: 'import { signal } from "@preact/signals-core"',
  },
  {
    label: "preact/compat",
    pattern: /preact\/compat/,
    bad: 'import { useState } from "preact/compat"',
    fine: 'import { useState } from "preact/hooks"',
  },
];

// ── 8. Localized data-testid selectors (ADR-0004) ────────────────────────────

const DATA_TESTID_SELECTOR = /\[data-testid\s*[~|^$*]?=/;

// ── 9. Justified v8 ignore comments ──────────────────────────────────────────

const V8_IGNORE_COMMENT_RE = /\/\*\s*v8\s+ignore\b([\s\S]*?)\*\/|\/\/\s*v8\s+ignore\b([^\n]*)/g;
const V8_IGNORE_DIRECTIVE_RE = /^\s*(stop|start|file|if|else|next(?:\s+\d+)?)(.*)$/s;

function findUnjustifiedV8Ignores(source: string): string[] {
  const offenders: string[] = [];
  for (const match of source.matchAll(V8_IGNORE_COMMENT_RE)) {
    const body = match[1] ?? match[2] ?? "";
    const parsed = V8_IGNORE_DIRECTIVE_RE.exec(body);
    if (!parsed) {
      offenders.push(match[0].trim());
      continue;
    }
    const directive = present(parsed[1]);
    // Closing `/* v8 ignore stop */` pairs with a justified `start` directive.
    if (directive === "stop") continue;
    const remainder = present(parsed[2]);
    // Require non-empty prose justification (at least one alphanumeric character).
    if (!/[A-Za-z0-9]/.test(remainder)) {
      offenders.push(match[0].trim());
    }
  }
  return offenders;
}

// ── Test suites ──────────────────────────────────────────────────────────────

describe("ADR-0011 — single keyboard owner", () => {
  it("pattern matches document/doc/window keydown listeners and spares element-scoped ones", () => {
    expect(
      DOCUMENT_KEYDOWN_LISTENER.test('document.addEventListener("keydown", onKey, true)'),
    ).toBe(true);
    expect(DOCUMENT_KEYDOWN_LISTENER.test('doc.addEventListener("keydown", handler, true)')).toBe(
      true,
    );
    expect(DOCUMENT_KEYDOWN_LISTENER.test('window.addEventListener("keydown", onKey)')).toBe(true);
    expect(DOCUMENT_KEYDOWN_LISTENER.test('container.addEventListener("keydown", onKeyDown)')).toBe(
      false,
    );
    expect(DOCUMENT_KEYDOWN_LISTENER.test('stub.addEventListener("keydown", onKeyDown)')).toBe(
      false,
    );
  });

  it("only src/content/keyboard.ts attaches document/window keydown listeners and guards SYNTHETIC_EVENT_FLAG", () => {
    const files = [
      ...collectFiles(join(SRC_DIR, "content"), isNonTestTsFile),
      ...collectFiles(join(SRC_DIR, "ui"), isNonTestTsFile),
    ];
    expect(files.length).toBeGreaterThan(25);

    const offenders = files
      .filter((file) => relPath(file) !== "src/content/keyboard.ts")
      .filter((file) => DOCUMENT_KEYDOWN_LISTENER.test(stripComments(readFileSync(file, "utf8"))))
      .map(relPath);
    expect(offenders).toEqual([]);

    const keyboardSrc = stripComments(readFileSync(join(SRC_DIR, "content/keyboard.ts"), "utf8"));
    expect(DOCUMENT_KEYDOWN_LISTENER.test(keyboardSrc)).toBe(true);
    expect(keyboardSrc).toContain("SYNTHETIC_EVENT_FLAG");
  });
});

describe("trusted capture click guard", () => {
  it("validator catches missing isTrusted or SYNTHETIC_EVENT_FLAG and accepts both together", () => {
    const missingTrusted =
      'doc.addEventListener("click", (e) => { if (Reflect.get(e, SYNTHETIC_EVENT_FLAG)) return; }, { capture: true });';
    const missingSynthetic =
      'doc.addEventListener("click", (e) => { if (!e.isTrusted) return; }, { capture: true });';
    const both =
      'doc.addEventListener("click", (e) => { if (!e.isTrusted) return; if (Reflect.get(e, SYNTHETIC_EVENT_FLAG)) return; }, { capture: true });';

    expect(hasTrustedCaptureClickGuard(missingTrusted)).toBe(false);
    expect(hasTrustedCaptureClickGuard(missingSynthetic)).toBe(false);
    expect(hasTrustedCaptureClickGuard(both)).toBe(true);
  });

  it("src/content/select-tap.ts capture click listener checks both isTrusted and SYNTHETIC_EVENT_FLAG", () => {
    const source = readFileSync(join(SRC_DIR, "content/select-tap.ts"), "utf8");
    expect(hasTrustedCaptureClickGuard(source)).toBe(true);
  });
});

describe("ADR-0012 — single high-contrast host writer", () => {
  it("pattern matches attribute writes to data-hc and spares comments/selectors", () => {
    expect(DATA_HC_WRITER.test('host.toggleAttribute("data-hc", true)')).toBe(true);
    expect(DATA_HC_WRITER.test('el.setAttribute("data-hc", "")')).toBe(true);
    expect(DATA_HC_WRITER.test('el.removeAttribute("data-hc")')).toBe(true);
    expect(DATA_HC_WRITER.test("/* Honors the host's data-hc attribute */")).toBe(false);
    expect(DATA_HC_WRITER.test(":host([data-hc]) { --primary: red; }")).toBe(false);
  });

  it("only src/content/high-contrast-hosts.ts writes data-hc across src/content/ and src/ui/", () => {
    const files = [
      ...collectFiles(join(SRC_DIR, "content"), isNonTestTsFile),
      ...collectFiles(join(SRC_DIR, "ui"), isNonTestTsFile),
    ];
    expect(files.length).toBeGreaterThan(25);

    const offenders = files
      .filter((file) => relPath(file) !== "src/content/high-contrast-hosts.ts")
      .filter((file) => DATA_HC_WRITER.test(stripComments(readFileSync(file, "utf8"))))
      .map(relPath);
    expect(offenders).toEqual([]);

    const ownerSrc = stripComments(
      readFileSync(join(SRC_DIR, "content/high-contrast-hosts.ts"), "utf8"),
    );
    expect(DATA_HC_WRITER.test(ownerSrc)).toBe(true);
  });
});

describe("top-level z-index via UI_LAYER", () => {
  it("flags raw z-index literals > 50 and spares local <= 50 or UI_LAYER references", () => {
    expect(findHighZIndexLiterals("style={{ zIndex: 9999 }}")).toEqual(["zIndex: 9999"]);
    expect(findHighZIndexLiterals("z-index: 100;")).toEqual(["z-index: 100"]);
    expect(findHighZIndexLiterals("zIndex: 2_147_483_647")).toEqual(["zIndex: 2_147_483_647"]);
    expect(findHighZIndexLiterals("zIndex: 10")).toEqual([]);
    expect(findHighZIndexLiterals("z-index: 50;")).toEqual([]);
    expect(findHighZIndexLiterals("style={{ zIndex: UI_LAYER.modal }}")).toEqual([]);
  });

  it("no file in src/ui/ or src/content/ outside src/ui/layers.ts uses raw numeric z-index > 50", () => {
    const files = [
      ...collectFiles(join(SRC_DIR, "ui"), isUiStyleOrSourceFile),
      ...collectFiles(join(SRC_DIR, "content"), isUiStyleOrSourceFile),
    ];
    expect(files.length).toBeGreaterThan(25);

    const offenders = files
      .filter((file) => relPath(file) !== "src/ui/layers.ts")
      .flatMap((file) => {
        const hits = findHighZIndexLiterals(readFileSync(file, "utf8"));
        return hits.map((hit) => `${relPath(file)}: ${hit}`);
      });
    expect(offenders).toEqual([]);
  });
});

describe("ADR-0014 — StyleX token parity", () => {
  it("flags undeclared var(--...) references and passes declared ones", () => {
    expect(
      findUndeclaredTokenVars('ghost: "var(--ghost)"', ":root { --background: oklch(1 0 0); }"),
    ).toEqual(["--ghost"]);
    expect(
      findUndeclaredTokenVars(
        'background: "var(--background)"',
        ":root { --background: oklch(1 0 0); }",
      ),
    ).toEqual([]);
  });

  it("every var(--...) referenced in src/ui/tokens.stylex.ts is declared in src/ui/styles.css", () => {
    const tokensSrc = readFileSync(join(SRC_DIR, "ui/tokens.stylex.ts"), "utf8");
    const cssSrc = readFileSync(join(SRC_DIR, "ui/styles.css"), "utf8");

    const refs = [...tokensSrc.matchAll(VAR_REF_RE)];
    expect(refs.length).toBeGreaterThan(15);
    expect(findUndeclaredTokenVars(tokensSrc, cssSrc)).toEqual([]);
  });
});

describe("UI motion and polish invariants", () => {
  it("each banned motion pattern matches its bad example and spares its fine example", () => {
    for (const { label, pattern, bad, fine } of MOTION_BANNED) {
      expect(pattern.test(bad), `${label} should match: ${bad}`).toBe(true);
      expect(pattern.test(fine), `${label} should spare: ${fine}`).toBe(false);
    }
    expect(findSlowTransitions('transitionDuration: "400ms"').length).toBe(1);
    expect(findSlowTransitions('transitionDuration: "0.5s"').length).toBe(1);
    expect(findSlowTransitions("transition: opacity 350ms ease-out;").length).toBe(1);
    expect(findSlowTransitions('transitionDuration: "260ms"')).toEqual([]);
    expect(findSlowTransitions("transition-duration: 0.01ms !important;")).toEqual([]);
    expect(findSlowTransitions('animationDuration: "2s"')).toEqual([]);
  });

  it("src/ui/styles.css includes reduced-motion override and antialiased font smoothing", () => {
    const cssSrc = readFileSync(join(SRC_DIR, "ui/styles.css"), "utf8");
    expect(cssSrc).toContain("@media (prefers-reduced-motion: reduce)");
    expect(cssSrc).toContain("-webkit-font-smoothing: antialiased");
  });

  it("no file in src/{ui,popup,options} violates motion or transition duration invariants", () => {
    const files = [
      ...collectFiles(join(SRC_DIR, "ui"), isUiStyleOrSourceFile),
      ...collectFiles(join(SRC_DIR, "popup"), isUiStyleOrSourceFile),
      ...collectFiles(join(SRC_DIR, "options"), isUiStyleOrSourceFile),
    ];
    expect(files.length).toBeGreaterThan(20);

    const offenders = files.flatMap((file) => {
      const source = stripComments(readFileSync(file, "utf8"));
      const rel = relPath(file);
      const patternHits = MOTION_BANNED.filter(({ pattern }) => pattern.test(source)).map(
        ({ label }) => `${rel}: ${label}`,
      );
      const slowHits = findSlowTransitions(source).map(
        (hit) => `${rel}: transition duration > ${MAX_TRANSITION_MS}ms (${hit})`,
      );
      return [...patternHits, ...slowHits];
    });
    expect(offenders).toEqual([]);
  });
});

describe("no Tailwind or React-signals leftovers", () => {
  it("each leftover pattern matches its bad example and spares its fine example", () => {
    for (const { label, pattern, bad, fine } of LEFTOVER_PATTERNS) {
      expect(pattern.test(bad), `${label} should match: ${bad}`).toBe(true);
      expect(pattern.test(fine), `${label} should spare: ${fine}`).toBe(false);
    }
  });

  it("package.json, .oxfmtrc.json, and src/ contain no Tailwind or React-signals leftovers", () => {
    const targets = [
      join(REPO_ROOT, "package.json"),
      join(REPO_ROOT, ".oxfmtrc.json"),
      ...collectFiles(SRC_DIR, isUiStyleOrSourceFile),
    ];
    expect(targets.length).toBeGreaterThan(50);

    const offenders = targets.flatMap((file) => {
      const source = readFileSync(file, "utf8");
      const rel = relPath(file);
      return LEFTOVER_PATTERNS.filter(({ pattern }) => pattern.test(source)).map(
        ({ label }) => `${rel}: ${label}`,
      );
    });
    expect(offenders).toEqual([]);
  });
});

describe("ADR-0004 — localized data-testid selectors", () => {
  it("pattern matches [data-testid=...] selector literals and spares comments and attributeFilter lists", () => {
    expect(DATA_TESTID_SELECTOR.test(stripComments(`const S = '[data-testid="Dropdown"]';`))).toBe(
      true,
    );
    expect(
      DATA_TESTID_SELECTOR.test(stripComments(`el.querySelector("[data-testid^='UserAvatar']")`)),
    ).toBe(true);
    expect(
      DATA_TESTID_SELECTOR.test(stripComments(`/** matches article[data-testid="tweet"] */`)),
    ).toBe(false);
    expect(
      DATA_TESTID_SELECTOR.test(stripComments(`attributeFilter: ["data-testid", "aria-pressed"]`)),
    ).toBe(false);
  });

  it("no non-test src/ file outside src/content/selectors.ts contains [data-testid= selector literals", () => {
    const files = collectFiles(SRC_DIR, isNonTestTsFile);
    expect(files.length).toBeGreaterThan(50);

    const offenders = files
      .filter((file) => relPath(file) !== "src/content/selectors.ts")
      .filter((file) => DATA_TESTID_SELECTOR.test(stripComments(readFileSync(file, "utf8"))))
      .map(relPath);
    expect(offenders).toEqual([]);
  });
});

describe("justified v8 ignore comments", () => {
  it("flags bare v8 ignore comments and spares justified directives and closing stop markers", () => {
    expect(findUnjustifiedV8Ignores("/* v8 ignore start */")).toEqual(["/* v8 ignore start */"]);
    expect(findUnjustifiedV8Ignores("/* v8 ignore next */")).toEqual(["/* v8 ignore next */"]);
    expect(findUnjustifiedV8Ignores("/* v8 ignore next 2 */")).toEqual(["/* v8 ignore next 2 */"]);
    expect(findUnjustifiedV8Ignores("// v8 ignore next --   ")).toEqual(["// v8 ignore next --"]);
    expect(findUnjustifiedV8Ignores("/* v8 ignore start -- exhaustive switch fallback */")).toEqual(
      [],
    );
    expect(findUnjustifiedV8Ignores("// v8 ignore next -- unreachable guard")).toEqual([]);
    expect(findUnjustifiedV8Ignores("/* v8 ignore stop */")).toEqual([]);
  });

  it("every v8 ignore comment in non-test src/ includes a non-empty justification", () => {
    const files = collectFiles(SRC_DIR, isNonTestTsFile);
    expect(files.length).toBeGreaterThan(50);

    const offenders = files.flatMap((file) => {
      const hits = findUnjustifiedV8Ignores(readFileSync(file, "utf8"));
      return hits.map((hit) => `${relPath(file)}: ${hit}`);
    });
    expect(offenders).toEqual([]);
  });
});
