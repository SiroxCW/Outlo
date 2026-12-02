import { CATEGORY_COLORS, type CategoryColor } from '@shared/api';
import type { GraphClient } from '../graph/client';
import { categoryNames, type GraphCategory, type GraphPage } from '../graph/mapping';

export interface RemoteCategory {
  name: string;
  color: CategoryColor;
}

// Outlook's colours are preset0 to preset24. Others come out as none.
export function toColor(color: unknown): CategoryColor {
  const match = typeof color === 'string' ? /^preset(\d{1,2})$/.exec(color) : null;
  const index = match ? Number(match[1]) : -1;
  return index >= 0 && index < CATEGORY_COLORS ? `preset${index}` : 'none';
}

// The categories of the mailbox, in the provider's order.
export async function fetchCategories(client: GraphClient): Promise<RemoteCategory[]> {
  const found: GraphCategory[] = [];
  for (let link: string | undefined = '/me/outlook/masterCategories'; link;) {
    const page: GraphPage<GraphCategory> = await client.request(link);
    found.push(...(page.value ?? []));
    link = page['@odata.nextLink'];
  }
  const names = new Set(categoryNames(found.map((entry) => entry.displayName)));
  return found.flatMap((entry) => {
    if (!entry.displayName || !names.delete(entry.displayName)) return [];
    return [{ name: entry.displayName, color: toColor(entry.color) }];
  });
}
