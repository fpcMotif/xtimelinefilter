import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { present } from "@/core/narrow";

/**
 * The published theme contract: `--faint` is the dimmest text color Lasso ships,
 * and it lands on `--background`, `--card`, `--popover`, and `--secondary`
 * surfaces across popup and options. WCAG 2.1 AA requires 4.5:1 for the small
 * text (10–13px) that uses it — in BOTH color schemes, since dark is driven by
 * prefers-color-scheme and the user's OS picks the scheme.
 *
 * This guards the token values themselves so a palette tweak fails here in
 * milliseconds instead of waiting for the browser-level axe audit.
 */

const AA_NORMAL_TEXT = 4.5;
const AA_LARGE_OR_UI = 3.0;
/** Standard rounding tolerance for 3-decimal OKLCH tokens sitting on the sRGB gamut edge. */
const SRGB_GAMUT_EPSILON = 0.005;

type Oklch = { l: number; c: number; h: number };
type LinearRgb = { r: number; g: number; b: number };

/** Convert an OKLCH color to linear sRGB (OKLab → LMS → linear sRGB). */
function oklchToLinearRgb({ l, c, h }: Oklch): LinearRgb {
  const radians = (h * Math.PI) / 180;
  const a = c * Math.cos(radians);
  const b = c * Math.sin(radians);
  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b;
  const L = l_ ** 3;
  const M = m_ ** 3;
  const S = s_ ** 3;
  return {
    r: 4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
    g: -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
    b: -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S,
  };
}

/** Relative luminance of an oklch color (OKLab → linear sRGB → Y). */
function luminance(color: Oklch): number {
  const { r, g, b } = oklchToLinearRgb(color);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(first: Oklch, second: Oklch): number {
  const y1 = luminance(first);
  const y2 = luminance(second);
  return (Math.max(y1, y2) + 0.05) / (Math.min(y1, y2) + 0.05);
}

const css = readFileSync(resolve(process.cwd(), "src/ui/styles.css"), "utf8");

/** The declarations of one scheme's :root block (light is top-level, dark lives in the media query). */
function schemeDeclarations(scheme: "light" | "dark"): string {
  if (scheme === "dark") {
    const dark = css.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]*)\}/);
    if (!dark) throw new Error("dark :root block not found in styles.css");
    return present(dark[1]);
  }
  const light = css.match(/^:root\s*\{([^}]*)\}/m);
  if (!light) throw new Error("light :root block not found in styles.css");
  return present(light[1]);
}

/** High-contrast override declarations for both `:host([data-hc])` and `:root[data-hc]`. */
function highContrastDeclarations(scheme: "light" | "dark"): { host: string; root: string } {
  if (scheme === "dark") {
    const match = css.match(
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:host\(\[data-hc\]\)\s*\{([^}]*)\}\s*:root\[data-hc\]\s*\{([^}]*)\}/,
    );
    if (!match) throw new Error("dark [data-hc] blocks not found in styles.css");
    return { host: present(match[1]), root: present(match[2]) };
  }
  const host = css.match(/:host\(\[data-hc\]\)\s*\{([^}]*)\}/);
  const root = css.match(/^:root\[data-hc\]\s*\{([^}]*)\}/m);
  if (!host || !root) throw new Error("light [data-hc] blocks not found in styles.css");
  return { host: present(host[1]), root: present(root[1]) };
}

function parseOklchCoords(raw: string): Oklch {
  const [coords] = raw.split("/");
  const [l, c, h] = present(coords).trim().split(/\s+/).map(Number);
  return { l: present(l), c: present(c), h: present(h) };
}

function token(declarations: string, name: string): Oklch {
  const match = declarations.match(new RegExp(`--${name}:\\s*oklch\\(([^)]+)\\)`));
  if (!match) throw new Error(`--${name} not declared as oklch`);
  return parseOklchCoords(present(match[1]));
}

const SURFACES = ["background", "card", "popover", "secondary"] as const;
const NORMAL_TEXT_TOKENS = ["foreground", "muted-foreground", "faint", "success"] as const;

describe("theme tokens — WCAG 2.1 AA contrast across light, dark, and [data-hc]", () => {
  for (const scheme of ["light", "dark"] as const) {
    it(`--faint clears WCAG AA on every surface it lands on (${scheme} scheme)`, () => {
      const declarations = schemeDeclarations(scheme);
      const faint = token(declarations, "faint");
      for (const surface of SURFACES) {
        const ratio = contrastRatio(faint, token(declarations, surface));
        expect(
          ratio,
          `${scheme} --faint on --${surface} is ${ratio.toFixed(2)}:1, below AA ${AA_NORMAL_TEXT}:1`,
        ).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
      }
    });

    it(`--foreground, --muted-foreground, and --success clear WCAG AA 4.5:1 on every surface (${scheme} scheme)`, () => {
      const declarations = schemeDeclarations(scheme);
      for (const fgName of NORMAL_TEXT_TOKENS) {
        const fg = token(declarations, fgName);
        for (const surface of SURFACES) {
          const ratio = contrastRatio(fg, token(declarations, surface));
          expect(
            ratio,
            `${scheme} --${fgName} on --${surface} is ${ratio.toFixed(2)}:1, below AA ${AA_NORMAL_TEXT}:1`,
          ).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
        }
      }
    });

    it(`--destructive clears WCAG AA thresholds on every surface (${scheme} scheme)`, () => {
      const declarations = schemeDeclarations(scheme);
      const destructive = token(declarations, "destructive");
      for (const surface of SURFACES) {
        // Dark destructive clears 4.5:1 everywhere; light destructive clears 4.5:1 on
        // card/popover and 3.0:1 (WCAG AA UI/large text) on tinted background/secondary.
        const minRatio =
          scheme === "dark" || surface === "card" || surface === "popover"
            ? AA_NORMAL_TEXT
            : AA_LARGE_OR_UI;
        const ratio = contrastRatio(destructive, token(declarations, surface));
        expect(
          ratio,
          `${scheme} --destructive on --${surface} is ${ratio.toFixed(2)}:1, below ${minRatio}:1`,
        ).toBeGreaterThanOrEqual(minRatio);
      }
    });

    it(`--primary-foreground on --primary clears default and [data-hc] contrast targets (${scheme} scheme)`, () => {
      const declarations = schemeDeclarations(scheme);
      const primaryFg = token(declarations, "primary-foreground");
      const defaultPrimary = token(declarations, "primary");
      const defaultRatio = contrastRatio(primaryFg, defaultPrimary);

      // Default light amber clears AA UI/large (3:1); dark amber clears AA normal text (4.5:1).
      const defaultFloor = scheme === "dark" ? AA_NORMAL_TEXT : AA_LARGE_OR_UI;
      expect(
        defaultRatio,
        `${scheme} --primary-foreground on --primary is ${defaultRatio.toFixed(2)}:1, below ${defaultFloor}:1`,
      ).toBeGreaterThanOrEqual(defaultFloor);

      // High-contrast mode ([data-hc]) must clear AA normal text (4.5:1) and strictly beat
      // the default primary fill in BOTH :host([data-hc]) (Shadow DOM) and :root[data-hc] (pages).
      const hc = highContrastDeclarations(scheme);
      const hcHostPrimary = token(hc.host, "primary");
      const hcRootPrimary = token(hc.root, "primary");
      expect(hcHostPrimary).toEqual(hcRootPrimary);
      expect(token(hc.host, "ring")).toEqual(token(hc.root, "ring"));

      const hcRatio = contrastRatio(primaryFg, hcHostPrimary);
      expect(
        hcRatio,
        `${scheme} [data-hc] --primary-foreground on --primary is ${hcRatio.toFixed(2)}:1, below AA ${AA_NORMAL_TEXT}:1`,
      ).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
      expect(hcRatio).toBeGreaterThan(defaultRatio);
    });
  }
});

describe("theme tokens — oklch() sRGB gamut safety", () => {
  it("flags an out-of-gamut P3 color so the gamut check is non-vacuous", () => {
    const outOfGamut = oklchToLinearRgb({ l: 0.7, c: 0.25, h: 145 });
    const minChannel = Math.min(outOfGamut.r, outOfGamut.g, outOfGamut.b);
    expect(minChannel).toBeLessThan(-SRGB_GAMUT_EPSILON);
  });

  it("every oklch() declaration in src/ui/styles.css maps inside the sRGB gamut", () => {
    const matches = [...css.matchAll(/oklch\(([^)]+)\)/g)];
    expect(matches.length).toBeGreaterThan(20);

    for (const match of matches) {
      const raw = present(match[1]);
      const rgb = oklchToLinearRgb(parseOklchCoords(raw));
      for (const [channel, value] of [
        ["r", rgb.r],
        ["g", rgb.g],
        ["b", rgb.b],
      ] as const) {
        expect(
          value,
          `oklch(${raw}) channel ${channel}=${value.toFixed(4)} falls below sRGB gamut`,
        ).toBeGreaterThanOrEqual(-SRGB_GAMUT_EPSILON);
        expect(
          value,
          `oklch(${raw}) channel ${channel}=${value.toFixed(4)} exceeds sRGB gamut`,
        ).toBeLessThanOrEqual(1 + SRGB_GAMUT_EPSILON);
      }
    }
  });
});
