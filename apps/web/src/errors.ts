import { h } from 'vue';
import { ElNotification } from 'element-plus';
import { ApiError, errorText } from './api';
import { t } from './i18n';

/**
 * Errors in plain language (v3.0): what happened, which rows it concerns and
 * where to fix it. The raw message and code stay available, folded away,
 * for whoever has to dig deeper.
 */
export interface ExplainedError {
  title: string;
  hint: string | null;
  /** SKUs, fields or lines the error is about. */
  affected: string[];
  raw: string;
}

interface Pattern {
  re: RegExp;
  hint: (m: RegExpMatchArray) => string;
}

/** Messages from the API and from sync jobs that deserve a "where to fix it". */
const PATTERNS: Pattern[] = [
  { re: /Blocked by readiness rules/i, hint: () => t('Fix the data listed for the product, or change the readiness rules of the channel (Channels → the store → Readiness rules).') },
  { re: /No ([A-Z]{3}) price/, hint: (m) => t('Add a {currency} price to these SKUs (product page → Prices), or change the store currency in the connection’s sync settings.', { currency: m[1]! }) },
  { re: /Set the store currency/i, hint: () => t('Open Channels → the store → Sync settings and choose the store currency.') },
  { re: /Insufficient (on_hand|available|committed)/i, hint: () => t('There is not enough stock for this at that warehouse. Record a receipt or a stock count first, or choose another warehouse.') },
  { re: /connection is (disabled|archived)|store connection is not active/i, hint: () => t('Enable the store connection under Channels first.') },
  { re: /Required data is missing/i, hint: () => t('Fill in the required attributes and add at least one active variant, then publish again.') },
  { re: /waiting for review|rejected in review/i, hint: () => t('Approve the order under Order review before shipping it.') },
  { re: /record a new shipment/i, hint: () => t('Use “Fulfill items” on the order to send what is still to ship.') },
  { re: /still has category .* after deleting/i, hint: () => t('Your host may block DELETE requests to WordPress. Delete the category in WordPress, or allow the request in the firewall.') },
  { re: /SKUs are spread over \d+ channel products/i, hint: () => t('Link the product by hand: the store has these SKUs on more than one product.') },
  { re: /already exists|same unique value/i, hint: () => t('Codes and SKUs must be unique. Choose another one, or open the existing record.') },
];

function affectedOf(e: ApiError): string[] {
  const d = e.details;
  if (!d) return [];
  if (d.attributes) return Object.entries(d.attributes).map(([k, v]) => `${k}: ${v}`);
  if (Array.isArray(d.missing)) return d.missing.map(String);
  if (Array.isArray(d.skus)) return d.skus.map(String);
  if (Array.isArray(d.lines)) return d.lines.map((l: any) => (typeof l === 'object' ? `#${(l.line ?? 0) + 1} ${l.message ?? ''}`.trim() : String(l)));
  if (d.sku) return [String(d.sku)];
  if (Array.isArray(d)) return d.map(String);
  return [];
}

export function explainMessage(message: string): string | null {
  for (const p of PATTERNS) {
    const m = message.match(p.re);
    if (m) return p.hint(m);
  }
  return null;
}

export function explainError(e: unknown): ExplainedError {
  if (!(e instanceof ApiError)) {
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof TypeError || /fetch|network/i.test(msg)) {
      return { title: t('Could not reach the server'), hint: t('Check your network connection and try again.'), affected: [], raw: msg };
    }
    return { title: msg, hint: explainMessage(msg), affected: [], raw: msg };
  }
  const raw = `${e.status} ${e.code}: ${errorText(e)}`;
  const affected = affectedOf(e);
  const pattern = explainMessage(e.message);
  if (e.status === 401) return { title: t('Your session has ended'), hint: t('Sign in again to continue.'), affected, raw };
  if (e.status === 403) return { title: t('You do not have permission for this'), hint: t('Ask an administrator to give your role the permission.'), affected, raw };
  if (e.code === 'version_conflict' || (e.status === 409 && /changed/i.test(e.message))) {
    return { title: t('Someone else changed this meanwhile'), hint: t('Reload the page and apply your changes again.'), affected, raw };
  }
  if (e.status === 404) return { title: e.message, hint: pattern ?? t('It may have been deleted or archived. Reload the page.'), affected, raw };
  if (e.status === 429) return { title: t('Too many requests'), hint: t('Wait a moment and try again.'), affected, raw };
  if (e.status >= 500) return { title: t('Something went wrong on the server'), hint: t('Try again. If it keeps happening, the server log has the details.'), affected, raw };
  if (e.code === 'inventory_rejected') {
    return { title: t('Stock does not allow this: {message}', { message: e.message }), hint: pattern ?? t('Check the stock levels and try again.'), affected, raw };
  }
  return { title: e.message, hint: pattern ?? (affected.length ? t('Correct the values listed and try again.') : null), affected, raw };
}

/** Show an error as a notification: plain-language title, hint, affected items, folded raw details. */
export function showError(e: unknown) {
  const x = explainError(e);
  const shown = x.affected.slice(0, 8);
  ElNotification({
    type: 'error',
    title: x.title,
    duration: 9000,
    message: h('div', { class: 'error-explained' }, [
      x.hint ? h('p', { style: 'margin:0 0 6px' }, x.hint) : null,
      shown.length
        ? h('ul', { style: 'margin:0 0 6px;padding-left:18px' }, [
            ...shown.map((a) => h('li', a)),
            ...(x.affected.length > shown.length ? [h('li', t('and {n} more', { n: x.affected.length - shown.length }))] : []),
          ])
        : null,
      h('details', { style: 'font-size:12px;color:#8a919f' }, [h('summary', { style: 'cursor:pointer' }, t('Technical details')), h('code', { style: 'word-break:break-all' }, x.raw)]),
    ]),
  });
}
