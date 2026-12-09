import { wooPrices } from '../channels/woocommerce.js';

/**
 * Product files in a platform's own import format (v2.4), for stores without
 * a connector or for a first upload: Shopify's product CSV and WooCommerce's
 * built-in product CSV importer. Both platforms import CSV only.
 */
export const EXPORT_TEMPLATES = ['generic', 'shopify', 'woocommerce'] as const;
export type ExportTemplate = (typeof EXPORT_TEMPLATES)[number];

export interface ExportProduct {
  code: string;
  name: string;
  brand: string | null;
  description: string | null;
  status: string;
  published: boolean;
  categoryPath: string[];
  options: Array<{ name: string; values: string[] }>;
  images: Array<{ url: string; alt: string | null }>;
  variants: Array<{
    sku: string;
    title: string;
    optionValues: Record<string, string>;
    barcode: string | null;
    weightGrams: number | null;
    price: string | null;
    compareAtPrice: string | null;
  }>;
}

export function handleOf(code: string): string {
  return (
    code
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'product'
  );
}

export const SHOPIFY_HEADER = [
  'Handle',
  'Title',
  'Body (HTML)',
  'Vendor',
  'Type',
  'Tags',
  'Published',
  'Option1 Name',
  'Option1 Value',
  'Option2 Name',
  'Option2 Value',
  'Option3 Name',
  'Option3 Value',
  'Variant SKU',
  'Variant Grams',
  'Variant Inventory Tracker',
  'Variant Inventory Policy',
  'Variant Fulfillment Service',
  'Variant Price',
  'Variant Compare At Price',
  'Variant Requires Shipping',
  'Variant Taxable',
  'Variant Barcode',
  'Image Src',
  'Image Position',
  'Image Alt Text',
  'Gift Card',
  'Variant Weight Unit',
  'Status',
];

/** Shopify product CSV: one row per variant, extra rows for extra images. */
export function shopifyRows(products: ExportProduct[]): string[][] {
  const rows: string[][] = [];
  const col = (r: Record<string, string>) => SHOPIFY_HEADER.map((h) => r[h] ?? '');
  for (const p of products) {
    const handle = handleOf(p.code);
    const opts = p.options.slice(0, 3);
    const variants = p.variants.length ? p.variants : [];
    const count = Math.max(variants.length, p.images.length, 1);
    for (let i = 0; i < count; i++) {
      const v = variants[i];
      const img = p.images[i];
      const r: Record<string, string> = { Handle: handle };
      if (i === 0) {
        Object.assign(r, {
          Title: p.name,
          'Body (HTML)': p.description ?? '',
          Vendor: p.brand ?? '',
          Type: p.categoryPath.at(-1) ?? '',
          Tags: '',
          Published: p.published ? 'TRUE' : 'FALSE',
          'Gift Card': 'FALSE',
          Status: p.status === 'archived' ? 'archived' : p.published ? 'active' : 'draft',
        });
      }
      if (v) {
        if (opts.length) {
          opts.forEach((o, n) => {
            if (i === 0) r[`Option${n + 1} Name`] = o.name;
            r[`Option${n + 1} Value`] = v.optionValues[o.name] ?? '';
          });
        } else if (i === 0) Object.assign(r, { 'Option1 Name': 'Title', 'Option1 Value': 'Default Title' });
        Object.assign(r, {
          'Variant SKU': v.sku,
          'Variant Grams': v.weightGrams === null ? '' : String(v.weightGrams),
          'Variant Inventory Tracker': 'shopify',
          'Variant Inventory Policy': 'deny',
          'Variant Fulfillment Service': 'manual',
          'Variant Price': v.price ?? '',
          'Variant Compare At Price': v.compareAtPrice ?? '',
          'Variant Requires Shipping': 'TRUE',
          'Variant Taxable': 'TRUE',
          'Variant Barcode': v.barcode ?? '',
          'Variant Weight Unit': 'g',
        });
      }
      if (img) Object.assign(r, { 'Image Src': img.url, 'Image Position': String(i + 1), 'Image Alt Text': img.alt ?? '' });
      rows.push(col(r));
    }
  }
  return rows;
}

export const WOO_HEADER = [
  'Type',
  'SKU',
  'Name',
  'Published',
  'Description',
  'Categories',
  'Images',
  'Parent',
  'Regular price',
  'Sale price',
  'Weight (kg)',
  'Brands',
  'Meta: _global_unique_id',
  'Attribute 1 name',
  'Attribute 1 value(s)',
  'Attribute 1 visible',
  'Attribute 1 global',
  'Attribute 2 name',
  'Attribute 2 value(s)',
  'Attribute 2 visible',
  'Attribute 2 global',
  'Attribute 3 name',
  'Attribute 3 value(s)',
  'Attribute 3 visible',
  'Attribute 3 global',
];

/**
 * WooCommerce product CSV (Products → Import): a simple product per
 * single-variant product without options; otherwise a variable parent (SKU =
 * product code) followed by its variations, linked by Parent.
 */
export function wooRows(products: ExportProduct[]): string[][] {
  const rows: string[][] = [];
  const col = (r: Record<string, string>) => WOO_HEADER.map((h) => r[h] ?? '');
  const kg = (g: number | null) => (g === null ? '' : String(Math.round(g) / 1000));
  for (const p of products) {
    const opts = p.options.slice(0, 3);
    const base = {
      Name: p.name,
      Published: p.published ? '1' : '0',
      Description: p.description ?? '',
      Categories: p.categoryPath.join(' > '),
      Images: p.images.map((i) => i.url).join(', '),
      Brands: p.brand ?? '',
    };
    if (!opts.length && p.variants.length <= 1) {
      const v = p.variants[0];
      const price = wooPrices(v?.price ?? null, v?.compareAtPrice ?? null);
      rows.push(
        col({
          ...base,
          Type: 'simple',
          SKU: v?.sku ?? p.code,
          'Regular price': price.regular_price,
          'Sale price': price.sale_price,
          'Weight (kg)': kg(v?.weightGrams ?? null),
          'Meta: _global_unique_id': v?.barcode ?? '',
        }),
      );
      continue;
    }
    const parent: Record<string, string> = { ...base, Type: 'variable', SKU: p.code };
    opts.forEach((o, n) => {
      parent[`Attribute ${n + 1} name`] = o.name;
      parent[`Attribute ${n + 1} value(s)`] = o.values.join(', ');
      parent[`Attribute ${n + 1} visible`] = '1';
      parent[`Attribute ${n + 1} global`] = '0';
    });
    rows.push(col(parent));
    for (const v of p.variants) {
      const price = wooPrices(v.price, v.compareAtPrice);
      const r: Record<string, string> = {
        Type: 'variation',
        SKU: v.sku,
        Name: `${p.name} - ${opts.map((o) => v.optionValues[o.name]).filter(Boolean).join(', ') || v.title}`,
        Published: '1',
        Parent: p.code,
        'Regular price': price.regular_price,
        'Sale price': price.sale_price,
        'Weight (kg)': kg(v.weightGrams),
        'Meta: _global_unique_id': v.barcode ?? '',
      };
      opts.forEach((o, n) => {
        r[`Attribute ${n + 1} name`] = o.name;
        r[`Attribute ${n + 1} value(s)`] = v.optionValues[o.name] ?? '';
        r[`Attribute ${n + 1} global`] = '0';
      });
      rows.push(col(r));
    }
  }
  return rows;
}
