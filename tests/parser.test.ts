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

  it("represents tie bars as explicit structural tokens", () => {
    const expression = parse("t͡s");
    expect(expression.tokens.map((token) => token.kind === "structural" ? token.role : token.kind))
      .toEqual(["segment", "tie-bar", "segment"]);
    expect(expression.tokens.map((token) => token.raw).join("")).toBe("t͡s");
  });

  it("recognizes length marks without attaching phonetic meaning", () => {
    const expression = parse("aːɪˑ");
    expect(expression.tokens.filter((token) => token.kind === "structural").map((token) =>
      token.kind === "structural" ? token.role : null
    )).toEqual(["length-mark", "length-mark"]);
  });

  it("retains tone symbols as separate lexical tokens", () => {
    const expression = parse("˥˩a");
    expect(expression.tokens.slice(0, 2).map((token) =>
      token.kind === "structural" ? token.role : token.kind
    )).toEqual(["tone-symbol", "tone-symbol"]);
  });

  it("keeps stress marks distinct from ordinary boundaries", () => {
    const expression = parse("ˈkaˌta");
    expect(expression.tokens.filter((token) => token.kind === "structural").map((token) =>
      token.kind === "structural" ? token.role : null
    )).toEqual(["stress-mark", "stress-mark"]);
  });

  it("preserves exact source across mixed structural tokens and combining marks", () => {
    const source = "[ˈt͡sːã˥]";
    const expression = parse(source);
    expect(serialize(expression)).toBe(source);
    expect(expression.tokens.map((token) => token.raw).join("")).toBe("ˈt͡sːã˥");
  });
});
