/** Thin client for the CatalogHound API. The console uses the same public API as everyone else. */
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: any,
  ) {
    super(message);
  }
}

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, credentials: 'same-origin', headers: {} };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`/v1${path}`, init);
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/auth/login')) onUnauthorized();
    const err = data?.error ?? {};
    throw new ApiError(res.status, err.code ?? 'error', err.message ?? res.statusText, err.details);
  }
  return data as T;
}

export const api = {
  get: <T = any>(path: string, query?: Record<string, unknown>) => {
    const qs = query
      ? new URLSearchParams(
          Object.entries(query)
            .filter(([, v]) => v !== undefined && v !== null && v !== '')
            .map(([k, v]) => [k, String(v)]),
        ).toString()
      : '';
    return request<T>('GET', qs ? `${path}?${qs}` : path);
  },
  /**
   * Fetch every row of a paginated list endpoint ({ data, page, pageSize,
   * total }) and return the rows as one array. For console dropdowns and
   * trees that need the whole collection, not one page.
   */
  getAll: async <T = any>(path: string, query?: Record<string, unknown>): Promise<T[]> => {
    const rows: T[] = [];
    let page = 1;
    for (;;) {
      const res = await api.get<Page<T>>(path, { ...query, page, pageSize: 200 });
      rows.push(...res.data);
      if (rows.length >= res.total || res.data.length === 0) return rows;
      page += 1;
    }
  },
  post: <T = any>(path: string, body: unknown = {}) => request<T>('POST', path, body),
  patch: <T = any>(path: string, body: unknown) => request<T>('PATCH', path, body),
  put: <T = any>(path: string, body: unknown) => request<T>('PUT', path, body),
  del: <T = any>(path: string, body?: unknown) => request<T>('DELETE', path, body),
};

export interface Page<T> {
  data: T[];
  page: number;
  pageSize: number;
  total: number;
}

/** Turn an API error into a readable message, including field details. */
export function errorText(e: unknown): string {
  if (!(e instanceof ApiError)) return String(e);
  const d = e.details;
  if (d?.attributes) {
    return `${e.message}: ${Object.entries(d.attributes)
      .map(([k, v]) => `${k} ${v}`)
      .join('; ')}`;
  }
  if (d?.missing) return `${e.message}: ${d.missing.join(', ')}`;
  if (d?.skus) return `${e.message}: ${d.skus.join(', ')}`;
  if (Array.isArray(d)) return `${e.message}: ${d.join('; ')}`;
  return e.message;
}
