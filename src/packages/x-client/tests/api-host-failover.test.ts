import { describe, expect, it } from "bun:test";

import { fakeFetch } from "@tests/helpers/fakes";

import { createApiHostFailover } from "@/packages/x-client/x-http";

const LEGACY = "https://x.com/i/api/1.1/lists/ownerships.json?count=1";
const REBUILT = "https://api.x.com/1.1/lists/ownerships.json?count=1";

function server(answer: (url: string) => Response | Error) {
  const calls: string[] = [];
  const fetch = fakeFetch(async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    const result = answer(url);
    if (result instanceof Error) throw result;
    return result;
  });
  return { calls, fetch: createApiHostFailover(fetch) };
}

describe("createApiHostFailover", () => {
  it("uses the legacy host while it answers", async () => {
    const { calls, fetch } = server(() => new Response("{}"));
    expect((await fetch(LEGACY)).status).toBe(200);
    expect(calls).toEqual([LEGACY]);
  });

  it("moves to api.x.com on a 404 and stays there for later calls", async () => {
    const { calls, fetch } = server(
      (url) => new Response("{}", { status: url === LEGACY ? 404 : 200 }),
    );
    expect((await fetch(LEGACY)).status).toBe(200);
    expect((await fetch(LEGACY, { method: "POST", body: "a=1" })).status).toBe(200);
    expect(calls).toEqual([LEGACY, REBUILT, REBUILT]);
  });

  it("moves back when the rebuilt host stops answering (rollout reversed)", async () => {
    let rebuiltLive = true;
    const { calls, fetch } = server(
      (url) => new Response("{}", { status: (url === REBUILT) === rebuiltLive ? 200 : 404 }),
    );
    await fetch(LEGACY);
    rebuiltLive = false;
    expect((await fetch(LEGACY)).status).toBe(200);
    expect((await fetch(LEGACY)).status).toBe(200);
    expect(calls).toEqual([LEGACY, REBUILT, REBUILT, LEGACY, LEGACY]);
  });

  it("retries a GET on a network error but never re-sends a write", async () => {
    const { calls, fetch } = server((url) =>
      url === LEGACY ? new TypeError("offline") : new Response("{}"),
    );
    expect((await fetch(LEGACY)).status).toBe(200);

    const writes = server((url) =>
      url === LEGACY ? new TypeError("offline") : new Response("{}"),
    );
    await expect(writes.fetch(LEGACY, { method: "POST", body: "a=1" })).rejects.toThrow("offline");
    expect(writes.calls).toEqual([LEGACY]);
    expect(calls).toEqual([LEGACY, REBUILT]);
  });

  it("returns the original 404 when both hosts miss, and leaves other URLs alone", async () => {
    const { calls, fetch } = server((url) =>
      url.startsWith("https://abs") ? new Response("js") : new Response("{}", { status: 404 }),
    );
    expect((await fetch(LEGACY)).status).toBe(404);
    expect((await fetch("https://abs.twimg.com/a.js")).status).toBe(200);
    expect(calls).toEqual([LEGACY, REBUILT, "https://abs.twimg.com/a.js"]);
  });
});
