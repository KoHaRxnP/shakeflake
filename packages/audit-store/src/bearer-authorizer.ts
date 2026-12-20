import type {
  AuditHeadAction,
  AuditHeadAuthorization
} from "./sqlite-http-service.js";

export interface AuditHeadAuthenticatedPrincipal {
  readonly id: string;
}

export interface BearerAuditHeadAuthorizerOptions {
  /** Validate token signature, issuer, audience, expiry, and revocation. Never return unverified claims. */
  readonly authenticate: (
    token: string,
    request: Request
  ) => AuditHeadAuthenticatedPrincipal | null | Promise<AuditHeadAuthenticatedPrincipal | null>;
  /** Enforce per-principal, per-log permissions after token authentication. */
  readonly authorize: (
    principal: AuditHeadAuthenticatedPrincipal,
    logId: string,
    action: AuditHeadAction
  ) => boolean | Promise<boolean>;
}

/**
 * Builds the service authorization callback from an application's real
 * bearer-token verifier and per-log authorization policy.
 *
 * This helper deliberately does not issue tokens, parse JWTs, or implement
 * cryptography. Token validation remains the host application's responsibility.
 */
export function createBearerAuditHeadAuthorizer(
  options: BearerAuditHeadAuthorizerOptions
): (
  request: Request,
  logId: string,
  action: AuditHeadAction
) => Promise<AuditHeadAuthorization> {
  return async (request, logId, action) => {
    const authorization = request.headers.get("authorization");
    const match = authorization?.match(/^Bearer ([^\s]+)$/i);
    if (!match) return { status: "unauthenticated" };

    let principal: AuditHeadAuthenticatedPrincipal | null;
    try {
      principal = await options.authenticate(match[1]!, request);
    } catch {
      return { status: "unauthenticated" };
    }
    if (!principal || typeof principal.id !== "string" || !principal.id.trim()) {
      return { status: "unauthenticated" };
    }

    let allowed: boolean;
    try {
      allowed = await options.authorize(principal, logId, action);
    } catch {
      return { status: "forbidden" };
    }
    return allowed
      ? { status: "authorized", principalId: principal.id }
      : { status: "forbidden" };
  };
}
