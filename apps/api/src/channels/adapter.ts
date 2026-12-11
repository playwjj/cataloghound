import type { CollectionCapabilities } from './collections-model.js';
import type { ChannelClient, ClientEnv } from './model.js';

/**
 * Channel adapter contract. Core code never talks to a platform directly: it
 * goes through an adapter registered in the AdapterRegistry. M3 defines the
 * contract plus connection testing; M4 adds the sync operations.
 */
export const CAPABILITIES = [
  'product.push',
  'product.pull',
  'inventory.push',
  'order.pull',
  'fulfillment.push',
  'collection.sync',
  'product.translations',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export interface FieldSpec {
  key: string;
  label: string;
  type: 'text' | 'url' | 'secret' | 'select';
  required: boolean;
  help?: string;
  placeholder?: string;
  options?: Array<{ value: string; label: string }>;
  /** Kept by CatalogHound itself (not entered in the console or accepted from the API). */
  hidden?: boolean;
}

export interface ConnectionConfig {
  settings: Record<string, string>;
  credentials: Record<string, string>;
}

export interface TestResult {
  ok: boolean;
  message: string;
  /** Extra facts shown to the admin, e.g. the shop name. */
  details?: Record<string, unknown>;
}

export interface ChannelAdapter {
  platform: string;
  displayName: string;
  capabilities: Capability[];
  /** Non-secret configuration (shop domain, site URL). */
  settingsFields: FieldSpec[];
  /** Secrets: stored encrypted, never returned by the API. */
  credentialFields: FieldSpec[];
  /** Markdown steps shown in the connection wizard. */
  setupGuide: string;
  testConnection(config: ConnectionConfig, signal: AbortSignal): Promise<TestResult>;
  /** Sync operations (M4). Optional for adapters that only describe themselves. */
  connect?(config: ConnectionConfig & { connectionId: string }, env: ClientEnv): ChannelClient;
  /** Credential used to verify incoming webhooks; null when webhooks are not possible. */
  webhookSecret?(config: ConnectionConfig): string | null;
  /** Cross-field credential rule (e.g. token OR client id + secret); returns an error message. */
  validateCredentials?(credentials: Record<string, string>): string | null;
  /** Collection support (with the collection.sync capability). */
  collections?: CollectionCapabilities;
}

export function describeAdapter(a: ChannelAdapter) {
  return {
    platform: a.platform,
    displayName: a.displayName,
    capabilities: a.capabilities,
    collections: a.collections ?? null,
    settingsFields: a.settingsFields,
    credentialFields: a.credentialFields,
    setupGuide: a.setupGuide,
  };
}

/** Describe an HTTP failure without leaking response bodies that may echo secrets. */
export function httpFailure(status: number): string {
  if (status === 401 || status === 403) return `Authentication failed (HTTP ${status}): check the credentials and permissions`;
  if (status === 404) return 'Not found (HTTP 404): check the store address';
  if (status === 429) return 'Rate limited (HTTP 429): try again shortly';
  return `Unexpected response (HTTP ${status})`;
}

export function networkFailure(e: unknown): string {
  const err = e as { name?: string; cause?: { code?: string }; message?: string };
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return 'Timed out connecting to the store';
  if (err.cause?.code) return `Network error (${err.cause.code})`;
  return `Network error (${err.message ?? 'unknown'})`;
}
