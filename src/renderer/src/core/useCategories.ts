import { useCallback, useEffect, useState } from 'react';
import type { Category } from '@shared/api';
import { useCoreEvents } from './events';

// The categories of all accounts, as the providers keep them.
export function useCategories(): Category[] {
  const [categories, setCategories] = useState<Category[]>([]);
  const reload = useCallback(() => {
    window.outlo.request('categories.list', undefined).then(setCategories, () => undefined);
  }, []);
  useEffect(reload, [reload]);
  useCoreEvents(
    (event) => event.type === 'categories.changed' || event.type === 'accounts.changed',
    reload,
  );
  return categories;
}
