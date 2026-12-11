import type { LocalizedContent, LocalizedField, StoreLocale, TranslationClient } from './model.js';

/**
 * Shopify product translations (v3.1) through the translations API: a
 * translation is registered against the digest of the main content it
 * translates, so a field whose main content is empty (no SEO title set)
 * cannot be translated. Needs the scopes write_translations (and read_locales
 * to know the store's languages; without it every language is tried and the
 * store's answer reported).
 */
type Gql = (query: string, variables?: Record<string, unknown>) => Promise<any>;

/** Our field -> Shopify translatable content key of a PRODUCT resource. */
export const SHOPIFY_TRANSLATION_KEYS: Record<LocalizedField, string> = {
  title: 'title',
  descriptionHtml: 'body_html',
  seoTitle: 'meta_title',
  seoDescription: 'meta_description',
};
const FIELD_BY_KEY = Object.fromEntries(Object.entries(SHOPIFY_TRANSLATION_KEYS).map(([f, k]) => [k, f])) as Record<string, LocalizedField>;

const FIELD_LABEL: Record<LocalizedField, string> = {
  title: 'title',
  descriptionHtml: 'description',
  seoTitle: 'SEO title',
  seoDescription: 'SEO description',
};

export class ShopifyTranslations implements TranslationClient {
  constructor(private readonly gql: Gql) {}

  async locales(): Promise<StoreLocale[] | null> {
    try {
      const d = await this.gql(`{ shopLocales { locale primary published } }`);
      return (d.shopLocales ?? []).map((l: any) => ({ locale: String(l.locale), primary: !!l.primary, published: !!l.published }));
    } catch (e) {
      if (/access denied|read_locales/i.test((e as Error).message)) return null;
      throw e;
    }
  }

  private async digests(resourceId: string): Promise<Map<string, string>> {
    const d = await this.gql(
      `query($id: ID!) { translatableResource(resourceId: $id) { translatableContent { key digest } } }`,
      { id: resourceId },
    );
    const content = d.translatableResource?.translatableContent ?? [];
    return new Map(content.filter((c: any) => c.digest).map((c: any) => [String(c.key), String(c.digest)]));
  }

  async setProductTranslations(externalId: string, content: Record<string, LocalizedContent>) {
    const problems: Array<{ locale: string; message: string }> = [];
    const digests = await this.digests(externalId);
    for (const [locale, fields] of Object.entries(content)) {
      const register: Array<{ locale: string; key: string; value: string; translatableContentDigest: string }> = [];
      const remove: string[] = [];
      for (const [field, value] of Object.entries(fields) as Array<[LocalizedField, string | null | undefined]>) {
        if (value === undefined) continue;
        const key = SHOPIFY_TRANSLATION_KEYS[field];
        if (value === null) {
          remove.push(key);
          continue;
        }
        const digest = digests.get(key);
        if (!digest) {
          problems.push({ locale, message: `The ${FIELD_LABEL[field]} has no main content in Shopify to translate` });
          continue;
        }
        register.push({ locale, key, value, translatableContentDigest: digest });
      }
      if (register.length) {
        const d = await this.gql(
          `mutation($id: ID!, $t: [TranslationInput!]!) {
            translationsRegister(resourceId: $id, translations: $t) { userErrors { field message code } }
          }`,
          { id: externalId, t: register },
        );
        for (const e of d.translationsRegister?.userErrors ?? []) problems.push({ locale, message: e.message });
      }
      if (remove.length) {
        const d = await this.gql(
          `mutation($id: ID!, $keys: [String!]!, $locales: [String!]!) {
            translationsRemove(resourceId: $id, translationKeys: $keys, locales: $locales) { userErrors { field message code } }
          }`,
          { id: externalId, keys: remove, locales: [locale] },
        );
        for (const e of d.translationsRemove?.userErrors ?? []) problems.push({ locale, message: e.message });
      }
    }
    // Shopify reports a refused locale once per field: keep one per locale and message.
    const seen = new Set<string>();
    return problems.filter((p) => !seen.has(`${p.locale}\n${p.message}`) && !!seen.add(`${p.locale}\n${p.message}`));
  }

  async getProductTranslations(externalId: string, locales: string[]) {
    const out: Record<string, LocalizedContent> = {};
    if (!locales.length) return out;
    const parts = locales.map((l, i) => `t${i}: translations(locale: ${JSON.stringify(l)}) { key value outdated }`).join('\n');
    const d = await this.gql(`query($id: ID!) { translatableResource(resourceId: $id) { ${parts} } }`, { id: externalId });
    const r = d.translatableResource;
    if (!r) return out;
    locales.forEach((l, i) => {
      const content: LocalizedContent = {};
      for (const t of r[`t${i}`] ?? []) {
        const field = FIELD_BY_KEY[t.key];
        if (field && t.value && !t.outdated) content[field] = String(t.value);
      }
      if (Object.keys(content).length) out[l] = content;
    });
    return out;
  }
}
