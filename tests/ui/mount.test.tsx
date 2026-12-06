import { afterEach, describe, expect, it, vi } from "bun:test";

import { act } from "@testing-library/preact";
import { useEffect } from "preact/hooks";

import { attachShadowRoot, createUiRoot, sharedStyleSheet } from "@/ui/mount";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("sharedStyleSheet", () => {
  it("creates one constructable stylesheet and reuses it", () => {
    const first = sharedStyleSheet();
    const second = sharedStyleSheet();
    expect(first).toBe(second);
    expect(first).toBeInstanceOf(CSSStyleSheet);
  });

  it("rewrites :root rules to :host for Shadow DOM isolation (ADR-0003/0014)", () => {
    const rules = Array.from(sharedStyleSheet().cssRules, (rule) => rule.cssText);
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.some((rule) => rule.includes(":host"))).toBe(true);
    expect(rules.filter((rule) => rule.includes(":root"))).toEqual([]);
  });
});

describe("attachShadowRoot", () => {
  it("attaches an open shadow root with the shared stylesheet and mount node", () => {
    const host = document.createElement("div");
    const { root, mount } = attachShadowRoot(host);

    expect(host.shadowRoot).toBe(root);
    expect(root.adoptedStyleSheets).toEqual([sharedStyleSheet()]);
    expect(root.firstElementChild).toBe(mount);
  });
});

describe("createUiRoot", () => {
  it("renders into and destroys the top-level shadow root", () => {
    const ui = createUiRoot("test-lasso-root");
    expect(ui.host.id).toBe("test-lasso-root");
    expect(ui.host.style.all).toBe("initial");
    expect(document.body.contains(ui.host)).toBe(true);

    ui.render(<button type="button">Hello</button>);
    expect(ui.root.textContent).toContain("Hello");

    ui.destroy();
    expect(document.body.contains(ui.host)).toBe(false);
  });

  it("runs Preact unmount cleanup effects when destroy() is called", async () => {
    const onMount = vi.fn();
    const onCleanup = vi.fn();

    function Tracked() {
      useEffect(() => {
        onMount();
        return onCleanup;
      }, []);
      return <span>mounted</span>;
    }

    const ui = createUiRoot("test-lasso-cleanup");
    await act(() => {
      ui.render(<Tracked />);
    });
    expect(onMount).toHaveBeenCalledTimes(1);
    expect(onCleanup).toHaveBeenCalledTimes(0);

    await act(() => {
      ui.destroy();
    });
    expect(onCleanup).toHaveBeenCalledTimes(1);
    expect(document.body.contains(ui.host)).toBe(false);
  });
});
