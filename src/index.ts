#!/usr/bin/env node

import { createMcpExpressApp, getOAuthProtectedResourceMetadataUrl, mcpAuthMetadataRouter, requireBearerAuth } from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { Request, Response } from "express";
import { handleShutdown } from "./helpers/shutdown.js";
import { verifyAccessToken } from "./helpers/token-verification.js";
import { HttpClient } from "./http.js";
import { fetchIssuerMetadata, getHttpServerConfig, getIntrospectionConfig, resolveServerMode } from "./runtime-config.js";
import { registerConfigCatAPITools } from "./tools/configcat-api.js";
import { registerConfigCatDocsTools } from "./tools/configcat-docs.js";

const serverName = "ConfigCat MCP";
const serverVersion = "0.2.1";

const serverMode = resolveServerMode(process.argv);
const serverInstructions = `Feature Flag & Setting value tools come in two variants. Choose by the Config's evaluationVersion:
- "v1": get-setting-value, update-setting-value, replace-setting-value, get-setting-values, post-setting-values
- "v2": get-setting-value-v2, update-setting-value-v2, replace-setting-value-v2, get-setting-values-v2, post-setting-values-v2

Before the first value call for a Config, read evaluationVersion with get-config (if you only have a settingId, call get-setting first to get the configId). Reuse the result for that Config. Never mix variants.`;

const http = new HttpClient(`${serverName}/${serverVersion} (${serverMode})`);

async function createServer(): Promise<McpServer> {
  const server = new McpServer(
    { name: serverName, version: serverVersion },
    {
      capabilities: { tools: {} },
      instructions: serverInstructions,
    }
  );

  registerConfigCatAPITools(server, http);
  await registerConfigCatDocsTools(server, http);

  return server;
}

async function runStdio(): Promise<void> {
  const server = await createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);

  handleShutdown(() => server.close());
}

async function runHttp(): Promise<void> {
  const httpConfig = getHttpServerConfig(process.env);
  const issuerMetadata = await fetchIssuerMetadata(process.env);

  if (!issuerMetadata.introspection_endpoint) {
    throw new Error("Introspection endpoint is missing in the issuer metadata");
  }

  const introspectionConfig = getIntrospectionConfig(issuerMetadata.introspection_endpoint, process.env);

  const app = createMcpExpressApp({
    host: httpConfig.host,
    allowedHosts: httpConfig.allowedHosts,
  });
  // Disable the "X-Powered-By" header for security reasons.
  app.disable("x-powered-by");

  // Unauthenticated health check for load balancers. It reports that this process is up.
  app.get("/health", (_req: Request, res: Response) => {
    res.status(200).json({ status: "ok" });
  });

  const excludedScopes = ["offline_access"];

  app.use(mcpAuthMetadataRouter({
    oauthMetadata: issuerMetadata,
    resourceServerUrl: httpConfig.endpointUrl,
    scopesSupported: (issuerMetadata.scopes_supported ?? []).filter(scope => !excludedScopes.includes(scope)),
    resourceName: serverName,
  }));

  const authMiddleware = requireBearerAuth({
    verifier: {
      verifyAccessToken: token => verifyAccessToken(token, issuerMetadata.issuer, introspectionConfig, httpConfig.endpointUrl),
    },
    requiredScopes: ["public_api"],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(httpConfig.endpointUrl),
  });

  const onerror = (error: Error): void => {
    console.error("Error handling MCP request", error);
  };
  const handler = createMcpHandler(createServer, { onerror });
  const nodeHandler = toNodeHandler(handler, { onerror });

  app.all(httpConfig.path, authMiddleware, (req: Request, res: Response) => {
    void nodeHandler(req, res, req.body as unknown);
  });

  const listener = app.listen(httpConfig.port, httpConfig.host, () => {
    console.error(`ConfigCat MCP HTTP server listening on ${httpConfig.host}:${httpConfig.port}${httpConfig.path}`);
  });

  handleShutdown(async () => {
    const drained = new Promise<void>((resolve, reject) => listener.close(err => err ? reject(err) : resolve()));
    await handler.close();
    await drained;
  }, { forceClose: () => listener.closeAllConnections() });
}

async function main() {
  if (serverMode === "http") {
    runHttp();
    return;
  }

  await runStdio();
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
