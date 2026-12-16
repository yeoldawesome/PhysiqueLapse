/**
 * The web build's "server": the same /api routes as the FastAPI backend, answered in the page.
 *
 * Two ways in:
 * - api() in src/api/client.ts calls handle() directly (JSON calls, no network);
 * - everything else that asks for an /api URL (an <img src>, <video>, a download link, a raw
 *   fetch) goes through the service worker (public/sw.js), which forwards the request to the
 *   page (bridge.ts) and returns our answer.
 *
 * Route modules call route("GET", "/photos/:id/thumb", handler). A handler returns:
 * - a plain value: sent as JSON (200);
 * - a BlobReply (file / image), or a RawReply (status + body);
 * - throws HttpError(status, detail) for errors (same {detail} body as FastAPI).
 */

export class HttpError extends Error {
  status: number;
  detail: string;
  constructor(status: number, detail: string) {
    super(detail);
    this.status = status;
    this.detail = detail;
  }
}

export class BlobReply {
  constructor(
    public blob: Blob,
    public contentType?: string,
    public opts: { filename?: string; cache?: string } = {},
  ) {}
}

export class RawReply {
  constructor(
    public status: number,
    public body: BodyInit | null,
    public headers: Record<string, string> = {},
  ) {}
}

export interface Req {
  method: string;
  path: string; // after /api, e.g. "/photos/3"
  params: Record<string, string>;
  query: URLSearchParams;
  headers: Headers;
  /** Body as sent: a parsed object (direct calls with json), FormData, Blob/File, ArrayBuffer, string, or null. */
  body: unknown;
  /** JSON body (parsed from text/ArrayBuffer when needed); {} when empty. */
  json<T = Record<string, unknown>>(): T;
  /** Multipart / form body. */
  formData(): Promise<FormData>;
  /** Raw body as a Blob (uploads sent with PUT). */
  blob(): Promise<Blob>;
  /** Query helpers */
  int(name: string): number | undefined;
  num(name: string): number | undefined;
  bool(name: string): boolean | undefined;
  str(name: string): string | undefined;
}

type Handler = (req: Req) => unknown | Promise<unknown>;
interface Route {
  method: string;
  parts: string[];
  handler: Handler;
}
const routes: Route[] = [];

/** Register a route. Patterns use :name segments; more specific (fewer params) routes win. */
export function route(method: string, pattern: string, handler: Handler): void {
  routes.push({ method: method.toUpperCase(), parts: pattern.split("/").filter(Boolean), handler });
  routes.sort((a, b) => paramCount(a) - paramCount(b));
}

const paramCount = (r: Route) => r.parts.filter((p) => p.startsWith(":")).length;

function match(method: string, path: string): { route: Route; params: Record<string, string> } | null {
  const segs = path.split("/").filter(Boolean).map(decodeURIComponent);
  for (const r of routes) {
    if (r.method !== method || r.parts.length !== segs.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < segs.length; i++) {
      const p = r.parts[i];
      if (p.startsWith(":")) params[p.slice(1)] = segs[i];
      else if (p !== segs[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { route: r, params };
  }
  return null;
}

const decoder = new TextDecoder();

function makeReq(method: string, path: string, query: URLSearchParams, headers: Headers, body: unknown, params: Record<string, string>): Req {
  const q = (n: string) => {
    const v = query.get(n);
    return v === null || v === "" ? undefined : v;
  };
  let parsed: unknown = undefined;
  return {
    method,
    path,
    params,
    query,
    headers,
    body,
    json<T>() {
      if (parsed !== undefined) return parsed as T;
      if (body === null || body === undefined) parsed = {};
      else if (typeof body === "string") parsed = body.trim() ? JSON.parse(body) : {};
      else if (body instanceof ArrayBuffer) {
        const t = decoder.decode(body);
        parsed = t.trim() ? JSON.parse(t) : {};
      } else if (body instanceof Blob || body instanceof FormData) parsed = {};
      else parsed = body;
      return (parsed ?? {}) as T;
    },
    async formData() {
      if (body instanceof FormData) return body;
      const ct = headers.get("content-type") ?? "";
      return new Response(body as BodyInit, { headers: { "content-type": ct } }).formData();
    },
    async blob() {
      if (body instanceof Blob) return body;
      if (body instanceof ArrayBuffer) return new Blob([body]);
      if (typeof body === "string") return new Blob([body]);
      return new Blob([]);
    },
    int: (n) => (q(n) === undefined ? undefined : parseInt(q(n)!, 10)),
    num: (n) => (q(n) === undefined ? undefined : parseFloat(q(n)!)),
    bool: (n) => (q(n) === undefined ? undefined : q(n) === "true" || q(n) === "1"),
    str: q,
  };
}

export interface Reply {
  status: number;
  headers: Record<string, string>;
  body: Blob | string | null;
}

/**
 * Answer one request. `url` is the path after /api plus any query string, e.g. "/photos?page=2".
 * Supports HTTP Range on blob replies (Safari's <video> needs 206 responses).
 */
export async function handle(method: string, url: string, headers: Headers = new Headers(), body: unknown = null): Promise<Reply> {
  const u = new URL(url, "http://local");
  const m = match(method.toUpperCase(), u.pathname);
  if (!m) return jsonReply(404, { detail: `unknown API route ${method} ${u.pathname}` });
  const req = makeReq(method.toUpperCase(), u.pathname, u.searchParams, headers, body, m.params);
  try {
    const out = await m.route.handler(req);
    if (out instanceof BlobReply) return blobReply(out, headers.get("range"));
    if (out instanceof RawReply) {
      const b = out.body;
      return { status: out.status, headers: out.headers, body: b === null ? null : typeof b === "string" ? b : b instanceof Blob ? b : new Blob([b as BlobPart]) };
    }
    if (out === undefined) return { status: 204, headers: {}, body: null };
    return jsonReply(200, out);
  } catch (e) {
    if (e instanceof HttpError) return jsonReply(e.status, { detail: e.detail });
    console.error(`[api] ${method} ${url} failed`, e);
    const err = e as Error;
    return jsonReply(500, { detail: `${err?.name ?? "Error"}: ${err?.message ?? String(e)}` });
  }
}

function jsonReply(status: number, data: unknown): Reply {
  return { status, headers: { "content-type": "application/json" }, body: JSON.stringify(data) };
}

function blobReply(r: BlobReply, range: string | null): Reply {
  const type = r.contentType ?? r.blob.type ?? "application/octet-stream";
  const h: Record<string, string> = {
    "content-type": type,
    "accept-ranges": "bytes",
    "cache-control": r.opts.cache ?? "no-cache",
  };
  if (r.opts.filename) h["content-disposition"] = `attachment; filename="${r.opts.filename.replace(/"/g, "")}"`;
  const size = r.blob.size;
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (m && size > 0) {
    let start = m[1] === "" ? size - parseInt(m[2] || "0", 10) : parseInt(m[1], 10);
    let end = m[1] !== "" && m[2] !== "" ? parseInt(m[2], 10) : size - 1;
    start = Math.max(0, start);
    end = Math.min(size - 1, end);
    if (start > end) return { status: 416, headers: { "content-range": `bytes */${size}` }, body: null };
    h["content-range"] = `bytes ${start}-${end}/${size}`;
    h["content-length"] = String(end - start + 1);
    return { status: 206, headers: h, body: r.blob.slice(start, end + 1, type) };
  }
  h["content-length"] = String(size);
  return { status: 200, headers: h, body: r.blob };
}

/** Base URL of the app (Vite's BASE_URL, e.g. "/PhysiqueLapse/"), always ending in "/". */
export const BASE = (import.meta.env.BASE_URL || "/").replace(/\/?$/, "/");

/** Absolute URL path for an API resource, e.g. apiPath("/photos/3/thumb") -> "/PhysiqueLapse/api/photos/3/thumb". */
export const apiPath = (p: string) => `${BASE}api${p.startsWith("/") ? p : `/${p}`}`;
