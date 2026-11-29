import { describe, expect, it, vi } from "bun:test";

import type * as PreactModule from "preact";

import { isRecord } from "@/core/is-record";
import { present } from "@/core/narrow";

// The options entry only mounts OptionsApp into #root; mock preact's render so
// importing the module is a pure wiring assertion (no real DOM tree built).
const { render } = vi.hoisted(() => ({
  render: vi.fn<(vnode: unknown, container: unknown) => void>(),
}));
vi.mock("preact", async () => {
  const actual = await vi.importActual<typeof PreactModule>("preact");
  return { ...actual, render };
});

describe("options entry", () => {
  it("renders OptionsApp into #root", async () => {
    document.body.innerHTML = '<div id="root"></div>';
    render.mockClear();
    vi.resetModules();

    await import("@/options/main");

    expect(render).toHaveBeenCalledTimes(1);
    const [vnode, container] = present(render.mock.calls[0]);
    expect(container).toBe(document.getElementById("root"));
    // The mounted vnode is the OptionsApp component (a function component).
    expect(typeof (isRecord(vnode) ? vnode.type : undefined)).toBe("function");
  });
});
