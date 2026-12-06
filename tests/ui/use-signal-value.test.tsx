import { afterEach, describe, expect, it, vi } from "bun:test";

import { computed, type ReadonlySignal, signal } from "@preact/signals-core";
import { act, cleanup, render } from "@testing-library/preact";
import { useLayoutEffect } from "preact/hooks";

import { useSignalValue } from "@/ui/use-signal-value";

afterEach(cleanup);

function Probe({ sig, onRender }: { sig: ReadonlySignal<string>; onRender?: () => void }) {
  const value = useSignalValue(sig);
  onRender?.();
  return <output data-testid="value">{value}</output>;
}

describe("useSignalValue", () => {
  it("renders the initial signal value", () => {
    const sig = signal("alpha");
    const { getByTestId } = render(<Probe sig={sig} />);
    expect(getByTestId("value").textContent).toBe("alpha");
  });

  it("re-renders reactively when the signal or a computed signal updates", async () => {
    const count = signal(1);
    const label = computed(() => `count:${count.value}`);
    const { getByTestId } = render(<Probe sig={label} />);
    expect(getByTestId("value").textContent).toBe("count:1");

    await act(() => {
      count.value = 2;
    });
    expect(getByTestId("value").textContent).toBe("count:2");

    await act(() => {
      count.value = 3;
    });
    expect(getByTestId("value").textContent).toBe("count:3");
  });

  it("unsubscribes on unmount so later signal writes do not trigger renders", async () => {
    const sig = signal("initial");
    const unsubscribeSpy = vi.fn();
    const originalSubscribe = sig.subscribe.bind(sig);
    const subscribeSpy = vi.spyOn(sig, "subscribe").mockImplementation((fn) => {
      const dispose = originalSubscribe(fn);
      return () => {
        unsubscribeSpy();
        dispose();
      };
    });

    const onRender = vi.fn();
    const { unmount } = render(<Probe sig={sig} onRender={onRender} />);

    await act(() => {
      sig.value = "updated";
    });
    expect(subscribeSpy).toHaveBeenCalledTimes(1);
    const rendersBeforeUnmount = onRender.mock.calls.length;
    expect(unsubscribeSpy).toHaveBeenCalledTimes(0);

    await act(() => {
      unmount();
    });
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);

    await act(() => {
      sig.value = "after-unmount";
    });
    expect(onRender).toHaveBeenCalledTimes(rendersBeforeUnmount);
  });

  it("switches subscriptions when the sig prop changes to a different signal instance", async () => {
    const first = signal("first-1");
    const second = signal("second-1");

    const { getByTestId, rerender } = render(<Probe sig={first} />);
    expect(getByTestId("value").textContent).toBe("first-1");

    await act(() => {
      rerender(<Probe sig={second} />);
    });
    expect(getByTestId("value").textContent).toBe("second-1");

    // Updates to the old signal must no longer affect the component.
    await act(() => {
      first.value = "first-2";
    });
    expect(getByTestId("value").textContent).toBe("second-1");

    // Updates to the new signal must flow through.
    await act(() => {
      second.value = "second-2";
    });
    expect(getByTestId("value").textContent).toBe("second-2");
  });

  it("catches a synchronous signal update that happens before useEffect runs", async () => {
    const sig = signal("before-effect");

    function Mutator({ target }: { target: typeof sig }) {
      useLayoutEffect(() => {
        target.value = "mutated-before-effect";
      }, [target]);
      return null;
    }

    const { getByTestId } = render(
      <>
        <Probe sig={sig} />
        <Mutator target={sig} />
      </>,
    );

    // Flush the passive effect subscription that syncs with the already-mutated signal.
    await act(() => {});
    expect(getByTestId("value").textContent).toBe("mutated-before-effect");
  });
});
