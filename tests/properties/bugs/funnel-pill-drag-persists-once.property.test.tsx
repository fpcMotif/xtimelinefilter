import { describe, expect, it } from "bun:test";

import { cleanup, fireEvent, render } from "@testing-library/preact";
import * as fc from "fast-check";

import { createFilterStore } from "@/core/filter-store";
import { present } from "@/core/narrow";
import { FunnelPill } from "@/ui/funnel-pill";

import { createMemoryArea } from "../../helpers/chrome-fake";

const PILL_SIZE = 44;
const START = { x: 100, y: 100 };

const pointer = fc.record({
  x: fc.integer({ min: -200, max: 2400 }),
  y: fc.integer({ min: -200, max: 1600 }),
});

const clamp = (value: number, max: number) => Math.min(Math.max(value, 0), Math.max(0, max));

describe("bug ab7c07b: a pill drag persists its position once, on drop", () => {
  it("any drag writes storage at most once, never mid-drag, and the write is the dropped position", () => {
    fc.assert(
      fc.property(pointer, fc.array(pointer, { minLength: 1, maxLength: 12 }), (down, moves) => {
        const writes: { x: number; y: number }[] = [];
        const store = createFilterStore({ navLanguages: ["en"], storage: createMemoryArea() });
        const r = render(
          <FunnelPill
            store={store}
            hiddenCount={() => 0}
            position={START}
            onPositionChange={(position) => writes.push(position)}
            open={false}
            onOpenChange={() => {}}
          />,
        );
        try {
          const pill = r.getByRole("button", { name: /timeline filter/i });
          const maxX = (window.innerWidth || 1024) - PILL_SIZE;
          const maxY = (window.innerHeight || 768) - PILL_SIZE;

          fireEvent.pointerDown(pill, { clientX: down.x, clientY: down.y, pointerId: 1 });
          for (const move of moves) {
            fireEvent.pointerMove(document, { clientX: move.x, clientY: move.y, pointerId: 1 });
          }
          expect(writes).toEqual([]);
          const drop = present(moves.at(-1));
          fireEvent.pointerUp(document, { clientX: drop.x, clientY: drop.y, pointerId: 1 });

          const dropped = {
            x: clamp(START.x + drop.x - down.x, maxX),
            y: clamp(START.y + drop.y - down.y, maxY),
          };
          expect(writes.length).toBeLessThanOrEqual(1);
          if (dropped.x !== START.x || dropped.y !== START.y) expect(writes).toEqual([dropped]);
          if (writes.length === 1) expect(writes[0]).toEqual(dropped);
        } finally {
          r.unmount();
          store.dispose();
          cleanup();
        }
      }),
      { numRuns: 60 },
    );
  });
});
