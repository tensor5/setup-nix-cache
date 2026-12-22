import { describe, expect, it } from "bun:test";
import { errorMessage, positiveInt } from "../../src/util";

describe("positiveInt", () => {
  it("parses valid values", () => {
    expect(positiveInt("8", 4)).toBe(8);
  });

  it("falls back for empty, missing, non-numeric and zero", () => {
    expect(positiveInt(undefined, 4)).toBe(4);
    expect(positiveInt("", 4)).toBe(4);
    expect(positiveInt("abc", 4)).toBe(4);
    expect(positiveInt("0", 4)).toBe(4);
  });

  it("clamps negatives to 1", () => {
    expect(positiveInt("-5", 4)).toBe(1);
  });
});

describe("errorMessage", () => {
  it("handles errors and other values", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("text")).toBe("text");
  });
});
