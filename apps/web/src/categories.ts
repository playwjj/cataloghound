import { api } from './api';

export interface Category {
  id: string;
  parentId: string | null;
  code: string;
  name: string;
  depth: number;
  position: number;
  productCount: number;
  archivedAt: string | null;
}

export interface CategoryNode extends Category {
  children: CategoryNode[];
}

export async function loadCategories(includeArchived = false): Promise<Category[]> {
  return api.getAll<Category>('/categories', { includeArchived });
}

export function buildTree(list: Category[]): CategoryNode[] {
  const byId = new Map<string, CategoryNode>(list.map((c) => [c.id, { ...c, children: [] }]));
  const roots: CategoryNode[] = [];
  for (const node of byId.values()) {
    const parent = node.parentId ? byId.get(node.parentId) : undefined;
    (parent ? parent.children : roots).push(node);
  }
  return roots;
}
