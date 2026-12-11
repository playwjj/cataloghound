import { t } from './i18n';

/** Channel readiness (v3.0): labels for checks, statuses and issues. */
export const CHECKS = ['title', 'description', 'images', 'variants', 'price', 'barcode', 'weight', 'category', 'brand', 'completeness', 'translations'] as const;

export function checkLabel(check: string): string {
  return t(`check.${check}`);
}

export function statusLabel(status: string | null): string {
  return status ? t(`readiness.${status}`) : t('readiness.unknown');
}

export const statusTag = (s: string | null) => (s === 'ready' ? 'success' : s === 'warning' ? 'warning' : s === 'blocked' ? 'danger' : 'info');

const skuList = (skus: string[] = []) => (skus.length > 5 ? `${skus.slice(0, 5).join(', ')} +${skus.length - 5}` : skus.join(', '));

/** One issue in the console's language. */
export function issueText(i: { check: string; message: string; detail?: any }): string {
  const d = i.detail ?? {};
  switch (i.check) {
    case 'title':
      return t('No title');
    case 'description':
      return d.have ? t('Description shorter than {min} characters', { min: d.min }) : t('No description');
    case 'images':
      return d.have ? t('Fewer than {min} images ({have})', { min: d.min, have: d.have }) : t('No images');
    case 'variants':
      return t('No active variants');
    case 'price':
      return d.currency === null ? t('The store currency is not set') : t('No {currency} price above zero: {skus}', { currency: d.currency, skus: skuList(d.skus) });
    case 'barcode':
      return t('No barcode: {skus}', { skus: skuList(d.skus) });
    case 'weight':
      return t('No weight: {skus}', { skus: skuList(d.skus) });
    case 'category':
      return t('No category');
    case 'brand':
      return t('No brand');
    case 'completeness':
      return t('Completeness {have}% is below {min}%', { have: d.have, min: d.min });
    case 'translations':
      return Array.isArray(d.missing)
        ? t('Not translated: {list}', {
            list: d.missing
              .map((m: { locale: string; fields: string[] }) => `${m.locale} (${m.fields.map((f) => t(f === 'title' ? 'Name' : 'Description')).join(', ')})`)
              .join('; '),
          })
        : i.message;
    default:
      return i.message;
  }
}
