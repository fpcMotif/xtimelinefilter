import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Transpiler } from "bun";

export interface CheckBoundariesOptions {
  rootDir?: string;
  files?: Map<string, string>;
  minScannedFiles?: number;
}

export interface BoundaryViolation {
  rule: string;
  from: string;
  to?: string;
  via?: string[];
  message: string;
}

export interface CheckBoundariesResult {
  scannedFileCount: number;
  violations: BoundaryViolation[];
}

interface ExtractedImport {
  specifier: string;
  isDynamic: boolean;
  isRuntime: boolean;
}

interface ExtractedFileImports {
  imports: ExtractedImport[];
  dynamicImports: string[];
}

interface Token {
  kind: "ident" | "string" | "punct" | "other";
  value: string;
}

type TranspilerLoader = "ts" | "tsx" | "js" | "jsx";

const SCAN_ROOTS = ["src", "tests", "convex", "e2e", "scripts"] as const;
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"] as const;
const SOURCE_EXTENSION_SET = new Set<string>(SOURCE_EXTENSIONS);
const EXCLUDED_DIR_NAMES = new Set<string>(["node_modules", "dist", "reference"]);
const DEFAULT_MIN_SCANNED_FILES = 250;

const DEFAULT_ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const TRANSPILERS: Record<TranspilerLoader, Transpiler> = {
  ts: new Transpiler({ loader: "ts" }),
  tsx: new Transpiler({ loader: "tsx" }),
  js: new Transpiler({ loader: "js" }),
  jsx: new Transpiler({ loader: "jsx" }),
};

const REGEX_PRECEDING_KEYWORDS = new Set<string>([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "of",
  "yield",
  "await",
  "else",
  "do",
  "new",
]);

const REGEX_PRECEDING_PUNCT = new Set<string>([
  "=",
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "!",
  "?",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  ">",
]);

function loaderForFile(filePath: string): TranspilerLoader {
  const ext = extname(filePath);
  switch (ext) {
    case ".tsx":
      return "tsx";
    case ".jsx":
      return "jsx";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "js";
    default:
      return "ts";
  }
}

function normalizePosixPath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//, "");
}

function isExcludedPath(relPath: string): boolean {
  const normalized = normalizePosixPath(relPath);
  if (normalized === "convex/_generated" || normalized.startsWith("convex/_generated/")) {
    return true;
  }
  const parts = normalized.split("/");
  return parts.some((part) => EXCLUDED_DIR_NAMES.has(part));
}

function isSupportedSourceFile(relPath: string): boolean {
  return SOURCE_EXTENSION_SET.has(extname(relPath));
}

function collectFilesFromDisk(rootDir: string): Map<string, string> {
  const files = new Map<string, string>();

  function walk(absDir: string): void {
    const entries = readdirSync(absDir, { withFileTypes: true });
    for (const entry of entries) {
      const absPath = join(absDir, entry.name);
      const relPath = normalizePosixPath(relative(rootDir, absPath));
      if (isExcludedPath(relPath)) continue;
      if (entry.isDirectory()) {
        walk(absPath);
      } else if (entry.isFile() && isSupportedSourceFile(relPath)) {
        files.set(relPath, readFileSync(absPath, "utf8"));
      }
    }
  }

  for (const scanRoot of SCAN_ROOTS) {
    const absRoot = join(rootDir, scanRoot);
    if (existsSync(absRoot)) {
      walk(absRoot);
    }
  }

  return files;
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function canStartRegex(prevToken: Token | undefined): boolean {
  if (!prevToken) return true;
  if (prevToken.kind === "ident") return REGEX_PRECEDING_KEYWORDS.has(prevToken.value);
  if (prevToken.kind === "punct") return REGEX_PRECEDING_PUNCT.has(prevToken.value);
  return false;
}

/**
 * Comment- and string-aware tokenizer for JS/TS/JSX/TSX.
 *
 * Comments (`//` and `/* ... *\/`) are discarded and string/template/regex
 * contents are kept opaque so sample import strings in tests or comments can
 * never trigger false positives. Single- and double-quoted strings reset on
 * unescaped newlines so apostrophes in JSX text (`Don't`) never swallow code.
 */
function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];
    if (ch === undefined) break;

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }

    const next = source[i + 1];

    // Single-line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }

    // Multi-line comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i = Math.min(i + 2, len);
      continue;
    }

    // Regex literal
    if (ch === "/" && canStartRegex(tokens[tokens.length - 1])) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len) {
        const rc = source[j];
        if (rc === "\n" || rc === "\r") break;
        if (rc === "\\") {
          j += 2;
          continue;
        }
        if (rc === "[") {
          inClass = true;
        } else if (rc === "]") {
          inClass = false;
        } else if (rc === "/" && !inClass) {
          j += 1;
          while (j < len && isIdentPart(source.charCodeAt(j))) j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        tokens.push({ kind: "other", value: source.slice(i, j) });
        i = j;
        continue;
      }
    }

    // Single- or double-quoted string literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      let value = "";
      let closed = false;
      while (j < len) {
        const sc = source[j];
        if (sc === "\n" || sc === "\r") break;
        if (sc === "\\") {
          const escaped = source[j + 1];
          if (escaped === undefined) break;
          value += escaped;
          j += 2;
          continue;
        }
        if (sc === quote) {
          closed = true;
          j += 1;
          break;
        }
        if (sc !== undefined) value += sc;
        j += 1;
      }
      if (closed) {
        tokens.push({ kind: "string", value });
        i = j;
      } else {
        // Unterminated on line (e.g. apostrophe in JSX text): treat as punctuation
        tokens.push({ kind: "punct", value: ch });
        i += 1;
      }
      continue;
    }

    // Template literal (tracks nested `${ ... }` expressions)
    if (ch === "`") {
      let j = i + 1;
      let simpleValue = "";
      let isSimple = true;
      let exprDepth = 0;
      while (j < len) {
        const tc = source[j];
        if (tc === "\\") {
          if (isSimple && source[j + 1] !== undefined) simpleValue += source[j + 1];
          j += 2;
          continue;
        }
        if (exprDepth === 0) {
          if (tc === "`") {
            j += 1;
            break;
          }
          if (tc === "$" && source[j + 1] === "{") {
            isSimple = false;
            exprDepth = 1;
            j += 2;
            continue;
          }
          if (isSimple && tc !== undefined) simpleValue += tc;
          j += 1;
        } else {
          if (tc === "{") {
            exprDepth += 1;
          } else if (tc === "}") {
            exprDepth -= 1;
          } else if (tc === '"' || tc === "'") {
            const innerQuote = tc;
            j += 1;
            while (j < len && source[j] !== innerQuote && source[j] !== "\n") {
              if (source[j] === "\\") j += 2;
              else j += 1;
            }
          }
          j += 1;
        }
      }
      tokens.push(isSimple ? { kind: "string", value: simpleValue } : { kind: "other", value: "" });
      i = j;
      continue;
    }

    // Identifier / keyword
    const code = source.charCodeAt(i);
    if (isIdentStart(code)) {
      let j = i + 1;
      while (j < len && isIdentPart(source.charCodeAt(j))) j += 1;
      tokens.push({ kind: "ident", value: source.slice(i, j) });
      i = j;
      continue;
    }

    tokens.push({ kind: "punct", value: ch });
    i += 1;
  }

  return tokens;
}

function skipBraceGroup(tokens: Token[], openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok?.kind === "punct" && tok.value === "{") {
      depth += 1;
    } else if (tok?.kind === "punct" && tok.value === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

function matchFromSpecifier(tokens: Token[], index: number): string | null {
  const fromTok = tokens[index];
  const specTok = tokens[index + 1];
  if (fromTok?.kind === "ident" && fromTok.value === "from" && specTok?.kind === "string") {
    return specTok.value;
  }
  return null;
}

/**
 * Extracts all static `import ... from "..."`, `export ... from "..."`,
 * side-effect `import "..."`, and TypeScript `import("...")` type references
 * from a token stream, capturing `import type` and `export type` forms that
 * `Bun.Transpiler.scanImports` erases.
 */
function parseStaticAndTypeImports(tokens: Token[]): string[] {
  const specifiers: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : undefined;
    if (tok?.kind !== "ident") continue;
    if (prev?.kind === "punct" && prev.value === ".") continue;

    if (tok.value === "import") {
      const next = tokens[i + 1];
      if (!next) continue;

      // Side-effect import: `import "./mod"`
      if (next.kind === "string") {
        specifiers.push(next.value);
        continue;
      }

      // TypeScript `import("./mod").Foo` (or runtime `import("./mod")`)
      if (next.kind === "punct" && next.value === "(") {
        const arg = tokens[i + 2];
        const afterArg = tokens[i + 3];
        if (
          arg?.kind === "string" &&
          afterArg?.kind === "punct" &&
          (afterArg.value === ")" || afterArg.value === ",")
        ) {
          specifiers.push(arg.value);
        }
        continue;
      }

      let cursor = i + 1;
      // Optional `type` or `defer` modifier, unless `import type from "..."` or `import type, { ... } from "..."`
      const cursorTok = tokens[cursor];
      const afterCursor = tokens[cursor + 1];
      if (
        cursorTok?.kind === "ident" &&
        (cursorTok.value === "type" || cursorTok.value === "defer") &&
        !(afterCursor?.kind === "ident" && afterCursor.value === "from") &&
        !(afterCursor?.kind === "punct" && afterCursor.value === ",")
      ) {
        cursor += 1;
      }

      const clauseStart = tokens[cursor];
      if (!clauseStart) continue;

      // `import [type] * as ns from "..."`
      if (clauseStart.kind === "punct" && clauseStart.value === "*") {
        const asTok = tokens[cursor + 1];
        const nsTok = tokens[cursor + 2];
        if (asTok?.kind === "ident" && asTok.value === "as" && nsTok?.kind === "ident") {
          const spec = matchFromSpecifier(tokens, cursor + 3);
          if (spec !== null) specifiers.push(spec);
        }
        continue;
      }

      // `import [type] { ... } from "..."`
      if (clauseStart.kind === "punct" && clauseStart.value === "{") {
        const afterBrace = skipBraceGroup(tokens, cursor);
        if (afterBrace !== -1) {
          const spec = matchFromSpecifier(tokens, afterBrace);
          if (spec !== null) specifiers.push(spec);
        }
        continue;
      }

      // `import [type] Default from "..."`
      // `import [type] Default, { ... } from "..."`
      // `import [type] Default, * as ns from "..."`
      if (clauseStart.kind === "ident") {
        const directSpec = matchFromSpecifier(tokens, cursor + 1);
        if (directSpec !== null) {
          specifiers.push(directSpec);
          continue;
        }
        const comma = tokens[cursor + 1];
        if (comma?.kind === "punct" && comma.value === ",") {
          const afterComma = tokens[cursor + 2];
          if (afterComma?.kind === "punct" && afterComma.value === "{") {
            const afterBrace = skipBraceGroup(tokens, cursor + 2);
            if (afterBrace !== -1) {
              const spec = matchFromSpecifier(tokens, afterBrace);
              if (spec !== null) specifiers.push(spec);
            }
          } else if (afterComma?.kind === "punct" && afterComma.value === "*") {
            const asTok = tokens[cursor + 3];
            const nsTok = tokens[cursor + 4];
            if (asTok?.kind === "ident" && asTok.value === "as" && nsTok?.kind === "ident") {
              const spec = matchFromSpecifier(tokens, cursor + 5);
              if (spec !== null) specifiers.push(spec);
            }
          }
        }
      }
      continue;
    }

    if (tok.value === "export") {
      let cursor = i + 1;
      const maybeType = tokens[cursor];
      if (maybeType?.kind === "ident" && maybeType.value === "type") {
        cursor += 1;
      }

      const clauseStart = tokens[cursor];
      if (!clauseStart) continue;

      // `export [type] * from "..."` or `export [type] * as ns from "..."`
      if (clauseStart.kind === "punct" && clauseStart.value === "*") {
        const directSpec = matchFromSpecifier(tokens, cursor + 1);
        if (directSpec !== null) {
          specifiers.push(directSpec);
          continue;
        }
        const asTok = tokens[cursor + 1];
        const nsTok = tokens[cursor + 2];
        if (
          asTok?.kind === "ident" &&
          asTok.value === "as" &&
          (nsTok?.kind === "ident" || nsTok?.kind === "string")
        ) {
          const spec = matchFromSpecifier(tokens, cursor + 3);
          if (spec !== null) specifiers.push(spec);
        }
        continue;
      }

      // `export [type] { ... } from "..."`
      if (clauseStart.kind === "punct" && clauseStart.value === "{") {
        const afterBrace = skipBraceGroup(tokens, cursor);
        if (afterBrace !== -1) {
          const spec = matchFromSpecifier(tokens, afterBrace);
          if (spec !== null) specifiers.push(spec);
        }
      }
    }
  }

  return specifiers;
}

function skipParenGroup(tokens: Token[], openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok?.kind === "punct" && tok.value === "(") {
      depth += 1;
    } else if (tok?.kind === "punct" && tok.value === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

function hasNonLiteralRuntimeDynamicImport(
  filePath: string,
  source: string,
  loader: TranspilerLoader,
): boolean {
  // Transpiling strips TypeScript `import("...").Type` expressions and comments,
  // leaving only genuine runtime `import(...)` calls.
  let transpiled: string;
  try {
    transpiled = TRANSPILERS[loader].transformSync(source);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to transpile ${filePath}: ${detail}`, { cause: err });
  }
  const tokens = tokenize(transpiled);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : undefined;
    const next = tokens[i + 1];
    const arg = tokens[i + 2];
    if (
      tok?.kind === "ident" &&
      tok.value === "import" &&
      !(prev?.kind === "punct" && prev.value === ".") &&
      next?.kind === "punct" &&
      next.value === "(" &&
      !(arg?.kind === "punct" && arg.value === ")")
    ) {
      const afterParen = skipParenGroup(tokens, i + 1);
      const tokenAfterParen = afterParen !== -1 ? tokens[afterParen] : undefined;
      if (tokenAfterParen?.kind === "punct" && tokenAfterParen.value === "{") {
        continue;
      }
      return true;
    }
  }
  return false;
}

function extractFileImports(filePath: string, source: string): ExtractedFileImports {
  const loader = loaderForFile(filePath);
  let scanned: ReturnType<Transpiler["scanImports"]>;
  try {
    scanned = TRANSPILERS[loader].scanImports(source);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to scan imports in ${filePath}: ${detail}`, { cause: err });
  }

  const bySpecifier = new Map<string, ExtractedImport>();
  const dynamicImports: string[] = [];

  for (const item of scanned) {
    const isDynamic = item.kind === "dynamic-import";
    if (isDynamic) {
      dynamicImports.push(item.path);
    }
    const existing = bySpecifier.get(item.path);
    if (existing) {
      existing.isRuntime = true;
      if (isDynamic) existing.isDynamic = true;
    } else {
      bySpecifier.set(item.path, {
        specifier: item.path,
        isDynamic,
        isRuntime: true,
      });
    }
  }

  const parsedSpecifiers = parseStaticAndTypeImports(tokenize(source));
  for (const specifier of parsedSpecifiers) {
    if (!bySpecifier.has(specifier)) {
      bySpecifier.set(specifier, {
        specifier,
        isDynamic: false,
        isRuntime: false,
      });
    }
  }

  return {
    imports: Array.from(bySpecifier.values()),
    dynamicImports,
  };
}

function resolveCandidateInSet(basePath: string, knownFiles: Set<string>): string | null {
  const normalized = normalizePosixPath(basePath);

  if (normalized === "convex/_generated" || normalized.startsWith("convex/_generated/")) {
    return normalized;
  }

  if (knownFiles.has(normalized)) return normalized;

  for (const ext of SOURCE_EXTENSIONS) {
    const withExt = `${normalized}${ext}`;
    if (knownFiles.has(withExt)) return withExt;
  }

  // Handle TypeScript ESM `.js` / `.jsx` / `.mjs` / `.cjs` specifiers mapping to `.ts` / `.tsx`
  const jsExtMatch = /\.(?:js|jsx|mjs|cjs)$/.exec(normalized);
  if (jsExtMatch) {
    const stem = normalized.slice(0, -jsExtMatch[0].length);
    for (const ext of [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]) {
      const remapped = `${stem}${ext}`;
      if (knownFiles.has(remapped)) return remapped;
    }
  }

  for (const ext of SOURCE_EXTENSIONS) {
    const indexPath = `${normalized}/index${ext}`;
    if (knownFiles.has(indexPath)) return indexPath;
  }

  return null;
}

function resolveImport(
  fromFile: string,
  specifier: string,
  knownFiles: Set<string>,
): string | null {
  const withoutQuery = specifier.split(/[?#]/, 1)[0] ?? specifier;
  if (withoutQuery.length === 0) return null;

  let basePath: string | null = null;
  if (withoutQuery.startsWith("@/")) {
    basePath = `src/${withoutQuery.slice(2)}`;
  } else if (withoutQuery.startsWith("@tests/")) {
    basePath = `tests/${withoutQuery.slice(7)}`;
  } else if (withoutQuery.startsWith("./") || withoutQuery.startsWith("../")) {
    basePath = posix.normalize(posix.join(posix.dirname(fromFile), withoutQuery));
  } else {
    return null;
  }

  return resolveCandidateInSet(basePath, knownFiles);
}

interface DirectEdgeRule {
  name: string;
  description: string;
  matches: (from: string, to: string) => boolean;
}

const PACKAGE_INTERNALS_RE = /^src\/packages\/[^/]+\/[^/]+\//;
const PACKAGE_DIR_RE = /^src\/packages\/([^/]+)\//;
const PACKAGE_TESTS_RE = /^src\/packages\/([^/]+)\/tests\//;
const COLLECTIONS_STORE_CONSUMER_RE = /^src\/(?:content|options|popup|ui|core)\//;
const COLLECTIONS_STORE_TARGET_RE =
  /^src\/packages\/folders\/(?:index|replica-client)\.ts$|^src\/packages\/[^/]*destination[^/]*\//;
const CORE_LAYER_RE = /^src\/core\//;
const CORE_FORBIDDEN_TARGET_RE = /^src\/(?:content|ui|background|popup|options)\//;
const UI_LAYER_RE = /^src\/ui\//;
const UI_FORBIDDEN_TARGET_RE =
  /^src\/(?:background|popup|options|content)\/|^src\/packages\/(?:folders|x-client|membership-store|tweet-read|tweet-actions)\//;
const BACKGROUND_LAYER_RE = /^src\/background\//;
const BACKGROUND_FORBIDDEN_TARGET_RE =
  /^src\/(?:content|ui|popup|options)\/|^src\/packages\/(?:tweet-read|tweet-actions|membership-store)\/|^src\/packages\/x-client\/(?!graphql-contract\.ts$|types\.ts$)/;
const SURFACES_RE = /^src\/(?:popup|options|content)\//;
const OPTIONS_RE = /^src\/options\//;
const CONTENT_RE = /^src\/content\//;
const CONTENT_FORBIDDEN_X_CLIENT_RE =
  /^src\/packages\/x-client\/(?!x-page-client\.ts$|graphql-ops\.ts$|types\.ts$)/;
const TWEET_READ_RE = /^src\/packages\/tweet-read\//;
const TWEET_READ_FORBIDDEN_TARGET_RE =
  /^src\/content\/get-current-account|^src\/packages\/(?:membership-store|x-client)\//;
const SRC_TEST_PATH_RE = /^src\/(?:.+\/)?tests\//;
const CONVEX_GENERATED_RE = /^convex\/_generated(?:\/|$)/;
const PICKER_FILES_RE = /^src\/(?:core\/picker-controller\.ts|ui\/ListPicker\.tsx)$/;
const PICKER_FORBIDDEN_TARGET_RE =
  /^src\/packages\/x-client\/(?:rest-api|dom-api|graphql-api|factory|live|x-page-client)/;
const FILTER_DISPLAY_RE = /^src\/(?:core\/(?:filter-|timeline-filter)|content\/filter-)/;
const FILTER_FORBIDDEN_TARGET_RE =
  /^src\/packages\/(?:x-client|membership-store|folders)\/|^src\/background\/data-lifecycle\/collections/;

const DIRECT_EDGE_RULES: readonly DirectEdgeRule[] = [
  {
    name: "entrypoint-boundary-from-app",
    description: "Non-package files may import only package root entry points, never subfolders.",
    matches: (from, to) => !from.startsWith("src/packages/") && PACKAGE_INTERNALS_RE.test(to),
  },
  {
    name: "entrypoint-boundary-across-packages",
    description: "Package non-test files may not import another package's subfolders.",
    matches: (from, to) => {
      const fromPkg = PACKAGE_DIR_RE.exec(from)?.[1];
      if (!fromPkg || PACKAGE_TESTS_RE.test(from)) return false;
      return PACKAGE_INTERNALS_RE.test(to) && !to.startsWith(`src/packages/${fromPkg}/`);
    },
  },
  {
    name: "tests-through-entrypoints",
    description:
      "Package tests must import package entry points, never package subfolders outside their own tests/.",
    matches: (from, to) => {
      const fromPkg = PACKAGE_TESTS_RE.exec(from)?.[1];
      if (!fromPkg) return false;
      return PACKAGE_INTERNALS_RE.test(to) && !to.startsWith(`src/packages/${fromPkg}/tests/`);
    },
  },
  {
    name: "tests-folder-is-private",
    description: "Non-test files may not import any package's tests/ folder.",
    matches: (from, to) => !PACKAGE_TESTS_RE.test(from) && PACKAGE_TESTS_RE.test(to),
  },
  {
    name: "collections-store-worker-only",
    description:
      "Collections store entry points and destination adapters are owned by the background worker only.",
    matches: (from, to) =>
      COLLECTIONS_STORE_CONSUMER_RE.test(from) && COLLECTIONS_STORE_TARGET_RE.test(to),
  },
  {
    name: "core-layer-isolation",
    description: "src/core/ may not depend on content, ui, background, popup, or options.",
    matches: (from, to) => CORE_LAYER_RE.test(from) && CORE_FORBIDDEN_TARGET_RE.test(to),
  },
  {
    name: "ui-layer-isolation",
    description:
      "src/ui/ may not depend on background, popup, options, content, or domain/transport packages.",
    matches: (from, to) => UI_LAYER_RE.test(from) && UI_FORBIDDEN_TARGET_RE.test(to),
  },
  {
    name: "background-layer-and-no-x-auth",
    description:
      "src/background/ may not depend on content/ui/popup/options, tweet/membership packages, or x-client auth/transport.",
    matches: (from, to) =>
      BACKGROUND_LAYER_RE.test(from) && BACKGROUND_FORBIDDEN_TARGET_RE.test(to),
  },
  {
    name: "surfaces-no-direct-background",
    description: "popup, options, and content surfaces may not import src/background/ directly.",
    matches: (from, to) => SURFACES_RE.test(from) && BACKGROUND_LAYER_RE.test(to),
  },
  {
    name: "options-no-content",
    description: "src/options/ may not import src/content/.",
    matches: (from, to) => OPTIONS_RE.test(from) && CONTENT_RE.test(to),
  },
  {
    name: "content-no-x-transport-assembly",
    description:
      "src/content/ may import only x-page-client.ts, graphql-ops.ts, and types.ts from src/packages/x-client/.",
    matches: (from, to) => CONTENT_RE.test(from) && CONTENT_FORBIDDEN_X_CLIENT_RE.test(to),
  },
  {
    name: "tweet-read-is-account-free",
    description:
      "src/packages/tweet-read/ must remain account-free (no get-current-account, membership-store, or x-client).",
    matches: (from, to) => TWEET_READ_RE.test(from) && TWEET_READ_FORBIDDEN_TARGET_RE.test(to),
  },
  {
    name: "single-convex-generated-gateway",
    description:
      "Only replica-client.ts, convex-client.ts, and tests may import convex/_generated/ from src/.",
    matches: (from, to) => {
      if (!from.startsWith("src/")) return false;
      if (
        from === "src/packages/folders/replica-client.ts" ||
        from === "src/packages/membership-store/convex-client.ts" ||
        SRC_TEST_PATH_RE.test(from)
      ) {
        return false;
      }
      return CONVEX_GENERATED_RE.test(to);
    },
  },
  {
    name: "picker-no-mutation-backends",
    description: "List picker controller and UI may not import x-client mutation backends.",
    matches: (from, to) => PICKER_FILES_RE.test(from) && PICKER_FORBIDDEN_TARGET_RE.test(to),
  },
  {
    name: "filter-display-only",
    description:
      "Timeline filter modules are display-only and may not depend on x-client, membership-store, folders, or collections.",
    matches: (from, to) => FILTER_DISPLAY_RE.test(from) && FILTER_FORBIDDEN_TARGET_RE.test(to),
  },
];

function findCycles(nodes: string[], adjacency: Map<string, string[]>): BoundaryViolation[] {
  const violations: BoundaryViolation[] = [];

  // 1. Direct self-loops
  for (const node of nodes) {
    const neighbors = adjacency.get(node);
    if (neighbors?.includes(node)) {
      violations.push({
        rule: "no-circular",
        from: node,
        to: node,
        via: [node, node],
        message: `Circular dependency: ${node} -> ${node}`,
      });
    }
  }

  // 2. Tarjan's strongly connected components for multi-node cycles
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  function strongConnect(v: string): void {
    const vIndex = nextIndex;
    nextIndex += 1;
    indices.set(v, vIndex);
    lowlink.set(v, vIndex);
    stack.push(v);
    onStack.add(v);

    for (const w of adjacency.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        const vLow = lowlink.get(v) ?? vIndex;
        const wLow = lowlink.get(w) ?? vIndex;
        lowlink.set(v, Math.min(vLow, wLow));
      } else if (onStack.has(w)) {
        const vLow = lowlink.get(v) ?? vIndex;
        const wIdx = indices.get(w) ?? vIndex;
        lowlink.set(v, Math.min(vLow, wIdx));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop();
        if (w === undefined) break;
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }
      if (component.length > 1) {
        component.sort();
        sccs.push(component);
      }
    }
  }

  for (const node of nodes) {
    if (!indices.has(node)) {
      strongConnect(node);
    }
  }

  sccs.sort((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""));

  for (const scc of sccs) {
    const start = scc[0];
    if (start === undefined) continue;
    const memberSet = new Set<string>(scc);
    const cyclePath = findShortestCycleFrom(start, memberSet, adjacency);
    violations.push({
      rule: "no-circular",
      from: start,
      to: start,
      via: cyclePath,
      message: `Circular dependency: ${cyclePath.join(" -> ")}`,
    });
  }

  return violations;
}

function findShortestCycleFrom(
  start: string,
  allowedNodes: Set<string>,
  adjacency: Map<string, string[]>,
): string[] {
  const parent = new Map<string, string>();
  const queue: string[] = [];

  for (const neighbor of adjacency.get(start) ?? []) {
    if (!allowedNodes.has(neighbor)) continue;
    if (neighbor === start) return [start, start];
    if (!parent.has(neighbor)) {
      parent.set(neighbor, start);
      queue.push(neighbor);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (current === undefined) break;

    for (const neighbor of adjacency.get(current) ?? []) {
      if (!allowedNodes.has(neighbor)) continue;
      if (neighbor === start) {
        const path: string[] = [start];
        let step: string | undefined = current;
        while (step !== undefined && step !== start) {
          path.push(step);
          step = parent.get(step);
        }
        path.push(start);
        path.reverse();
        return path;
      }
      if (!parent.has(neighbor)) {
        parent.set(neighbor, current);
        queue.push(neighbor);
      }
    }
  }

  return [start, start];
}

function findShortestPath(
  start: string,
  isTarget: (node: string) => boolean,
  adjacency: Map<string, string[]>,
): string[] | null {
  const parent = new Map<string, string>();
  const visited = new Set<string>([start]);
  const queue: string[] = [start];

  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (current === undefined) break;

    for (const neighbor of adjacency.get(current) ?? []) {
      if (visited.has(neighbor)) continue;
      visited.add(neighbor);
      parent.set(neighbor, current);

      if (isTarget(neighbor)) {
        const path: string[] = [neighbor];
        let step: string | undefined = current;
        while (step !== undefined) {
          path.push(step);
          step = parent.get(step);
        }
        path.reverse();
        return path;
      }

      queue.push(neighbor);
    }
  }

  return null;
}

function isFoldersForbiddenTarget(node: string): boolean {
  return /^src\/(?:content|background)\//.test(node);
}

function checkFoldersHeadless(
  nodes: string[],
  adjacency: Map<string, string[]>,
): BoundaryViolation[] {
  const violations: BoundaryViolation[] = [];

  for (const node of nodes) {
    if (!node.startsWith("src/packages/folders/")) continue;
    const path = findShortestPath(node, isFoldersForbiddenTarget, adjacency);
    if (path !== null) {
      const target = path[path.length - 1];
      violations.push({
        rule: "folders-is-headless",
        from: node,
        to: target,
        via: path,
        message: `src/packages/folders/ must stay headless and cannot reach src/content/ or src/background/: ${path.join(" -> ")}`,
      });
    }
  }

  return violations;
}

function checkNoSwDynamicImport(
  nodes: string[],
  files: Map<string, string>,
  extractedByFile: Map<string, ExtractedFileImports>,
  runtimeAdjacency: Map<string, string[]>,
): BoundaryViolation[] {
  const violations: BoundaryViolation[] = [];

  // Build reachability map from src/background/index.ts (and include all src/background/* files)
  const reachPathFromSw = new Map<string, string[]>();
  const swEntry = "src/background/index.ts";
  if (files.has(swEntry)) {
    reachPathFromSw.set(swEntry, [swEntry]);
    const queue: string[] = [swEntry];
    let head = 0;
    while (head < queue.length) {
      const current = queue[head];
      head += 1;
      if (current === undefined) break;
      const currentPath = reachPathFromSw.get(current) ?? [current];

      for (const neighbor of runtimeAdjacency.get(current) ?? []) {
        if (!neighbor.startsWith("src/")) continue;
        if (reachPathFromSw.has(neighbor)) continue;
        reachPathFromSw.set(neighbor, [...currentPath, neighbor]);
        queue.push(neighbor);
      }
    }
  }

  for (const node of nodes) {
    const isBackgroundFile = node.startsWith("src/background/");
    const viaPath = reachPathFromSw.get(node);
    if (!isBackgroundFile && viaPath === undefined) continue;

    const extracted = extractedByFile.get(node);
    const source = files.get(node);
    if (!extracted || source === undefined) continue;

    if (extracted.dynamicImports.length > 0) {
      for (const target of extracted.dynamicImports) {
        const chainSuffix =
          viaPath && viaPath.length > 1 ? ` (reachable via ${viaPath.join(" -> ")})` : "";
        violations.push({
          rule: "no-sw-dynamic-import",
          from: node,
          to: target,
          via: viaPath,
          message: `Dynamic import("${target}") is forbidden in Chrome MV3 service worker code${chainSuffix}`,
        });
      }
    } else if (hasNonLiteralRuntimeDynamicImport(node, source, loaderForFile(node))) {
      const chainSuffix =
        viaPath && viaPath.length > 1 ? ` (reachable via ${viaPath.join(" -> ")})` : "";
      violations.push({
        rule: "no-sw-dynamic-import",
        from: node,
        via: viaPath,
        message: `Dynamic import(...) is forbidden in Chrome MV3 service worker code${chainSuffix}`,
      });
    }
  }

  return violations;
}

function sortedStrings(values: Iterable<string>): string[] {
  const items = Array.from(values);
  items.sort();
  return items;
}

export function checkBoundaries(options?: CheckBoundariesOptions): CheckBoundariesResult {
  const isVirtual = options?.files !== undefined;
  const rootDir = options?.rootDir ?? DEFAULT_ROOT_DIR;
  const minScannedFiles = options?.minScannedFiles ?? (isVirtual ? 0 : DEFAULT_MIN_SCANNED_FILES);

  const rawFiles = options?.files ?? collectFilesFromDisk(rootDir);
  const files = new Map<string, string>();
  for (const [rawPath, content] of rawFiles.entries()) {
    const normalized = normalizePosixPath(rawPath);
    if (isExcludedPath(normalized) || !isSupportedSourceFile(normalized)) continue;
    files.set(normalized, content);
  }

  const nodes = sortedStrings(files.keys());
  const knownFiles = new Set<string>(nodes);
  const violations: BoundaryViolation[] = [];

  if (nodes.length <= minScannedFiles && minScannedFiles > 0) {
    violations.push({
      rule: "minimum-scanned-files",
      from: rootDir,
      message: `Expected more than ${minScannedFiles} scanned files, but found ${nodes.length}`,
    });
  }

  const allAdjacency = new Map<string, string[]>();
  const runtimeAdjacency = new Map<string, string[]>();
  const extractedByFile = new Map<string, ExtractedFileImports>();

  for (const from of nodes) {
    const source = files.get(from);
    if (source === undefined) continue;

    const extracted = extractFileImports(from, source);
    extractedByFile.set(from, extracted);

    const allTargets = new Set<string>();
    const runtimeTargets = new Set<string>();

    for (const imp of extracted.imports) {
      const resolved = resolveImport(from, imp.specifier, knownFiles);
      if (resolved === null) continue;

      for (const rule of DIRECT_EDGE_RULES) {
        if (rule.matches(from, resolved)) {
          violations.push({
            rule: rule.name,
            from,
            to: resolved,
            message: `${rule.description} (${from} -> ${resolved})`,
          });
        }
      }

      if (knownFiles.has(resolved)) {
        allTargets.add(resolved);
        if (imp.isRuntime) {
          runtimeTargets.add(resolved);
        }
      }
    }

    allAdjacency.set(from, sortedStrings(allTargets));
    runtimeAdjacency.set(from, sortedStrings(runtimeTargets));
  }

  violations.push(...findCycles(nodes, allAdjacency));
  violations.push(...checkFoldersHeadless(nodes, allAdjacency));
  violations.push(...checkNoSwDynamicImport(nodes, files, extractedByFile, runtimeAdjacency));

  return {
    scannedFileCount: nodes.length,
    violations,
  };
}

function formatViolation(violation: BoundaryViolation): string {
  const viaPart =
    violation.via && violation.via.length > 1 ? `\n    via: ${violation.via.join(" -> ")}` : "";
  return `  [${violation.rule}] ${violation.message}${viaPart}`;
}

if (import.meta.main) {
  const result = checkBoundaries();
  if (result.violations.length > 0 || result.scannedFileCount <= DEFAULT_MIN_SCANNED_FILES) {
    console.error(
      `Module boundary check failed (${result.violations.length} violation(s) across ${result.scannedFileCount} scanned files):`,
    );
    for (const violation of result.violations) {
      console.error(formatViolation(violation));
    }
    process.exit(1);
  }
  console.log(`✓ Module boundaries clean (${result.scannedFileCount} files scanned, 0 violations)`);
}
