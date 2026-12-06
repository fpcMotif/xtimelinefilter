import { describe, expect, it, vi } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// `@crxjs/vite-plugin`'s `defineManifest` is an identity helper, but importing
// the package eagerly pulls in Vite's Node bundle (which breaks in sequential
// Bun runs after `vi.resetModules()`). Stubbing the identity helper lets us
// import `src/manifest.config.ts` directly in both parallel and sequential runs.
vi.mock("@crxjs/vite-plugin", () => ({
  defineManifest: (manifest: unknown) => manifest,
}));

import manifestExport from "@/manifest.config";

const REPO_ROOT = join(__dirname, "../..");
const SELF_REL_PATH = "tests/regression/doc-hygiene.test.ts";

const SCAN_DIRS = ["src", "tests", "scripts", "docs"] as const;
const TEXT_EXT_RE = /\.(?:ts|tsx|js|mjs|cjs|md|json|css|html|txt)$/i;

const PRUNED_DOC_REFS: readonly string[] = [
  "GLOSSARY.md",
  "MISSION.md",
  "RESOURCES.md",
  "ARCHITECTURE.md",
  "docs/adr/",
  "docs/research/",
  "docs/superpowers/",
  "docs/state-machines.md",
  "unit-test-design.md",
  "verify-filter-dom.md",
  "verify-capture-dom.md",
  "verify-filter-virtualization-dom.md",
  "verify-folder-save-gestures.md",
  "src/packages/README.md",
];

function isManifestV3(value: unknown): value is chrome.runtime.ManifestV3 {
  return (
    typeof value === "object" && value !== null && Reflect.get(value, "manifest_version") === 3
  );
}

function collectTextFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) return collectTextFiles(fullPath);
    return TEXT_EXT_RE.test(entry.name) ? [fullPath] : [];
  });
}

describe("doc hygiene invariants", () => {
  it("keeps docs/store-listing.md in lockstep with manifest name and description", () => {
    expect(isManifestV3(manifestExport)).toBe(true);
    if (!isManifestV3(manifestExport)) return;

    const { name, description } = manifestExport;
    expect(typeof name).toBe("string");
    expect(name.length).toBeGreaterThan(0);
    expect(typeof description).toBe("string");
    expect((description ?? "").length).toBeGreaterThan(0);

    const storeListing = readFileSync(join(REPO_ROOT, "docs/store-listing.md"), "utf8");
    expect(storeListing).toContain(name);
    if (description) {
      expect(storeListing).toContain(description);
    }
  });

  it("contains zero broken references to pruned docs across src/, tests/, scripts/, and docs/", () => {
    const files = SCAN_DIRS.flatMap((dir) => collectTextFiles(join(REPO_ROOT, dir))).filter(
      (file) => relative(REPO_ROOT, file).replaceAll("\\", "/") !== SELF_REL_PATH,
    );

    // Guard the guard: ensure every scanned tree contributes files.
    expect(files.length).toBeGreaterThan(50);

    const offenders: string[] = [];
    for (const file of files) {
      const rel = relative(REPO_ROOT, file).replaceAll("\\", "/");
      const content = readFileSync(file, "utf8");
      for (const ref of PRUNED_DOC_REFS) {
        if (content.includes(ref)) {
          offenders.push(`${rel}: ${ref}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it("enforces minimal agent-facing text budget (AGENTS.md <= 512 bytes and no .agents/skills)", () => {
    const agentsPath = join(REPO_ROOT, "AGENTS.md");
    expect(existsSync(agentsPath)).toBe(true);
    expect(statSync(agentsPath).size).toBeLessThanOrEqual(512);
    expect(existsSync(join(REPO_ROOT, ".agents", "skills"))).toBe(false);
  });
});
