import { COLLECTIONS_ROOT_SLUG } from '../src/channels/woo-collections.js';

/** In-memory WooCommerce REST v3: just the category and product endpoints collections use. */
export class FakeWoo {
  terms = new Map<number, { id: number; name: string; slug: string; parent: number; description: string; image: any; count: number }>();
  products = new Map<number, { id: number; name: string; status: string; categories: Array<{ id: number }> }>();
  calls: string[] = [];
  seq = 500;
  /** Like a host / firewall that answers DELETE with 200 without passing it on. */
  swallowDelete = false;
  /** ...and one that also drops the method override. */
  swallowOverride = false;

  constructor() {
    this.terms.set(15, { id: 15, name: 'Uncategorized', slug: 'uncategorized', parent: 0, description: '', image: null, count: 0 });
    this.terms.set(20, { id: 20, name: 'Shirts', slug: 'shirts', parent: 0, description: '', image: null, count: 0 });
    for (const id of [101, 102, 103]) this.products.set(id, { id, name: `P${id}`, status: 'publish', categories: [{ id: 20 }] });
  }

  private json(status: number, body: unknown) {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^.*\/wp-json\/wc\/v3\//, '');
    let method = init?.method ?? 'GET';
    if (method === 'DELETE' && this.swallowDelete) {
      this.calls.push(`DELETE (swallowed) ${url.pathname}`);
      return new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (method === 'POST' && url.searchParams.get('_method') === 'DELETE') {
      if (this.swallowOverride) return new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } });
      method = 'DELETE';
    }
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.calls.push(`${method} ${path}`);
    const q = url.searchParams;
    let m: RegExpExecArray | null;
    if (path === 'products/categories' && method === 'GET') {
      let list = [...this.terms.values()];
      if (q.get('slug')) list = list.filter((t) => t.slug === q.get('slug'));
      if (q.get('parent')) list = list.filter((t) => t.parent === Number(q.get('parent')));
      const page = Number(q.get('page') ?? 1);
      return this.json(200, list.slice((page - 1) * 100, page * 100));
    }
    if (path === 'products/categories' && method === 'POST') {
      const id = ++this.seq;
      const slug = body.slug ?? String(body.name).toLowerCase().replace(/\W+/g, '-');
      const t = { id, name: body.name, slug, parent: body.parent ?? 0, description: body.description ?? '', image: body.image ? { id: ++this.seq, src: body.image.src } : null, count: 0 };
      this.terms.set(id, t);
      return this.json(201, t);
    }
    if ((m = /^products\/categories\/(\d+)$/.exec(path))) {
      const t = this.terms.get(Number(m[1]));
      if (!t) return this.json(404, { code: 'woocommerce_rest_term_invalid', message: 'Resource does not exist.' });
      if (method === 'GET') return this.json(200, t);
      if (method === 'PUT') {
        Object.assign(t, { name: body.name ?? t.name, description: body.description ?? t.description, parent: body.parent ?? t.parent });
        if (body.image !== undefined) t.image = body.image ? { id: ++this.seq, src: body.image.src } : null;
        return this.json(200, t);
      }
      if (method === 'DELETE') {
        this.terms.delete(t.id);
        for (const p of this.products.values()) p.categories = p.categories.filter((c) => c.id !== t.id);
        return this.json(200, t);
      }
    }
    if (path === 'products' && method === 'GET') {
      let list = [...this.products.values()];
      if (q.get('category')) list = list.filter((p) => p.categories.some((c) => c.id === Number(q.get('category'))));
      if (q.get('include')) list = list.filter((p) => q.get('include')!.split(',').map(Number).includes(p.id));
      const page = Number(q.get('page') ?? 1);
      return this.json(200, list.slice((page - 1) * 100, page * 100));
    }
    if (path === 'products/batch' && method === 'POST') {
      const update = (body.update ?? []).map((u: any) => {
        const p = this.products.get(u.id)!;
        p.categories = u.categories.map((c: { id: number }) => ({ id: c.id }));
        return p;
      });
      return this.json(200, { update });
    }
    return this.json(404, { message: `fake woo: no route ${method} ${path}` });
  };

  members(term: number) {
    return [...this.products.values()].filter((p) => p.categories.some((c) => c.id === term)).map((p) => p.id).sort();
  }
  root() {
    return [...this.terms.values()].find((t) => t.slug === COLLECTIONS_ROOT_SLUG);
  }
}

