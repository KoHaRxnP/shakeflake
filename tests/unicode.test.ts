import { describe, expect, it } from "vitest";
import { normalizeUnicode, toUnicodeScalars, splitGraphemes } from "../packages/core/src/index.js";

describe("Unicode utilities", () => {
  it("iterates supplementary-plane characters as one scalar", () => {
    expect(toUnicodeScalars("𝼀")).toHaveLength(1);
    expect(toUnicodeScalars("𝼀")[0]?.hex).toBe("1DF00");
  });
  it("keeps a base and combining mark in one grapheme", () => {
    expect(splitGraphemes("n̥")).toEqual(["n̥"]);
  });
  it("normalizes only when explicitly requested", () => {
    expect(normalizeUnicode("a\u0303", "NFC")).toBe("ã");
    expect("a\u0303").not.toBe("ã");
  });
});
