import { type AuthInfo, OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { OAuthIntrospectionConfig } from "../runtime-config.js";

const timestampSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const introspectionSchema = z.object({
  active: z.literal(true),
  ["client_id"]: z.string().min(1),
  sub: z.string().min(1),
  iss: z.string().min(1),
  aud: z.union([z.string().min(1), z.array(z.string().min(1)).nonempty()]),
  ["token_usage"]: z.string(),
  ["token_type"]: z.string(),
  scope: z.string().optional(),
  exp: timestampSchema,
  nbf: timestampSchema.optional(),
});

export async function verifyAccessToken(
  token: string,
  issuer: string,
  config: OAuthIntrospectionConfig,
  resource: URL
): Promise<AuthInfo> {
  const body = new URLSearchParams({ token });
  body.set("token_type_hint", "access_token");
  if (config.clientId) {
    body.set("client_id", config.clientId);
  }
  if (config.clientSecret) {
    body.set("client_secret", config.clientSecret);
  }

  let response: Response;
  let payload: unknown;
  try {
    response = await fetch(config.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    if (!response.ok) {
      console.error(`OAuth token introspection failed: HTTP ${response.status}`);
      throw new OAuthError(OAuthErrorCode.ServerError, `OAuth token introspection failed: HTTP ${response.status}`);
    }
    payload = await response.json();
  } catch (error) {
    if (error instanceof OAuthError) {
      throw error;
    }
    console.error("OAuth token introspection is unavailable.");
    throw new OAuthError(OAuthErrorCode.ServerError, "OAuth token introspection is unavailable.");
  }

  const status = z.object({ active: z.boolean() }).safeParse(payload);
  if (!status.success) {
    console.error("Invalid OAuth token introspection response.");
    throw new OAuthError(OAuthErrorCode.ServerError, "Invalid OAuth token introspection response.");
  }
  if (!status.data.active) {
    console.error("Token is inactive.");
    throw new OAuthError(OAuthErrorCode.InvalidToken, "Token is inactive.");
  }

  const result = introspectionSchema.safeParse(payload);
  if (!result.success) {
    console.error("Invalid OAuth token introspection response.");
    throw new OAuthError(OAuthErrorCode.ServerError, "Invalid OAuth token introspection response.");
  }
  const data = result.data;
  const audiences = typeof data.aud === "string" ? [data.aud] : data.aud;
  if (!audiences.includes(resource.href)) {
    console.error("Token is not intended for this MCP server.");
    throw new OAuthError(OAuthErrorCode.InvalidToken, "Token is not intended for this MCP server.");
  }
  if (data.iss !== issuer) {
    console.error("Unexpected token issuer.");
    throw new OAuthError(OAuthErrorCode.InvalidToken, "Unexpected token issuer.");
  }
  if (data.token_usage !== "access_token" || data.token_type !== "Bearer") {
    console.error("A Bearer access token is required.");
    throw new OAuthError(OAuthErrorCode.InvalidToken, "A Bearer access token is required.");
  }
  if (typeof data.nbf === "number" && data.nbf > Date.now() / 1000) {
    console.error("Token is not yet valid.");
    throw new OAuthError(OAuthErrorCode.InvalidToken, "Token is not yet valid.");
  }

  return {
    token,
    clientId: data.client_id,
    scopes: data.scope ? data.scope.split(/\s+/).filter(Boolean) : [],
    expiresAt: data.exp,
    resource,
    extra: { issuer: data.iss, subject: data.sub },
  };
}
