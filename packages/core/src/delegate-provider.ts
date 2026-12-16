import { RestDelegateProvider } from '@arkade-os/sdk';
import type { DelegateInfo, DelegateProvider } from '@arkade-os/sdk';
import type { KeyValueStore } from './key-value-store.js';

const DELEGATE_INFO_STORAGE_KEY = 'arkade:delegate:info';

interface CachedDelegateInfo {
  url: string;
  info: DelegateInfo;
}

// Caches the delegate pubkey so a delegation-service outage can't change the
// derived address: Wallet.create silently falls back to the 2-leaf script on
// failure, hiding the 3-leaf address's balance. Live data always wins; a stale
// key during an outage is safe because the delegate leaf needs our signature.
export function createCachingDelegateProvider(
  url: string,
  store: KeyValueStore,
): DelegateProvider {
  return withDelegateInfoCache(new RestDelegateProvider(url), url, store);
}

export function withDelegateInfoCache(
  live: DelegateProvider,
  url: string,
  store: KeyValueStore,
): DelegateProvider {
  return {
    async getDelegateInfo(): Promise<DelegateInfo> {
      let info: DelegateInfo;
      try {
        info = await live.getDelegateInfo();
      } catch (e) {
        // Best-effort, like the write below: a broken cache read must not
        // mask why the service itself failed.
        const cached = await store.get<CachedDelegateInfo>(DELEGATE_INFO_STORAGE_KEY).catch(() => undefined);
        // Keyed by URL so a different delegator's pubkey is never used.
        if (!cached || cached.url !== url) throw e;
        return cached.info;
      }
      // Remembering the answer is best-effort: a storage failure (quota, a
      // browser.storage error) must not throw away a live answer, or the SDK
      // falls back to the 2-leaf script exactly as if the service were down.
      await store
        .set(DELEGATE_INFO_STORAGE_KEY, { url, info } satisfies CachedDelegateInfo)
        .catch(() => undefined);
      return info;
    },
    // Not cached: delegating is a live operation, and the SDK treats failure as non-fatal.
    delegate: (intent, forfeitTxs, options) => live.delegate(intent, forfeitTxs, options),
  };
}
