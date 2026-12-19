import type { PhoneticExpression, SourceSpan } from "@shakeflake/core";
import { INITIAL_INVENTORY } from "@shakeflake/data";

export interface ValidationIssue {
  readonly code:
    | "EMPTY_EXPRESSION"
    | "UNKNOWN_SYMBOL"
    | "DANGLING_TIE_BAR"
    | "UNMATCHED_OPEN_DELIMITER"
    | "UNMATCHED_CLOSE_DELIMITER";
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly tokenIndex?: number;
  readonly span?: SourceSpan;
}

export interface ValidationResult {
  readonly valid: boolean;
  readonly issues: readonly ValidationIssue[];
}

/** Unknown symbols and conservative parser diagnostics remain warnings to allow extensions and narrow transcription. */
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

  expression.tokens.forEach((token, tokenIndex) => {
    if (token.kind !== "segment") return;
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
