// @ts-check
// Deep-module enforcement for dependency-cruiser.
//
// Each package under the packages root is a DEEP MODULE: a lot of behaviour
// behind a small interface. A package's PUBLIC SURFACE is its ENTRY POINTS —
// the files at the package root. Implementation lives in SUBFOLDERS and is
// private — by convention `lib/` for implementation and `tests/` for tests,
// though any subfolder is private. A package may expose several small entry
// points (index.ts, client.ts, server.ts, …) — prefer that over one giant
// barrel index.
//
// The only thing you should ever need to edit here is PACKAGES_ROOT.

/** Where packages live. One immediate child dir per package (flat, no nesting). */
const PACKAGES_ROOT = "src/packages";

// --- derived patterns (no need to edit) -------------------------------------
const R = PACKAGES_ROOT;
/**
 * A package's private internals: anything nested inside a package subfolder.
 * The package's root files are its entry points and are NOT matched here —
 * they stay importable from outside.
 */
const PACKAGE_INTERNALS = `^${R}/[^/]+/[^/]+/`;

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "entrypoint-boundary-from-app",
      comment:
        "App/root code may import a package's entry points (its root files), but nothing inside its subfolders.",
      severity: "error",
      from: { pathNot: `^${R}/` }, // importer is NOT inside any package
      to: { path: PACKAGE_INTERNALS },
    },
    {
      name: "entrypoint-boundary-across-packages",
      comment:
        "A package's own files import each other freely, but may reach OTHER packages only through their entry points — never their internals.",
      severity: "error",
      // importer is inside a package ($1), but is not a test file
      from: { path: `^${R}/([^/]+)/`, pathNot: `^${R}/[^/]+/tests/` },
      to: {
        path: PACKAGE_INTERNALS,
        pathNot: `^${R}/$1/`, // same package → intra-package freedom
      },
    },
    {
      name: "tests-through-entrypoints",
      comment:
        "A package's tests exercise it through its entry points like everyone else: they may import any package's entry points and their own tests/ fixtures, but never any package's internals — not even their own.",
      severity: "error",
      from: { path: `^${R}/([^/]+)/tests/` }, // a test file, in package $1
      to: {
        path: PACKAGE_INTERNALS,
        pathNot: `^${R}/$1/tests/`, // own tests/ fixtures → allowed
      },
    },
    {
      name: "tests-folder-is-private",
      comment:
        "A package's tests/ folder is reachable only from tests — nothing else may import fixtures.",
      severity: "error",
      from: { pathNot: `^${R}/[^/]+/tests/` }, // importer is not itself a test
      to: { path: `^${R}/[^/]+/tests/` },
    },
    {
      name: "no-circular",
      comment:
        "No dependency cycles. Scope to `^${R}/` if you want to allow cycles outside packages.",
      severity: "error",
      from: {},
      to: { circular: true },
    },

    // --- Layering (optional, off by default) ----------------------------------
    // Interface-hiding controls HOW you import (through the entry points).
    // Layering controls WHICH packages may depend on which. Add your own rules
    // here, e.g.:
    //
    // {
    //   name: "ui-may-not-depend-on-billing",
    //   severity: "error",
    //   from: { path: `^${R}/ui/` },
    //   to:   { path: `^${R}/billing/` },
    // },
    {
      name: "folders-is-headless",
      comment:
        "the folders package is the storage brain and nothing else — no Chrome API, no DOM, no x.com — so it stays drivable from a worker or a test with no browser underneath. The source guard in tests/regression bans a DIRECT reference; this bans reaching the page and worker trees TRANSITIVELY, e.g. through another package whose entry point pulls in the selector table.",
      severity: "error",
      from: { path: `^${R}/folders/` },
      to: { path: "^src/(?:content|background)/", reachable: true },
    },
    {
      name: "collections-store-worker-only",
      comment:
        "Collections storage (IndexedDB via folders/index.ts, Convex replica-client.ts, and any destination adapter package) is owned by the background worker alone. Content, options, popup, ui, and core talk to the worker protocol instead.",
      severity: "error",
      from: { path: "^src/(?:content|options|popup|ui|core)/" },
      to: {
        path: [`^${R}/folders/(?:index|replica-client)\\.ts$`, `^${R}/[^/]*destination[^/]*/`],
      },
    },
    {
      name: "core-layer-isolation",
      comment:
        "core sits below content, ui, background, popup, and options: it holds headless domain logic and must never reach up into page, worker, or UI layers.",
      severity: "error",
      from: { path: "^src/core/" },
      to: { path: "^src/(?:content|ui|background|popup|options)/" },
    },
    {
      name: "ui-layer-isolation",
      comment:
        "src/ui/ contains pure view components driven by props/core stores, never background/popup/options/content or domain/transport packages.",
      severity: "error",
      from: { path: "^src/ui/" },
      to: {
        path: [
          "^src/(?:background|popup|options|content)/",
          `^${R}/(?:folders|x-client|membership-store|tweet-read|tweet-actions)/`,
        ],
      },
    },
    {
      name: "background-layer-and-no-x-auth",
      comment:
        "The background service worker must not import surface/UI code, tweet/membership packages, or X auth/transport modules (only x-client/graphql-contract.ts and x-client/types.ts are allowed).",
      severity: "error",
      from: { path: "^src/background/" },
      to: {
        path: [
          "^src/(?:content|ui|popup|options)/",
          `^${R}/(?:tweet-read|tweet-actions|membership-store)/`,
          `^${R}/x-client/(?!graphql-contract\\.ts$|types\\.ts$)`,
        ],
      },
    },
    {
      name: "surfaces-no-direct-background",
      comment:
        "popup, options, and content surfaces communicate with the worker via messaging, never direct imports.",
      severity: "error",
      from: { path: "^src/(?:popup|options|content)/" },
      to: { path: "^src/background/" },
    },
    {
      name: "options-no-content",
      comment: "src/options/ must not import src/content/.",
      severity: "error",
      from: { path: "^src/options/" },
      to: { path: "^src/content/" },
    },
    {
      name: "content-no-x-transport-assembly",
      comment:
        "src/content/ consumes x-client through x-page-client.ts, graphql-ops.ts, and types.ts rather than assembling transport internals directly.",
      severity: "error",
      from: { path: "^src/content/" },
      to: { path: `^${R}/x-client/(?!x-page-client\\.ts$|graphql-ops\\.ts$|types\\.ts$)` },
    },
    {
      name: "tweet-read-is-account-free",
      comment:
        "tweet-read answers 'which post is this' from the article alone. Its durable capture is keyed by status id and nothing else, so the same article captures identically whichever X account the page is signed in as — the package may not reach a current-account, Owner or session module. ADDING an account-bearing module elsewhere? Add it to this `to` list, or the guard silently stops covering it.",
      severity: "error",
      from: { path: `^${R}/tweet-read/` },
      to: {
        path: ["^src/content/get-current-account", `^${R}/membership-store/`, `^${R}/x-client/`],
      },
    },
    {
      name: "single-convex-generated-gateway",
      comment:
        "Only replica-client.ts, convex-client.ts, and tests may import convex/_generated/ from src/.",
      severity: "error",
      from: {
        path: "^src/",
        pathNot: [
          `^${R}/folders/replica-client\\.ts$`,
          `^${R}/membership-store/convex-client\\.ts$`,
          "^src/tests/",
          "/tests/",
        ],
      },
      to: { path: "^convex/_generated/" },
    },
    {
      name: "picker-no-mutation-backends",
      comment: "List picker controller and UI must not import x-client mutation backends.",
      severity: "error",
      from: { path: "^src/(?:core/picker-controller\\.ts|ui/ListPicker\\.tsx)$" },
      to: {
        path: `^${R}/x-client/(?:rest-api|dom-api|graphql-api|factory|live|x-page-client)`,
      },
    },
    {
      name: "filter-display-only",
      comment:
        "Timeline filter modules are display-only and must not import x-client, membership-store, folders, or collections lifecycle code.",
      severity: "error",
      from: { path: "^src/(?:core/(?:filter-|timeline-filter)|content/filter-)" },
      to: {
        path: [
          `^${R}/(?:x-client|membership-store|folders)/`,
          "^src/background/data-lifecycle/collections",
        ],
      },
    },
    {
      name: "no-sw-dynamic-import",
      comment:
        "Chrome MV3 service workers forbid dynamic import(). Direct background imports are blocked here; transitive reachability from src/background/index.ts is also enforced by scripts/check-boundaries.ts.",
      severity: "error",
      from: { path: "^src/background/" },
      to: { dependencyTypes: ["dynamic-import"] },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsConfig: { fileName: "tsconfig.json" },
    // Track imports as written (before TS compiles type-only ones away), so
    // `import type` can't reach into a package's private subfolders either.
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      extensions: [".ts", ".tsx", ".js", ".jsx", ".json"],
    },
  },
};
