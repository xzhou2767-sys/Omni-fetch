import type {Readable} from 'node:stream';

/** The SDK transport does not translate stdin EOF into server.onclose. Own
 * that boundary explicitly so an abandoned client cannot leave a login alive. */
export function attachStdioShutdown(input: Readable, shutdown: (reason: string) => Promise<void>): () => void {
  let closing: Promise<void> | undefined;
  const end = () => { closing ??= shutdown('stdin-end'); };
  const close = () => { closing ??= shutdown('stdin-close'); };
  input.once('end', end);
  input.once('close', close);
  return () => { input.off('end', end); input.off('close', close); };
}
