import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { convexTest } from "convex-test";
import * as fc from "fast-check";

import { api } from "../../../convex/_generated/api";
import schema from "../../../convex/schema";

const DEVICE_KEY = "property-device-key";
const owner = { userId: "100", screenName: "operator" };
const modules = (
  import.meta as unknown as { glob(pattern: string): Record<string, () => Promise<unknown>> }
).glob("../../../convex/**/*.*s");

interface Metadata {
  isPrivate?: boolean;
  memberCount?: number;
}

type Step =
  | ({ kind: "catalog"; observedAt: number } & Required<Metadata>)
  | ({ kind: "assign"; member: string } & Metadata);

const assignStep = fc
  .record(
    {
      member: fc.constantFrom("alice", "bob", "carol"),
      isPrivate: fc.boolean(),
      memberCount: fc.integer({ min: 0, max: 5000 }),
    },
    { requiredKeys: ["member"] },
  )
  .map((value) => ({ kind: "assign" as const, ...value }));

const catalogStep = fc
  .record({ isPrivate: fc.boolean(), memberCount: fc.integer({ min: 0, max: 5000 }) })
  .map((value) => ({ kind: "catalog" as const, observedAt: 0, ...value }));

const plan = fc
  .tuple(catalogStep, fc.array(fc.oneof(assignStep, assignStep, catalogStep), { maxLength: 6 }))
  .map(([first, rest]) =>
    [first, ...rest].map((step, index): Step =>
      step.kind === "catalog" ? { ...step, observedAt: 1_700_000_000_000 + index } : step,
    ),
  );

beforeEach(() => {
  process.env.LASSO_DEVICE_KEY = DEVICE_KEY;
});

afterEach(() => {
  delete process.env.LASSO_DEVICE_KEY;
});

describe("bug 836ee5f: an upsert that omits List metadata keeps what reconciliation stored", () => {
  it("stored isPrivate and memberCount equal the last catalog value, whatever assigns carry", async () => {
    await fc.assert(
      fc.asyncProperty(plan, async (steps) => {
        const t = convexTest(schema, modules);
        const expected: Metadata = {};
        for (const step of steps) {
          const metadata: Metadata = {
            ...(step.isPrivate !== undefined ? { isPrivate: step.isPrivate } : {}),
            ...(step.memberCount !== undefined ? { memberCount: step.memberCount } : {}),
          };
          if (step.kind === "catalog") {
            await t.mutation(api.membership.replaceCatalog, {
              deviceKey: DEVICE_KEY,
              owner,
              observedAt: step.observedAt,
              lists: [{ listId: "L1", name: "Builders", ...metadata }],
            });
          } else {
            await t.mutation(api.membership.recordAssign, {
              deviceKey: DEVICE_KEY,
              owner,
              list: { listId: "L1", name: "Builders", ...metadata },
              results: [
                {
                  memberScreenName: step.member,
                  memberIdentity: `user:${step.member}`,
                  action: "add",
                  outcome: "added",
                  evidence: "server-response",
                },
              ],
            });
          }
          if (step.kind === "catalog") Object.assign(expected, metadata);

          const row = await t.run((ctx) =>
            ctx.db
              .query("lists")
              .withIndex("by_listId", (q) => q.eq("listId", "L1"))
              .unique(),
          );
          expect({ isPrivate: row?.isPrivate, memberCount: row?.memberCount }).toEqual({
            isPrivate: expected.isPrivate,
            memberCount: expected.memberCount,
          });
        }
      }),
      { numRuns: 40 },
    );
  });
});
