import { useEffect, useState } from 'react';
import { MODEL_CATALOG_EVENT, refreshModelCatalog } from '@/store/config';

/**
 * Subscribe a React picker to async model catalog updates (including live local
 * `agy models` discovery). Returns a monotonically increasing revision number
 * and a `refresh()` trigger that re-runs `agy models` + remote catalog fetch.
 */
export function useModelCatalog(): { version: number; refreshing: boolean; refresh: () => Promise<void> } {
  const [version, setVersion] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    const onUpdated = (): void => setVersion((v) => v + 1);
    window.addEventListener(MODEL_CATALOG_EVENT, onUpdated);
    return () => window.removeEventListener(MODEL_CATALOG_EVENT, onUpdated);
  }, []);

  const refresh = async (): Promise<void> => {
    setRefreshing(true);
    try {
      await refreshModelCatalog(true);
      setVersion((v) => v + 1);
    } finally {
      setRefreshing(false);
    }
  };

  return { version, refreshing, refresh };
}
