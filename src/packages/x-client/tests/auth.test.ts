import { describe, expect, it } from "bun:test";

import { createDocumentAuth, PUBLIC_WEB_BEARER } from "@/packages/x-client/auth";
import { XApiError } from "@/packages/x-client/types";

describe("createDocumentAuth", () => {
  it("reads ct0 from the cookie jar as the csrf token", () => {
    const auth = createDocumentAuth({ getCookie: () => "guest_id=1; ct0=abc123; lang=en" });
    expect(auth.credentials().csrf).toBe("abc123");
  });

  it("uses a provided bearer, otherwise the seeded public web bearer", () => {
    expect(createDocumentAuth({ getCookie: () => "ct0=x", bearer: "B" }).credentials().bearer).toBe(
      "B",
    );
    expect(createDocumentAuth({ getCookie: () => "ct0=x" }).credentials().bearer).toBe(
      PUBLIC_WEB_BEARER,
    );
    expect(PUBLIC_WEB_BEARER.length).toBeGreaterThan(20);
  });

  it("url-decodes cookie values", () => {
    expect(createDocumentAuth({ getCookie: () => "ct0=a%20b" }).credentials().csrf).toBe("a b");
  });

  it("reads document.cookie by default and skips empty cookie segments", () => {
    document.cookie = "ct0=from-document";
    const auth = createDocumentAuth();
    expect(auth.credentials().csrf).toBe("from-document");
  });

  it("handles a cookie segment without an equals sign", () => {
    const auth = createDocumentAuth({ getCookie: () => "; ct0 ; lang=en" });
    expect(auth.credentials().csrf).toBe("ct0");
  });

  it("throws a typed auth error when ct0 is absent (logged out)", () => {
    const auth = createDocumentAuth({ getCookie: () => "guest_id=1" });
    expect(() => auth.credentials()).toThrow(XApiError);
    try {
      auth.credentials();
    } catch (e) {
      expect(e).toBeInstanceOf(XApiError);
      expect(e).toMatchObject({ kind: "auth" });
    }
  });

  it("throws a typed auth error when ct0 has malformed percent-encoding", () => {
    const auth = createDocumentAuth({ getCookie: () => "ct0=%E0%A4%A" });
    expect(() => auth.credentials()).toThrow(XApiError);
    try {
      auth.credentials();
    } catch (e) {
      expect(e).toBeInstanceOf(XApiError);
      expect(e).not.toBeInstanceOf(URIError);
      expect(e).toMatchObject({ kind: "auth" });
    }
  });
});
