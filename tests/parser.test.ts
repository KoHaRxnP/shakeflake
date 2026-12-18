import { describe, expect, it } from "vitest";
import { parse, serialize } from "../packages/parser/src/index.js";

describe("parser", () => {
  it("preserves source and bracket delimiters", () => {
    const source = "[n̥ãt̪]";
    const expression = parse(source, { notation: "ipa" });
    expect(expression.delimiters).toEqual({ open: "[", close: "]" });
    expect(serialize(expression)).toBe(source);
  });
  it("preserves unfamiliar symbols rather than discarding them", () => {
    const expression = parse("[ʘ]");
    expect(expression.tokens.some((token) => token.kind === "segment" && token.raw === "ʘ")).toBe(true);
  });
  it("accepts unbracketed input by default", () => {
    expect(parse("t").tokens).toHaveLength(1);
  });
});
