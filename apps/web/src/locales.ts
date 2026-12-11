import { locale } from './i18n';

/** Content languages (v3.1): names for BCP 47 codes, in the console's language. */
export function localeName(code: string): string {
  try {
    const n = new Intl.DisplayNames([locale.value === 'zh-CN' ? 'zh-CN' : 'en'], { type: 'language' }).of(code);
    return n && n !== code ? `${n} (${code})` : code;
  } catch {
    return code;
  }
}

/** Common store languages offered in the settings (any BCP 47 code may be typed). */
export const COMMON_LOCALES = [
  'en', 'en-GB', 'fr', 'de', 'es', 'it', 'nl', 'pt-BR', 'pt-PT', 'sv', 'da', 'nb', 'fi', 'pl', 'cs', 'tr', 'ru', 'uk',
  'ja', 'ko', 'zh-CN', 'zh-TW', 'th', 'vi', 'id', 'ms', 'ar', 'he', 'hi',
];
