import warpdom from "warpdom/vitest";

warpdom.setup(globalThis, { jsdom: { url: "http://localhost:3000/" } });

const EDITABLE_STATES = new Set(["", "true", "plaintext-only"]);

function editingHostState(element: Element | null): boolean {
  for (let node = element; node; node = node.parentElement) {
    const state = node.getAttribute("contenteditable")?.toLowerCase();
    if (state === undefined) continue;
    if (EDITABLE_STATES.has(state)) return true;
    if (state === "false") return false;
  }
  return false;
}

if (!("contentEditable" in HTMLElement.prototype)) {
  Object.defineProperty(HTMLElement.prototype, "contentEditable", {
    configurable: true,
    get(this: HTMLElement) {
      return this.getAttribute("contenteditable") ?? "inherit";
    },
    set(this: HTMLElement, value: string) {
      if (value.toLowerCase() === "inherit") this.removeAttribute("contenteditable");
      else this.setAttribute("contenteditable", value);
    },
  });
}

if (!("isContentEditable" in HTMLElement.prototype)) {
  Object.defineProperty(HTMLElement.prototype, "isContentEditable", {
    configurable: true,
    get(this: HTMLElement) {
      return editingHostState(this);
    },
  });
}
