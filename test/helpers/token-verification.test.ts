import { requireBearerAuth } from "@modelcontextprotocol/express";
import { OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import type { Response as ExpressResponse, Request } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyAccessToken } from "../../src/helpers/token-verification.js";
import { fetchIssuerMetadata, getIntrospectionConfig } from "../../src/runtime-config.js";

const issuer = "https://auth.example.com";
const introspection = {
  endpoint: `${issuer}/oauth/introspect`,
  clientId: "mcp-resource-server",
  clientSecret: "test-secret",
};
const resource = new URL("https://mcp.example.com/mcp");
const validPayload = {
  active: true,
  ["client_id"]: "client-a",
  sub: "user-a",
  iss: issuer,
  aud: resource.href,
  ["token_usage"]: "access_token",
  ["token_type"]: "Bearer",
  scope: "public_api openid",
  exp: Math.floor(Date.now() / 1000) + 3600,
};

function mockIntrospection(payload: unknown) {
  return vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(payload)));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("verifyAccessToken", () => {
  it("accepts an MCP access token issued to a different client than the introspection caller", async () => {
    mockIntrospection(validPayload);
    const auth = await verifyAccessToken("access-token", issuer, introspection, resource);
    expect(auth).toMatchObject({
      token: "access-token",
      clientId: "client-a",
      scopes: ["public_api", "openid"],
      expiresAt: validPayload.exp,
      extra: { issuer, subject: "user-a" },
    });
    expect(fetch).toHaveBeenCalledWith(introspection.endpoint, expect.objectContaining({
      redirect: "error",
      signal: expect.any(AbortSignal),
    }));
    const init = vi.mocked(fetch).mock.calls[0][1]!;
    const body = new URLSearchParams(init.body as string);
    expect(body.get("client_id")).toBe("mcp-resource-server");
    expect(body.get("client_secret")).toBe("test-secret");
    expect(body.get("token_type_hint")).toBe("access_token");
  });

  it("accepts an audience array containing the MCP resource", async () => {
    mockIntrospection({ ...validPayload, aud: ["another-resource", resource.href] });
    await expect(verifyAccessToken("token", issuer, introspection, resource)).resolves.toBeDefined();
  });

  it("rejects inactive tokens without requiring additional claims", async () => {
    mockIntrospection({ active: false });
    await expect(verifyAccessToken("token", issuer, introspection, resource)).rejects.toMatchObject({ code: OAuthErrorCode.InvalidToken });
  });

  it.each([
    { aud: "https://api.example.com" },
    { iss: "https://other-issuer.example.com" },
    { ["token_usage"]: "refresh_token" },
    { ["token_type"]: "DPoP" },
    { nbf: Math.floor(Date.now() / 1000) + 3600 },
  ])("rejects an unauthorized token: %j", async override => {
    mockIntrospection({ ...validPayload, ...override });
    await expect(verifyAccessToken("token", issuer, introspection, resource)).rejects.toMatchObject({ code: OAuthErrorCode.InvalidToken });
  });

  it.each([
    { active: "true" },
    { aud: void 0 },
    { aud: [resource.href, 42] },
    { scope: ["public_api"] },
    { exp: "123" },
    { exp: 1.5 },
    { exp: void 0 },
    { nbf: "123" },
    { sub: void 0 },
    { ["client_id"]: void 0 },
  ])("fails closed on malformed responses: %j", async override => {
    mockIntrospection({ ...validPayload, ...override });
    await expect(verifyAccessToken("token", issuer, introspection, resource)).rejects.toMatchObject({ code: OAuthErrorCode.ServerError });
  });

  it("always returns the verified MCP resource", async () => {
    mockIntrospection(validPayload);
    await expect(verifyAccessToken("token", issuer, introspection, resource))
      .resolves.toHaveProperty("resource", resource);
  });

  it.each([401, 500, 302])("fails closed on HTTP %s without exposing the response body", async status => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("sensitive details", { status })));
    await expect(verifyAccessToken("token", issuer, introspection, resource))
      .rejects.toThrow("OAuth token introspection is unavailable.");
  });

  it.each(["TimeoutError", "TypeError"])("fails closed on fetch failure: %s", async name => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("sensitive details", name)));
    await expect(verifyAccessToken("token", issuer, introspection, resource)).rejects.toMatchObject({ code: OAuthErrorCode.ServerError });
  });

  it("fails closed on invalid JSON", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("not JSON")));
    await expect(verifyAccessToken("token", issuer, introspection, resource)).rejects.toBeInstanceOf(OAuthError);
  });
});

describe("HTTP bearer authentication", () => {
  it.each([
    { override: {}, status: null },
    { override: { exp: Math.floor(Date.now() / 1000) - 60 }, status: 401 },
    { override: { scope: "openid" }, status: 403 },
    { override: { scope: void 0 }, status: 403 },
    { override: { aud: "another-resource" }, status: 401 },
  ])("enforces token validation, expiry and scopes: %j", async ({ override, status }) => {
    mockIntrospection({ ...validPayload, ...override });
    const middleware = requireBearerAuth({
      verifier: { verifyAccessToken: token => verifyAccessToken(token, issuer, introspection, resource) },
      requiredScopes: ["public_api"],
    });
    const request = { headers: { authorization: "Bearer token" } } as Request;
    const response = {
      status: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
    const next = vi.fn();
    await middleware(request, response as unknown as ExpressResponse, next);
    if (status === null) {
      expect(next).toHaveBeenCalledOnce();
      expect(request.auth).toMatchObject({ token: "token", clientId: "client-a" });
    } else {
      expect(response.status).toHaveBeenCalledWith(status);
      expect(next).not.toHaveBeenCalled();
    }
  });
});

describe("OAuth issuer metadata", () => {
  const discoveryMetadata = {
    issuer,
    ["authorization_endpoint"]: `${issuer}/oauth/authorize`,
    ["token_endpoint"]: `${issuer}/oauth/token`,
    ["introspection_endpoint"]: introspection.endpoint,
  };

  it("fetches OpenID discovery metadata first", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(discoveryMetadata)));
    await expect(fetchIssuerMetadata({ MCP_OAUTH_ISSUER: issuer })).resolves.toEqual(discoveryMetadata);
    expect(fetch).toHaveBeenCalledWith(`${issuer}/.well-known/openid-configuration`);
  });

  it("falls back to OAuth authorization-server metadata", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json(discoveryMetadata));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchIssuerMetadata({ MCP_OAUTH_ISSUER: `${issuer}/` })).resolves.toEqual(discoveryMetadata);
    expect(fetchMock).toHaveBeenNthCalledWith(1, `${issuer}/.well-known/openid-configuration`);
    expect(fetchMock).toHaveBeenNthCalledWith(2, `${issuer}/.well-known/oauth-authorization-server`);
  });

  it("fails when neither discovery endpoint succeeds", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
    await expect(fetchIssuerMetadata({ MCP_OAUTH_ISSUER: issuer }))
      .rejects.toThrow(`Failed to fetch OAuth/OIDC discovery metadata from ${issuer}`);
  });

  it("requires an issuer at startup", async () => {
    await expect(fetchIssuerMetadata({})).rejects.toThrow("Missing required environment variable: MCP_OAUTH_ISSUER");
  });

  it("uses the discovered introspection endpoint and requires client credentials", () => {
    expect(getIntrospectionConfig(introspection.endpoint, {
      MCP_OAUTH_INTROSPECTION_CLIENT_ID: introspection.clientId,
      MCP_OAUTH_INTROSPECTION_CLIENT_SECRET: introspection.clientSecret,
    })).toEqual(introspection);
    for (const name of ["MCP_OAUTH_INTROSPECTION_CLIENT_ID", "MCP_OAUTH_INTROSPECTION_CLIENT_SECRET"]) {
      expect(() => getIntrospectionConfig(introspection.endpoint, {
        MCP_OAUTH_INTROSPECTION_CLIENT_ID: introspection.clientId,
        MCP_OAUTH_INTROSPECTION_CLIENT_SECRET: introspection.clientSecret,
        [name]: "",
      })).toThrow(`Missing required environment variable: ${name}`);
    }
  });
});
