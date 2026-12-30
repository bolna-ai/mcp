import { createHash } from "node:crypto";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";

/**
 * Phase 2 auth (OAuth via Bolna's Supabase project). Two credential shapes
 * are accepted on the Authorization header, forwarded to api.bolna.ai
 * unchanged either way:
 *
 * 1. A Supabase-issued OAuth access token — verified by calling Supabase's
 *    own /oauth/userinfo endpoint (confirmed live 2026-07-17). This project's
 *    access tokens are signed HS256 (a shared secret), not RS256/ES256, so
 *    local JWKS-based signature verification (jose's createRemoteJWKSet)
 *    does NOT work here — JWKS only ever publishes asymmetric public keys.
 *    Calling /oauth/userinfo instead is a standard OAuth pattern (similar to
 *    RFC 7662 token introspection) and works regardless of signing
 *    algorithm. api.bolna.ai independently validates the same token against
 *    Supabase to resolve the account, so no user_id -> API key lookup
 *    exists or is needed in this server.
 * 2. A raw Bolna API key — passed through as before (phase 1), kept working
 *    for Claude Code/Cursor/etc. users who paste their own key directly
 *    rather than going through OAuth. Covers both a main account's key
 *    (`bn-...`) and a sub-account's own key (`sa-...`, returned by
 *    create_sub_account/list_sub_accounts) — a sub-account key used to fall
 *    through to the Supabase check below and fail, since it doesn't match
 *    `bn-`, which meant connecting directly as a sub-account never worked.
 *    Fixed 2026-07-31.
 *
 * For local development, set BOLNA_API_KEY and omit the Authorization
 * header entirely — this fallback only ever applies when no header is
 * present, so it never masks a real (even if invalid) caller-supplied
 * credential.
 */

const SUPABASE_ISSUER = "https://hbcyinehbjcanmnqywtg.supabase.co/auth/v1";
const VERIFY_CACHE_MAX_TTL_MS = 5 * 60 * 1000;
const VERIFY_CACHE_MAX_SIZE = 500;

interface CachedAuth {
  info: AuthInfo;
  expiresAt: number;
}

const verifyCache = new Map<string, CachedAuth>();

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function decodeJwtExpMs(token: string): number | undefined {
  const parts = token.split(".");
  const payloadPart = parts[1];
  if (parts.length !== 3 || !payloadPart) return undefined;
  try {
    const json = Buffer.from(payloadPart, "base64url").toString("utf8");
    const payload = JSON.parse(json) as { exp?: unknown };
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function getCached(cacheKey: string, now: number): AuthInfo | undefined {
  const entry = verifyCache.get(cacheKey);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    verifyCache.delete(cacheKey);
    return undefined;
  }
  return entry.info;
}

function setCached(cacheKey: string, info: AuthInfo, token: string, now: number): void {
  const expMs = decodeJwtExpMs(token);
  const maxExpiry = now + VERIFY_CACHE_MAX_TTL_MS;
  const expiresAt = expMs !== undefined ? Math.min(expMs, maxExpiry) : maxExpiry;
  if (expiresAt <= now) return;
  if (verifyCache.size >= VERIFY_CACHE_MAX_SIZE) {
    const oldest = verifyCache.keys().next().value;
    if (oldest !== undefined) verifyCache.delete(oldest);
  }
  verifyCache.set(cacheKey, { info, expiresAt });
}

export function clearVerifyCache(): void {
  verifyCache.clear();
}

export async function verifyToken(
  _req: Request,
  bearerToken?: string
): Promise<AuthInfo | undefined> {
  if (!bearerToken) {
    const envKey = process.env.BOLNA_API_KEY;
    if (!envKey) return undefined;
    return { token: envKey, clientId: "local-dev", scopes: [] };
  }

  if (bearerToken.startsWith("bn-") || bearerToken.startsWith("sa-")) {
    return { token: bearerToken, clientId: "direct-api-key", scopes: [] };
  }

  const now = Date.now();
  const cacheKey = hashToken(bearerToken);
  const cached = getCached(cacheKey, now);
  if (cached) return cached;

  let res: Response;
  try {
    res = await fetch(`${SUPABASE_ISSUER}/oauth/userinfo`, {
      headers: { Authorization: `Bearer ${bearerToken}` },
    });
  } catch (err) {
    const reason = err instanceof Error ? err.name : "UnknownError";
    console.error("[mcp] supabase userinfo request failed", { reason });
    throw new Error(`Supabase auth unavailable (${reason})`);
  }

  if (res.status === 401 || res.status === 403) {
    console.warn("[mcp] supabase userinfo rejected token", { status: res.status });
    return undefined;
  }

  if (!res.ok) {
    console.error("[mcp] supabase userinfo unavailable", { status: res.status });
    throw new Error(`Supabase auth unavailable (HTTP ${res.status})`);
  }

  const userinfo = await res.json();
  const info: AuthInfo = {
    token: bearerToken,
    clientId: typeof userinfo.sub === "string" ? userinfo.sub : "supabase-user",
    scopes: [],
    extra: { sub: userinfo.sub, email: userinfo.email },
  };
  setCached(cacheKey, info, bearerToken, now);
  return info;
}

export interface ToolExtra {
  authInfo?: AuthInfo;
}

/**
 * `override` lets a single call target a different Bolna account than the
 * one the connection authenticated with — e.g. a sub-account's key (from
 * list_sub_accounts' api_key field) — without reconnecting. Every tool
 * exposes this as an optional api_key argument.
 */
export function getApiKey(extra: ToolExtra, override?: string): string | undefined {
  return override || extra?.authInfo?.token || process.env.BOLNA_API_KEY || undefined;
}
