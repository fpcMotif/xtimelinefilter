import { describe, expect, it } from "bun:test";

import { greet } from "../index";

describe("example package", () => {
  it("greets through the entry point", () => {
    expect(greet("Lasso")).toBe("Hello, Lasso!");
  });
});
