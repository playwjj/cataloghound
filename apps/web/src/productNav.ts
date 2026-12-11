/**
 * Previous / next product in the editor (v3.1): the product list remembers
 * the ids it showed last, in order; the editor steps through them.
 */
const KEY = 'ch.productNav';

export function rememberProductList(ids: string[]) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(ids));
  } catch {
    /* storage full or disabled: no navigation */
  }
}

export function productNav(id: string): { prev: string | null; next: string | null; index: number; total: number } {
  let ids: string[] = [];
  try {
    ids = JSON.parse(sessionStorage.getItem(KEY) ?? '[]');
  } catch {
    ids = [];
  }
  const i = ids.indexOf(id);
  if (i < 0) return { prev: null, next: null, index: -1, total: ids.length };
  return { prev: ids[i - 1] ?? null, next: ids[i + 1] ?? null, index: i, total: ids.length };
}
