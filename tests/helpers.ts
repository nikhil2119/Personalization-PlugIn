import type { StorageDomain } from '@opencode/plugin/promise/storage';

type StoredValue = Parameters<StorageDomain['set']>[1];

export function createMemoryStorage(): StorageDomain {
  const map = new Map<string, StoredValue>();
  return {
    async get(key: string) {
      return map.get(key);
    },
    async set(key: string, value: StoredValue) {
      map.set(key, value);
    },
    async remove(key: string) {
      map.delete(key);
    },
    async scan(options?: { prefix?: string }) {
      const prefix = options?.prefix ?? '';
      const entries = Array.from(map.entries())
        .filter(([k]) => k.startsWith(prefix))
        .map(([key, value]) => ({ key, value }));
      return { entries };
    },
  } as unknown as StorageDomain;
}
