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

  it("represents tie bars as explicit structural tokens and relations", () => {
    const expression = parse("t͡s");
    expect(expression.tokens.map((token) => token.kind === "structural" ? token.role : token.kind))
      .toEqual(["segment", "tie-bar", "segment"]);
    expect(expression.relations).toEqual([{
      kind: "tie-bar-connects",
      leftTokenIndex: 0,
      rightTokenIndex: 2,
      marker: "͡",
      raw: "t͡s"
    }]);
  });

  it("supports chained tie-bar relations without merging source segments", () => {
    const expression = parse("t͡s͡t");
    expect(expression.relations).toHaveLength(2);
    expect(expression.relations.map((relation) => [relation.leftTokenIndex, relation.rightTokenIndex]))
      .toEqual([[0, 2], [2, 4]]);
  });

  it("does not create a relation for a dangling tie bar", () => {
    expect(parse("t͡").relations).toEqual([]);
    expect(parse("͡s").relations).toEqual([]);
  });

  it("recognizes length marks without attaching phonetic meaning", () => {
    const expression = parse("aːɪˑ");
    expect(expression.tokens.filter((token) => token.kind === "structural").map((token) =>
      token.kind === "structural" ? token.role : null
    )).toEqual(["length-mark", "length-mark"]);
  });

  it("retains contiguous tone symbols as a lexical run", () => {
    const expression = parse("˥˩a˧");
    expect(expression.groups).toEqual([{
      kind: "tone-symbol-run",
      startTokenIndex: 0,
      endTokenIndex: 1,
      raw: "˥˩"
    }]);
  });

  it("does not join tone symbols across intervening segments", () => {
    expect(parse("˥a˩").groups).toEqual([]);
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
