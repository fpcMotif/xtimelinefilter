import { isRecord } from "@/core/is-record";
import {
  PAGE_ACTIVATE_CHANNEL,
  PAGE_ACTIVATE_READY,
  PAGE_ACTIVATE_REQUEST,
  PAGE_ACTIVATE_RESPONSE,
  PAGE_ACTIVATE_TARGET,
} from "@/core/protocol";

function activate(target: Element): void {
  // Scroll only when off-screen: re-centering a visible target jolts the
  // timeline and can scroll the page under the open #layers dropdown.
  const pre = target.getBoundingClientRect();
  if (pre.bottom < 0 || pre.top > window.innerHeight) {
    target.scrollIntoView?.({ block: "center", inline: "nearest" });
  }

  const rect = target.getBoundingClientRect();
  const clientX = rect.left + rect.width / 2;
  const clientY = rect.top + rect.height / 2;
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX,
    clientY,
    button: 0,
  };

  const pointer = (type: string, buttons: number): void => {
    if (typeof PointerEvent === "function") {
      target.dispatchEvent(
        new PointerEvent(type, {
          ...base,
          buttons,
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
        }),
      );
    }
  };
  const mouse = (type: string, buttons: number): void => {
    target.dispatchEvent(new MouseEvent(type, { ...base, buttons }));
  };

  pointer("pointerover", 0);
  mouse("mouseover", 0);
  pointer("pointerdown", 1);
  mouse("mousedown", 1);
  pointer("pointerup", 0);
  mouse("mouseup", 0);
  // exactly ONE click — a second one would re-toggle controls like the caret,
  // closing the menu that the first click just opened
  mouse("click", 0);
}

function sameOriginTarget(win: Window): string | null {
  const { origin } = win.location;
  return /^https?:\/\//.test(origin) ? origin : null;
}

document.documentElement.setAttribute(PAGE_ACTIVATE_READY, "1");

window.addEventListener("message", (event) => {
  const targetOrigin = sameOriginTarget(window);
  if (!targetOrigin || event.source !== window || event.origin !== targetOrigin) return;
  const data: unknown = event.data;
  if (!isRecord(data)) return;
  const { channel, id, requestId, type } = data;
  if (
    channel !== PAGE_ACTIVATE_CHANNEL ||
    type !== PAGE_ACTIVATE_REQUEST ||
    typeof id !== "string" ||
    !id ||
    typeof requestId !== "string" ||
    !requestId
  ) {
    return;
  }

  const target = [...document.querySelectorAll(`[${PAGE_ACTIVATE_TARGET}]`)].find(
    (el) => el.getAttribute(PAGE_ACTIVATE_TARGET) === id,
  );
  if (!target) {
    window.postMessage(
      {
        channel: PAGE_ACTIVATE_CHANNEL,
        ok: false,
        requestId,
        type: PAGE_ACTIVATE_RESPONSE,
      },
      targetOrigin,
    );
    return;
  }

  target.removeAttribute(PAGE_ACTIVATE_TARGET);
  activate(target);
  window.postMessage(
    {
      channel: PAGE_ACTIVATE_CHANNEL,
      ok: true,
      requestId,
      type: PAGE_ACTIVATE_RESPONSE,
    },
    targetOrigin,
  );
});
