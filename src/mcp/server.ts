#!/usr/bin/env node
import {config} from '../core/config.js';
import "../core/env.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { logger } from "../core/logger.js";
import { closeAll } from "../core/session.js";
import {closeLoginFlows} from '../core/login-flow.js';
import { accessService } from '../core/access/service.js';
import { createServer, TOOL_NAMES } from "./tools.js";
import {attachStdioShutdown} from './stdio-lifecycle.js';

let activeServer: ReturnType<typeof createServer> | undefined;
let closing: Promise<void> | undefined;

async function main(): Promise<void> {
  const server = createServer();
  activeServer = server;
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("mcp server started", { transport: "stdio", dataDirectory:config.dataDir,tools: [...TOOL_NAMES] });
}

function shutdown(signal: string): Promise<void> {
  return closing ??= (async () => {
  logger.info("shutting down", { signal });
  await closeLoginFlows();
  await activeServer?.close();
  await closeAll();
  await accessService.closeAll();
  process.exit(0);
  })().catch(error => {
    logger.error('shutdown failed', {error: String(error)});
    process.exit(1);
  });
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
attachStdioShutdown(process.stdin, shutdown);

main().catch((error) => {
  logger.error("mcp server failed", { error: String(error) });
  process.exit(1);
});
