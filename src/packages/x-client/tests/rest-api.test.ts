import { describe, expect, it, vi } from "bun:test";

import { fakeFetch } from "@tests/helpers/fakes";

import { present } from "@/core/narrow";
import {
  addToList,
  blockUser,
  muteUser,
  removeFromList,
  RestXListApi,
  unmuteUser,
} from "@/packages/x-client/rest-api";
import type { Credentials, XList } from "@/packages/x-client/types";
import { XApiError } from "@/packages/x-client/types";

const creds: Credentials = { csrf: "ct0", bearer: "BEARER" };
const ok = () => new Response(JSON.stringify({}), { status: 200 });

type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function parseBody(init: RequestInit): Record<string, string> {
  const body = typeof init.body === "string" ? init.body : "";
  return Object.fromEntries(new URLSearchParams(body));
}

function firstCall(fetchMock: { mock: { calls: Array<Parameters<FetchImpl>> } }): {
  url: string;
  init: RequestInit;
} {
  const [input, init] = present(fetchMock.mock.calls[0]);
  return { url: input instanceof Request ? input.url : String(input), init: init ?? {} };
}

describe("v1.1 REST writes", () => {
  it("addToList POSTs lists/members/create.json with list_id + screen_name and auth headers", async () => {
    const fetchMock = vi.fn<FetchImpl>(async () => ok());
    await addToList({ fetch: fakeFetch(fetchMock), creds }, "L1", "jack");
    const { url, init } = firstCall(fetchMock);
    expect(url).toBe("https://x.com/i/api/1.1/lists/members/create.json");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("include");
    expect(new Headers(init.headers).get("x-csrf-token")).toBe("ct0");
    expect(parseBody(init)).toEqual({
      list_id: "L1",
      screen_name: "jack",
      skip_status: "true",
      include_entities: "false",
    });
  });

  it("muteUser and blockUser hit the right endpoints by screen_name", async () => {
    const fetchMock = vi.fn<FetchImpl>(async () => ok());
    const deps = { fetch: fakeFetch(fetchMock), creds };
    await muteUser(deps, "jack");
    await blockUser(deps, "jack");
    const urls = fetchMock.mock.calls.map(([input]) =>
      input instanceof Request ? input.url : String(input),
    );
    expect(urls).toEqual([
      "https://x.com/i/api/1.1/mutes/users/create.json",
      "https://x.com/i/api/1.1/blocks/create.json",
    ]);
    for (const [, init] of fetchMock.mock.calls) {
      expect(parseBody(init as RequestInit)).toEqual({
        screen_name: "jack",
        skip_status: "true",
        include_entities: "false",
      });
    }
  });

  it("removeFromList POSTs the destroy endpoint", async () => {
    const fetchMock = vi.fn<FetchImpl>(async () => ok());
    await removeFromList({ fetch: fakeFetch(fetchMock), creds }, "L1", "jack");
    const { url, init } = firstCall(fetchMock);
    expect(url).toBe("https://x.com/i/api/1.1/lists/members/destroy.json");
    expect(parseBody(init)).toEqual({
      list_id: "L1",
      screen_name: "jack",
      skip_status: "true",
      include_entities: "false",
    });
  });

  it("maps HTTP 429 to rate-limited and 403 to auth", async () => {
    const rl = vi.fn(async () => new Response("{}", { status: 429 }));
    await expect(muteUser({ fetch: fakeFetch(rl), creds }, "x")).rejects.toMatchObject({
      kind: "rate-limited",
    });
    const auth = vi.fn(async () => new Response("{}", { status: 403 }));
    await expect(muteUser({ fetch: fakeFetch(auth), creds }, "x")).rejects.toMatchObject({
      kind: "auth",
    });
  });

  it("classifies v1.1 error payloads", async () => {
    const already = vi.fn(
      async () =>
        new Response(JSON.stringify({ errors: [{ message: "Already added to List." }] }), {
          status: 200,
        }),
    );
    await expect(
      addToList({ fetch: fakeFetch(already), creds }, "L1", "jack"),
    ).rejects.toMatchObject({ kind: "already-member" });

    const authCode = vi.fn(
      async () =>
        new Response(JSON.stringify({ errors: [{ code: 89, message: "token expired" }] }), {
          status: 200,
        }),
    );
    await expect(muteUser({ fetch: fakeFetch(authCode), creds }, "jack")).rejects.toMatchObject({
      kind: "auth",
    });

    const unknown = vi.fn(
      async () => new Response(JSON.stringify({ errors: [{}] }), { status: 200 }),
    );
    await expect(muteUser({ fetch: fakeFetch(unknown), creds }, "jack")).rejects.toMatchObject({
      kind: "unknown",
      message: "v1.1 error",
    });
  });

  it("handles non-json success bodies and non-ok failures", async () => {
    const textOk = vi.fn(async () => new Response("not json", { status: 200 }));
    await expect(muteUser({ fetch: fakeFetch(textOk), creds }, "jack")).resolves.toBeUndefined();

    const textFail = vi.fn(async () => new Response("not json", { status: 500 }));
    await expect(muteUser({ fetch: fakeFetch(textFail), creds }, "jack")).rejects.toMatchObject({
      kind: "unknown",
      message: "HTTP 500",
    });
  });

  it("RestXListApi.addMember adds by screen_name (no id resolution)", async () => {
    const fetchMock = vi.fn<FetchImpl>(async () => ok());
    const api = new RestXListApi(fakeFetch(fetchMock), () => creds);
    const list: XList = { id: "L9", name: "Research" };
    await api.addMember(list, { screenName: "alice" });
    const { url, init } = firstCall(fetchMock);
    expect(url).toContain("lists/members/create.json");
    expect(parseBody(init)).toEqual({
      list_id: "L9",
      screen_name: "alice",
      skip_status: "true",
      include_entities: "false",
    });
  });

  it("RestXListApi resolves credentials lazily for removal", async () => {
    let credentialReads = 0;
    const fetchMock = vi.fn<FetchImpl>(async () => ok());
    const api = new RestXListApi(fakeFetch(fetchMock), () => {
      credentialReads += 1;
      return creds;
    });
    await api.removeMember({ id: "L9", name: "Research" }, { screenName: "alice" });
    expect(credentialReads).toBe(1);
    const { url } = firstCall(fetchMock);
    expect(url).toContain("lists/members/destroy.json");
  });

  it("surfaces typed errors from REST helpers", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 429 }));
    await expect(
      new RestXListApi(fakeFetch(fetchMock), () => creds).addMember(
        { id: "L", name: "List" },
        { screenName: "x" },
      ),
    ).rejects.toBeInstanceOf(XApiError);
  });
});

describe("story beats 6 & 8 — typed failure detail", () => {
  it("carries x-rate-limit-reset on HTTP 429 so the toast can say 'try again in N min'", async () => {
    const rl = vi.fn(
      async () =>
        new Response("{}", { status: 429, headers: { "x-rate-limit-reset": "1750000000" } }),
    );
    await expect(addToList({ fetch: fakeFetch(rl), creds }, "L1", "jack")).rejects.toMatchObject({
      kind: "rate-limited",
      resetAt: 1750000000,
    });
  });

  it("maps protected-account refusals (code 104) to the protected outcome", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            errors: [{ code: 104, message: "You aren't allowed to add this member to this list." }],
          }),
          { status: 200 },
        ),
    );
    await expect(
      addToList({ fetch: fakeFetch(fetchMock), creds }, "L1", "jack"),
    ).rejects.toMatchObject({ kind: "protected" });
  });

  it("unmuteUser hits mutes/users/destroy.json (the Undo verb for Muted @jane)", async () => {
    const fetchMock = vi.fn<FetchImpl>(async () => ok());
    await unmuteUser({ fetch: fakeFetch(fetchMock), creds }, "jane");
    const { url, init } = firstCall(fetchMock);
    expect(url).toBe("https://x.com/i/api/1.1/mutes/users/destroy.json");
    expect(parseBody(init)).toEqual({
      screen_name: "jane",
      skip_status: "true",
      include_entities: "false",
    });
  });

  it("maps v1.1 error code 88 to rate-limited with the reset header", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ errors: [{ code: 88, message: "Rate limit exceeded" }] }), {
          status: 200,
          headers: { "x-rate-limit-reset": "1750000456" },
        }),
    );
    await expect(
      addToList({ fetch: fakeFetch(fetchMock), creds }, "L1", "jack"),
    ).rejects.toMatchObject({ kind: "rate-limited", resetAt: 1750000456 });
  });
});
