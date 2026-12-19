import type { PhoneticExpression, SourceSpan, PhoneticSyntaxChild } from "@shakeflake/core";
import { INITIAL_INVENTORY } from "@shakeflake/data";

export interface ValidationIssue {
  readonly code:
    | "EMPTY_EXPRESSION"
    | "UNKNOWN_SYMBOL"
    | "DANGLING_TIE_BAR"
    | "ORPHAN_COMBINING_MARK"
    | "UNMATCHED_OPEN_DELIMITER"
    | "UNMATCHED_CLOSE_DELIMITER"
    | "SOURCE_SPAN_MISMATCH"
    | "AST_INCONSISTENT";
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly tokenIndex?: number;
  readonly span?: SourceSpan;
}

export interface ValidationResult {
  readonly valid: boolean;
  readonly issues: readonly ValidationIssue[];
}

function syntaxNodeTokenRange(node: PhoneticSyntaxChild): readonly number[] {
  if (node.kind === "token") return [node.tokenIndex];
  return node.members.map((member) => member.tokenIndex);
}

function validateSourceSpans(expression: PhoneticExpression, issues: ValidationIssue[]): void {
  for (let index = 0; index < expression.tokens.length; index += 1) {
    const token = expression.tokens[index]!;
    const { start, end } = token.span;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start ||
        expression.source.slice(start, end) !== token.raw) {
      issues.push({
        code: "SOURCE_SPAN_MISMATCH",
        severity: "error",
        message: `Token ${index} does not map to its exact source slice.`,
        tokenIndex: index,
        span: token.span
      });
    }
  }

  if (expression.tokens.map((token) => token.raw).join("") !== expression.syntax.raw) {
    issues.push({
      code: "AST_INCONSISTENT", severity: "error",
      message: "The syntax-tree body must equal the concatenated raw token stream.",
      span: expression.syntax.span
    });
  }

  if (expression.tokens.length > 0) {
    const firstToken = expression.tokens[0]!;
    const lastToken = expression.tokens[expression.tokens.length - 1]!;
    if (firstToken.span.start !== expression.syntax.span.start ||
        lastToken.span.end !== expression.syntax.span.end) {
      issues.push({
        code: "SOURCE_SPAN_MISMATCH", severity: "error",
        message: "Token spans must cover the complete syntax body.",
        span: expression.syntax.span
      });
    }
  } else if (expression.syntax.raw.length !== 0 ||
             expression.syntax.span.start !== expression.syntax.span.end) {
    issues.push({
      code: "AST_INCONSISTENT", severity: "error",
      message: "An expression without tokens must have an empty syntax body.",
      span: expression.syntax.span
    });
  }

  for (let index = 1; index < expression.tokens.length; index += 1) {
    const previous = expression.tokens[index - 1]!;
    const current = expression.tokens[index]!;
    if (previous.span.end !== current.span.start) {
      issues.push({
        code: "SOURCE_SPAN_MISMATCH", severity: "error",
        message: "Token spans must be contiguous and cover the complete syntax body.",
        tokenIndex: index, span: current.span
      });
      break;
    }
  }

  const { start, end } = expression.syntax.span;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start ||
      expression.source.slice(start, end) !== expression.syntax.raw) {
    issues.push({
      code: "SOURCE_SPAN_MISMATCH",
      severity: "error",
      message: "The syntax-tree root does not map to its exact source slice.",
      span: expression.syntax.span
    });
  }
}

function validateSyntaxTree(expression: PhoneticExpression, issues: ValidationIssue[]): void {
  let expectedTokenIndex = 0;
  for (const child of expression.syntax.children) {
    const indexes = syntaxNodeTokenRange(child);
    if (indexes.length === 0 || indexes[0] !== expectedTokenIndex ||
        indexes.some((value, offset) => value !== expectedTokenIndex + offset)) {
      issues.push({
        code: "AST_INCONSISTENT",
        severity: "error",
        message: "Syntax-tree children must cover the token stream exactly once and in source order.",
        span: child.span
      });
      return;
    }

    const firstIndex = indexes[0]!;
    const lastIndex = indexes[indexes.length - 1]!;
    const tokenSlice = expression.tokens.slice(firstIndex, lastIndex + 1);
    const expectedRaw = tokenSlice.map((token) => token.raw).join("");
    const firstToken = tokenSlice[0];
    const lastToken = tokenSlice[tokenSlice.length - 1];
    if (!firstToken || !lastToken ||
        child.raw !== expectedRaw ||
        child.span.start !== firstToken.span.start ||
        child.span.end !== lastToken.span.end) {
      issues.push({
        code: "AST_INCONSISTENT",
        severity: "error",
        message: "A syntax-tree node does not match its referenced token range.",
        span: child.span
      });
      return;
    }

    if (child.kind === "tie-bar-cluster") {
      const validShape = indexes.length >= 3 && indexes.length % 2 === 1 &&
        indexes.every((value, offset) => {
          const token = expression.tokens[value]!;
          return offset % 2 === 0 ? token.kind === "lexical-atom" :
            token.kind === "structural" && token.role === "tie-bar";
        });
      if (!validShape) {
        issues.push({
          code: "AST_INCONSISTENT", severity: "error",
          message: "Tie-bar cluster members must alternate lexical-atom and tie-bar tokens.",
          span: child.span
        });
        return;
      }
    }

    if (child.kind === "tone-symbol-run") {
      const validShape = indexes.length >= 2 && indexes.every((value) => {
        const token = expression.tokens[value]!;
        return token.kind === "structural" && token.role === "tone-symbol";
      });
      if (!validShape) {
        issues.push({
          code: "AST_INCONSISTENT", severity: "error",
          message: "Tone-symbol runs must contain at least two consecutive tone-symbol tokens.",
          span: child.span
        });
        return;
      }
    }

    expectedTokenIndex = lastIndex + 1;
  }

  if (expectedTokenIndex !== expression.tokens.length) {
    issues.push({
      code: "AST_INCONSISTENT",
      severity: "error",
      message: "Syntax-tree children do not cover the complete token stream.",
      span: expression.syntax.span
    });
  }
}

/** Unknown symbols remain warnings; malformed source mappings or AST structure are errors. */
export function validate(expression: PhoneticExpression): ValidationResult {
  const issues: ValidationIssue[] = [];
  if (expression.tokens.length === 0) {
    issues.push({ code: "EMPTY_EXPRESSION", severity: "warning", message: "The transcription contains no tokens." });
  }

  for (const diagnostic of expression.diagnostics) {
    issues.push({
      code: diagnostic.code,
      severity: diagnostic.severity,
      message: diagnostic.message,
      span: diagnostic.span
    });
  }

  validateSourceSpans(expression, issues);
  validateSyntaxTree(expression, issues);

  expression.tokens.forEach((token, tokenIndex) => {
    if (token.kind !== "lexical-atom") return;
    const known = INITIAL_INVENTORY.some((entry) => entry.sequence === token.raw);
    if (!known) {
      issues.push({
        code: "UNKNOWN_SYMBOL",
        severity: "warning",
        message: `Symbol "${token.raw}" is not present in the current seed inventory.`,
        tokenIndex,
        span: token.span
      });
    }
  });

  return { valid: !issues.some((issue) => issue.severity === "error"), issues };
}
