import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { convexTest } from "convex-test";
import * as fc from "fast-check";

import { api } from "../../../convex/_generated/api";
import schema from "../../../convex/schema";

const DEVICE_KEY = "property-replica-device-key";
const modules = (
  import.meta as unknown as { glob(pattern: string): Record<string, () => Promise<unknown>> }
).glob("../../../convex/**/*.*s");

interface Change {
  revision: number;
  atomicGroupId?: string;
}

type Pager = (
  cursor: number,
  limit: number,
) => Promise<{ changes: Change[]; cursor: number; done: boolean }>;

const batchSizes = fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 6 });
const limits = fc.array(fc.integer({ min: 1, max: 5 }), { minLength: 1, maxLength: 4 });

function folderEntity(folderId: string) {
  return {
    kind: "folder" as const,
    key: JSON.stringify(["folder", folderId]),
    folderId,
    value: {
      folderId,
      name: folderId,
      sortIndex: 0,
      createdAt: 10,
      updatedAt: 10,
      deletedAt: null,
    },
  };
}

async function drain(pager: Pager, pageLimits: number[]): Promise<Change[][]> {
  const pages: Change[][] = [];
  let cursor = 0;
  for (let index = 0; index < 64; index += 1) {
    const page = await pager(cursor, pageLimits[index % pageLimits.length]!);
    pages.push(page.changes);
    cursor = page.cursor;
    if (page.done) return pages;
  }
  throw new Error("pull never reported done");
}

function expectWholeGroups(sizes: number[], pages: Change[][]): void {
  const total = sizes.reduce((sum, size) => sum + size, 0);
  expect(pages.flat().map((change) => change.revision)).toEqual(
    Array.from({ length: total }, (_, index) => index + 1),
  );
  const pageOfGroup = new Map<string, number>();
  for (const [pageIndex, page] of pages.entries()) {
    for (const change of page) {
      if (change.atomicGroupId === undefined) continue;
      expect(pageOfGroup.get(change.atomicGroupId) ?? pageIndex).toBe(pageIndex);
      pageOfGroup.set(change.atomicGroupId, pageIndex);
    }
  }
}

function preFixPager(sizes: number[]): Pager {
  const changes: Change[] = [];
  for (const [batch, size] of sizes.entries()) {
    for (let member = 0; member < size; member += 1) {
      changes.push({
        revision: changes.length + 1,
        ...(size > 1 ? { atomicGroupId: `group-${batch}` } : {}),
      });
    }
  }
  return async (cursor, limit) => {
    const rows = changes.filter((change) => change.revision > cursor).slice(0, limit + 1);
    const page = rows.slice(0, limit);
    return { changes: page, cursor: page.at(-1)?.revision ?? cursor, done: rows.length <= limit };
  };
}

beforeEach(() => {
  process.env.LASSO_DEVICE_KEY = DEVICE_KEY;
});

afterEach(() => {
  delete process.env.LASSO_DEVICE_KEY;
});

describe("bug 026693b: a pull page never splits an atomic group", () => {
  it("for any stream of grouped and single writes and any page limits, each group arrives in one page", async () => {
    await fc.assert(
      fc.asyncProperty(batchSizes, limits, async (sizes, pageLimits) => {
        const t = convexTest(schema, modules);
        for (const [batch, size] of sizes.entries()) {
          await t.mutation(api.folderReplica.push, {
            deviceKey: DEVICE_KEY,
            mutations: Array.from({ length: size }, (_, member) => ({
              operationId: `op-${batch}-${member}`,
              baseRevision: 0,
              ...(size > 1 ? { atomicGroupId: `group-${batch}`, atomicGroupSize: size } : {}),
              entity: folderEntity(`folder-${batch}-${member}`),
            })),
          });
        }
        const pages = await drain(
          (cursor, limit) =>
            t.query(api.folderReplica.pull, { deviceKey: DEVICE_KEY, cursor, limit }),
          pageLimits,
        );
        expectWholeGroups(sizes, pages);
      }),
      { numRuns: 40 },
    );
  });

  it("red proof: the property fails against the pre-fix pager that cut pages at the limit", async () => {
    await expect(
      fc.assert(
        fc.asyncProperty(batchSizes, limits, async (sizes, pageLimits) => {
          expectWholeGroups(sizes, await drain(preFixPager(sizes), pageLimits));
        }),
        { numRuns: 100 },
      ),
    ).rejects.toThrow();
  });
});
