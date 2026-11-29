import { fileURLToPath, URL } from "node:url";

import { crx } from "@crxjs/vite-plugin";
import preact from "@preact/preset-vite";
import stylexVite from "@stylexjs/unplugin/vite";
import { varlockVitePlugin } from "@varlock/vite-integration";
import { defineConfig, type Plugin } from "vite";

import { isRecord } from "./src/core/is-record";
import manifest from "./src/manifest.config";

function isNamedPlugin(value: unknown): value is Plugin {
  return isRecord(value) && typeof value.name === "string";
}

const stylexPluginResult: unknown = stylexVite({
  useCSSLayers: true,
  unstable_moduleResolution: {
    type: "commonJS",
    rootDir: fileURLToPath(new URL(".", import.meta.url)),
  },
  aliases: {
    "@/*": [fileURLToPath(new URL("./src/*", import.meta.url))],
  },
});

if (!isNamedPlugin(stylexPluginResult)) throw new TypeError("Expected the StyleX Vite plugin");
const stylexPlugin: Plugin = stylexPluginResult;

function collectStylexCss(): string {
  const collect: unknown = Reflect.get(stylexPlugin, "__stylexCollectCss");
  if (typeof collect !== "function") return "";
  const css: unknown = Reflect.apply(collect, stylexPlugin, []);
  return typeof css === "string" ? css : "";
}

const shadowInjectorPlugin: Plugin = {
  name: "lasso-stylex-shadow-injector",
  renderChunk(code) {
    if (code.includes("__STYLEX_SHADOW_CSS_INJECT__")) {
      const collectedCss = collectStylexCss();
      return {
        code: code.replace(
          "__STYLEX_SHADOW_CSS_INJECT__",
          JSON.stringify(collectedCss).slice(1, -1),
        ),
        map: null,
      };
    }
    return null;
  },
};

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  plugins: [varlockVitePlugin(), stylexPlugin, shadowInjectorPlugin, preact(), crx({ manifest })],
});
