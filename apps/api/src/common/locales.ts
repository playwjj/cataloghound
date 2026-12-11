/**
 * Content locales (v3.1): BCP 47 codes in their canonical form ("fr",
 * "pt-BR", "zh-Hant-TW"). Returns null for codes that are not well formed.
 */
export function canonicalLocale(code: string): string | null {
  const c = String(code ?? '').trim().replace(/_/g, '-');
  if (!c) return null;
  try {
    const [out] = Intl.getCanonicalLocales(c);
    return out ?? null;
  } catch {
    return null;
  }
}

/** Same language, ignoring case ("pt-br" == "pt-BR"). */
export function sameLocale(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
