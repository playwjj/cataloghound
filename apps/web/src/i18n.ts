import { ref } from 'vue';
import en from './locales/en';
import zhCN from './locales/zh-CN';

/**
 * Minimal i18n: English source strings are the keys; other locales map them.
 * Missing translations fall back to English. Use {name} placeholders.
 */
const dictionaries: Record<string, Record<string, string>> = { en, 'zh-CN': zhCN };

export const LOCALES = [
  { code: 'en', label: 'English' },
  { code: 'zh-CN', label: '简体中文' },
];

function initialLocale(): string {
  const saved = localStorage.getItem('ch.locale');
  if (saved) return saved;
  return navigator.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
}

export const locale = ref(initialLocale());

export function setLocale(code: string) {
  locale.value = code;
  localStorage.setItem('ch.locale', code);
  document.documentElement.lang = code;
}

/** A source string in every interface language (searching labels whatever the interface language is). */
export function inAllLocales(text: string): string[] {
  return [...new Set([en[text] ?? text, ...Object.values(dictionaries).map((d) => d[text]).filter((x): x is string => !!x)])];
}

export function t(text: string, params?: Record<string, string | number>): string {
  let out = dictionaries[locale.value]?.[text] ?? en[text] ?? text;
  if (params) for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, String(v));
  return out;
}
