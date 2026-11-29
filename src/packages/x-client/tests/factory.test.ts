import { describe, expect, it, vi } from "bun:test";

import { fakeFetch } from "@tests/helpers/fakes";

import { present } from "@/core/narrow";
import { DomXListApi } from "@/packages/x-client/dom-api";
import type { PageDriver } from "@/packages/x-client/dom-page-driver";
import { createXListApi } from "@/packages/x-client/factory";
import { GraphqlXListApi } from "@/packages/x-client/graphql-api";
import { RestXListApi } from "@/packages/x-client/rest-api";

type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const urlOf = (input: string | URL | Request): string =>
  input instanceof Request ? input.url : String(input);

const fakeDriver: PageDriver = {
  openListsDialog: async () => {},
  isChecked: async () => false,
  toggleList: async () => {},
  commit: async () => "immediate",
  close: async () => {},
};
function runtime() {
  const credentials = vi.fn(() => ({ csrf: "c", bearer: "b" }));
  const createPageDriver = vi.fn(() => fakeDriver);
  const fetch = fakeFetch(
    vi.fn(async () => new Response(JSON.stringify({ data: { list: {} } }), { status: 200 })),
  );
  return { fetch, credentials, createPageDriver };
}

describe("createXListApi", () => {
  it("builds REST by default and keeps credentials lazy", async () => {
    const deps = runtime();
    const api = createXListApi("rest", deps);

    expect(api).toBeInstanceOf(RestXListApi);
    expect(deps.credentials).not.toHaveBeenCalled();
    expect(deps.createPageDriver).not.toHaveBeenCalled();

    await api.addMember({ id: "1", name: "Research" }, { screenName: "jack" });
    expect(deps.credentials).toHaveBeenCalledTimes(1);
  });

  it("creates a PageDriver only for DOM", () => {
    const deps = runtime();
    const api = createXListApi("dom", deps);

    expect(api).toBeInstanceOf(DomXListApi);
    expect(deps.createPageDriver).toHaveBeenCalledTimes(1);
    expect(deps.credentials).not.toHaveBeenCalled();
  });

  it("keeps credentials lazy for GraphQL", async () => {
    const deps = runtime();
    const api = createXListApi("graphql", deps);

    expect(api).toBeInstanceOf(GraphqlXListApi);
    expect(deps.credentials).not.toHaveBeenCalled();
    expect(deps.createPageDriver).not.toHaveBeenCalled();

    await api.addMember({ id: "1", name: "Research" }, { screenName: "jack", userId: "2" });
    expect(deps.credentials).toHaveBeenCalledTimes(1);
  });

  it("falls back to REST for an unknown strategy", () => {
    const deps = runtime();
    const api: unknown = Reflect.apply(createXListApi, undefined, ["other", deps]);
    expect(api).toBeInstanceOf(RestXListApi);
  });

  it("uses the provided GraphQL ops resolver", async () => {
    const fetchMock = vi.fn<FetchImpl>(
      async () => new Response(JSON.stringify({ data: { list: {} } }), { status: 200 }),
    );
    const deps = { ...runtime(), fetch: fakeFetch(fetchMock) };
    const live = {
      ListAddMember: { queryId: "liveAdd", features: {} },
      ListRemoveMember: { queryId: "liveRm", features: {} },
      UserByScreenName: { queryId: "liveUser", features: {} },
    };
    const graphqlCatalog = { resolve: vi.fn(async () => live), refresh: vi.fn(async () => live) };
    const api = createXListApi("graphql", { ...deps, graphqlCatalog });

    await api.addMember({ id: "1", name: "Research" }, { screenName: "jack", userId: "2" });

    expect(graphqlCatalog.resolve).toHaveBeenCalledTimes(1);
    expect(urlOf(present(fetchMock.mock.calls[0])[0])).toBe(
      "https://x.com/i/api/graphql/liveAdd/ListAddMember",
    );
  });

  it("defaults to a scraping resolver seeded with the static fallback ids", async () => {
    const fetchMock = vi.fn<FetchImpl>(async (input) =>
      urlOf(input) === "https://x.com/"
        ? new Response("", { status: 200 }) // empty body → scrape finds nothing
        : new Response(JSON.stringify({ data: { list: {} } }), { status: 200 }),
    );
    const deps = { ...runtime(), fetch: fakeFetch(fetchMock) };
    const api = createXListApi("graphql", deps);

    await api.addMember({ id: "1", name: "Research" }, { screenName: "jack", userId: "2" });

    const urls = fetchMock.mock.calls.map((c) => urlOf(c[0]));
    expect(urls[0]).toBe("https://x.com/"); // scrape attempt…
    expect(urls.at(-1)).toContain("yhAkn9q5qaSCxPg_fpykDw/ListAddMember"); // …then static seed
  });
});
