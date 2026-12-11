import { t } from './i18n';

/** Bulk changes (v3.2): labels and value formatting shared by the dialog, grid and history. */
export const BULK_OPERATIONS = ['edit', 'price', 'stock', 'fields', 'status', 'collection', 'push'] as const;

export function operationLabel(op: string): string {
  return t(`bulk.${op}`);
}

export const STOCK_REASONS = ['received', 'correction', 'cycle_count', 'damaged', 'shrinkage', 'returned', 'other'];

const FIELD_LABELS: Record<string, string> = {
  name: 'Name',
  brand: 'Brand',
  categoryId: 'Category',
  tags: 'Tags',
  description: 'Description',
  attributes: 'Attributes',
};

function show(v: unknown, categoryName?: (id: string) => string | undefined): string {
  if (v === null || v === undefined || v === '') return '—';
  if (Array.isArray(v)) return v.length ? v.join(', ') : '—';
  if (typeof v === 'object') return Object.entries(v as Record<string, unknown>).map(([k, x]) => `${k}: ${show(x)}`).join('; ');
  const s = String(v);
  if (categoryName) return categoryName(s) ?? s;
  return s.length > 80 ? `${s.slice(0, 77)}…` : s;
}

/** One planned or applied item as "field: before → after" lines. */
export function changeLines(item: { kind: string; before: any; after: any }, categoryName?: (id: string) => string | undefined): Array<{ field: string; from: string; to: string }> {
  const b = item.before;
  const a = item.after;
  switch (item.kind) {
    case 'product': {
      const keys = Object.keys(a ?? {}).filter((k) => k !== 'lockVersion');
      return keys.map((k) => ({
        field: t(FIELD_LABELS[k] ?? k),
        from: show(b?.[k], k === 'categoryId' ? categoryName : undefined),
        to: show(a?.[k], k === 'categoryId' ? categoryName : undefined),
      }));
    }
    case 'price':
      return [
        ...(b?.amount !== a?.amount || !b ? [{ field: `${t('Price')} ${a?.currency ?? ''}`, from: b ? b.amount : '—', to: a?.amount ?? '—' }] : []),
        ...(b && (b.compareAt ?? null) !== (a?.compareAt ?? null) ? [{ field: t('Compare-at price'), from: show(b.compareAt), to: show(a?.compareAt) }] : []),
      ];
    case 'stock':
      return [{ field: t('On hand'), from: show(b?.onHand), to: a ? `${a.onHand} (${a.delta > 0 ? '+' : ''}${a.delta})` : '—' }];
    case 'status':
      return [{ field: t('Status'), from: t(String(b)), to: typeof a === 'string' ? t(`bulk.status.${a}`) : show(a?.status) }];
    case 'member':
      return [{ field: t('Collection'), from: b ? t('member') : '—', to: a === true || a?.added ? t('member') : '—' }];
    case 'push':
      return [{ field: t('Store'), from: '—', to: a?.jobId ? `${a.connection ?? ''} · ${t('job queued')}` : show(a) }];
    default:
      return [];
  }
}

export const itemStatusTag = (s: string) =>
  ({ change: 'primary', same: 'info', error: 'danger', ok: 'success', skipped: 'info', failed: 'danger', undone: 'warning', kept: 'info', undo_failed: 'danger' })[s] ?? 'info';
