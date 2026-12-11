import { t } from './i18n';

export const JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'];

const TYPE_LABELS: Record<string, string> = {
  'import.products': 'Import products',
  'import.inventory': 'Import inventory',
  'import.prices': 'Import prices',
  'export.products': 'Export products',
  'export.inventory': 'Export inventory',
  'export.prices': 'Export prices',
  'sync.products.push': 'Push products',
  'sync.inventory.push': 'Push stock',
  'sync.orders.pull': 'Pull orders',
  'sync.products.link': 'Link existing products',
  'sync.orders.fulfill': 'Send shipment to store',
  'import.orders': 'Import orders',
  'import.tracking': 'Import tracking numbers',
  'export.shipments': 'Export orders to ship',
  'import.rollback': 'Roll back an import',
  'sync.collections.push': 'Push collections',
  'sync.collections.discover': 'Find store collections',
  'sync.collections.adopt': 'Take over store collections',
  'sync.collections.delete_remote': 'Delete collection from store',
  'sync.translations.pull': 'Pull translations',
};

export function jobTypeLabel(type: string): string {
  return TYPE_LABELS[type] ? t(TYPE_LABELS[type]) : type;
}

export function statusTag(status: string): 'info' | 'primary' | 'success' | 'danger' | 'warning' {
  return ({ queued: 'info', running: 'primary', succeeded: 'success', failed: 'danger', cancelled: 'warning' } as const)[
    status as 'queued'
  ] ?? 'info';
}
