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

  it("builds a tie-bar cluster without losing its component tokens", () => {
    const expression = parse("t͡s");
    expect(expression.syntax.children).toEqual([{
      kind: "tie-bar-cluster",
      startTokenIndex: 0,
      endTokenIndex: 2,
      members: [
        { kind: "token", tokenIndex: 0, raw: "t" },
        { kind: "token", tokenIndex: 1, raw: "͡" },
        { kind: "token", tokenIndex: 2, raw: "s" }
      ],
      raw: "t͡s"
    }]);
    expect(expression.relations).toHaveLength(1);
  });

  it("builds chained tie-bar clusters and leaves interrupted markers ungrouped", () => {
    expect(parse("t͡s͡t").syntax.children[0].kind).toBe("tie-bar-cluster");
    expect(parse("t͡ s").syntax.children.map((node) => node.kind))
      .toEqual(["token", "token", "token"]);
  });

  it("keeps dangling tie bars as ordinary structural nodes", () => {
    expect(parse("t͡").syntax.children.map((node) => node.kind)).toEqual(["token", "token"]);
    expect(parse("t͡").relations).toEqual([]);
  });

  it("groups contiguous tone symbols in the syntax tree", () => {
    const expression = parse("˥˩a");
    expect(expression.syntax.children.map((node) => node.kind))
      .toEqual(["tone-symbol-run", "token"]);
    expect(expression.syntax.children[0].raw).toBe("˥˩");
  });

  it("does not group tone symbols across intervening segments", () => {
    expect(parse("˥a˩").syntax.children.map((node) => node.kind))
      .toEqual(["token", "token", "token"]);
  });

  it("recognizes length marks without attaching phonetic meaning", () => {
    const expression = parse("aːɪˑ");
    expect(expression.tokens.filter((token) => token.kind === "structural").map((token) =>
      token.kind === "structural" ? token.role : null
    )).toEqual(["length-mark", "length-mark"]);
  });

  it("keeps stress marks distinct from ordinary boundaries", () => {
    const expression = parse("ˈkaˌta");
    expect(expression.tokens.filter((token) => token.kind === "structural").map((token) =>
      token.kind === "structural" ? token.role : null
    )).toEqual(["stress-mark", "stress-mark"]);
  });

  it("preserves exact source across the complete syntax tree", () => {
    const source = "[ˈt͡sːã˥˩]";
    const expression = parse(source);
    expect(serialize(expression)).toBe(source);
    expect(expression.syntax.children.map((node) => node.raw).join("")).toBe("ˈt͡sːã˥");
    expect(expression.tokens.map((token) => token.raw).join("")).toBe("ˈt͡sːã˥");
  });
});
