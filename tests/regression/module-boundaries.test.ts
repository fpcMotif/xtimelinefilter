import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkBoundaries } from "../../scripts/check-boundaries";

function checkVirtual(entries: Record<string, string>) {
  return checkBoundaries({ files: new Map(Object.entries(entries)) });
}

function rulesFrom(entries: Record<string, string>): string[] {
  return checkVirtual(entries).violations.map((v) => v.rule);
}

describe("module-boundaries synthetic rule coverage", () => {
  it("1. entrypoint-boundary-from-app: blocks non-package imports of package subfolders (runtime and type-only)", () => {
    expect(
      rulesFrom({
        "src/core/consumer.ts":
          'import { secret } from "@/packages/folders/lib/secret";\nvoid secret;',
        "src/packages/folders/lib/secret.ts": "export const secret = 1;",
      }),
    ).toContain("entrypoint-boundary-from-app");

    expect(
      rulesFrom({
        "src/core/consumer.ts":
          'import type { Secret } from "@/packages/folders/lib/secret";\nexport type S = Secret;',
        "src/packages/folders/lib/secret.ts": "export interface Secret { id: string }",
      }),
    ).toContain("entrypoint-boundary-from-app");

    // Package root entry point is allowed
    expect(
      rulesFrom({
        "src/core/consumer.ts":
          'import type { FolderId } from "@/packages/folders/ids";\nexport type F = FolderId;',
        "src/packages/folders/ids.ts": "export type FolderId = string;",
      }),
    ).toEqual([]);
  });

  it("2. entrypoint-boundary-across-packages: blocks cross-package subfolder imports while allowing intra-package imports", () => {
    expect(
      rulesFrom({
        "src/packages/folders/index.ts":
          'import { helper } from "@/packages/x-client/lib/helper";\nvoid helper;',
        "src/packages/x-client/lib/helper.ts": "export const helper = 1;",
      }),
    ).toContain("entrypoint-boundary-across-packages");

    // Intra-package subfolder import is allowed
    expect(
      rulesFrom({
        "src/packages/folders/index.ts":
          'import { helper } from "./lib/helper";\nexport const v = helper;',
        "src/packages/folders/lib/helper.ts": "export const helper = 1;",
      }),
    ).toEqual([]);
  });

  it("3. tests-through-entrypoints: blocks package tests from importing package lib/ while allowing own tests/ fixtures", () => {
    expect(
      rulesFrom({
        "src/packages/folders/tests/store.test.ts":
          'import { helper } from "../lib/helper";\nvoid helper;',
        "src/packages/folders/lib/helper.ts": "export const helper = 1;",
      }),
    ).toContain("tests-through-entrypoints");

    // Own tests/ fixtures are allowed
    expect(
      rulesFrom({
        "src/packages/folders/tests/store.test.ts":
          'import { fixture } from "./fixture";\nvoid fixture;',
        "src/packages/folders/tests/fixture.ts": "export const fixture = 1;",
      }),
    ).toEqual([]);
  });

  it("4. tests-folder-is-private: blocks non-test files from importing a package's tests/ folder", () => {
    expect(
      rulesFrom({
        "src/core/util.ts":
          'import { fixture } from "@/packages/folders/tests/fixture";\nvoid fixture;',
        "src/packages/folders/tests/fixture.ts": "export const fixture = 1;",
      }),
    ).toContain("tests-folder-is-private");
  });

  it("5. no-circular: catches direct, multi-hop, and type-only cycles", () => {
    expect(
      rulesFrom({
        "src/core/a.ts": 'import { b } from "./b";\nexport const a = b;',
        "src/core/b.ts": 'import { a } from "./a";\nexport const b = a;',
      }),
    ).toContain("no-circular");

    expect(
      rulesFrom({
        "src/core/a.ts": 'import type { B } from "./b";\nexport interface A { b?: B }',
        "src/core/b.ts": 'import type { A } from "./a";\nexport interface B { a?: A }',
      }),
    ).toContain("no-circular");
  });

  it("6. folders-is-headless: catches transitive reachability from folders into content or background", () => {
    expect(
      rulesFrom({
        "src/packages/folders/ids.ts":
          'import { bridge } from "@/core/bridge";\nexport const x = bridge;',
        "src/core/bridge.ts":
          'import { sel } from "@/content/selectors";\nexport const bridge = sel;',
        "src/content/selectors.ts": 'export const sel = "article";',
      }),
    ).toContain("folders-is-headless");

    expect(
      rulesFrom({
        "src/packages/folders/ids.ts":
          'import { bg } from "@/background/lifecycle";\nexport const x = bg;',
        "src/background/lifecycle.ts": "export const bg = 1;",
      }),
    ).toContain("folders-is-headless");
  });

  it("7. collections-store-worker-only: blocks folders/index.ts, replica-client.ts, and destination packages outside background", () => {
    expect(
      rulesFrom({
        "src/popup/PopupApp.tsx":
          'import { createStore } from "@/packages/folders";\nvoid createStore;',
        "src/packages/folders/index.ts": "export const createStore = () => ({});",
      }),
    ).toContain("collections-store-worker-only");

    expect(
      rulesFrom({
        "src/content/collections-client.ts":
          'import { client } from "@/packages/folders/replica-client";\nvoid client;',
        "src/packages/folders/replica-client.ts": "export const client = {};",
      }),
    ).toContain("collections-store-worker-only");

    expect(
      rulesFrom({
        "src/options/FoldersOptions.tsx":
          'import { sync } from "@/packages/notion-destination/index";\nvoid sync;',
        "src/packages/notion-destination/index.ts": "export const sync = () => {};",
      }),
    ).toContain("collections-store-worker-only");

    // Background worker is allowed to open collections store
    expect(
      rulesFrom({
        "src/background/data-lifecycle/collections.ts":
          'import { createStore } from "@/packages/folders";\nexport const s = createStore;',
        "src/packages/folders/index.ts": "export const createStore = () => ({});",
      }),
    ).toEqual([]);
  });

  it("8. core-layer-isolation: blocks src/core/ from importing content, ui, background, popup, or options", () => {
    for (const target of [
      "src/content/route.ts",
      "src/ui/Toast.tsx",
      "src/background/lifecycle.ts",
      "src/popup/PopupApp.tsx",
      "src/options/OptionsApp.tsx",
    ]) {
      const specifier = `@/${target.slice("src/".length).replace(/\.(ts|tsx)$/, "")}`;
      expect(
        rulesFrom({
          "src/core/example.ts": `import type { X } from "${specifier}";\nexport type Y = X;`,
          [target]: "export interface X { ok: boolean }",
        }),
        `expected core-layer-isolation for ${target}`,
      ).toContain("core-layer-isolation");
    }
  });

  it("9. ui-layer-isolation: blocks src/ui/ from importing surfaces or domain/transport packages", () => {
    expect(
      rulesFrom({
        "src/ui/ActionBar.tsx": 'import { state } from "@/content/app-state";\nvoid state;',
        "src/content/app-state.ts": "export const state = {};",
      }),
    ).toContain("ui-layer-isolation");

    expect(
      rulesFrom({
        "src/ui/FolderPicker.tsx":
          'import type { Folder } from "@/packages/folders/types";\nexport type F = Folder;',
        "src/packages/folders/types.ts": "export interface Folder { id: string }",
      }),
    ).toContain("ui-layer-isolation");
  });

  it("10. background-layer-and-no-x-auth: blocks surface, tweet/membership, and non-contract x-client imports while allowing graphql-contract and types", () => {
    expect(
      rulesFrom({
        "src/background/index.ts": 'import { auth } from "@/packages/x-client/auth";\nvoid auth;',
        "src/packages/x-client/auth.ts": "export const auth = () => {};",
      }),
    ).toContain("background-layer-and-no-x-auth");

    expect(
      rulesFrom({
        "src/background/index.ts": 'import { read } from "@/packages/tweet-read";\nvoid read;',
        "src/packages/tweet-read/index.ts": "export const read = () => {};",
      }),
    ).toContain("background-layer-and-no-x-auth");

    // graphql-contract.ts and types.ts are explicitly allowed
    expect(
      rulesFrom({
        "src/background/index.ts":
          'import { OPS } from "@/packages/x-client/graphql-contract";\nimport type { XList } from "@/packages/x-client/types";\nexport const x: XList | undefined = undefined;\nvoid OPS;',
        "src/packages/x-client/graphql-contract.ts": "export const OPS = [];",
        "src/packages/x-client/types.ts": "export interface XList { id: string }",
      }),
    ).toEqual([]);
  });

  it("11. surfaces-no-direct-background: blocks popup, options, and content from importing src/background/", () => {
    for (const surface of [
      "src/popup/PopupApp.tsx",
      "src/options/OptionsApp.tsx",
      "src/content/main.tsx",
    ]) {
      expect(
        rulesFrom({
          [surface]: 'import { queue } from "@/background/storage-queue";\nvoid queue;',
          "src/background/storage-queue.ts": "export const queue = {};",
        }),
        `expected surfaces-no-direct-background for ${surface}`,
      ).toContain("surfaces-no-direct-background");
    }
  });

  it("12. options-no-content: blocks src/options/ from importing src/content/", () => {
    expect(
      rulesFrom({
        "src/options/OptionsApp.tsx": 'import { bind } from "@/content/keyboard";\nvoid bind;',
        "src/content/keyboard.ts": "export const bind = () => {};",
      }),
    ).toContain("options-no-content");
  });

  it("13. content-no-x-transport-assembly: blocks raw x-client transport modules in content while allowing x-page-client, graphql-ops, and types", () => {
    expect(
      rulesFrom({
        "src/content/main.tsx":
          'import { createClient } from "@/packages/x-client/factory";\nvoid createClient;',
        "src/packages/x-client/factory.ts": "export const createClient = () => ({});",
      }),
    ).toContain("content-no-x-transport-assembly");

    expect(
      rulesFrom({
        "src/content/main.tsx":
          'import { createPageClient } from "@/packages/x-client/x-page-client";\nimport { ops } from "@/packages/x-client/graphql-ops";\nimport type { XList } from "@/packages/x-client/types";\nexport type L = XList;\nvoid createPageClient;\nvoid ops;',
        "src/packages/x-client/x-page-client.ts": "export const createPageClient = () => ({});",
        "src/packages/x-client/graphql-ops.ts": "export const ops = {};",
        "src/packages/x-client/types.ts": "export interface XList { id: string }",
      }),
    ).toEqual([]);
  });

  it("14. tweet-read-is-account-free: blocks account/session/x-client dependencies in tweet-read", () => {
    expect(
      rulesFrom({
        "src/packages/tweet-read/index.ts":
          'import { getAccount } from "@/content/get-current-account";\nvoid getAccount;',
        "src/content/get-current-account.ts": "export const getAccount = () => null;",
      }),
    ).toContain("tweet-read-is-account-free");

    expect(
      rulesFrom({
        "src/packages/tweet-read/index.ts":
          'import { store } from "@/packages/membership-store";\nvoid store;',
        "src/packages/membership-store/index.ts": "export const store = {};",
      }),
    ).toContain("tweet-read-is-account-free");
  });

  it("15. single-convex-generated-gateway: blocks convex/_generated imports outside the two gateways and tests", () => {
    expect(
      rulesFrom({
        "src/packages/folders/convex-replica.ts":
          'import { api } from "../../../convex/_generated/api";\nvoid api;',
      }),
    ).toContain("single-convex-generated-gateway");

    // The two gateways and package tests are allowed
    expect(
      rulesFrom({
        "src/packages/folders/replica-client.ts":
          'import { api } from "../../../convex/_generated/api";\nexport const ref = api;',
        "src/packages/membership-store/convex-client.ts":
          'import { api } from "../../../convex/_generated/api";\nexport const ref = api;',
        "src/packages/membership-store/tests/convex-client.test.ts":
          'import { api } from "../../../../convex/_generated/api";\nvoid api;',
      }),
    ).toEqual([]);
  });

  it("16. picker-no-mutation-backends: blocks mutation backends in picker-controller.ts and ListPicker.tsx", () => {
    expect(
      rulesFrom({
        "src/core/picker-controller.ts":
          'import { rest } from "@/packages/x-client/rest-api";\nvoid rest;',
        "src/packages/x-client/rest-api.ts": "export const rest = {};",
      }),
    ).toContain("picker-no-mutation-backends");

    expect(
      rulesFrom({
        "src/ui/ListPicker.tsx":
          'import { client } from "@/packages/x-client/x-page-client";\nvoid client;',
        "src/packages/x-client/x-page-client.ts": "export const client = {};",
      }),
    ).toContain("picker-no-mutation-backends");
  });

  it("17. filter-display-only: blocks x-client, membership-store, folders, and collections in filter modules", () => {
    expect(
      rulesFrom({
        "src/core/filter-domain.ts":
          'import { store } from "@/packages/folders/types";\nvoid store;',
        "src/packages/folders/types.ts": "export const store = {};",
      }),
    ).toContain("filter-display-only");

    expect(
      rulesFrom({
        "src/core/timeline-filter.ts":
          'import { api } from "@/packages/x-client/types";\nvoid api;',
        "src/packages/x-client/types.ts": "export const api = {};",
      }),
    ).toContain("filter-display-only");

    expect(
      rulesFrom({
        "src/content/filter-feature.ts":
          'import { collections } from "@/background/data-lifecycle/collections";\nvoid collections;',
        "src/background/data-lifecycle/collections.ts": "export const collections = {};",
      }),
    ).toContain("filter-display-only");
  });

  it("18. no-sw-dynamic-import: blocks direct, transitive, and non-literal dynamic imports in SW code while sparing comments and type-only import()", () => {
    // Direct dynamic import in src/background/
    expect(
      rulesFrom({
        "src/background/index.ts": 'export async function load() { return import("./lazy"); }',
        "src/background/lazy.ts": "export const lazy = 1;",
      }),
    ).toContain("no-sw-dynamic-import");

    // Transitive dynamic import in src/ reachable from src/background/index.ts
    expect(
      rulesFrom({
        "src/background/index.ts": 'import { boot } from "@/core/boot";\nvoid boot();',
        "src/core/boot.ts": 'export async function boot() { return import("./lazy"); }',
        "src/core/lazy.ts": "export const lazy = 1;",
      }),
    ).toContain("no-sw-dynamic-import");

    // Non-literal dynamic import(specifier) reachable from SW
    expect(
      rulesFrom({
        "src/background/index.ts": 'import { load } from "@/core/loader";\nvoid load("./a");',
        "src/core/loader.ts": "export async function load(spec: string) { return import(spec); }",
      }),
    ).toContain("no-sw-dynamic-import");

    // Comments, strings, and TS `import("...").Type` do not trigger false positives
    expect(
      rulesFrom({
        "src/background/index.ts": [
          '// Chrome MV3 forbids dynamic import("./bad") in service workers',
          'export type Helper = import("../core/helper").Helper;',
          'export const note = "import(\\"./bad\\")";',
        ].join("\n"),
        "src/core/helper.ts": "export interface Helper { ok: boolean }",
      }),
    ).toEqual([]);
  });

  it("parses JSX apostrophes, comments, strings, and export type re-exports cleanly", () => {
    // JSX apostrophe must not swallow subsequent forbidden import
    expect(
      rulesFrom({
        "src/ui/Panel.tsx": [
          "export function Panel() { return <p>Don't break parser</p>; }",
          'export type { Bad } from "@/content/route";',
        ].join("\n"),
        "src/content/route.ts": "export interface Bad { x: number }",
      }),
    ).toContain("ui-layer-isolation");

    // Sample import strings and comments must not trigger violations
    expect(
      rulesFrom({
        "src/core/doc-sample.ts": [
          '// import { bad } from "@/content/route";',
          '/* export type { Bad } from "@/ui/Toast"; */',
          "export const example = 'import { bad } from \"@/content/route\"';",
          'export const tpl = `import type { Bad } from "@/ui/Toast"`;',
        ].join("\n"),
        "src/content/route.ts": "export const bad = 1;",
        "src/ui/Toast.tsx": "export interface Bad { x: number }",
      }),
    ).toEqual([]);
  });

  it("guards the guard: fails when scanning an empty directory with default minimum file count", () => {
    const emptyDir = mkdtempSync(join(tmpdir(), "boundaries-empty-"));
    try {
      const result = checkBoundaries({ rootDir: emptyDir });
      expect(result.scannedFileCount).toBe(0);
      expect(result.violations.map((v) => v.rule)).toContain("minimum-scanned-files");
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});

describe("repository module boundaries", () => {
  it("scans more than 250 files and has zero boundary violations", () => {
    const result = checkBoundaries();
    expect(result.scannedFileCount).toBeGreaterThan(250);
    expect(result.violations).toEqual([]);
  });
});
