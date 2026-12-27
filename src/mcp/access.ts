import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { repoRoot } from '../core/env.js';
import { commandSchema } from '../core/access/contract.js';
import { AccessService, accessService } from '../core/access/service.js';

export const ACCESS_TOOL_NAMES = ['access_capabilities', 'access', 'access_guide'] as const;
const files = ['SKILL.md', 'references/interface.md', 'references/method.md'] as const;
export async function guideFile(file: typeof files[number]) { return readFile(path.join(repoRoot, 'skills', 'omni-access', file), 'utf8'); }
function result(payload: unknown, isError = false) { return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }], ...(isError ? { isError: true } : {}) }; }
export function registerAccess(server: McpServer, service: AccessService = accessService) {
  server.registerTool('access_capabilities', { description: 'Discover access contract 1 backends, limits and skill/resource entry without starting a browser.', inputSchema: {} }, async () => result(service.capabilities()));
  server.registerTool('access', { description: 'Execute explicit generic access commands; read access_guide or skill://omni-access/SKILL.md for evidence, constraints and raw lifecycle. Does not infer platform semantics.', inputSchema: { command: commandSchema } }, async ({ command }, extra) => {
    const payload = await service.call(command, extra.signal); return result(payload, payload.ok === false);
  });
  server.registerTool('access_guide', { description: 'Read the access guide as ordinary resource content; does not claim host skill activation.', inputSchema: { file: z.enum(files).default('SKILL.md') } }, async ({ file }) => result({ accessContractVersion: 1, guideVersion: '1.0.0', uri: 'skill://omni-access/' + file, text: await guideFile(file), delivery: 'resource-content', hostSkillActivated: false }));
  for (const file of files) {
    const uri = 'skill://omni-access/' + file;
    server.registerResource('omni-access/' + file, uri, { mimeType: 'text/markdown', description: file === 'SKILL.md' ? 'omni-access guide; access contract 1; ordinary resource fallback' : 'omni-access reference' }, async () => ({ contents: [{ uri, mimeType: 'text/markdown', text: await guideFile(file) }] }));
  }
  const previous = server.server.onclose;
  server.server.onclose = () => { previous?.(); void service.closeAll(); };
}
