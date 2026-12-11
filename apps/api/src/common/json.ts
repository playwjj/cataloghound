/** Parse a JSON text column; a value the driver already parsed (JSON columns) is returned as it is. */
export function parseJson<T>(value: string | null | undefined | object, fallback: T): T {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value !== 'string') return value as T;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
