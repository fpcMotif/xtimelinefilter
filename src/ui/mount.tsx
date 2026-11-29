import { type ComponentChild, render } from "preact";

import baseCss from "./styles.css?inline";

// StyleX rules compiled across all components are injected into content scripts at build time.
// In tests or mock environments, this placeholder is absent or safely ignored.
const stylexCss = "__STYLEX_SHADOW_CSS_INJECT__";
const combinedCss = stylexCss.startsWith("__STYLEX") ? baseCss : `${baseCss}\n${stylexCss}`;

// Theme vars and preflight emit to :root; rewrite to :host so they apply inside the Shadow DOM.
const shadowCss = combinedCss.replaceAll(":root", ":host");

let sheet: CSSStyleSheet | undefined;

/** One constructable stylesheet shared by the main UI root and every overlay root. */
export function sharedStyleSheet(): CSSStyleSheet {
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(shadowCss);
  }
  return sheet;
}

/** Attach an open Shadow DOM with the shared theme, returning a Preact mount point. */
export function attachShadowRoot(host: HTMLElement): { root: ShadowRoot; mount: HTMLElement } {
  const root = host.attachShadow({ mode: "open" });
  root.adoptedStyleSheets = [sharedStyleSheet()];
  const mount = document.createElement("div");
  root.appendChild(mount);
  return { root, mount };
}

export interface UiRoot {
  host: HTMLElement;
  root: ShadowRoot;
  render: (node: ComponentChild) => void;
  destroy: () => void;
}

/**
 * Creates the top-level Shadow DOM UI root (ADR-0003: style isolation from x.com,
 * no innerHTML of fetched data). The Preact tree renders into a node inside it.
 */
export function createUiRoot(id = "lasso-root"): UiRoot {
  const host = document.createElement("div");
  host.id = id;
  host.style.all = "initial";
  const { root, mount } = attachShadowRoot(host);
  document.body.appendChild(host);

  return {
    host,
    root,
    render: (node) => render(node, mount),
    destroy: () => {
      render(null, mount);
      host.remove();
    },
  };
}
