import { dirname, extname, resolve } from "node:path";

import { plugin } from "bun";

const root = resolve(import.meta.dir, "..");

const unpluginCoreWithoutCssEmit = resolve(
  dirname(Bun.resolveSync("@stylexjs/unplugin/bun", root)),
  "core.mjs",
);
type UnpluginFactory = (
  options: Record<string, unknown>,
  meta: { framework: string },
) => { transform: (code: string, id: string) => Promise<{ code: string } | null | undefined> };

function isUnpluginFactory(value: unknown): value is UnpluginFactory {
  return typeof value === "function";
}

const loadedCore: unknown = await import(unpluginCoreWithoutCssEmit);
const loadedFactory: unknown =
  typeof loadedCore === "object" && loadedCore !== null
    ? Reflect.get(loadedCore, "unpluginFactory")
    : undefined;
if (!isUnpluginFactory(loadedFactory)) throw new TypeError("stylex unplugin core has no factory");
const unpluginFactory = loadedFactory;

const stylex = unpluginFactory(
  {
    dev: true,
    runtimeInjection: false,
    useCSSLayers: true,
    unstable_moduleResolution: { type: "commonJS", rootDir: root },
    aliases: { "@/*": [resolve(root, "src/*")] },
  },
  { framework: "bun" },
);

const projectSourceFile = new RegExp(
  `^${root.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}/(src|tests|scripts)/.*\\.[cm]?[jt]sx?$`,
);
const loaders = new Map<string, "js" | "jsx" | "ts" | "tsx">([
  [".js", "js"],
  [".jsx", "jsx"],
  [".ts", "ts"],
  [".tsx", "tsx"],
]);

plugin({
  name: "stylex-test",
  setup(build) {
    build.onLoad({ filter: projectSourceFile }, async ({ path }) => {
      const code = await Bun.file(path).text();
      const result = code.includes("@stylexjs/stylex") ? await stylex.transform(code, path) : null;
      return {
        contents: result?.code ?? code,
        loader: loaders.get(extname(path)) ?? "js",
      };
    });
  },
});
