import { describe, expect, it } from "vitest";
import { parse } from "../packages/parser/src/index.js";
import { validate } from "../packages/validator/src/index.js";

describe("validation diagnostics", () => {
  it("surfaces parser diagnostics with exact source spans", () => {
    const result = validate(parse("[t͡]"));
    expect(result.issues).toContainEqual(expect.objectContaining({
      code: "DANGLING_TIE_BAR",
      severity: "warning",
      span: { start: 2, end: 3 }
    }));
    expect(result.valid).toBe(true);
  });

  it("attaches token spans to unknown-symbol warnings", () => {
    const result = validate(parse("🜁"));
    expect(result.issues).toContainEqual(expect.objectContaining({
      code: "UNKNOWN_SYMBOL",
      tokenIndex: 0,
      span: { start: 0, end: 2 }
    }));
  });

  it("rejects syntax trees that omit tokens", () => {\n    const expression = parse("ts");\n    const malformed = {\n      ...expression,\n      syntax: { ...expression.syntax, children: expression.syntax.children.slice(1) }\n    } as typeof expression;\n    const result = validate(malformed);\n    expect(result.valid).toBe(false);\n    expect(result.issues).toContainEqual(expect.objectContaining({ code: "AST_INCONSISTENT", severity: "error" }));\n  });\n\n  it("rejects tokens whose source spans do not map to their raw text", () => {\n    const expression = parse("t");\n    const malformed = {\n      ...expression,\n      tokens: [{ ...expression.tokens[0]!, span: { start: 1, end: 2 } }]\n    } as typeof expression;\n    const result = validate(malformed);\n    expect(result.valid).toBe(false);\n    expect(result.issues).toContainEqual(expect.objectContaining({ code: "SOURCE_SPAN_MISMATCH", severity: "error" }));\n  });\n\n  it("does not treat a structurally unmatched delimiter as a valid pair", () => {
    const result = validate(parse("[a"));
    expect(result.issues[0]).toMatchObject({
      code: "UNMATCHED_OPEN_DELIMITER",
      span: { start: 0, end: 1 }
    });
  });
});
