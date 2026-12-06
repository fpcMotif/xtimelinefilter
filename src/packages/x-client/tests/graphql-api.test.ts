import { describe, expect, it, vi } from "bun:test";

import { fakeFetch } from "@tests/helpers/fakes";

import { present } from "@/core/narrow";
import { GraphqlXListApi } from "@/packages/x-client/graphql-api";
import type { GraphqlOperationCatalog } from "@/packages/x-client/graphql-contract";
import type { GraphqlCatalogResolver } from "@/packages/x-client/graphql-ops";
import type { Credentials, GraphqlClientConfig } from "@/packages/x-client/types";

const creds: Credentials = { csrf: "ct0", bearer: "bearer" };
const catalog: GraphqlOperationCatalog = {
  ListAddMember: {
    queryId: "add",
    features: { mutation: true },
    fieldToggles: { withAuxiliaryUserLabels: false, withPayments: false },
  },
  ListRemoveMember: {
    queryId: "remove",
    features: { mutation: true },
    fieldToggles: { withAuxiliaryUserLabels: false, withPayments: false },
  },
  UserByScreenName: {
    queryId: "user",
    features: { lookup: true },
    fieldToggles: { withPayments: false },
  },
};
const changed: GraphqlOperationCatalog = {
  ...catalog,
  ListAddMember: { ...catalog.ListAddMember, queryId: "fresh" },
};
const config: GraphqlClientConfig = { baseUrl: "https://x.com/i/api/graphql", catalog };
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const resolver = (current = catalog, refreshed = changed): GraphqlCatalogResolver => ({
  resolve: vi.fn(async () => current),
  refresh: vi.fn(async () => refreshed),
});
const api = (fetch: typeof globalThis.fetch, source = resolver()) =>
  new GraphqlXListApi(() => creds, { fetch, config, catalog: source });
type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const urlOf = (input: string | URL | Request): string =>
  input instanceof Request ? input.url : String(input);
const bodyOf = (init: RequestInit | undefined): string =>
  typeof init?.body === "string" ? init.body : "";
const list = { id: "L", name: "List" };
const author = { screenName: "u", userId: "U" };

describe("GraphqlXListApi", () => {
  it("sends the mutation descriptor, including current field toggles", async () => {
    const fetch = vi.fn<FetchImpl>(async () => response({ data: { list: {} } }));
    await api(fakeFetch(fetch)).addMember(list, author);
    const [input, init] = present(fetch.mock.calls[0]);
    expect(urlOf(input)).toContain("/add/ListAddMember");
    expect(JSON.parse(bodyOf(init))).toEqual({
      variables: { listId: "L", userId: "U" },
      features: { mutation: true },
      fieldToggles: { withAuxiliaryUserLabels: false, withPayments: false },
      queryId: "add",
    });
  });

  it("removes a known user with the remove descriptor", async () => {
    const fetch = vi.fn<FetchImpl>(async () => response({ data: { list: {} } }));

    await expect(api(fakeFetch(fetch)).removeMember(list, author)).resolves.toBeUndefined();
    expect(urlOf(present(fetch.mock.calls[0])[0])).toContain("/remove/ListRemoveMember");
  });

  it("refuses malformed query IDs before sending a request", async () => {
    const source = resolver({
      ...catalog,
      ListAddMember: { ...catalog.ListAddMember, queryId: "a/../b" },
    });
    const fetch = vi.fn<FetchImpl>();
    const failure = await api(fakeFetch(fetch), source)
      .addMember(list, author)
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ kind: "unknown" });
    expect(failure instanceof Error ? failure.message : "").toMatch(/invalid graphql query id/i);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends nonempty lookup field toggles only when its descriptor has them", async () => {
    const fetch = vi.fn<FetchImpl>(async (input) =>
      urlOf(input).includes("UserByScreenName")
        ? response({ data: { user: { result: { rest_id: "U" } } } })
        : response({ data: { list: {} } }),
    );
    await api(fakeFetch(fetch)).addMember(list, { screenName: "u" });
    const lookup = new URL(urlOf(present(fetch.mock.calls[0])[0]));
    expect(JSON.parse(lookup.searchParams.get("fieldToggles") ?? "{}")).toEqual({
      withPayments: false,
    });
  });

  it.each([
    ["404", () => response({}, 404)],
    [
      "required feature 400",
      () => response({ errors: [{ message: "features cannot be null: mutation" }] }, 400),
    ],
    [
      "missing field toggle 400",
      () => response({ errors: [{ message: "missing fieldToggles: withPayments" }] }, 400),
    ],
  ])("refreshes once and retries changed catalogs after %s", async (_label, make) => {
    const source = resolver();
    const fetch = vi.fn<FetchImpl>(async (input) =>
      urlOf(input).includes("/add/") ? make() : response({ data: { list: {} } }),
    );
    await api(fakeFetch(fetch), source).addMember(list, author);
    expect(source.refresh).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([input]) => urlOf(input))).toEqual([
      "https://x.com/i/api/graphql/add/ListAddMember",
      "https://x.com/i/api/graphql/fresh/ListAddMember",
    ]);
  });

  it("fails plainly without retry when refresh returns the same catalog", async () => {
    const source = resolver(catalog, catalog);
    const fetch = vi.fn(async () => response({}, 404));
    const failure = await api(fakeFetch(fetch), source)
      .addMember(list, author)
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ kind: "unknown" });
    expect(failure instanceof Error ? failure.message : "").toMatch(/catalog is stale/);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("fails plainly when the one allowed retry also finds a stale endpoint", async () => {
    const source = resolver();
    const fetch = vi.fn(async () => response({}, 404));

    const failure = await api(fakeFetch(fetch), source)
      .addMember(list, author)
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ kind: "unknown" });
    expect(failure instanceof Error ? failure.message : "").toMatch(
      /after one compatible refresh/i,
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["generic 400", response({}, 400)],
    ["auth", response({}, 401)],
    ["rate limit", response({}, 429)],
    ["malformed success", new Response("nope", { status: 200 })],
    ["business response", response({ errors: [{ message: "User is already a member" }] })],
  ])("never refreshes %s", async (_label, result) => {
    const source = resolver();
    const fetch = vi.fn(async () => result.clone());
    await expect(api(fakeFetch(fetch), source).addMember(list, author)).rejects.toBeTruthy();
    expect(source.refresh).not.toHaveBeenCalled();
  });

  it.each([
    response({}),
    response({ data: {} }),
    response({ data: { list: null } }),
    response({ data: { list: {} }, errors: { message: "business failure" } }),
  ])("rejects malformed or error-bearing mutation success", async (result) => {
    const fetch = vi.fn(async () => result.clone());
    await expect(api(fakeFetch(fetch)).addMember(list, author)).rejects.toMatchObject({
      kind: "unknown",
    });
  });

  it("accepts valid mutation data beside field-level GraphQL errors", async () => {
    const fetch = vi.fn(async () =>
      response({
        data: { list: {} },
        errors: [{ message: "com.twitter.strato.serialization.DecodeException" }],
      }),
    );

    await expect(api(fakeFetch(fetch)).addMember(list, author)).resolves.toBeUndefined();
  });

  it("does not treat malformed GraphQL error entries as a catalog gateway", async () => {
    const source = resolver();
    const fetch = vi.fn(async () => response({ errors: [null, { message: 1 }] }, 400));

    await expect(api(fakeFetch(fetch), source).addMember(list, author)).rejects.toBeTruthy();
    expect(source.refresh).not.toHaveBeenCalled();
  });

  it("handles an unparseable 400 body without treating it as catalog drift", async () => {
    const source = resolver();
    const fetch = vi.fn(async () => new Response("nope", { status: 400 }));
    await expect(api(fakeFetch(fetch), source).addMember(list, author)).rejects.toBeTruthy();
    expect(source.refresh).not.toHaveBeenCalled();
  });

  it("keeps the retry's real failure instead of masking it as catalog drift", async () => {
    const source = resolver();
    const fetch = vi.fn<FetchImpl>(async (input) =>
      urlOf(input).includes("/fresh/") ? response({}, 401) : response({}, 404),
    );

    await expect(api(fakeFetch(fetch), source).addMember(list, author)).rejects.toMatchObject({
      kind: "auth",
    });
  });

  it("rejects unresolved authors and omits empty optional GraphQL metadata", async () => {
    const noOptionalMetadata = {
      ...catalog,
      ListAddMember: { queryId: "add", features: { mutation: true } },
      UserByScreenName: { queryId: "user", features: { lookup: true } },
    } satisfies GraphqlOperationCatalog;
    const missing = vi.fn<FetchImpl>(async () => response({ data: { user: { result: {} } } }));
    await expect(
      api(fakeFetch(missing), resolver(noOptionalMetadata)).addMember(list, {
        screenName: "missing",
      }),
    ).rejects.toMatchObject({ kind: "not-found" });
    expect(new URL(urlOf(present(missing.mock.calls[0])[0])).searchParams.has("fieldToggles")).toBe(
      false,
    );

    const fetch = vi.fn<FetchImpl>(async () => response({ data: { list: {} } }));
    await api(fakeFetch(fetch), resolver(noOptionalMetadata)).addMember(list, author);
    expect(JSON.parse(bodyOf(present(fetch.mock.calls[0])[1]))).not.toHaveProperty("fieldToggles");

    const same = resolver(noOptionalMetadata, noOptionalMetadata);
    const stale = vi.fn(async () => response({}, 404));
    await expect(api(fakeFetch(stale), same).addMember(list, author)).rejects.toMatchObject({
      kind: "unknown",
    });
  });

  it("caches resolved userId normalized by handle across subsequent mutations", async () => {
    const fetch = vi.fn<FetchImpl>(async (input) =>
      urlOf(input).includes("UserByScreenName")
        ? response({ data: { user: { result: { rest_id: "U42" } } } })
        : response({ data: { list: {} } }),
    );
    const client = api(fakeFetch(fetch));

    await client.addMember(list, { screenName: " Alice " });
    await client.removeMember(list, { screenName: "alice" });
    await client.addMember(list, { screenName: "ALICE" });

    const lookups = fetch.mock.calls.filter(([input]) => urlOf(input).includes("UserByScreenName"));
    expect(lookups).toHaveLength(1);
    const secondBody: unknown = JSON.parse(bodyOf(present(fetch.mock.calls[2])[1]));
    expect(secondBody).toMatchObject({ variables: { listId: "L", userId: "U42" } });
  });

  it("seeds the userId cache when author.userId is supplied directly", async () => {
    const fetch = vi.fn<FetchImpl>(async () => response({ data: { list: {} } }));
    const client = api(fakeFetch(fetch));

    await client.addMember(list, { screenName: "Bob", userId: "B1" });
    await client.removeMember(list, { screenName: " bob " });

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.every(([input]) => !urlOf(input).includes("UserByScreenName"))).toBe(
      true,
    );
    const removeBody: unknown = JSON.parse(bodyOf(present(fetch.mock.calls[1])[1]));
    expect(removeBody).toMatchObject({ variables: { listId: "L", userId: "B1" } });
  });

  it("deduplicates concurrent in-flight UserByScreenName lookups for the same handle", async () => {
    let releaseLookup!: (res: Response) => void;
    const lookupGate = new Promise<Response>((resolve) => {
      releaseLookup = resolve;
    });
    const fetch = vi.fn<FetchImpl>(async (input) =>
      urlOf(input).includes("UserByScreenName") ? lookupGate : response({ data: { list: {} } }),
    );
    const client = api(fakeFetch(fetch));

    const p1 = client.addMember(list, { screenName: "Carol" });
    const p2 = client.removeMember(list, { screenName: "carol" });
    await vi.waitFor(() =>
      expect(
        fetch.mock.calls.filter(([input]) => urlOf(input).includes("UserByScreenName")),
      ).toHaveLength(1),
    );
    releaseLookup(response({ data: { user: { result: { rest_id: "C7" } } } }));

    await Promise.all([p1, p2]);
    expect(
      fetch.mock.calls.filter(([input]) => urlOf(input).includes("UserByScreenName")),
    ).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not cache lookup failures or empty userIds", async () => {
    let attempt = 0;
    const fetch = vi.fn<FetchImpl>(async (input) => {
      if (!urlOf(input).includes("UserByScreenName")) return response({ data: { list: {} } });
      attempt += 1;
      if (attempt === 1) return response({}, 500);
      if (attempt === 2) return response({ data: { user: { result: {} } } });
      return response({ data: { user: { result: { rest_id: "D9" } } } });
    });
    const client = api(fakeFetch(fetch));

    await expect(client.addMember(list, { screenName: "dave", userId: "" })).rejects.toMatchObject({
      kind: "not-found",
    });
    await expect(client.addMember(list, { screenName: "dave" })).rejects.toMatchObject({
      kind: "unknown",
    });
    await expect(client.addMember(list, { screenName: "dave" })).rejects.toMatchObject({
      kind: "not-found",
    });
    await expect(client.addMember(list, { screenName: "dave" })).resolves.toBeUndefined();
    expect(attempt).toBe(3);
  });

  it("evicts the least recently used userId entry after 512 cached authors", async () => {
    const screenNameVar = (url: string): string | undefined => {
      const parsed: unknown = JSON.parse(new URL(url).searchParams.get("variables") ?? "{}");
      return typeof parsed === "object" &&
        parsed !== null &&
        "screen_name" in parsed &&
        typeof parsed.screen_name === "string"
        ? parsed.screen_name
        : undefined;
    };
    const fetch = vi.fn<FetchImpl>(async (input) => {
      const url = urlOf(input);
      if (!url.includes("UserByScreenName")) return response({ data: { list: {} } });
      return response({ data: { user: { result: { rest_id: `id_${screenNameVar(url)}` } } } });
    });
    const client = api(fakeFetch(fetch));

    for (let i = 0; i < 512; i += 1) {
      await client.addMember(list, { screenName: `u${i}`, userId: `id_${i}` });
    }
    await client.addMember(list, { screenName: "u0" });
    await client.addMember(list, { screenName: "u512", userId: "id_512" });
    await client.addMember(list, { screenName: "u0" });
    await client.addMember(list, { screenName: "u1" });

    const lookedUp = fetch.mock.calls
      .filter(([input]) => urlOf(input).includes("UserByScreenName"))
      .map(([input]) => screenNameVar(urlOf(input)));
    expect(lookedUp).toEqual(["u1"]);
  });
});
