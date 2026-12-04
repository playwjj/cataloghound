import { reactive } from 'vue';
import { api } from './api';

/** Storage is UTC; display uses the time zone from system settings. */
export const display = reactive({ timezone: 'UTC' });

export async function loadDisplaySettings() {
  try {
    const s = await api.get<{ timezone: string }>('/settings');
    display.timezone = s.timezone;
  } catch {
    /* keep default */
  }
}

export function fmtDate(value: string | null | undefined): string {
  if (!value) return '—';
  return new Intl.DateTimeFormat(undefined, {
    timeZone: display.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value));
}
