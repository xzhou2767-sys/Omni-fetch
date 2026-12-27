import { createInterface } from 'node:readline';
import { accessService } from '../core/access/service.js';

export async function runAccessCLI(args: string[]) {
  const print = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
  if (args.length === 1 && args[0] === 'capabilities') { print(accessService.capabilities()); return; }
  if (args.length) { print({ accessContractVersion: 1, ok: false, error: { code: 'invalid_argument', message: 'Use access capabilities or access with NDJSON commands on stdin' } }); process.exitCode = 2; return; }
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of input) {
      if (!line.trim()) continue;
      let command: unknown;
      try { command = JSON.parse(line); } catch { print({ accessContractVersion: 1, ok: false, error: { code: 'invalid_argument', message: 'Expected one JSON command per line' } }); continue; }
      print(await accessService.call(command));
    }
  } finally { await accessService.closeAll(); }
}
