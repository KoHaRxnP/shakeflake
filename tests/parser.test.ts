import { describe, expect, it } from "vitest";
import { parse, serialize } from "../packages/parser/src/index.js";

describe("parser", () => {
  it("preserves source and bracket delimiters", () => {
    const source = "[n̥ãt̪]";
    const expression = parse(source, { notation: "ipa" });
    expect(expression.delimiters).toEqual({ open: "[", close: "]" });
    expect(serialize(expression)).toBe(source);
  });

  it("splits adjacent base scalars while attaching following combining marks", () => {
    const expression = parse("tsã");
    expect(expression.tokens.map((token) => token.raw)).toEqual(["t", "s", "ã"]);
    expect(expression.tokens[2]).toMatchObject({
      kind: "lexical-atom", base: "a", diacritics: [{ text: "̃", codePoints: [0x0303] }]
    });
  });

  it("keeps consecutive combining marks as separate ordered diacritics", () => {
    const expression = parse("ḁ̃");
    expect(expression.tokens[0]).toMatchObject({
      kind: "lexical-atom",
      base: "a",
      diacritics: [
        { text: "̥", codePoints: [0x0325] },
        { text: "̃", codePoints: [0x0303] }
      ]
    });
  });

  it("preserves leading combining marks as orphan tokens with diagnostics", () => {
    const expression = parse("̃a");
    expect(expression.tokens.map((token) => token.kind)).toEqual(["orphan-combining-mark", "lexical-atom"]);
    expect(expression.tokens[0]).toMatchObject({
      kind: "orphan-combining-mark", raw: "̃", codePoints: [0x0303],
      span: { start: 0, end: 1 }
    });
    expect(expression.diagnostics).toContainEqual({
      code: "ORPHAN_COMBINING_MARK",
      severity: "warning",
      message: "Combining mark has no preceding lexical atom in the current token stream.",
      span: { start: 0, end: 1 }
    });
    expect(serialize(expression)).toBe("̃a");
  });

  it("does not attach a combining mark across a boundary", () => {
    const expression = parse("a ̃");
    expect(expression.tokens.map((token) => token.kind)).toEqual([
      "lexical-atom", "boundary", "orphan-combining-mark"
    ]);
  });

  it("records scalar identity without assigning meaning to spacing modifier letters", () => {
    const expression = parse("aʰ˞");
    expect(expression.tokens.map((token) => token.raw)).toEqual(["a", "ʰ", "˞"]);
    expect(expression.tokens.map((token) => token.kind)).toEqual([
      "lexical-atom", "lexical-atom", "lexical-atom"
    ]);
    expect(expression.tokens.map((token) =>
      token.kind === "lexical-atom" ? token.baseCodePoint : null
    )).toEqual([0x0061, 0x02B0, 0x02DE]);
    expect(expression.tokens[1]).toMatchObject({
      kind: "lexical-atom", base: "ʰ", baseCodePoint: 0x02B0, diacritics: []
    });
  });

  it("keeps multi-scalar sequences as separate lexical atoms unless marks attach", () => {
    const expression = parse("t͡s");
    expect(expression.tokens.map((token) => token.raw)).toEqual(["t", "͡", "s"]);
    expect(expression.tokens.every((token) =>
      token.kind === "lexical-atom" ? Array.from(token.base).length === 1 : true
    )).toBe(true);
  });

  it("preserves unfamiliar symbols rather than discarding them", () => {
    const expression = parse("[ʘ]");
    expect(expression.tokens.some((token) => token.kind === "lexical-atom" && token.raw === "ʘ")).toBe(true);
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
        { kind: "token", tokenIndex: 0, raw: "t", span: { start: 0, end: 1 } },
        { kind: "token", tokenIndex: 1, raw: "͡", span: { start: 1, end: 2 } },
        { kind: "token", tokenIndex: 2, raw: "s", span: { start: 2, end: 3 } }
      ],
      raw: "t͡s",
      span: { start: 0, end: 3 }
    }]);
    expect(expression.relations).toHaveLength(1);
  });

  it("builds chained tie-bar clusters and leaves interrupted markers ungrouped", () => {
    expect(parse("t͡s͡t").syntax.children[0]!.kind).toBe("tie-bar-cluster");
    expect(parse("t͡ s").syntax.children.map((node) => node.kind)).toEqual(["token", "token", "token", "token"]);
  });

  it("keeps dangling tie bars as ordinary structural nodes", () => {
    expect(parse("t͡").syntax.children.map((node) => node.kind)).toEqual(["token", "token"]);
    expect(parse("t͡").relations).toEqual([]);
  });

  it("groups contiguous tone symbols in the syntax tree", () => {
    const expression = parse("˥˩a");
    expect(expression.syntax.children.map((node) => node.kind)).toEqual(["tone-symbol-run", "token"]);
    expect(expression.syntax.children[0]!.raw).toBe("˥˩");
  });

  it("does not group tone symbols across intervening segments", () => {
    expect(parse("˥a˩").syntax.children.map((node) => node.kind)).toEqual(["token", "token", "token"]);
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

  it("tracks half-open UTF-16 source spans, including supplementary characters", () => {
    const expression = parse("[😀.t͡s]");
    expect(expression.tokens.map((token) => token.span)).toEqual([
      { start: 1, end: 3 },
      { start: 3, end: 4 },
      { start: 4, end: 5 },
      { start: 5, end: 6 },
      { start: 6, end: 7 }
    ]);
    expect(expression.syntax.span).toEqual({ start: 1, end: 7 });
    expect(expression.syntax.children[2]!.span).toEqual({ start: 4, end: 7 });
  });

  it("reports dangling tie bars and unmatched delimiters with source spans", () => {
    const dangling = parse("[t͡]");
    expect(dangling.diagnostics).toContainEqual({
      code: "DANGLING_TIE_BAR",
      severity: "warning",
      message: "Tie bar is not positioned between two lexical atoms in the current structural model.",
      span: { start: 2, end: 3 }
    });
    const unmatched = parse("[abc");
    expect(unmatched.diagnostics[0]).toMatchObject({
      code: "UNMATCHED_OPEN_DELIMITER",
      span: { start: 0, end: 1 }
    });
  });

  it("handles slash delimiters and reports unmatched closing delimiters", () => {
    expect(parse("/a/").delimiters).toEqual({ open: "/", close: "/" });
    expect(parse("a/").diagnostics[0]).toMatchObject({
      code: "UNMATCHED_CLOSE_DELIMITER", span: { start: 1, end: 2 }
    });
    expect(() => parse("a", { requireDelimiters: true })).toThrow(SyntaxError);
  });

  it("preserves exact source across the complete syntax tree", () => {
    const source = "[ˈt͡sːã˥˩]";
    const expression = parse(source);
    expect(serialize(expression)).toBe(source);
    expect(expression.syntax.children.map((node) => node.raw).join("")).toBe("ˈt͡sːã˥˩");
    expect(expression.tokens.map((token) => token.raw).join("")).toBe("ˈt͡sːã˥˩");
  });
});
