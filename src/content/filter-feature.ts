import { createFilterApplier } from "@/content/filter-applier";
import { FilterAttributes } from "@/content/filter-attributes";
import type { HighContrastHosts } from "@/content/high-contrast-hosts";
import { mountFilterSurfaces, type SurfaceManager } from "@/content/surface-mount";
import { createFilterStore, type FilterStore } from "@/core/filter-store";
import type { FilterScope } from "@/core/filter-types";
import type { SettingsStore } from "@/core/settings";
import { createUiRoot } from "@/ui/mount";

const { FILTERED, STUB, COMPACT } = FilterAttributes;

/** The slice of the Filter the content boot path interacts with after install. */
export interface FilterFeature {
  /** Classify one article's cell — called by the tweet scanner per post. */
  classify: (article: Element) => void;
  /**
   * Whether a cell is collapsed by the Filter (overlay / select-mode gate).
   * Accepts either the article or its enclosing cell.
   */
  isStubbed: (el: Element) => boolean;
  /**
   * Arrive at the current route: apply the scope's bound preset if it has one,
   * then re-evaluate surfaces and re-apply collapses. Call on SPA route change.
   */
  sync: () => void;
  /** Explicit keyboard intents; content/keyboard remains the only key listener. */
  paletteHotkey: () => string | null;
  togglePalette: () => boolean;
  isPaletteOpen: () => boolean;
  dismiss: () => boolean;
  /** Tear down every surface and its Shadow host. */
  unmount: () => void;
}

export interface FilterFeatureDeps {
  settings: SettingsStore;
  highContrastHosts: HighContrastHosts;
  /**
   * Which timeline the page is on, or null off a Filter timeline — the Filter is
   * inert elsewhere. Richer than a boolean because arriving at a bound scope
   * applies its preset (spec #31); the in-scope test is derived from it, so the
   * two can never disagree.
   */
  scope: () => FilterScope | null;
  /** Shared filter store (so the controller conducts the same one the surfaces show); omit ⇒ the feature creates its own. */
  store?: FilterStore;
  /** Route in-page Filter commands through the controller's fail-open wall; omit ⇒ surfaces edit the store directly. */
  conduct?: (run: (s: FilterStore) => void) => void;
}

// Page-level CSS for collapse-to-stub: the cell lives in x.com's DOM, not our
// Shadow DOM, so this style goes in the page. Hiding the cell's content while
// keeping the stub's height stays gentle on X's virtualization (ADR-0010).
export const COLLAPSE_CSS =
  `[${FILTERED}] > *:not([${STUB}]){display:none !important}` +
  `[${STUB}]{display:block;padding:6px 12px;font-size:13px;color:#536471;cursor:pointer}` +
  // Compact mode (opt-in `compactHidden`, popup toggle): also drop the stub so the
  // cell collapses to ~0 height — ADR-0010's deferred upgrade, pending live-DOM
  // virtualization verification. The cell node stays in layout (never removed).
  `[${COMPACT}] [${STUB}]{display:none !important}`;

/**
 * Installs the Filter capability (ADR-0010, spec §3) as one self-contained unit:
 * the persisted store, the live-timeline applier, the in-page surfaces, and the
 * route-change sync — so the content boot path (main.tsx) just wires it to the
 * scanner instead of growing the filter's whole lifecycle inline. Display-only,
 * shares Lasso's lifecycle, and starts as a no-op (zero criteria) — the Filter
 * does nothing until the user sets a chip, and fails open.
 */
export async function installFilterFeature(deps: FilterFeatureDeps): Promise<FilterFeature> {
  const { settings, highContrastHosts, scope } = deps;
  const inScope = (): boolean => scope() !== null;

  const store = deps.store ?? createFilterStore();
  const ownsStore = deps.store === undefined;
  let storeDisposed = false;
  const disposeOwnedStore = (): void => {
    if (!ownsStore || storeDisposed) return;
    storeDisposed = true;
    store.dispose();
  };
  try {
    await store.load();
  } catch (error) {
    disposeOwnedStore();
    throw error;
  }

  const style = document.createElement("style");
  style.textContent = COLLAPSE_CSS;
  document.head.appendChild(style);

  const applier = createFilterApplier({ store, root: document, inScope });

  // One Shadow host for every in-page filter surface; the manager mounts the
  // enabled ones (pill / palette) into it per settings and tears them
  // down off-route.
  let surfaceRoot: ReturnType<typeof createUiRoot> | undefined;
  let unregisterHost: (() => void) | undefined;
  let surfaces: SurfaceManager | undefined;
  try {
    surfaceRoot = createUiRoot("lasso-filter-surfaces");
    unregisterHost = highContrastHosts.register(surfaceRoot.host);
    surfaces = mountFilterSurfaces({
      root: surfaceRoot.root,
      store,
      settings,
      hiddenCount: () => applier.hiddenCount(),
      inScope,
      conduct: deps.conduct,
    });
  } catch (error) {
    surfaces?.unmount();
    unregisterHost?.();
    surfaceRoot?.destroy();
    applier.restoreAll();
    applier.dispose();
    style.remove();
    disposeOwnedStore();
    throw error;
  }

  const mountedSurfaces = surfaces;
  const mountedRoot = surfaceRoot;

  const sync = (): void => {
    // Arriving first: a bound scope's preset becomes the live selection before
    // the surfaces render it and the applier re-collapses against it.
    store.enterScope(scope());
    mountedSurfaces.update();
    applier.reapplyAll();
  };
  try {
    sync();
  } catch (error) {
    mountedSurfaces.unmount();
    unregisterHost?.();
    mountedRoot.destroy();
    applier.restoreAll();
    applier.dispose();
    style.remove();
    disposeOwnedStore();
    throw error;
  }

  let unmounted = false;
  return {
    classify: (article) => applier.classify(article),
    isStubbed: (el) => applier.isStubbed(el),
    sync,
    paletteHotkey: () => mountedSurfaces.paletteHotkey(),
    togglePalette: () => mountedSurfaces.togglePalette(),
    isPaletteOpen: () => mountedSurfaces.isPaletteOpen(),
    dismiss: () => mountedSurfaces.dismiss(),
    unmount() {
      if (unmounted) return;
      unmounted = true;
      mountedSurfaces.unmount();
      applier.restoreAll();
      applier.dispose();
      style.remove();
      unregisterHost?.();
      mountedRoot.destroy();
      disposeOwnedStore();
    },
  };
}
