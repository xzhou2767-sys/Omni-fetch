import { Deadline } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';
import { createInstagramManagedComposer, type InstagramOwnedOpener } from './managed-composer.js';
import { isPersistentSourceDriver, type InstagramPersistentSourceDriver } from './persistent-source.js';
import type { InstagramReadIntent } from './verified-auth.js';
/** Private assembly only. Never imported or called by the default singleton. */
export function createInstagramPreparedRegistration(deps: { source: InstagramPersistentSourceDriver; open: InstagramOwnedOpener; cleanupMs?: number }) {
  if (!deps || Object.keys(deps).some(k => !['source','open','cleanupMs'].includes(k)) || !isPersistentSourceDriver(deps.source)) throw new AppError('invalid_argument','registration需要私有factory签发source capability');
  const composer = createInstagramManagedComposer(deps);
  return Object.freeze({
    managedSearch: composer.managedSearch,
    capabilities: Object.freeze({ productionEnabled: false, source: deps.source.capabilities, targetChild: 'exit-and-close-required' }),
    async publishFromDefault(intent: InstagramReadIntent, deadline: Deadline, signal?: AbortSignal) {
      return deps.source.withLease(async lease => {
        const tx = composer.begin(lease, deadline, intent, signal);
        try { const source = await tx.openSource(); const handle = await tx.sealSource(lease, source, intent); await tx.commit(lease, handle, intent); }
        finally { await tx.finish(); }
        return { published: true, facts: tx.facts };
      }, deadline);
    },
  });
}
