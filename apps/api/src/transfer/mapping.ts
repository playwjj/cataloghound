import { canonicalLocale } from '../common/locales.js';
/**
 * Column mapping for the file channel (v2.2): any table a merchant has -
 * another platform's export, an ERP report, a hand-made sheet - is mapped onto
 * our import columns instead of being re-arranged in Excel first. Guesses
 * come from header names (with synonyms, including Shopify's product export
 * headers and common Chinese names) and from what the cells look like; the
 * merchant confirms or changes them and can save the result as a template.
 */
export const ENTITIES = ['products', 'inventory', 'prices', 'orders', 'tracking'] as const;
export type Entity = (typeof ENTITIES)[number];

export interface FieldSpec {
  key: string;
  required?: boolean;
  /** Code-like: read as text; a number stored by Excel is flagged. */
  code?: boolean;
  synonyms: string[];
  /** What cells of this field look like (content sniffing). */
  looksLike?: 'barcode' | 'money' | 'integer' | 'currency' | 'date';
}

const F = (key: string, synonyms: string[], extra: Partial<FieldSpec> = {}): FieldSpec => ({ key, synonyms, ...extra });

export const FIELDS: Record<Entity, FieldSpec[]> = {
  products: [
    // A bare "编码" / "代码" (code) names the product code in a product sheet (v3.0).
    F('product_code', ['product code', 'code', 'handle', 'spu', 'style', 'style code', 'item code', 'parent sku', '商品编码', '产品编码', '编码', '代码', '款号', '货号', 'spu编码'], { required: true, code: true }),
    F('name', ['title', 'product name', 'name', 'product title', '商品名称', '产品名称', '标题', '名称']),
    F('brand', ['vendor', 'brand', 'manufacturer', '品牌', '厂商', '供应商']),
    F('category_code', ['category code', 'category', '类目编码', '分类编码', '类目', '分类']),
    F('description', ['body (html)', 'body html', 'description', 'body', '描述', '商品描述', '详情']),
    F('seo_title', ['seo title', 'meta title', 'page title', 'seo 标题', 'seo标题', '页面标题']),
    F('seo_description', ['seo description', 'meta description', 'seo 描述', 'seo描述', '页面描述']),
    F('sku', ['variant sku', 'sku', 'sku code', 'item sku', '规格编码', 'sku编码', '商家编码']),
    F('variant_title', ['variant title', 'variant name', '规格名称', '规格']),
    F('barcode', ['variant barcode', 'barcode', 'ean', 'upc', 'gtin', 'isbn', 'jan', '条码', '条形码', '商品条码'], { code: true, looksLike: 'barcode' }),
    F('weight_grams', ['variant grams', 'weight grams', 'weight (g)', 'grams', 'weight', '重量', '重量(克)', '克重'], { looksLike: 'integer' }),
    F('price', ['variant price', 'price', 'sale price', 'retail price', '价格', '售价', '零售价', '销售价'], { looksLike: 'money' }),
    F('compare_at_price', ['variant compare at price', 'compare at price', 'compare-at price', 'original price', 'list price', 'msrp', '划线价', '原价', '市场价'], { looksLike: 'money' }),
  ],
  inventory: [
    F('sku', ['sku', 'variant sku', 'sku code', '规格编码', 'sku编码', '商家编码', '货号', '编码'], { required: true, code: true }),
    F('location_code', ['location code', 'location', 'warehouse', 'warehouse code', '仓库', '仓库编码', '仓位', '库位'], { required: true, code: true }),
    F('quantity', ['quantity', 'qty', 'on hand', 'on_hand', 'stock', 'count', 'available', 'inventory', 'variant inventory qty', '数量', '库存', '库存数量', '在库数量', '盘点数量'], { required: true, looksLike: 'integer' }),
    F('action', ['action', 'movement', '动作', '操作']),
    F('reason', ['reason', '原因']),
    F('note', ['note', 'notes', 'remark', 'memo', '备注', '说明']),
  ],
  prices: [
    F('sku', ['sku', 'variant sku', 'sku code', '规格编码', 'sku编码', '商家编码', '货号', '编码'], { required: true, code: true }),
    F('currency', ['currency', 'currency code', '币种', '货币'], { required: true, looksLike: 'currency' }),
    F('amount', ['amount', 'price', 'variant price', 'sale price', '价格', '售价', '金额'], { required: true, looksLike: 'money' }),
    F('compare_at_amount', ['compare at amount', 'compare at price', 'compare-at price', 'variant compare at price', 'original price', '划线价', '原价'], { looksLike: 'money' }),
  ],
  orders: [
    F('order_number', ['order number', 'order no', 'order id', 'order', 'name', '订单号', '订单编号', '平台订单号', '外部订单号'], { required: true, code: true }),
    F('placed_at', ['created at', 'order date', 'placed at', 'date', 'paid at', '下单时间', '创建时间', '付款时间', '订单时间'], { looksLike: 'date' }),
    F('currency', ['currency', '币种'], { looksLike: 'currency' }),
    F('sku', ['lineitem sku', 'line item sku', 'sku', 'variant sku', '商家编码', '规格编码', 'sku编码', '商品编码'], { required: true, code: true }),
    F('quantity', ['lineitem quantity', 'line item quantity', 'quantity', 'qty', '数量', '购买数量'], { required: true, looksLike: 'integer' }),
    F('price', ['lineitem price', 'line item price', 'unit price', 'price', '单价', '价格', '商品单价'], { looksLike: 'money' }),
    F('title', ['lineitem name', 'line item name', 'product name', 'item name', 'item', '商品名称', '宝贝标题', '商品标题']),
    F('customer_name', ['billing name', 'customer name', 'customer', 'buyer', '买家', '买家昵称', '客户', '客户名称']),
    F('email', ['email', 'e-mail', 'customer email', '邮箱', '电子邮箱']),
    F('phone', ['shipping phone', 'phone', 'mobile', '收货人手机', '手机', '电话', '联系电话', '手机号']),
    F('ship_name', ['shipping name', 'recipient', 'ship to', '收货人', '收件人', '收货人姓名']),
    F('address1', ['shipping address1', 'shipping street', 'shipping address', 'address', 'address1', '收货地址', '详细地址', '地址']),
    F('address2', ['shipping address2', 'address2', '地址2']),
    F('city', ['shipping city', 'city', '城市', '市']),
    F('province', ['shipping province', 'shipping province name', 'province', 'state', '省份', '省']),
    F('zip', ['shipping zip', 'zip', 'postcode', 'postal code', '邮编'], { code: true }),
    F('country', ['shipping country', 'country', 'country code', '国家']),
    F('note', ['notes', 'note', 'buyer note', 'customer note', '买家留言', '订单备注', '备注']),
    F('financial_status', ['financial status', 'payment status', '支付状态', '付款状态']),
    F('location_code', ['location code', 'warehouse', 'ship from', '发货仓', '仓库']),
  ],
  tracking: [
    F('order_number', ['order number', 'order no', 'order id', 'order', 'name', '订单号', '订单编号', '平台订单号'], { required: true, code: true }),
    F('store', ['store', 'shop', 'channel', '店铺', '渠道']),
    F('sku', ['sku', 'lineitem sku', '商家编码', '规格编码'], { code: true }),
    F('quantity', ['quantity', 'qty', 'quantity to ship', '数量', '发货数量'], { looksLike: 'integer' }),
    F('tracking_company', ['tracking company', 'carrier', 'courier', 'shipping company', '快递公司', '物流公司', '承运商']),
    F('tracking_number', ['tracking number', 'tracking no', 'tracking', 'waybill', 'waybill number', '运单号', '快递单号', '物流单号'], { code: true }),
    F('tracking_url', ['tracking url', 'tracking link', '物流链接', '查询链接']),
    F('notify_customer', ['notify customer', 'notify', '通知买家']),
  ],
};

/** Pseudo-targets for products: an option column named by its header, or Shopify-style OptionN Name / OptionN Value pairs. */
export const OPTION_TARGET = 'option';
/** Headers that are usually a variant option (the header names the option). */
const OPTION_HEADERS = ['size', 'colour', 'color', 'material', 'style', '尺码', '尺寸', '颜色', '材质', '款式', '型号'];
const OPTION_PAIR = /^option(\d)[ _-]?(name|value)$/;

export function normaliseHeader(h: string): string {
  return h
    .toLowerCase()
    .replace(/[_\-./]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ColumnMapping {
  /** Source column index. */
  index: number;
  header: string;
  /** Target: a field key, "option" (variant option named by the header), "option_name:N" / "option_value:N", "attr:<code>", or null (ignored). */
  target: string | null;
  /** 0-1, for the console to flag uncertain guesses. */
  confidence: number;
}

function isTarget(entity: Entity, t: string, attributeCodes: string[]): boolean {
  if (FIELDS[entity].some((f) => f.key === t)) return true;
  if (entity !== 'products') return false;
  if (t === OPTION_TARGET || /^option_(name|value):[1-9]$/.test(t)) return true;
  if (/^(name|description|seo_title|seo_description)@[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(t)) return true;
  return t.startsWith('attr:') && attributeCodes.includes(t.slice(5));
}

export function validateTargets(entity: Entity, columns: Array<{ target: string | null }>, attributeCodes: string[]): string[] {
  const errors: string[] = [];
  const seen = new Map<string, number>();
  for (const c of columns) {
    if (!c.target) continue;
    if (!isTarget(entity, c.target, attributeCodes)) errors.push(`Unknown target "${c.target}"`);
    if (c.target !== OPTION_TARGET) seen.set(c.target, (seen.get(c.target) ?? 0) + 1);
  }
  for (const [t, n] of seen) if (n > 1) errors.push(`"${t}" is mapped from ${n} columns`);
  for (const f of FIELDS[entity]) if (f.required && !seen.has(f.key)) errors.push(`Map a column to the required field "${f.key}"`);
  return errors;
}

function contentScore(spec: FieldSpec, samples: string[]): number {
  const vals = samples.filter(Boolean).slice(0, 20);
  if (!vals.length || !spec.looksLike) return 0;
  const share = (re: RegExp) => vals.filter((v) => re.test(v)).length / vals.length;
  switch (spec.looksLike) {
    case 'barcode':
      return share(/^\d{8}$|^\d{12,14}$/) > 0.8 ? 0.35 : 0;
    case 'money':
      return share(/^\d+(\.\d{1,4})?$/) > 0.8 && vals.some((v) => v.includes('.')) ? 0.15 : 0;
    case 'integer':
      return share(/^-?\d+$/) > 0.9 ? 0.1 : 0;
    case 'currency':
      return share(/^[A-Za-z]{3}$/) > 0.9 ? 0.4 : 0;
    case 'date':
      return share(/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/) > 0.8 ? 0.3 : 0;
  }
}

function headerScore(spec: FieldSpec, header: string): number {
  const h = normaliseHeader(header);
  if (!h) return 0;
  if (h === spec.key.replace(/_/g, ' ')) return 1;
  let best = 0;
  for (const syn of spec.synonyms) {
    if (h === syn) return 0.95;
    if (syn.length >= 3 && (h.includes(syn) || (h.length >= 3 && syn.includes(h)))) best = Math.max(best, 0.6);
  }
  return best;
}

/** Index of the most likely header row among the first rows (headers name known fields). */
export function detectHeaderRow(entity: Entity, rows: string[][]): number {
  let best = 0;
  let bestScore = -1;
  for (let i = 0; i < Math.min(rows.length, 20); i++) {
    const r = rows[i] ?? [];
    const filled = r.filter((c) => c !== '');
    if (!filled.length) continue;
    const textCells = filled.filter((c) => !/^-?[\d.,]+$/.test(c)).length;
    const known = r.filter((c) => FIELDS[entity].some((f) => headerScore(f, c) >= 0.6) || OPTION_PAIR.test(normaliseHeader(c).replace(/ /g, ''))).length;
    const score = known * 3 + textCells;
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  return best;
}

/** Guess a target for every column (each field used at most once). */
export function suggestMapping(entity: Entity, header: string[], samples: string[][], attributes: Array<{ code: string; name: string }>): ColumnMapping[] {
  const out: ColumnMapping[] = header.map((h, index) => ({ index, header: h, target: null, confidence: 0 }));
  const candidates: Array<{ index: number; target: string; score: number }> = [];
  header.forEach((h, index) => {
    const col = samples.map((r) => r[index] ?? '');
    if (entity === 'products') {
      const pair = OPTION_PAIR.exec(normaliseHeader(h).replace(/ /g, ''));
      if (pair) {
        candidates.push({ index, target: `option_${pair[2]}:${pair[1]}`, score: 0.95 });
        return;
      }
      // A translated column (v3.1): "Title (fr)", "name@fr", "Description [pt-BR]".
      const loc = /^(.*?)\s*(?:@|\(|\[|（)\s*([a-z]{2,3}(?:[-_][a-z0-9]{2,8})*)\s*[)\]）]?$/i.exec(h.trim());
      if (loc) {
        const locale = canonicalLocale(loc[2]!);
        const field = ['name', 'description', 'seo_title', 'seo_description']
          .map((k) => ({ k, s: headerScore(FIELDS.products.find((f) => f.key === k)!, loc[1]!) }))
          .sort((a, b) => b.s - a.s)[0]!;
        if (locale && field.s >= 0.6) {
          candidates.push({ index, target: `${field.k}@${locale}`, score: 0.9 });
          return;
        }
      }
      const n = normaliseHeader(h);
      const attr = attributes.find((a) => normaliseHeader(a.code) === n || normaliseHeader(a.name) === n);
      if (attr) candidates.push({ index, target: `attr:${attr.code}`, score: 0.9 });
      else if (OPTION_HEADERS.includes(n)) candidates.push({ index, target: `${OPTION_TARGET}#${index}`, score: 0.8 });
    }
    for (const f of FIELDS[entity]) {
      const s = headerScore(f, h) + contentScore(f, col);
      if (s >= 0.5) candidates.push({ index, target: f.key, score: Math.min(1, s) });
    }
  });
  candidates.sort((a, b) => b.score - a.score);
  const usedTargets = new Set<string>();
  for (const c of candidates) {
    const col = out[c.index]!;
    if (col.target || usedTargets.has(c.target)) continue;
    col.target = c.target.split('#')[0]!;
    col.confidence = Math.round(c.score * 100) / 100;
    usedTargets.add(c.target);
  }
  return out;
}

export interface MappedTable {
  /** Canonical import columns (as the existing CSV importers read them). */
  header: string[];
  rows: string[][];
  /** Source row index (0-based, in the sheet) of each mapped row. */
  sourceRows: number[];
}

/**
 * Turn source rows into canonical import rows. Option name/value pairs are
 * resolved per product: Shopify writes "Option1 Name" only on a product's
 * first row, so the name carries over to the product's later rows; the
 * placeholder "Title / Default Title" of single-variant products is dropped.
 */
export function applyMapping(entity: Entity, columns: ColumnMapping[], rows: string[][], firstDataRow: number): MappedTable {
  const direct = columns.filter((c) => c.target && !c.target.startsWith('option'));
  const named = columns.filter((c) => c.target === OPTION_TARGET);
  const pairs = new Map<number, { name?: number; value?: number }>();
  for (const c of columns) {
    const m = /^option_(name|value):(\d)$/.exec(c.target ?? '');
    if (!m) continue;
    const p = pairs.get(Number(m[2])) ?? {};
    p[m[1] as 'name' | 'value'] = c.index;
    pairs.set(Number(m[2]), p);
  }
  const productCol = columns.find((c) => c.target === 'product_code')?.index;
  const lastName = new Map<string, string>();
  const optionHeaders = new Set<string>();
  const out: Array<{ values: Record<string, string>; source: number }> = [];
  for (let i = firstDataRow; i < rows.length; i++) {
    const r = rows[i] ?? [];
    if (!r.some((c) => c !== '')) continue;
    const values: Record<string, string> = {};
    for (const c of direct) values[c.target!] = r[c.index] ?? '';
    for (const c of named) {
      const v = r[c.index] ?? '';
      if (v) values[`option:${c.header.trim()}`] = v;
      optionHeaders.add(`option:${c.header.trim()}`);
    }
    const product = productCol !== undefined ? (r[productCol] ?? '') : '';
    for (const [n, p] of pairs) {
      const key = `${product}|${n}`;
      let name = p.name !== undefined ? (r[p.name] ?? '') : '';
      if (name) lastName.set(key, name);
      else name = lastName.get(key) ?? '';
      const value = p.value !== undefined ? (r[p.value] ?? '') : '';
      if (!name || !value || (name === 'Title' && value === 'Default Title')) continue;
      values[`option:${name}`] = value;
      optionHeaders.add(`option:${name}`);
    }
    out.push({ values, source: i });
  }
  const header = [...direct.map((c) => c.target!), ...optionHeaders];
  return { header, rows: out.map((o) => header.map((h) => o.values[h] ?? '')), sourceRows: out.map((o) => o.source) };
}

/** Stable identity of a header layout, for matching saved templates. */
export function headerSignature(header: string[]): string {
  return header
    .map(normaliseHeader)
    .filter(Boolean)
    .sort()
    .join('|');
}
