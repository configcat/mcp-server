import type { OAuthMetadata } from "@modelcontextprotocol/server";
import { z } from "zod";

export type ServerMode = "stdio" | "http";

export interface HttpServerConfig {
  host: string;
  port: number;
  path: string;
  allowedHosts?: string[];
  publicBaseUrl: URL;
  endpointUrl: URL;
}

export interface OAuthIntrospectionConfig {
  endpoint: string;
  clientId: string;
  clientSecret: string;
}

const issuerMetadataSchema = z.object({
  issuer: z.string().min(1),
  ["authorization_endpoint"]: z.string().url(),
  ["token_endpoint"]: z.string().url(),
  ["introspection_endpoint"]: z.string().url(),
  ["registration_endpoint"]: z.string().url().optional(),
  ["revocation_endpoint"]: z.string().url().optional(),
  ["jwks_uri"]: z.string().url().optional(),
  ["service_documentation"]: z.string().url().optional(),
  ["response_types_supported"]: z.array(z.string()).min(1),
  ["scopes_supported"]: z.array(z.string()).optional(),
  ["response_modes_supported"]: z.array(z.string()).optional(),
  ["grant_types_supported"]: z.array(z.string()).optional(),
  ["token_endpoint_auth_methods_supported"]: z.array(z.string()).optional(),
  ["token_endpoint_auth_signing_alg_values_supported"]: z.array(z.string()).optional(),
  ["revocation_endpoint_auth_methods_supported"]: z.array(z.string()).optional(),
  ["revocation_endpoint_auth_signing_alg_values_supported"]: z.array(z.string()).optional(),
  ["introspection_endpoint_auth_methods_supported"]: z.array(z.string()).optional(),
  ["introspection_endpoint_auth_signing_alg_values_supported"]: z.array(z.string()).optional(),
  ["code_challenge_methods_supported"]: z.array(z.string()).optional(),
  ["client_id_metadata_document_supported"]: z.boolean().optional(),
  ["authorization_response_iss_parameter_supported"]: z.boolean().optional(),
  ["dpop_signing_alg_values_supported"]: z.array(z.string()).optional(),
}).passthrough();

function getRequiredEnv(name: string, env: NodeJS.ProcessEnv): string {
  const value = env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parseCsv(value: string | undefined): string[] {
  if (!value) {
    return [];
  }

  return value
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
}

function normalizeMcpPath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed || trimmed === "/") {
    return "/mcp";
  }

  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function parsePort(value: string | undefined): number {
  if (!value) {
    return 3000;
  }

  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid MCP_HTTP_PORT value: ${value}. Expected an integer in the range 1-65535.`);
  }

  return parsed;
}

export function resolveServerMode(argv: string[]): ServerMode {
  const requestedMode = argv[2];
  if (!requestedMode) {
    return "stdio";
  }

  if (requestedMode === "stdio" || requestedMode === "http") {
    return requestedMode;
  }

  throw new Error(`Unknown mode: ${requestedMode}. Use one of: stdio, http.`);
}

export function getHttpServerConfig(env: NodeJS.ProcessEnv): HttpServerConfig {
  const host = env.MCP_HTTP_HOST ?? "127.0.0.1";
  const port = parsePort(env.MCP_HTTP_PORT);
  const path = normalizeMcpPath(env.MCP_HTTP_PATH ?? "/mcp");
  const allowedHosts = parseCsv(env.MCP_HTTP_ALLOWED_HOSTS);
  const publicBaseUrl = new URL(env.MCP_HTTP_PUBLIC_BASE_URL ?? `http://${host}:${port}`);
  const endpointUrl = new URL(path, publicBaseUrl);

  const config: HttpServerConfig = {
    host,
    port,
    path,
    publicBaseUrl,
    endpointUrl,
  };

  if (allowedHosts.length > 0) {
    config.allowedHosts = allowedHosts;
  }

  return config;
}

export async function fetchIssuerMetadata(env: NodeJS.ProcessEnv): Promise<OAuthMetadata> {
  const issuer = getRequiredEnv("MCP_OAUTH_ISSUER", env);
  if (!z.string().url().safeParse(issuer).success) {
    throw new Error("MCP_OAUTH_ISSUER must be a valid HTTPS URL.");
  }
  const issuerUrl = new URL(issuer);
  if (issuerUrl.protocol !== "https:" || issuerUrl.username || issuerUrl.password
    || issuerUrl.href.includes("?") || issuerUrl.href.includes("#")) {
    throw new Error("MCP_OAUTH_ISSUER must be an HTTPS URL without credentials, query, or fragment.");
  }
  const base = issuer.replace(/\/$/, "");
  const oauthUrl = new URL(issuer);
  oauthUrl.pathname = `/.well-known/oauth-authorization-server${oauthUrl.pathname.replace(/\/$/, "")}`;
  const urls = [
    `${base}/.well-known/openid-configuration`,
    oauthUrl.href,
  ];

  for (const url of urls) {
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const metadata = issuerMetadataSchema.safeParse(await res.json());
      if (!metadata.success) {
        throw new Error("Invalid OAuth/OIDC discovery metadata.");
      }
      if (metadata.data.issuer !== issuer) {
        throw new Error("OAuth/OIDC discovery issuer does not match MCP_OAUTH_ISSUER.");
      }
      const endpoints = [
        metadata.data.authorization_endpoint,
        metadata.data.token_endpoint,
        metadata.data.introspection_endpoint,
        metadata.data.registration_endpoint,
        metadata.data.revocation_endpoint,
        metadata.data.jwks_uri,
      ];
      for (const value of endpoints) {
        if (value === void 0) {
          continue;
        }
        const endpoint = new URL(value);
        if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.href.includes("#")) {
          throw new Error("OAuth/OIDC metadata endpoints must use HTTPS and have no credentials or fragment.");
        }
      }
      return metadata.data;
    }
  }
  throw new Error(`Failed to fetch OAuth/OIDC discovery metadata from ${issuer}`);
}

export function getIntrospectionConfig(introspectionUrl: string, env: NodeJS.ProcessEnv): OAuthIntrospectionConfig {
  return {
    endpoint: introspectionUrl,
    clientId: getRequiredEnv("MCP_OAUTH_INTROSPECTION_CLIENT_ID", env),
    clientSecret: getRequiredEnv("MCP_OAUTH_INTROSPECTION_CLIENT_SECRET", env),
  };
}
