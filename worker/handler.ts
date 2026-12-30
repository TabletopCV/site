// SPDX-License-Identifier: Apache-2.0
// Request handler for https://tabletop.cv Cloudflare Worker (Workers Static Assets + canonical
// apex redirect + streaming reassembly of >25 MiB ONNX Runtime WebGPU/WASM binary + route CSP).
// Kept separate from `index.ts` because workerd rejects non-handler named exports on the entrypoint.

export interface AssetsBinding {
  fetch(input: Request | URL | string, init?: RequestInit): Promise<Response>;
}

export interface WorkerEnv {
  ASSETS: AssetsBinding;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface ChunkManifestEntry {
  readonly contentType: string;
  readonly totalBytes: number;
  readonly sha256: string;
  readonly parts: readonly string[];
}

export type ChunkManifest = Readonly<Record<string, ChunkManifestEntry>>;

export const CANONICAL_HOST = "tabletop.cv";
export const REDIRECT_HOSTS: ReadonlySet<string> = new Set([
  "www.tabletop.cv",
  "tabletopcv.com",
  "www.tabletopcv.com",
]);

const CHUNK_MANIFEST_PATH = "/_chunks/manifest.json";

/** Return the canonical 301 Location URL if `url` hits a secondary alias hostname, else `null`. */
export function redirectTarget(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  if (!REDIRECT_HOSTS.has(host)) return null;
  return `https://${CANONICAL_HOST}${url.pathname}${url.search}`;
}

/** Return the 301 Location URL for legacy `/demo` and `/demo/*` routes, preserving query strings. */
export function demoRedirectTarget(url: URL): string | null {
  if (url.pathname === "/demo" || url.pathname.startsWith("/demo/")) {
    return `/studio/${url.search}`;
  }
  return null;
}

/** Return the 301 Location URL for the `/extension` shortcut route (`/packs/#extension`). */
export function extensionRedirectTarget(url: URL): string | null {
  if (url.pathname === "/extension" || url.pathname === "/extension/") {
    return "/packs/#extension";
  }
  return null;
}

/** Route-scoped Content-Security-Policy header for `pathname`. */
export function cspForPath(pathname: string): string {
  if (pathname === "/inspect" || pathname.startsWith("/inspect/")) {
    return [
      "default-src 'none'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "worker-src 'self' blob:",
      "connect-src 'self' https://huggingface.co/ https://*.hf.co https://*.r2.dev https://assets.riftsight.gg",
      "img-src 'self' blob: data:",
      "media-src 'self' blob:",
      "style-src 'self'",
      "font-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; ");
  }
  if (pathname === "/studio" || pathname.startsWith("/studio/")) {
    return [
      "default-src 'none'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "worker-src 'self' blob:",
      "connect-src 'self' https://huggingface.co/ https://*.hf.co",
      "img-src 'self' blob: data: https://assets.riftsight.gg https://cards.scryfall.io https://assets.tcgdex.net https://cards.lorcast.io https://cdn.kenbunshoku.com https://cdn.duelsight.com",
      "media-src 'self' blob:",
      "style-src 'self'",
      "font-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; ");
  }
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "media-src 'self'",
    "font-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** Return true when `pathname` targets hosted public Game Pack v1 assets under `/packs/toy/*`. */
export function isPublicPackPath(pathname: string): boolean {
  return pathname === "/packs/toy" || pathname.startsWith("/packs/toy/");
}

function isStudioPath(pathname: string): boolean {
  return pathname === "/studio" || pathname.startsWith("/studio/");
}

function isSeekableVideoPath(pathname: string): boolean {
  return /\.(?:mp4|webm|mov)$/i.test(pathname);
}

interface ByteRange {
  readonly start: number;
  readonly end: number;
}

type RangeSyntax =
  | { readonly kind: "suffix"; readonly suffix: number }
  | { readonly kind: "open"; readonly start: number }
  | { readonly kind: "closed"; readonly start: number; readonly end: number };

function parseRangeSyntax(header: string): RangeSyntax | "unsatisfiable" | null {
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) return null;
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(",")) return null;
  const dash = spec.indexOf("-");
  if (dash < 0) return null;
  const startRaw = spec.slice(0, dash).trim();
  const endRaw = spec.slice(dash + 1).trim();

  if (startRaw === "") {
    if (!/^\d+$/.test(endRaw)) return null;
    if (/^0+$/.test(endRaw)) return "unsatisfiable";
    const parsed = Number.parseInt(endRaw, 10);
    // Clamp arbitrarily large numeric suffixes to the full representation per RFC 9110 section 14.1.2.
    const suffix = Number.isSafeInteger(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
    return { kind: "suffix", suffix };
  }

  if (!/^\d+$/.test(startRaw)) return null;
  const start = Number.parseInt(startRaw, 10);
  if (!Number.isSafeInteger(start) || start < 0) return "unsatisfiable";
  if (endRaw === "") return { kind: "open", start };
  if (!/^\d+$/.test(endRaw)) return null;
  const end = Number.parseInt(endRaw, 10);
  if (!Number.isSafeInteger(end) || end < start) return "unsatisfiable";
  return { kind: "closed", start, end };
}

function resolveByteRange(syntax: RangeSyntax, totalBytes: number): ByteRange | "unsatisfiable" {
  if (totalBytes <= 0) return "unsatisfiable";
  if (syntax.kind === "suffix") {
    return { start: Math.max(0, totalBytes - syntax.suffix), end: totalBytes - 1 };
  }
  if (syntax.start >= totalBytes) return "unsatisfiable";
  if (syntax.kind === "open") {
    return { start: syntax.start, end: totalBytes - 1 };
  }
  return { start: syntax.start, end: Math.min(totalBytes - 1, syntax.end) };
}

function parseContentLength(headers: Headers): number | null {
  const raw = headers.get("content-length");
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function normalizeStrongEtag(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("W/") || trimmed.startsWith("w/")) return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed;
  }
  return null;
}

function matchesIfRange(ifRangeHeader: string | null, headers: Headers): boolean {
  if (ifRangeHeader === null) return true;
  const candidate = ifRangeHeader.trim();
  if (!candidate) return false;
  if (candidate.startsWith('"') || candidate.startsWith("W/") || candidate.startsWith("w/")) {
    const reqTag = normalizeStrongEtag(candidate);
    const resTag = normalizeStrongEtag(headers.get("etag") ?? "");
    return reqTag !== null && resTag !== null && reqTag === resTag;
  }
  const lastModRaw = headers.get("last-modified");
  if (!lastModRaw) return false;
  const reqMs = Date.parse(candidate);
  const resMs = Date.parse(lastModRaw);
  return Number.isFinite(reqMs) && Number.isFinite(resMs) && reqMs === resMs;
}

function streamByteRange(body: ReadableStream<Uint8Array>, start: number, end: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let pos = 0;
  let finished = false;
  const closeReader = async (reason?: unknown) => {
    if (finished) return;
    finished = true;
    try {
      await reader.cancel(reason);
    } catch {
      // Upstream already closed or errored.
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Lock already released.
      }
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (!finished) {
          const { done, value } = await reader.read();
          if (done) {
            finished = true;
            try {
              reader.releaseLock();
            } catch {
              // Ignore release errors.
            }
            controller.close();
            return;
          }
          if (!value || value.byteLength === 0) continue;
          const chunkStart = pos;
          const chunkEnd = pos + value.byteLength;
          pos = chunkEnd;
          if (chunkEnd <= start) continue;
          const sliceStart = Math.max(0, start - chunkStart);
          const sliceEnd = Math.min(value.byteLength, end + 1 - chunkStart);
          if (sliceEnd > sliceStart) {
            controller.enqueue(value.subarray(sliceStart, sliceEnd));
          }
          if (pos > end) {
            await closeReader("range end reached");
            controller.close();
            return;
          }
          if (sliceEnd > sliceStart) return;
        }
      } catch (err) {
        await closeReader(err);
        controller.error(err);
      }
    },
    async cancel(reason) {
      await closeReader(reason);
    },
  });
}

function withRangeHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Vary", "Range");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function countStreamBytes(body: ReadableStream<Uint8Array>): Promise<number> {
  const reader = body.getReader();
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return total;
}

async function applyVideoRangeSupport(
  request: Request,
  assets: AssetsBinding,
  assetResponse: Response,
  pathname: string,
): Promise<Response> {
  if (!isSeekableVideoPath(pathname) || (request.method !== "GET" && request.method !== "HEAD")) {
    return assetResponse;
  }
  if (assetResponse.status !== 200) {
    return assetResponse;
  }
  const rangeHeader = request.headers.get("range");
  if (!rangeHeader) {
    return withRangeHeaders(assetResponse);
  }
  // Check If-Range validator and Range syntax before reading any response bytes.
  if (!matchesIfRange(request.headers.get("if-range"), assetResponse.headers)) {
    return withRangeHeaders(assetResponse);
  }
  const syntax = parseRangeSyntax(rangeHeader);
  if (syntax === null) {
    return withRangeHeaders(assetResponse);
  }

  // Workers Static Assets can return 200 without Range slicing on cached video files, and returns
  // an empty body for HEAD requests. Fetch the full GET representation when needed so HEAD Range
  // requests compute the exact byte length and 206 slice cleanly.
  const sourceRes =
    request.method === "HEAD"
      ? await assets.fetch(new Request(request.url, { method: "GET" }))
      : assetResponse;
  if (sourceRes.status !== 200) {
    if (request.method === "HEAD" && sourceRes.body) {
      await sourceRes.body.cancel().catch(() => undefined);
    }
    return withRangeHeaders(assetResponse);
  }

  const declaredTotal = parseContentLength(sourceRes.headers);
  if (declaredTotal !== null && (request.method === "HEAD" || sourceRes.body !== null)) {
    if (request.method === "HEAD" && sourceRes.body) {
      await sourceRes.body.cancel().catch(() => undefined);
    }
    const parsed = syntax === "unsatisfiable" ? "unsatisfiable" : resolveByteRange(syntax, declaredTotal);
    if (parsed === "unsatisfiable") {
      if (request.method !== "HEAD" && sourceRes.body) {
        await sourceRes.body.cancel().catch(() => undefined);
      }
      const headers = new Headers(sourceRes.headers);
      headers.delete("Content-Length");
      headers.set("Accept-Ranges", "bytes");
      headers.set("Vary", "Range");
      headers.set("Content-Range", `bytes */${declaredTotal}`);
      return new Response(null, {
        status: 416,
        statusText: "Range Not Satisfiable",
        headers,
      });
    }
    const sliceLength = parsed.end - parsed.start + 1;
    const headers = new Headers(sourceRes.headers);
    headers.set("Accept-Ranges", "bytes");
    headers.set("Vary", "Range");
    headers.set("Content-Range", `bytes ${parsed.start}-${parsed.end}/${declaredTotal}`);
    headers.set("Content-Length", String(sliceLength));
    return new Response(
      request.method === "HEAD" ? null : streamByteRange(sourceRes.body!, parsed.start, parsed.end),
      { status: 206, statusText: "Partial Content", headers },
    );
  }

  // Fallback when Content-Length is missing from the upstream asset response.
  if (request.method === "HEAD") {
    const totalBytes = sourceRes.body ? await countStreamBytes(sourceRes.body) : 0;
    const parsed = syntax === "unsatisfiable" ? "unsatisfiable" : resolveByteRange(syntax, totalBytes);
    const headers = new Headers(sourceRes.headers);
    headers.set("Accept-Ranges", "bytes");
    headers.set("Vary", "Range");
    if (parsed === "unsatisfiable") {
      headers.delete("Content-Length");
      headers.set("Content-Range", `bytes */${totalBytes}`);
      return new Response(null, { status: 416, statusText: "Range Not Satisfiable", headers });
    }
    headers.set("Content-Range", `bytes ${parsed.start}-${parsed.end}/${totalBytes}`);
    headers.set("Content-Length", String(parsed.end - parsed.start + 1));
    return new Response(null, { status: 206, statusText: "Partial Content", headers });
  }

  const fullBytes = new Uint8Array(await sourceRes.arrayBuffer());
  const parsed = syntax === "unsatisfiable" ? "unsatisfiable" : resolveByteRange(syntax, fullBytes.byteLength);
  if (parsed === "unsatisfiable") {
    const headers = new Headers(sourceRes.headers);
    headers.delete("Content-Length");
    headers.set("Accept-Ranges", "bytes");
    headers.set("Vary", "Range");
    headers.set("Content-Range", `bytes */${fullBytes.byteLength}`);
    return new Response(null, {
      status: 416,
      statusText: "Range Not Satisfiable",
      headers,
    });
  }

  const slice = fullBytes.subarray(parsed.start, parsed.end + 1);
  const headers = new Headers(sourceRes.headers);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Vary", "Range");
  headers.set("Content-Range", `bytes ${parsed.start}-${parsed.end}/${fullBytes.byteLength}`);
  headers.set("Content-Length", String(slice.byteLength));
  return new Response(slice, {
    status: 206,
    statusText: "Partial Content",
    headers,
  });
}

function withSecurityHeaders(response: Response, pathname: string, hostname: string): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  if (hostname.toLowerCase() !== CANONICAL_HOST) {
    headers.set("X-Robots-Tag", "noindex, nofollow");
  }
  headers.set(
    "Permissions-Policy",
    isStudioPath(pathname)
      ? "camera=(self), microphone=(), geolocation=()"
      : "camera=(), microphone=(), geolocation=()",
  );

  if (isPublicPackPath(pathname)) {
    headers.set("Access-Control-Allow-Origin", "*");
    headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    headers.set("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges");
    headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  }

  const contentType = (headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/html")) {
    headers.set("Content-Security-Policy", cspForPath(pathname));
    if (!headers.has("Cache-Control")) {
      headers.set("Cache-Control", "public, max-age=300");
    }
  } else if (isPublicPackPath(pathname)) {
    headers.set(
      "Cache-Control",
      pathname.endsWith("/tabletopcv-pack.json") ? "public, max-age=300" : "public, max-age=3600",
    );
  } else if (pathname.startsWith("/fonts/")) {
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
  } else if (pathname === "/media/manifest.json") {
    headers.set("Cache-Control", "public, max-age=60");
  } else if (pathname === "/docs/search-index.json") {
    headers.set("Cache-Control", "public, max-age=300");
  } else if (
    pathname.startsWith("/lib/") ||
    pathname.startsWith("/media/") ||
    pathname.endsWith(".wasm")
  ) {
    headers.set("Cache-Control", "public, max-age=86400");
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function readChunkManifest(assets: AssetsBinding, origin: string): Promise<ChunkManifest | null> {
  const res = await assets.fetch(new URL(CHUNK_MANIFEST_PATH, origin).href);
  if (!res.ok) return null;
  try {
    return (await res.json()) as ChunkManifest;
  } catch {
    return null;
  }
}

async function serveChunkedAsset(
  entry: ChunkManifestEntry,
  method: string,
  origin: string,
  hostname: string,
  assets: AssetsBinding,
  ctx: WorkerExecutionContext,
): Promise<Response> {
  const headers = new Headers({
    "Content-Type": entry.contentType,
    "Content-Length": String(entry.totalBytes),
    "Cache-Control": "public, max-age=31536000, immutable",
    "ETag": `"${entry.sha256.slice(0, 32)}"`,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  if (hostname.toLowerCase() !== CANONICAL_HOST) {
    headers.set("X-Robots-Tag", "noindex, nofollow");
  }

  if (method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const pipeAll = (async () => {
    const writer = writable.getWriter();
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let clientClosed = false;
    let writtenBytes = 0;
    const onClosed = () => {
      clientClosed = true;
      if (activeReader) {
        void activeReader.cancel("client disconnected").catch(() => undefined);
      }
    };
    writer.closed.then(onClosed, onClosed);
    try {
      for (const partPath of entry.parts) {
        if (clientClosed) return;
        const partRes = await assets.fetch(new URL(partPath, origin).href);
        if (!partRes.ok || !partRes.body) {
          throw new Error(`Missing chunk ${partPath} (HTTP ${partRes.status})`);
        }
        if (clientClosed) {
          await partRes.body.cancel("client disconnected").catch(() => undefined);
          return;
        }
        const reader = partRes.body.getReader();
        activeReader = reader;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (clientClosed) {
              await reader.cancel("client disconnected").catch(() => undefined);
              return;
            }
            if (value) {
              writtenBytes += value.byteLength;
              if (writtenBytes > entry.totalBytes) {
                throw new Error(`Chunked asset byte length exceeded expected ${entry.totalBytes}`);
              }
              await writer.write(value);
            }
          }
        } catch (readErr) {
          await reader.cancel(readErr).catch(() => undefined);
          throw readErr;
        } finally {
          if (activeReader === reader) activeReader = null;
          try {
            reader.releaseLock();
          } catch {
            // Lock already released.
          }
        }
      }
      if (writtenBytes !== entry.totalBytes) {
        throw new Error(`Chunked asset byte length mismatch: wrote ${writtenBytes}, expected ${entry.totalBytes}`);
      }
      await writer.close();
    } catch (error) {
      if (activeReader) {
        await activeReader.cancel(error).catch(() => undefined);
        try {
          activeReader.releaseLock();
        } catch {
          // Lock already released.
        }
        activeReader = null;
      }
      try {
        await writer.abort(error);
      } catch {
        // Readable side already closed or cancelled by the client.
      }
    }
  })();

  ctx.waitUntil(pipeAll);
  return new Response(readable, { status: 200, headers });
}

export async function handleRequest(
  request: Request,
  env: WorkerEnv,
  ctx: WorkerExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);

  // 1. Canonical 301 redirect from www.tabletop.cv / tabletopcv.com / www.tabletopcv.com
  //    (collapsing legacy /demo* and /extension shortcuts into a single hop).
  const target = redirectTarget(url);
  if (target !== null) {
    const targetUrl = new URL(target);
    const collapsed = demoRedirectTarget(targetUrl) ?? extensionRedirectTarget(targetUrl);
    const location = collapsed ? `https://${CANONICAL_HOST}${collapsed}` : target;
    return new Response(null, {
      status: 301,
      headers: {
        Location: location,
        "Cache-Control": "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  // 1b. Redirect legacy /demo/* routes to /studio/ and /extension shortcut to /packs/#extension.
  const routeRedirect = demoRedirectTarget(url) ?? extensionRedirectTarget(url);
  if (routeRedirect !== null) {
    return new Response(null, {
      status: 301,
      headers: {
        Location: routeRedirect,
        "Cache-Control": "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  // 2. Keep internal chunk storage private to the Worker.
  if (url.pathname === "/_chunks" || url.pathname.startsWith("/_chunks/")) {
    return new Response("Not Found", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" },
    });
  }

  // 2b. CORS preflight for hosted public Game Pack v1 assets under /packs/toy/*.
  if (request.method === "OPTIONS" && isPublicPackPath(url.pathname)) {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Range",
        "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges",
        "Access-Control-Max-Age": "86400",
        "Cross-Origin-Resource-Policy": "cross-origin",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  // 3. Stream reassembled >25 MiB ONNX Runtime WebGPU/WASM binaries from chunked static assets.
  if ((request.method === "GET" || request.method === "HEAD") && url.pathname.endsWith(".wasm")) {
    const manifest = await readChunkManifest(env.ASSETS, url.origin);
    const entry = manifest && Object.hasOwn(manifest, url.pathname) ? manifest[url.pathname] : undefined;
    if (entry) {
      return serveChunkedAsset(entry, request.method, url.origin, url.hostname, env.ASSETS, ctx);
    }
  }

  // 4. Serve static assets with route-scoped security headers and byte-range video seeking.
  const rawAssetResponse = await env.ASSETS.fetch(request);
  const assetResponse = await applyVideoRangeSupport(request, env.ASSETS, rawAssetResponse, url.pathname);
  return withSecurityHeaders(assetResponse, url.pathname, url.hostname);
}
