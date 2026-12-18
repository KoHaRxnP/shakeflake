import type { PhoneticExpression } from "@shakeflake/core";
import { INITIAL_INVENTORY } from "@shakeflake/data";

export interface ValidationIssue {
  readonly code: "EMPTY_EXPRESSION" | "UNKNOWN_SYMBOL";
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly tokenIndex?: number;
}

export interface ValidationResult {
  readonly valid: boolean;
  readonly issues: readonly ValidationIssue[];
}

/** Unknown symbols are warnings, not errors: extensions and narrow transcription must remain possible. */
export function validate(expression: PhoneticExpression): ValidationResult {
  const issues: ValidationIssue[] = [];
  if (expression.tokens.length === 0) {
    issues.push({ code: "EMPTY_EXPRESSION", severity: "warning", message: "The transcription contains no tokens." });
  }

  expression.tokens.forEach((token, tokenIndex) => {
    if (token.kind !== "segment") return;
    const known = INITIAL_INVENTORY.some((entry) => entry.sequence === token.raw);
    if (!known) {
      issues.push({
        code: "UNKNOWN_SYMBOL",
        severity: "warning",
        message: `Symbol "${token.raw}" is not present in the current seed inventory.`,
        tokenIndex
      });
    }
  });

  return { valid: !issues.some((issue) => issue.severity === "error"), issues };
}
