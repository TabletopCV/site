// SPDX-License-Identifier: Apache-2.0
// Tests for the https://tabletop.cv Cloudflare Worker (`worker/handler.ts`, `worker/index.ts`)
// and build (`scripts/build.mjs`): workerd default-only export guard, canonical 301 redirects,
// private /_chunks/* blocking, byte-identical streaming reassembly of >25 MiB ORT JSEP WASM,
// route-scoped CSP & security headers, brand palette & OG/font generation, --media injection,
// and landing page structural/copy guardrails.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  fetchVerifiedPackBytes,
  packOrigins,
  UNIVERSAL_MODEL_PROFILE,
  validatePackBankBytes,
  validatePackCatalog,
  validatePackManifest,
} from "@tabletopcv/core";
import { PACK_LIMITS } from "@tabletopcv/core/internal";
import { afterAll, describe, expect, it } from "vitest";

import { CANONICAL_HOST, cspForPath, demoRedirectTarget, extensionRedirectTarget, handleRequest, redirectTarget, type AssetsBinding, type WorkerExecutionContext } from "../worker/handler.js";
import * as workerEntrypoint from "../worker/index.js";

const siteRoot = fileURLToPath(new URL("..", import.meta.url));
const publicDir = join(siteRoot, "public");

function makeMemoryAssets(files: Record<string, { body: Uint8Array | string; contentType: string }>): AssetsBinding {
  return {
    async fetch(input: Request | URL | string): Promise<Response> {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      let key = url.pathname;
      if (key.endsWith("/")) key += "index.html";
      const entry = files[key];
      if (!entry) return new Response("Not Found", { status: 404 });
      const body = typeof entry.body === "string" ? new TextEncoder().encode(entry.body) : entry.body;
      const bytes = new Uint8Array(body);
      return new Response(bytes, { status: 200, headers: { "Content-Type": entry.contentType } });
    },
  };
}

function makeCtx(): { ctx: WorkerExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil(promise: Promise<unknown>): void {
        pending.push(promise);
      },
    },
    async flush(): Promise<void> {
      await Promise.all(pending);
    },
  };
}

function writeSyntheticToy(toy: string): void {
  mkdirSync(join(toy, "release"), { recursive: true });
  mkdirSync(join(toy, "art"), { recursive: true });
  writeFileSync(join(toy, "art", "c1.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(toy, "table.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(toy, "table.webm"), Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  writeFileSync(join(toy, "release", "catalog.json"), JSON.stringify({ game: "toy", cards: [{ id: "T1", name: "One", art: "c1.png" }] }));
  writeFileSync(join(toy, "release", "detector.onnx"), "det");
  writeFileSync(join(toy, "release", "recognizer.onnx"), "rec");
  writeFileSync(join(toy, "release", "bank.json"), "{}");
  writeFileSync(join(toy, "release", "groups.json"), "{}");
  writeFileSync(
    join(toy, "release", "release.json"),
    JSON.stringify({
      detector: { path: "detector.onnx" },
      recognizer: { path: "recognizer.onnx" },
      bank: { path: "bank.json" },
      identity: { groups: { path: "groups.json" } },
      catalog: { path: "catalog.json" },
    }),
  );
}

async function writeSyntheticDocsFixture(docsRoot: string): Promise<void> {
  // @ts-expect-error: plain .mjs build script without declarations
  const { DOCS_NAV } = (await import("../scripts/docs-build.mjs")) as {
    DOCS_NAV: Array<{ items: Array<{ slug: string; title: string }> }>;
  };
  const docsDir = join(docsRoot, "docs");
  mkdirSync(docsDir, { recursive: true });
  writeFileSync(join(docsRoot, "pyproject.toml"), '[project]\nname = "tabletopcv"\nversion = "0.24.0"\n', "utf-8");

  for (const section of DOCS_NAV) {
    for (const item of section.items) {
      let body = `# ${item.title}\n\nSummary guide for ${item.title}, cross-referencing [Start Here](start-here.md#overview).\n\n## Overview\n\nDetailed documentation content for ${item.title}.\n`;
      if (item.slug === "reference") {
        body = `# All Pages\n\nPublished at <https://tabletop.cv/docs/> and <https://tabletop.cv/packs/> for tabletop developers.\n\n## Index\n\nSee [Start Here](start-here.md).\n`;
      } else if (item.slug === "how-it-works") {
        body = `# How It Works\n\nAccept rule: match confidence checks and spatial verification run locally. See [Start Here](start-here.md#overview).\n\n## Pipeline\n\n\`\`\`mermaid\nflowchart LR\n  A[Frame] --> B[Card]\n\`\`\`\n`;
      } else if (item.slug === "hover-map") {
        body = `# Hover Map\n\nArchitecture map linking [How It Works](how-it-works.md#pipeline).\n\n## Flow One\n\n### Step A\n\n\`\`\`mermaid\nflowchart LR\n  X --> Y\n\`\`\`\n\n## Flow Two\n\n### Step B\n\n\`\`\`mermaid\nflowchart LR\n  Y --> Z\n\`\`\`\n`;
      } else if (item.slug === "method") {
        body = `# Method\n\nMethod notes for evaluation. See [How It Works](how-it-works.md#pipeline).\n\n## Calibration\n\n### Accept rule\n\nThresholds stay frozen.\n`;
      } else if (item.slug === "hover-spec") {
        const parts = ["# Hover Spec\n\nBehavioral specification with 10 sections and dense clauses. See [Hover Map](hover-map.md).\n"];
        for (let s = 1; s <= 10; s += 1) {
          parts.push(`\n## Section ${s}\n`);
          for (let c = 1; c <= 7; c += 1) {
            const label = s === 2 && c === 3 ? "S-B3 Clause" : `Clause ${s}.${c}`;
            parts.push(`\n### ${label}\n\nRequirement text for ${label}.\n`);
          }
        }
        body = parts.join("\n");
      } else if (item.slug === "extension-session") {
        const parts = ["# Extension Session\n\nSession lifecycle specification with 14 sections. See [Start Here](start-here.md#overview).\n"];
        for (let s = 1; s <= 14; s += 1) {
          parts.push(`\n## Stage ${s}\n\n### Detail ${s}\n\nSession detail ${s}.\n`);
        }
        body = parts.join("\n");
      }
      writeFileSync(join(docsDir, `${item.slug}.md`), body, "utf-8");
    }
  }
  writeFileSync(join(docsDir, "overview.md"), "# Overview\n\nRedirect stub to [Start Here](start-here.md).\n", "utf-8");
  writeFileSync(join(docsDir, "cws-reviewer-notes.md"), "# Internal\n\nShould not be emitted.\n", "utf-8");
}

describe("tabletop.cv Cloudflare Worker", () => {
  it("exports only the default ExportedHandler from worker/index.ts (workerd requirement)", () => {
    expect(Object.keys(workerEntrypoint)).toEqual(["default"]);
    expect(typeof workerEntrypoint.default.fetch).toBe("function");
  });

  it("301 redirects all alias hosts to https://tabletop.cv (collapsing /demo* in one hop)", async () => {
    const assets = makeMemoryAssets({});
    const { ctx } = makeCtx();
    for (const host of ["www.tabletop.cv", "tabletopcv.com", "www.tabletopcv.com"]) {
      const studioReq = new Request(`https://${host}/studio/?game=toy#top`);
      expect(redirectTarget(new URL(studioReq.url))).toBe(`https://${CANONICAL_HOST}/studio/?game=toy`);
      const studioRes = await handleRequest(studioReq, { ASSETS: assets }, ctx);
      expect(studioRes.status).toBe(301);
      expect(studioRes.headers.get("Location")).toBe(`https://${CANONICAL_HOST}/studio/?game=toy`);

      const demoReq = new Request(`https://${host}/demo/?game=onepiece#top`);
      expect(redirectTarget(new URL(demoReq.url))).toBe(`https://${CANONICAL_HOST}/demo/?game=onepiece`);
      const demoRes = await handleRequest(demoReq, { ASSETS: assets }, ctx);
      expect(demoRes.status).toBe(301);
      expect(demoRes.headers.get("Location")).toBe(`https://${CANONICAL_HOST}/studio/?game=onepiece`);

      const extReq = new Request(`https://${host}/extension`);
      const extRes = await handleRequest(extReq, { ASSETS: assets }, ctx);
      expect(extRes.status).toBe(301);
      expect(extRes.headers.get("Location")).toBe(`https://${CANONICAL_HOST}/packs/#extension`);
    }
    for (const host of ["tabletop.cv", "preview-abc.tabletop.cv", "localhost", "127.0.0.1"]) {
      expect(redirectTarget(new URL(`http://${host}/studio/`))).toBeNull();
    }
  });

  it("sets X-Robots-Tag: noindex, nofollow on non-canonical preview hosts without redirecting, and omits it on tabletop.cv", async () => {
    const assets = makeMemoryAssets({
      "/studio/index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
      "/studio/studio-worker.js": { body: "// worker", contentType: "text/javascript; charset=utf-8" },
    });
    const { ctx } = makeCtx();

    const prodRes = await handleRequest(new Request("https://tabletop.cv/studio/"), { ASSETS: assets }, ctx);
    expect(prodRes.status).toBe(200);
    expect(prodRes.headers.get("X-Robots-Tag")).toBeNull();

    const previewRes = await handleRequest(
      new Request("https://preview-abc.tabletop.cv/studio/"),
      { ASSETS: assets },
      ctx,
    );
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get("Location")).toBeNull();
    expect(previewRes.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");

    const previewWorkerRes = await handleRequest(
      new Request("https://preview-abc.tabletop.cv/studio/studio-worker.js"),
      { ASSETS: assets },
      ctx,
    );
    expect(previewWorkerRes.status).toBe(200);
    expect(previewWorkerRes.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  });

  it("301 redirects legacy /demo and /demo/* routes to /studio/ preserving query strings", async () => {
    const assets = makeMemoryAssets({});
    const { ctx } = makeCtx();
    for (const [path, expected] of [
      ["/demo", "/studio/"],
      ["/demo/", "/studio/"],
      ["/demo/?game=onepiece", "/studio/?game=onepiece"],
      ["/demo/index.html?game=yugioh", "/studio/?game=yugioh"],
      ["/demo/lib/old.js", "/studio/"],
    ] as const) {
      const req = new Request(`https://tabletop.cv${path}`);
      expect(demoRedirectTarget(new URL(req.url))).toBe(expected);
      const res = await handleRequest(req, { ASSETS: assets }, ctx);
      expect(res.status, path).toBe(301);
      expect(res.headers.get("Location"), path).toBe(expected);
    }
    expect(demoRedirectTarget(new URL("https://tabletop.cv/studio/"))).toBeNull();
    expect(demoRedirectTarget(new URL("https://tabletop.cv/demos/"))).toBeNull();

    for (const path of ["/extension", "/extension/"]) {
      const req = new Request(`https://tabletop.cv${path}`);
      expect(extensionRedirectTarget(new URL(req.url))).toBe("/packs/#extension");
      const res = await handleRequest(req, { ASSETS: assets }, ctx);
      expect(res.status, path).toBe(301);
      expect(res.headers.get("Location"), path).toBe("/packs/#extension");
    }
    expect(extensionRedirectTarget(new URL("https://tabletop.cv/extensions/"))).toBeNull();
  });

  it("blocks direct requests to /_chunks/* with 404", async () => {
    const assets = makeMemoryAssets({
      "/_chunks/manifest.json": { body: "{}", contentType: "application/json" },
      "/_chunks/part0": { body: "secret", contentType: "application/octet-stream" },
    });
    const { ctx } = makeCtx();
    for (const path of ["/_chunks", "/_chunks/", "/_chunks/manifest.json", "/_chunks/part0"]) {
      const res = await handleRequest(new Request(`https://tabletop.cv${path}`), { ASSETS: assets }, ctx);
      expect(res.status, path).toBe(404);
    }
  });

  it("streams chunked >25 MiB WASM binaries byte-identically on GET and reports exact Content-Length on HEAD", async () => {
    const part0 = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const part1 = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x42]);
    const expected = new Uint8Array([...part0, ...part1]);
    const sha256 = createHash("sha256").update(expected).digest("hex");
    const manifest = {
      "/lib/ort-wasm-simd-threaded.jsep.wasm": {
        contentType: "application/wasm",
        totalBytes: expected.length,
        sha256,
        parts: ["/_chunks/jsep.part0", "/_chunks/jsep.part1"],
      },
    };
    const assets = makeMemoryAssets({
      "/_chunks/manifest.json": { body: JSON.stringify(manifest), contentType: "application/json" },
      "/_chunks/jsep.part0": { body: part0, contentType: "application/octet-stream" },
      "/_chunks/jsep.part1": { body: part1, contentType: "application/octet-stream" },
    });

    for (const route of ["/lib/ort-wasm-simd-threaded.jsep.wasm"]) {
      const { ctx: headCtx } = makeCtx();
      const headRes = await handleRequest(new Request(`https://tabletop.cv${route}`, { method: "HEAD" }), { ASSETS: assets }, headCtx);
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("Content-Type")).toBe("application/wasm");
      expect(headRes.headers.get("Content-Length")).toBe(String(expected.length));
      expect(headRes.headers.get("Cache-Control")).toContain("immutable");

      const { ctx: getCtx, flush } = makeCtx();
      const getRes = await handleRequest(new Request(`https://tabletop.cv${route}`), { ASSETS: assets }, getCtx);
      expect(getRes.status).toBe(200);
      const got = new Uint8Array(await getRes.arrayBuffer());
      await flush();
      expect(got).toEqual(expected);
      expect(createHash("sha256").update(got).digest("hex")).toBe(sha256);
    }
  });

  it("applies strict route-scoped CSP (including font-src 'self') and security headers on /, /packs/, /privacy/, /studio/, and /inspect/, plus CORS * on /packs/toy/*", async () => {
    const assets = makeMemoryAssets({
      "/index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
      "/packs/index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
      "/packs/toy/tabletopcv-pack.json": { body: "{}", contentType: "application/json; charset=utf-8" },
      "/packs/toy/bank.bin": { body: new Uint8Array([1, 2, 3]), contentType: "application/octet-stream" },
      "/privacy/index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
      "/docs/index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
      "/docs/start-here/index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
      "/docs/search-index.json": { body: "[]", contentType: "application/json" },
      "/demo/index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
      "/inspect/index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
      "/studio/index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
      "/fonts/inter-latin-wght-normal.woff2": { body: "woff", contentType: "font/woff2" },
      "/media/manifest.json": { body: "{}", contentType: "application/json" },
      "/media/reel-web.mp4": { body: "mp4", contentType: "video/mp4" },
    });
    const { ctx } = makeCtx();

    const rootRes = await handleRequest(new Request("https://tabletop.cv/"), { ASSETS: assets }, ctx);
    const rootCsp = rootRes.headers.get("Content-Security-Policy") ?? "";
    expect(rootCsp).toBe(cspForPath("/"));
    expect(rootCsp).not.toContain("'wasm-unsafe-eval'");
    expect(rootCsp).not.toContain("'unsafe-inline'");
    expect(rootCsp).not.toContain("'unsafe-eval'");
    expect(rootCsp).toContain("font-src 'self'");
    expect(rootCsp).toContain("frame-ancestors 'none'");
    expect(rootRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(rootRes.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(rootRes.headers.get("X-Frame-Options")).toBe("DENY");
    expect(rootRes.headers.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=()");

    const studioRes = await handleRequest(new Request("https://tabletop.cv/studio/"), { ASSETS: assets }, ctx);
    const studioCsp = studioRes.headers.get("Content-Security-Policy") ?? "";
    expect(studioCsp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(studioCsp).toContain("worker-src 'self' blob:");
    expect(studioCsp).toContain("https://huggingface.co/");
    expect(studioCsp).not.toContain("https://api.scryfall.com");
    expect(studioCsp).not.toContain("https://api.tcgdex.net");
    expect(studioCsp).not.toContain("https://api.lorcast.com");
    expect(studioCsp).toContain("img-src 'self' blob: data: https://assets.riftsight.gg https://cards.scryfall.io https://assets.tcgdex.net https://cards.lorcast.io https://cdn.kenbunshoku.com https://cdn.duelsight.com");
    expect(studioCsp).toContain("media-src 'self' blob:");
    expect(studioCsp).toContain("font-src 'self'");
    expect(studioRes.headers.get("Permissions-Policy")).toBe("camera=(self), microphone=(), geolocation=()");

    const inspectHeaderRes = await handleRequest(new Request("https://tabletop.cv/inspect/"), { ASSETS: assets }, ctx);
    expect(inspectHeaderRes.headers.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=()");

    const packsRes = await handleRequest(new Request("https://tabletop.cv/packs/"), { ASSETS: assets }, ctx);
    expect(packsRes.headers.get("Content-Security-Policy")).toBe(rootCsp);
    expect(packsRes.headers.get("X-Frame-Options")).toBe("DENY");
    expect(packsRes.headers.get("Access-Control-Allow-Origin")).toBeNull();

    const privacyRes = await handleRequest(new Request("https://tabletop.cv/privacy/"), { ASSETS: assets }, ctx);
    expect(privacyRes.headers.get("Content-Security-Policy")).toBe(rootCsp);
    expect(privacyRes.headers.get("X-Frame-Options")).toBe("DENY");
    expect(privacyRes.headers.get("Referrer-Policy")).toBe("no-referrer");

    const toyManifestRes = await handleRequest(new Request("https://tabletop.cv/packs/toy/tabletopcv-pack.json"), { ASSETS: assets }, ctx);
    expect(toyManifestRes.status).toBe(200);
    expect(toyManifestRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(toyManifestRes.headers.get("Access-Control-Allow-Methods")).toBe("GET, HEAD, OPTIONS");
    expect(toyManifestRes.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
    expect(toyManifestRes.headers.get("Cache-Control")).toBe("public, max-age=300");

    const toyBankRes = await handleRequest(new Request("https://tabletop.cv/packs/toy/bank.bin"), { ASSETS: assets }, ctx);
    expect(toyBankRes.status).toBe(200);
    expect(toyBankRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(toyBankRes.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
    expect(toyBankRes.headers.get("Cache-Control")).toBe("public, max-age=3600");

    const toyPreflight = await handleRequest(new Request("https://tabletop.cv/packs/toy/tabletopcv-pack.json", { method: "OPTIONS" }), { ASSETS: assets }, ctx);
    expect(toyPreflight.status).toBe(204);
    expect(toyPreflight.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(toyPreflight.headers.get("Access-Control-Allow-Methods")).toBe("GET, HEAD, OPTIONS");
    expect(toyPreflight.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");

    for (const docsRoute of ["/docs/", "/docs/start-here/"]) {
      const docsRes = await handleRequest(new Request(`https://tabletop.cv${docsRoute}`), { ASSETS: assets }, ctx);
      expect(docsRes.headers.get("Content-Security-Policy")).toBe(rootCsp);
      expect(docsRes.headers.get("X-Frame-Options")).toBe("DENY");
    }

    const searchIndexRes = await handleRequest(new Request("https://tabletop.cv/docs/search-index.json"), { ASSETS: assets }, ctx);
    expect(searchIndexRes.headers.get("Cache-Control")).toBe("public, max-age=300");

    const inspectCsp = (await handleRequest(new Request("https://tabletop.cv/inspect/"), { ASSETS: assets }, ctx)).headers.get("Content-Security-Policy") ?? "";
    expect(inspectCsp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(inspectCsp).toContain("worker-src 'self' blob:");
    expect(inspectCsp).toContain("font-src 'self'");
    expect(inspectCsp).toContain("https://huggingface.co/");

    const fontRes = await handleRequest(new Request("https://tabletop.cv/fonts/inter-latin-wght-normal.woff2"), { ASSETS: assets }, ctx);
    expect(fontRes.headers.get("Cache-Control")).toContain("immutable");

    const mediaManifestRes = await handleRequest(new Request("https://tabletop.cv/media/manifest.json"), { ASSETS: assets }, ctx);
    expect(mediaManifestRes.headers.get("Cache-Control")).toBe("public, max-age=60");

    const mediaVideoRes = await handleRequest(new Request("https://tabletop.cv/media/reel-web.mp4"), { ASSETS: assets }, ctx);
    expect(mediaVideoRes.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(mediaVideoRes.headers.get("Accept-Ranges")).toBe("bytes");
  });

  it("serves RFC 9110 byte ranges (206/416) and Accept-Ranges for seekable video assets", async () => {
    const payload = "0123456789abcdef";
    const assets = makeMemoryAssets({
      "/media/games/riftbound/sample-clip.mp4": { body: payload, contentType: "video/mp4" },
    });
    const { ctx } = makeCtx();

    const fullRes = await handleRequest(
      new Request("https://tabletop.cv/media/games/riftbound/sample-clip.mp4"),
      { ASSETS: assets },
      ctx,
    );
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get("Accept-Ranges")).toBe("bytes");
    expect(await fullRes.text()).toBe(payload);

    const partRes = await handleRequest(
      new Request("https://tabletop.cv/media/games/riftbound/sample-clip.mp4", {
        headers: { Range: "bytes=4-9" },
      }),
      { ASSETS: assets },
      ctx,
    );
    expect(partRes.status).toBe(206);
    expect(partRes.headers.get("Accept-Ranges")).toBe("bytes");
    expect(partRes.headers.get("Content-Range")).toBe("bytes 4-9/16");
    expect(partRes.headers.get("Content-Length")).toBe("6");
    expect(await partRes.text()).toBe("456789");

    const openRes = await handleRequest(
      new Request("https://tabletop.cv/media/games/riftbound/sample-clip.mp4", {
        headers: { Range: "bytes=12-" },
      }),
      { ASSETS: assets },
      ctx,
    );
    expect(openRes.status).toBe(206);
    expect(openRes.headers.get("Content-Range")).toBe("bytes 12-15/16");
    expect(await openRes.text()).toBe("cdef");

    const suffixRes = await handleRequest(
      new Request("https://tabletop.cv/media/games/riftbound/sample-clip.mp4", {
        headers: { Range: "bytes=-4" },
      }),
      { ASSETS: assets },
      ctx,
    );
    expect(suffixRes.status).toBe(206);
    expect(suffixRes.headers.get("Content-Range")).toBe("bytes 12-15/16");
    expect(await suffixRes.text()).toBe("cdef");

    // Simulate real Cloudflare Workers Assets returning an empty body for HEAD requests.
    const emptyHeadAssets = {
      async fetch(input: Request | URL | string) {
        const req = input instanceof Request ? input : new Request(String(input));
        const res = await assets.fetch(req);
        if (req.method === "HEAD") {
          return new Response(null, { status: res.status, headers: res.headers });
        }
        return res;
      },
    };
    const headRes = await handleRequest(
      new Request("https://tabletop.cv/media/games/riftbound/sample-clip.mp4", {
        method: "HEAD",
        headers: { Range: "bytes=0-3" },
      }),
      { ASSETS: emptyHeadAssets },
      ctx,
    );
    expect(headRes.status).toBe(206);
    expect(headRes.headers.get("Content-Range")).toBe("bytes 0-3/16");
    expect(headRes.headers.get("Content-Length")).toBe("4");
    expect(await headRes.text()).toBe("");

    const oobRes = await handleRequest(
      new Request("https://tabletop.cv/media/games/riftbound/sample-clip.mp4", {
        headers: { Range: "bytes=999-1024" },
      }),
      { ASSETS: assets },
      ctx,
    );
    expect(oobRes.status).toBe(416);
    expect(oobRes.headers.get("Content-Range")).toBe("bytes */16");
  });

  it("exposes Range CORS headers on /packs/toy/* preflight, GET, and HEAD responses", async () => {
    const assets = makeMemoryAssets({
      "/packs/toy/spatial.bin": { body: new Uint8Array(128).fill(7), contentType: "application/octet-stream" },
    });
    const { ctx } = makeCtx();

    const preflight = await handleRequest(
      new Request("https://tabletop.cv/packs/toy/spatial.bin", {
        method: "OPTIONS",
        headers: { "Access-Control-Request-Headers": "range" },
      }),
      { ASSETS: assets },
      ctx,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Range");
    const preflightExpose = preflight.headers.get("Access-Control-Expose-Headers") ?? "";
    expect(preflightExpose).toContain("Content-Range");
    expect(preflightExpose).toContain("Content-Length");
    expect(preflightExpose).toContain("Accept-Ranges");

    for (const method of ["GET", "HEAD"] as const) {
      const res = await handleRequest(
        new Request("https://tabletop.cv/packs/toy/spatial.bin", {
          method,
          headers: { Range: "bytes=0-63" },
        }),
        { ASSETS: assets },
        ctx,
      );
      expect(res.status, method).toBe(200);
      const expose = res.headers.get("Access-Control-Expose-Headers") ?? "";
      expect(expose, method).toContain("Content-Range");
      expect(expose, method).toContain("Content-Length");
      expect(expose, method).toContain("Accept-Ranges");
    }
  });

  it("validates If-Range headers, checks malformed Range and HEAD fallback status, and stream-slices video ranges without full buffering", async () => {
    const payload = new TextEncoder().encode("0123456789abcdef");
    const etag = '"v1-strong"';
    const lastModified = "Wed, 21 Oct 2015 07:28:00 GMT";
    const assets: AssetsBinding = {
      async fetch(): Promise<Response> {
        return new Response(new Uint8Array(payload), {
          status: 200,
          headers: {
            "Content-Type": "video/mp4",
            ETag: etag,
            "Last-Modified": lastModified,
          },
        });
      },
    };
    const { ctx } = makeCtx();

    // Stale ETag mismatch returns 200 full body.
    const staleEtag = await handleRequest(
      new Request("https://tabletop.cv/media/clip.mp4", {
        headers: { Range: "bytes=4-9", "If-Range": '"stale"' },
      }),
      { ASSETS: assets },
      ctx,
    );
    expect(staleEtag.status).toBe(200);
    expect(await staleEtag.text()).toBe("0123456789abcdef");

    // Weak ETag fails strong comparison and returns 200 full body.
    const weakEtag = await handleRequest(
      new Request("https://tabletop.cv/media/clip.mp4", {
        headers: { Range: "bytes=4-9", "If-Range": 'W/"v1-strong"' },
      }),
      { ASSETS: assets },
      ctx,
    );
    expect(weakEtag.status).toBe(200);
    expect(await weakEtag.text()).toBe("0123456789abcdef");

    // Matching strong ETag serves 206 partial slice.
    const matchEtag = await handleRequest(
      new Request("https://tabletop.cv/media/clip.mp4", {
        headers: { Range: "bytes=4-9", "If-Range": etag },
      }),
      { ASSETS: assets },
      ctx,
    );
    expect(matchEtag.status).toBe(206);
    expect(await matchEtag.text()).toBe("456789");

    // Matching HTTP-date Last-Modified serves 206; older HTTP-date serves 200.
    const matchDate = await handleRequest(
      new Request("https://tabletop.cv/media/clip.mp4", {
        headers: { Range: "bytes=0-3", "If-Range": lastModified },
      }),
      { ASSETS: assets },
      ctx,
    );
    expect(matchDate.status).toBe(206);
    expect(await matchDate.text()).toBe("0123");

    const staleDate = await handleRequest(
      new Request("https://tabletop.cv/media/clip.mp4", {
        headers: { Range: "bytes=0-3", "If-Range": "Tue, 20 Oct 2015 07:28:00 GMT" },
      }),
      { ASSETS: assets },
      ctx,
    );
    expect(staleDate.status).toBe(200);
    expect(await staleDate.text()).toBe("0123456789abcdef");

    // Malformed Range returns 200 full body cleanly without reading prematurely.
    const malformed = await handleRequest(
      new Request("https://tabletop.cv/media/clip.mp4", {
        headers: { Range: "bytes=abc-def" },
      }),
      { ASSETS: assets },
      ctx,
    );
    expect(malformed.status).toBe(200);
    expect(await malformed.text()).toBe("0123456789abcdef");

    // HEAD fallback returning 206 instead of 200 must not treat partial bytes as a full asset.
    const partialHeadFallback: AssetsBinding = {
      async fetch(input: Request | URL | string): Promise<Response> {
        const req = input instanceof Request ? input : new Request(String(input));
        if (req.method === "HEAD") {
          return new Response(null, { status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": "16" } });
        }
        return new Response("0123", {
          status: 206,
          headers: { "Content-Type": "video/mp4", "Content-Range": "bytes 0-3/16", "Content-Length": "4" },
        });
      },
    };
    const headBadFallback = await handleRequest(
      new Request("https://tabletop.cv/media/clip.mp4", {
        method: "HEAD",
        headers: { Range: "bytes=4-7" },
      }),
      { ASSETS: partialHeadFallback },
      ctx,
    );
    expect(headBadFallback.status).not.toBe(206);

    // Stream-slicing cancels the upstream video stream once the end byte is emitted.
    let pulledBytes = 0;
    let cancelled = false;
    const totalBytes = 1024;
    const chunkSize = 64;
    const streamingAssets: AssetsBinding = {
      async fetch(): Promise<Response> {
        let offset = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset >= totalBytes) {
              controller.close();
              return;
            }
            const chunk = new Uint8Array(chunkSize);
            for (let i = 0; i < chunkSize; i += 1) chunk[i] = (offset + i) & 0xff;
            offset += chunkSize;
            pulledBytes += chunkSize;
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "video/mp4", "Content-Length": String(totalBytes) },
        });
      },
    };
    const sliceRes = await handleRequest(
      new Request("https://tabletop.cv/media/large.mp4", {
        headers: { Range: "bytes=64-127" },
      }),
      { ASSETS: streamingAssets },
      ctx,
    );
    expect(sliceRes.status).toBe(206);
    expect(sliceRes.headers.get("Content-Range")).toBe("bytes 64-127/1024");
    expect(sliceRes.headers.get("Content-Length")).toBe("64");
    const sliceBytes = new Uint8Array(await sliceRes.arrayBuffer());
    expect(sliceBytes.byteLength).toBe(64);
    expect(sliceBytes[0]).toBe(64);
    expect(sliceBytes[63]).toBe(127);
    expect(cancelled).toBe(true);
    expect(pulledBytes).toBeLessThan(totalBytes);

    // Empty If-Range header is a mismatch and returns 200 full body.
    const emptyIfRange = await handleRequest(
      new Request("https://tabletop.cv/media/clip.mp4", {
        headers: { Range: "bytes=0-3", "If-Range": "" },
      }),
      { ASSETS: assets },
      ctx,
    );
    expect(emptyIfRange.status).toBe(200);
    expect(await emptyIfRange.text()).toBe("0123456789abcdef");

    // Single-byte range bytes=0-0 returns 206 with 1 byte.
    const singleByte = await handleRequest(
      new Request("https://tabletop.cv/media/clip.mp4", {
        headers: { Range: "bytes=0-0" },
      }),
      { ASSETS: assets },
      ctx,
    );
    expect(singleByte.status).toBe(206);
    expect(singleByte.headers.get("Content-Range")).toBe("bytes 0-0/16");
    expect(singleByte.headers.get("Content-Length")).toBe("1");
    expect(await singleByte.text()).toBe("0");

    // Zero suffix range bytes=-0 returns 416 Range Not Satisfiable.
    const zeroSuffix = await handleRequest(
      new Request("https://tabletop.cv/media/clip.mp4", {
        headers: { Range: "bytes=-0" },
      }),
      { ASSETS: assets },
      ctx,
    );
    expect(zeroSuffix.status).toBe(416);
    expect(zeroSuffix.headers.get("Content-Range")).toBe("bytes */16");

    // Huge numeric suffix range clamps to the full representation per RFC 9110 section 14.1.2.
    const hugeSuffix = await handleRequest(
      new Request("https://tabletop.cv/media/clip.mp4", {
        headers: { Range: "bytes=-99999999999999999999" },
      }),
      { ASSETS: assets },
      ctx,
    );
    expect(hugeSuffix.status).toBe(206);
    expect(hugeSuffix.headers.get("Content-Range")).toBe("bytes 0-15/16");
    expect(hugeSuffix.headers.get("Content-Length")).toBe("16");
    expect(await hugeSuffix.text()).toBe("0123456789abcdef");

    // Missing Content-Length on HEAD and GET still serves accurate 206 and 416 ranges.
    const noLengthAssets: AssetsBinding = {
      async fetch(input: Request | URL | string): Promise<Response> {
        const req = input instanceof Request ? input : new Request(String(input));
        if (req.method === "HEAD") {
          return new Response(null, { status: 200, headers: { "Content-Type": "video/mp4" } });
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(payload));
            controller.close();
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "video/mp4" } });
      },
    };
    const noLenHead = await handleRequest(
      new Request("https://tabletop.cv/media/clip.mp4", {
        method: "HEAD",
        headers: { Range: "bytes=2-5" },
      }),
      { ASSETS: noLengthAssets },
      ctx,
    );
    expect(noLenHead.status).toBe(206);
    expect(noLenHead.headers.get("Content-Range")).toBe("bytes 2-5/16");
    expect(noLenHead.headers.get("Content-Length")).toBe("4");
    expect(await noLenHead.text()).toBe("");

    const noLenGet = await handleRequest(
      new Request("https://tabletop.cv/media/clip.mp4", {
        headers: { Range: "bytes=2-5" },
      }),
      { ASSETS: noLengthAssets },
      ctx,
    );
    expect(noLenGet.status).toBe(206);
    expect(noLenGet.headers.get("Content-Range")).toBe("bytes 2-5/16");
    expect(noLenGet.headers.get("Content-Length")).toBe("4");
    expect(await noLenGet.text()).toBe("2345");
  });

  it("hardens chunked WASM serving against prototype lookups, client disconnects, length mismatches, and preview indexing", async () => {
    const part0 = new Uint8Array([1, 2, 3, 4]);
    const manifest = {
      "/lib/test.wasm": {
        contentType: "application/wasm",
        totalBytes: 4,
        sha256: createHash("sha256").update(part0).digest("hex"),
        parts: ["/_chunks/test.part0"],
      },
    };

    // Prototype property names like constructor/toString must never match manifest entries.
    const protoAssets = makeMemoryAssets({
      "/_chunks/manifest.json": { body: JSON.stringify(manifest), contentType: "application/json" },
    });
    const { ctx: protoCtx } = makeCtx();
    const protoRes = await handleRequest(
      new Request("https://tabletop.cv/constructor.wasm"),
      { ASSETS: protoAssets },
      protoCtx,
    );
    expect(protoRes.status).toBe(404);

    // Non-canonical preview hosts receive X-Robots-Tag: noindex, nofollow on chunked WASM.
    const previewAssets = makeMemoryAssets({
      "/_chunks/manifest.json": { body: JSON.stringify(manifest), contentType: "application/json" },
      "/_chunks/test.part0": { body: part0, contentType: "application/octet-stream" },
    });
    const { ctx: prevCtx, flush: prevFlush } = makeCtx();
    const prevRes = await handleRequest(
      new Request("https://preview-abc.tabletop.cv/lib/test.wasm"),
      { ASSETS: previewAssets },
      prevCtx,
    );
    expect(prevRes.status).toBe(200);
    expect(prevRes.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    await prevRes.arrayBuffer();
    await prevFlush();

    // Streamed byte count mismatch aborts the response stream.
    const mismatchManifest = {
      "/lib/mismatch.wasm": {
        contentType: "application/wasm",
        totalBytes: 99,
        sha256: createHash("sha256").update(part0).digest("hex"),
        parts: ["/_chunks/test.part0"],
      },
    };
    const mismatchAssets = makeMemoryAssets({
      "/_chunks/manifest.json": { body: JSON.stringify(mismatchManifest), contentType: "application/json" },
      "/_chunks/test.part0": { body: part0, contentType: "application/octet-stream" },
    });
    const { ctx: mmCtx, flush: mmFlush } = makeCtx();
    const mmRes = await handleRequest(
      new Request("https://tabletop.cv/lib/mismatch.wasm"),
      { ASSETS: mismatchAssets },
      mmCtx,
    );
    await expect(mmRes.arrayBuffer()).rejects.toThrow(/size|byte|length/i);
    await mmFlush();

    // Client disconnect cancels the upstream chunk reader cleanly.
    let upstreamCancelled = false;
    const slowChunkAssets: AssetsBinding = {
      async fetch(input: Request | URL | string): Promise<Response> {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname === "/_chunks/manifest.json") {
          return new Response(JSON.stringify(manifest), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        let reads = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            reads += 1;
            if (reads === 1) controller.enqueue(new Uint8Array([1, 2]));
            else if (reads === 2) controller.enqueue(new Uint8Array([3, 4]));
            else controller.close();
          },
          cancel() {
            upstreamCancelled = true;
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "application/octet-stream" } });
      },
    };
    const { ctx: discCtx, flush: discFlush } = makeCtx();
    const discRes = await handleRequest(
      new Request("https://tabletop.cv/lib/test.wasm"),
      { ASSETS: slowChunkAssets },
      discCtx,
    );
    await discRes.body?.cancel("client disconnected");
    await discFlush();
    expect(upstreamCancelled).toBe(true);
  });
});

describe("tabletop.cv brand system, landing page & build guardrails", () => {
  const work = mkdtempSync(join(tmpdir(), "tabletopcv-site-test-"));
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  it("enforces brand palette tokens, concise jargon-free copy, OG metadata, accessible tabs/copy-buttons, and zero inline styles/scripts", () => {
    const html = readFileSync(join(publicDir, "index.html"), "utf-8");
    expect(html).toContain(
      '<h1 id="hero-title">Open card vision for <span class="lockon">any TCG.<b aria-hidden="true"><i></i><i></i><i></i><i></i></b></span></h1>',
    );

    // Zero inline style/script attributes (keeps strict CSP clean), no spaced percent signs, and zero em dashes.
    expect(html).not.toMatch(/\sstyle="/i);
    expect(html).not.toMatch(/\sonclick="/i);
    expect(html).not.toMatch(/\d\s+%/);
    expect(html).not.toContain("—");
    expect(html).not.toContain("#documentation");
    expect(html).not.toContain('class="meta"');
    expect(html).toContain("Play 0:36 reel");
    expect(html).not.toContain("0:54");
    expect(html).not.toContain("0:35");

    // Zero banned AI-slop hype words, ML jargon, or retired lime green.
    const lower = html.toLowerCase();
    for (const banned of ["supercharge", "revolutionize", "seamless", "game-changer", "cvspat", "sutherland", "#c4f042", "#7c3aed"]) {
      expect(lower, `banned term ${banned}`).not.toContain(banned);
    }

    // Modern Web Guidance dark-mode toggle, stretched door links, & copy buttons + OG/Twitter metadata + required links.
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    expect(html).toContain('<script src="/theme-init.js"></script>');
    expect(html).toContain('id="theme-toggle"');
    expect(html).not.toContain('id="tab-try"');
    expect(html).not.toContain('id="tab-create"');
    expect(html).not.toContain('id="tab-build"');
    expect(html).not.toContain("TABLETOPCV_WALKTHROUGH_MEDIA");
    expect(html).toContain('class="door-link"');
    expect(html).toContain("Browse packs for 6 games");
    expect(html).toContain('class="proof proof--wash"');
    expect(html).toContain('command="--copy"');
    expect(html).toContain('property="og:image" content="https://tabletop.cv/og-image.png"');
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
    // Global 4-item primary navbar (Studio | Packs | Docs | GitHub) + theme toggle across every page.
    const primaryNav = (doc: string) => doc.match(/<nav class="tcv-nav"[\s\S]*?<\/nav>/)?.[0] ?? "";
    for (const [label, doc] of [
      ["/", html],
    ] as const) {
      const nav = primaryNav(doc);
      expect(Array.from(nav.matchAll(/<a\b[^>]*>([^<]+)<\/a>/g), (m) => m[1]), `${label} nav`).toEqual([
        "Studio",
        "Packs",
        "Docs",
        "GitHub",
      ]);
      expect(nav).toContain('class="tcv-nav-gh"');
    }
    expect(html).toContain('id="gtab-riftbound" aria-selected="true"');
    expect(html).toContain('id="gtab-vanguard"');
    expect(html).toContain('href="/docs/measure/"');
    expect(html).toContain("21,413-card Pokémon benchmark catalog");
    expect(html).toContain('id="start"');
    expect(html).toContain("Analyze a match");
    expect(html).toContain("Watch with hover cards");
    expect(html).toContain("Add your game");
    expect(html).toContain('id="run"');
    expect(html).toContain("Run it on your own machine.");
    expect(html).toContain("tabletopcv bridge");
    expect(html).toContain('href="/docs/bridge/"');
    expect(html).toContain("tabletopcv serve");
    expect(html).toContain("POST /v1/recognize");
    expect(html).toContain("POST /v1/timeline");
    expect(html).toContain("GET /openapi.json");
    expect(html).toContain('href="/docs/serve/"');
    expect(html).toContain("tabletopcv events");
    expect(html).toContain("card.turned");
    expect(html).not.toContain("card.rotated");
    expect(html).toContain('href="/docs/commands/"');
    expect(html).toContain("@tabletopcv/core");
    expect(html).toContain("v0.26.0");
    expect(html).toContain("v0.25.0");
    expect(html).not.toContain("v0.20.0");
    expect(html).toContain('href="/studio/">Open Studio</a>');
    expect(html).toContain('href="/packs/#extension">Watch with Chrome</a>');
    expect(html).toContain('class="hero-jumps"');
    expect(html).toContain('class="mobile-chrome-note"');
    expect(html).toContain("Send link to computer");
    expect(html).toContain("Chrome on a computer");
    expect(html).toContain("19,800 physical printings");
    expect(html).toContain("v0.25.0, unchanged in v0.26.0");
    expect(html).toContain("pip install tabletopcv");
    expect(html).toContain('href="https://github.com/TabletopCV/tabletopcv/tree/main/browser"');
    expect(html).toContain('href="/packs/#extension"');
    expect(html).not.toContain("pre-store");
    expect(html).not.toContain("Open replay inspector");
    expect(html).not.toContain("Replay inspector");
    expect(html).not.toContain("Build in Studio");
    expect(html).not.toContain("Extensions &amp; broadcast tools");
    expect(html).not.toContain('href="/demo/"');
    expect(html).toContain('href="/studio/"');
    expect(html).toContain('href="/packs/"');
    expect(html).toContain('href="/docs/"');
    expect(html).toContain('href="/inspect/"');
    expect(html).toContain('href="/privacy/"');
    expect(html).toContain('href="/notices.txt"');
    expect(html).toContain('class="footer-map"');
    const supportEmail = "support@tabletop.cv";
    expect(html).toContain(supportEmail);
    expect(html).not.toContain("hello@");
    expect(html).toContain('id="community-projects"');

    // /packs/ page shares the same Palette #1 Warm Paper + Dark Mode system, 4-item top nav,
    // Reference Packs directory (all 6 real TCGs with full card art), viewer-first Chrome extension guide, and CLI commands.
    const packsHtml = readFileSync(join(publicDir, "packs", "index.html"), "utf-8");
    expect(Array.from(primaryNav(packsHtml).matchAll(/<a\b[^>]*>([^<]+)<\/a>/g), (m) => m[1])).toEqual([
      "Studio",
      "Packs",
      "Docs",
      "GitHub",
    ]);
    expect(packsHtml).toContain("Reference Packs");
    expect(packsHtml).toContain("99,459 physical cards");
    expect(packsHtml).toContain("Add to Chrome</a>");
    expect(packsHtml).toContain("Build a pack</a>");
    expect(packsHtml).toContain('href="/studio/#build"');
    const packsHeroBlock = packsHtml.match(/<section class="hero packs-hero"[\s\S]*?<\/section>/)?.[0] ?? "";
    expect(packsHeroBlock).toContain("https://chromewebstore.google.com/detail/tabletopcv/hhlmlndaafgjmhbppodgmhebpjbpofaf");
    expect(packsHeroBlock).not.toContain('href="#community-packs"');
    expect(packsHeroBlock.indexOf("Add to Chrome")).toBeLessThan(packsHeroBlock.indexOf("Build a pack"));
    expect(packsHtml).toContain('id="extension"');
    expect(packsHtml).toContain("Watch on YouTube &amp; Twitch.");
    expect(packsHtml).toContain("Watching a stream");
    expect(packsHtml).toContain("Bringing your own game");
    expect(packsHtml).toContain("Also built on TabletopCV:");
    expect(packsHtml).toContain("I installed it");
    expect(packsHtml).toContain('id="pack-handoff-mobile"');
    expect(packsHtml).not.toContain("Consent Card");
    expect(packsHtml).not.toContain("Detail matching");
    expect(packsHtml).not.toContain(">Reference</span>");
    expect(packsHtml).toContain("https://tabletop.cv/packs/?install=");
    expect(packsHtml).not.toContain("alongside <code>https://tabletop.cv/extension</code>");
    expect(packsHtml).toContain("https://chromewebstore.google.com/detail/tabletopcv/hhlmlndaafgjmhbppodgmhebpjbpofaf");
    expect(packsHtml).toContain("https://github.com/TabletopCV/tabletopcv/tree/main/extension");
    expect(packsHtml).not.toContain("pre-store");
    expect(packsHtml).not.toContain("listing is queued");
    expect(packsHtml).not.toContain("GitHub Releases");
    expect(packsHtml).not.toContain("Build and verify in one command");
    expect(packsHtml).not.toContain("overlays via <code>tabletopcv serve</code>");
    expect(packsHtml).toContain('href="/docs/bridge/"');
    expect(packsHtml).toContain('href="/docs/serve/"');
    expect(packsHtml).toContain('href="/docs/extension/"');
    expect(packsHtml).toContain('href="/docs/pack-spec/"');
    expect(packsHtml).toContain('href="/docs/your-game/"');
    expect(packsHtml).not.toContain('data-pack-id="toy-game"');
    expect(packsHtml).not.toContain("Synthetic test pack");
    expect(packsHtml).not.toContain("Toy Card Game");
    expect(packsHtml).not.toContain("Names only");
    expect(packsHtml).not.toContain(">Community</span>");
    for (const m of packsHtml.matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi)) {
      expect(m[1]).not.toMatch(/<h[1-6]\b/i);
    }
    expect(packsHtml).toContain('href="/studio/?game=mtg"');
    expect(packsHtml).toContain('href="/studio/?game=pokemon"');
    expect(packsHtml).toContain('href="/studio/?game=yugioh"');
    expect(packsHtml).toContain('href="/studio/?game=onepiece"');
    expect(packsHtml).toContain('href="/studio/?game=lorcana"');
    expect(packsHtml).toContain('href="/studio/?game=riftbound"');
    expect(packsHtml).toContain("Magic: The Gathering");
    expect(packsHtml).toContain("54,091");
    expect(packsHtml).toContain("Pokémon TCG");
    expect(packsHtml).toContain("19,800");
    expect(packsHtml).toContain("Yu-Gi-Oh!");
    expect(packsHtml).toContain("14,639");
    expect(packsHtml).toContain("One Piece");
    expect(packsHtml).toContain("5,880");
    expect(packsHtml).toContain("Disney Lorcana");
    expect(packsHtml).toContain("3,515");
    expect(packsHtml).toContain("Riftbound");
    expect(packsHtml).toContain("1,534");
    expect(packsHtml).toContain("Scryfall");
    expect(packsHtml).toContain("TCGdex");
    expect(packsHtml).toContain("Lorcast");
    expect(packsHtml).toContain("RiftSight");
    expect(packsHtml).toContain("Kenbunshoku");
    expect(packsHtml).toContain("DuelSight");
    expect(packsHtml).toContain("https://github.com/ryangswe/duelsight");
    expect(packsHtml).toContain("Scryframe");
    expect(packsHtml).toContain("Wizards of the Coast");
    expect(packsHtml).toContain("Ravensburger");
    expect(packsHtml).toContain("Disney");
    expect(packsHtml).toContain("Copy pack URL");
    expect(packsHtml).not.toContain("Add to TabletopCV");
    expect(packsHtml).not.toContain("Chrome\n          Web Store review");
    expect(packsHtml).toContain("Zero card artwork is stored or redistributed");
    expect(packsHtml).not.toContain("Mathematical vector index only");
    expect(packsHtml).not.toContain("38 hostile test cases");
    expect(packsHtml).not.toContain("Build a pack in browser (no CLI)");
    expect(packsHtml).not.toMatch(/\sstyle="/i);
    expect(packsHtml).not.toMatch(/\sonclick="/i);
    expect(packsHtml).not.toMatch(/\d\s+%/);
    expect(packsHtml).not.toContain("—");
    expect(packsHtml).not.toContain("#documentation");
    expect(packsHtml).not.toContain('class="meta"');
    expect(packsHtml).not.toContain("Starter packs &amp; founding maintainers");
    expect(packsHtml).not.toContain("Open in live demo");
    expect(packsHtml).not.toContain("cardvision-try");
    const packsLower = packsHtml.toLowerCase();
    for (const banned of ["supercharge", "revolutionize", "seamless", "game-changer", "cvspat", "sutherland", "#c4f042", "#7c3aed"]) {
      expect(packsLower, `/packs/ banned term ${banned}`).not.toContain(banned);
    }
    expect(packsHtml).toContain("<title>Game packs | TabletopCV</title>");
    expect(packsHtml).toContain('<meta name="color-scheme" content="light dark">');
    expect(packsHtml).toContain('<script src="/theme-init.js"></script>');
    expect(packsHtml).toContain('id="theme-toggle"');
    expect(packsHtml).toContain('href="/packs/" aria-current="page"');
    expect(packsHtml).toContain('href="/docs/"');
    expect(packsHtml).toContain("tabletopcv-pack.json");
    expect(packsHtml).toContain("tabletopcv pack build");
    expect(packsHtml).toContain("tabletopcv pack verify");
    expect(packsHtml).not.toContain('commandfor="pack-url-toy"');
    expect(packsHtml).toContain('href="/privacy/"');
    expect(packsHtml).toContain(supportEmail);

    // /privacy/ page shares the same Palette #1 Warm Paper + Dark Mode system, 4-item top nav,
    // strict CSP hygiene, honest website + extension disclosures, and contact links.
    const privacyHtml = readFileSync(join(publicDir, "privacy", "index.html"), "utf-8");
    expect(Array.from(primaryNav(privacyHtml).matchAll(/<a\b[^>]*>([^<]+)<\/a>/g), (m) => m[1])).toEqual([
      "Studio",
      "Packs",
      "Docs",
      "GitHub",
    ]);
    expect(privacyHtml).not.toMatch(/\sstyle="/i);
    expect(privacyHtml).not.toMatch(/\sonclick="/i);
    expect(privacyHtml).not.toMatch(/\d\s+%/);
    expect(privacyHtml).not.toContain("—");
    const privacyLower = privacyHtml.toLowerCase();
    for (const banned of ["supercharge", "revolutionize", "seamless", "game-changer", "cvspat", "sutherland", "#c4f042", "#7c3aed"]) {
      expect(privacyLower, `/privacy/ banned term ${banned}`).not.toContain(banned);
    }
    expect(privacyHtml).toContain('<meta name="color-scheme" content="light dark">');
    expect(privacyHtml).toContain('<script src="/theme-init.js"></script>');
    expect(privacyHtml).toContain('id="theme-toggle"');
    expect(privacyHtml).toContain("color-scheme");
    expect(privacyHtml).toContain("localStorage");
    expect(privacyHtml).not.toContain("Toy Card Game");
    expect(privacyHtml).not.toContain("per-pack toggle");
    expect(privacyHtml).toContain('art.mode: "template"');
    expect(privacyHtml).toContain('referrerpolicy="no-referrer"');
    expect(privacyHtml).toContain("Consent Card");
    expect(privacyHtml).toContain("IndexedDB");
    expect(privacyHtml).toContain(supportEmail);
    expect(privacyHtml).toContain('href="/privacy/" aria-current="page"');

    // Every external https:// anchor opens in a new tab with noopener noreferrer; internal and mailto links stay in the same tab.
    for (const [label, doc] of [
      ["/", html],
      ["/packs/", packsHtml],
      ["/privacy/", privacyHtml],
    ] as const) {
      const anchors = Array.from(doc.matchAll(/<a\s+[^>]*>/g), (m) => m[0]);
      const external = anchors.filter((tag) => /href="https:\/\//.test(tag));
      expect(external.length, `${label} external links`).toBeGreaterThan(0);
      for (const tag of external) {
        expect(tag, `${label} external anchor missing target=_blank: ${tag}`).toContain('target="_blank"');
        expect(tag, `${label} external anchor missing noopener noreferrer: ${tag}`).toContain('rel="noopener noreferrer"');
      }
      for (const tag of anchors.filter((t) => !/href="https:\/\//.test(t))) {
        expect(tag, `${label} same-site/mailto anchor should not open a new tab: ${tag}`).not.toContain('target="_blank"');
      }
    }

    // Top-layer SVG tag group, external target on community showcase links, and clean tablist border removal.
    const siteJs = readFileSync(join(publicDir, "site.js"), "utf-8");
    expect(siteJs).toContain('class: "stage-tags"');
    expect(siteJs).toContain("dynamicGroup.append(tagsLayer)");
    expect(siteJs).toContain('link.target = "_blank"');
    expect(siteJs).toContain("thumb--landscape");
    expect(siteJs).not.toContain("0:54");

    const siteCss = readFileSync(join(publicDir, "site.css"), "utf-8");
    const tablistBlock = siteCss.match(/\.tablist\s*\{[^}]*\}/)?.[0] ?? "";
    expect(tablistBlock).not.toContain("border-bottom");
    expect(siteCss).toContain(".thumb.thumb--landscape");
    expect(siteCss).toContain("aspect-ratio: 88 / 63;");
    // Hero radial wash stays clipped within .hero so /packs/?install= has no glow seam.
    const heroBeforeBlock = siteCss.match(/\.hero::before\s*\{[^}]*\}/)?.[0] ?? "";
    expect(heroBeforeBlock).toContain("inset: 0;");
    expect(heroBeforeBlock).not.toContain("-64px");
  });

  it("matches live Cloudflare Worker configuration in wrangler.jsonc", () => {
    const raw = readFileSync(join(siteRoot, "wrangler.jsonc"), "utf-8").replace(/^\s*\/\/.*$/gm, "");
    const cfg = JSON.parse(raw) as {
      name: string;
      workers_dev: boolean;
      observability: {
        logs: { enabled: boolean; head_sampling_rate: number; invocation_logs: boolean; persist: boolean };
        traces: { enabled: boolean; head_sampling_rate: number; persist: boolean };
      };
      routes: Array<{ pattern: string; custom_domain: boolean }>;
      assets: { directory: string; binding: string; run_worker_first: string[] };
    };
    expect(cfg.name).toBe("tabletop-cv");
    expect(cfg.workers_dev).toBe(false);
    expect(cfg.observability).toEqual({
      logs: { enabled: true, head_sampling_rate: 1, invocation_logs: false, persist: true },
      traces: { enabled: true, head_sampling_rate: 0.05, persist: true },
    });
    expect(cfg.routes.map((r) => r.pattern)).toEqual([
      "tabletop.cv",
      "www.tabletop.cv",
      "tabletopcv.com",
      "www.tabletopcv.com",
    ]);
    expect(cfg.routes.every((r) => r.custom_domain === true)).toBe(true);
    expect(cfg.assets.directory).toBe("./dist");
    expect(cfg.assets.binding).toBe("ASSETS");
    expect(cfg.assets.run_worker_first[0]).toBe("/*");

    // Simulate Workers Static Assets rule matching: any matching negative rule bypasses the Worker,
    // otherwise a matching positive rule invokes the Worker first.
    const toRegex = (pattern: string) =>
      new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
    const positiveRules = cfg.assets.run_worker_first.filter((r) => !r.startsWith("!")).map(toRegex);
    const negativeRules = cfg.assets.run_worker_first.filter((r) => r.startsWith("!")).map((r) => toRegex(r.slice(1)));
    const runsWorkerFirst = (pathname: string) =>
      !negativeRules.some((re) => re.test(pathname)) && positiveRules.some((re) => re.test(pathname));

    // Protected routes (HTML/CSP, redirects, private chunks, chunked WASM, public packs CORS, video Range, manifest)
    // MUST stay on the Worker.
    for (const protectedPath of [
      "/",
      "/studio/",
      "/studio/index.html",
      "/studio/studio-worker.js",
      "/inspect/",
      "/packs/",
      "/packs/toy/tabletopcv-pack.json",
      "/packs/toy/bank.bin",
      "/demo",
      "/demo/",
      "/extension",
      "/_chunks/manifest.json",
      "/lib/ort-wasm-simd-threaded.jsep.wasm",
      "/media/manifest.json",
      "/media/reel-web.mp4",
      "/media/games/riftbound/sample-clip.mp4",
      "/docs/search-index.json",
    ]) {
      expect(runsWorkerFirst(protectedPath), `${protectedPath} must invoke Worker`).toBe(true);
    }

    // Pure static assets bypass the Worker (served directly by Assets with _headers).
    for (const staticPath of [
      "/fonts/inter-latin-wght-normal.woff2",
      "/site.css",
      "/site.js",
      "/favicon.svg",
      "/og-image.png",
      "/lib/ort-wasm-simd-threaded.jsep.mjs",
      "/media/reel-poster.webp",
      "/media/games/riftbound/still.webp",
      "/media/games/riftbound/thumbs/OGN-089.webp",
    ]) {
      expect(runsWorkerFirst(staticPath), `${staticPath} should bypass Worker`).toBe(false);
    }
  });

  it("builds dist with fonts, 1200x630 og-image.png, unified /studio/, and byte-identical chunked JSEP WASM", async () => {
    const toy = join(work, "toy");
    const docsFixture = join(work, "docs-fixture");
    writeSyntheticToy(toy);
    await writeSyntheticDocsFixture(docsFixture);
    const out = join(work, "dist");

    // @ts-expect-error: plain .mjs build script without declarations
    const { buildSite, CLOUDFLARE_MAX_ASSET_BYTES } = await import("../scripts/build.mjs");
    const built = (await buildSite({ toy, toolkitDir: docsFixture, out })) as {
      files: Array<{ rel: string; bytes: number; full: string }>;
      chunkManifest: Record<string, { totalBytes: number; sha256: string; parts: string[] }>;
      docs: {
        pages: string[];
        sidebarCount: number;
        searchIndexCount: number;
        mermaidCount: number;
        internalLinksChecked: number;
      };
    };

    expect(built.files.every((f) => f.bytes < CLOUDFLARE_MAX_ASSET_BYTES)).toBe(true);
    expect(existsSync(join(out, "index.html"))).toBe(true);
    expect(existsSync(join(out, "packs", "index.html"))).toBe(true);
    expect(existsSync(join(out, "packs", "toy", "tabletopcv-pack.json"))).toBe(true);
    expect(existsSync(join(out, "packs", "toy", "catalog.json"))).toBe(true);
    expect(existsSync(join(out, "packs", "toy", "bank.bin"))).toBe(true);
    expect(existsSync(join(out, "privacy", "index.html"))).toBe(true);
    expect(existsSync(join(out, "docs", "index.html"))).toBe(true);
    expect(existsSync(join(out, "docs", "search-index.json"))).toBe(true);
    expect(existsSync(join(out, "docs.css"))).toBe(true);
    expect(existsSync(join(out, "docs.js"))).toBe(true);
    expect(existsSync(join(out, "brand.css"))).toBe(true);
    expect(existsSync(join(out, "theme-init.js"))).toBe(true);
    expect(existsSync(join(out, "demo", "index.html"))).toBe(false);
    expect(existsSync(join(out, "studio", "index.html"))).toBe(true);
    expect(existsSync(join(out, "inspect", "index.html"))).toBe(true);
    expect(existsSync(join(out, "_headers"))).toBe(true);
    expect(existsSync(join(out, "_redirects"))).toBe(false);
    const headersText = readFileSync(join(out, "_headers"), "utf-8");
    expect(headersText).toContain("X-Content-Type-Options: nosniff");
    expect(headersText).toContain("Referrer-Policy: no-referrer");
    expect(headersText).toContain("X-Frame-Options: DENY");
    expect(headersText).toContain("X-Robots-Tag: noindex, nofollow");
    expect(headersText).toContain("Cache-Control: public, max-age=31536000, immutable");
    expect(headersText).toContain("Cache-Control: public, max-age=60");
    expect(existsSync(join(out, "notices.txt"))).toBe(true);
    expect(existsSync(join(out, "favicon.svg"))).toBe(true);
    expect(existsSync(join(out, "og-image.png"))).toBe(true);
    expect(existsSync(join(out, "fonts", "bricolage-grotesque-latin-opsz-normal.woff2"))).toBe(true);
    expect(existsSync(join(out, "fonts", "inter-latin-wght-normal.woff2"))).toBe(true);
    expect(existsSync(join(out, "fonts", "martian-mono-latin-wght-normal.woff2"))).toBe(true);

    // Verify generated og-image.png is a valid 1200x630 PNG (IHDR header check).
    const ogBytes = readFileSync(join(out, "og-image.png"));
    expect(ogBytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(ogBytes.readUInt32BE(16)).toBe(1200);
    expect(ogBytes.readUInt32BE(20)).toBe(630);

    // Verify SIL OFL font licenses are appended into notices.txt.
    const noticesText = readFileSync(join(out, "notices.txt"), "utf-8");
    expect(noticesText).toContain("Bricolage Grotesque");
    expect(noticesText).toContain("Inter");
    expect(noticesText).toContain("Martian Mono");
    expect(noticesText).toContain("SIL OPEN FONT LICENSE");

    // Verify unified /studio/ and /inspect/ share the 3-item brand header + light/dark toggle,
    // and legacy /demo/ HTML is no longer emitted.
    const inspectHtml = readFileSync(join(out, "inspect", "index.html"), "utf-8");
    expect(inspectHtml).toContain("<title>Vision Debug Inspector | TabletopCV</title>");
    expect(inspectHtml).toContain('<meta name="color-scheme" content="light dark">');
    expect(inspectHtml).toContain('id="theme-toggle"');
    expect(inspectHtml).toContain('src="/theme-toggle.js"');
    expect(inspectHtml).toContain('href="/studio/"');
    expect(inspectHtml).toContain('href="/docs/"');
    expect(inspectHtml).toContain("Runs 100% in your browser. Nothing is uploaded.");
    expect(inspectHtml).toContain("/inspect/games/toy/release/release.json");
    expect(existsSync(join(out, "inspect", "games", "toy", "release", "release.json"))).toBe(true);
    expect(inspectHtml).not.toContain("#documentation");
    expect(inspectHtml).not.toContain('href="/demo/"');
    expect(inspectHtml).toContain('target="_blank" rel="noopener noreferrer">GitHub</a>');
    const inspectNav = inspectHtml.match(/<nav class="tcv-nav"[\s\S]*?<\/nav>/)?.[0] ?? "";
    expect(Array.from(inspectNav.matchAll(/<a\b[^>]*>([^<]+)<\/a>/g), (m) => m[1])).toEqual(["Studio", "Packs", "Docs", "GitHub"]);

    const studioHtml = readFileSync(join(out, "studio", "index.html"), "utf-8");
    expect(studioHtml).toContain("<title>Studio | TabletopCV</title>");
    expect(studioHtml).toContain("Every card in your match, named and timestamped.");
    expect(studioHtml).toContain("Runs on your device");
    expect(studioHtml).toContain("Sample match");
    expect(studioHtml).toContain("Your clip or photo");
    expect(studioHtml).toContain("Webcam");
    expect(studioHtml).toContain("<span>Build a pack</span>");
    expect(studioHtml).toContain('<a class="studio-browse-packs" href="/packs/">Browse packs</a>');
    expect(studioHtml).toContain("Your own game: open its folder");
    expect(studioHtml).toContain('id="stage-scrubber"');
    expect(studioHtml).toContain('id="stage-loading"');
    expect(studioHtml).toContain('id="what-you-get-panel"');
    expect(studioHtml).toContain("Vision debugger");
    expect(studioHtml).not.toContain("Run live in browser");
    expect(studioHtml).not.toContain("Play sample clip");
    expect(studioHtml).not.toContain("Try sample");
    expect(studioHtml).toContain('value="mtg"');
    expect(studioHtml).toContain('value="pokemon"');
    expect(studioHtml).toContain('value="lorcana"');
    expect(studioHtml).toContain('value="riftbound"');
    expect(studioHtml).toContain('value="onepiece"');
    expect(studioHtml).toContain("One Piece · 5,880 cards");
    expect(studioHtml).toContain('value="yugioh"');
    expect(studioHtml).toContain("Know the decks? Paste a list to sharpen matching");
    expect(studioHtml).toContain('id="decklist-boost-input"');
    expect(studioHtml).toContain("Apply boost");
    expect(studioHtml).toContain("Timeline");
    expect(studioHtml).toContain("Decklist");
    expect(studioHtml).toContain("On screen");
    expect(studioHtml).toContain("Copy YouTube chapters");
    expect(studioHtml).toContain("YouTube chapters (10s+)");
    expect(studioHtml).toContain("Card index (all)");
    expect(studioHtml).toContain("Scan full clip");
    expect(studioHtml).toContain("Download decklist CSV");
    expect(studioHtml).toContain("Download replay JSON");
    expect(studioHtml).toContain("Import CSV card list");
    expect(studioHtml).toContain("Import JSON catalog");
    expect(studioHtml).not.toContain("Scryfall");
    expect(studioHtml).toContain("Pack size");
    expect(studioHtml).toContain("<details");
    expect(studioHtml).not.toContain("$0 server cost");
    expect(studioHtml).not.toContain("Import CSV (id,name,image)");
    expect(studioHtml).not.toContain("names-only vector index");
    expect(studioHtml).not.toContain("Pack v1 folder");
    expect(studioHtml).not.toContain("art URL templates");
    expect(studioHtml).not.toContain("pack-art-preset");
    expect(studioHtml).not.toContain("stage-sample-badge");
    expect(studioHtml).toContain("tabletopcv serve");
    const descMatch = studioHtml.match(/<meta name="description" content="([^"]+)">/);
    const ogDescMatch = studioHtml.match(/<meta property="og:description" content="([^"]+)">/);
    const twDescMatch = studioHtml.match(/<meta name="twitter:description" content="([^"]+)">/);
    expect(twDescMatch?.[1]).toBe(descMatch?.[1]);
    expect(ogDescMatch?.[1]).toBe(descMatch?.[1]);
    expect(studioHtml).toContain("Test in Studio");
    expect(studioHtml).toContain("Download Pack (.zip)");
    expect(studioHtml).toContain('id="host-pack-disclosure"');
    expect(studioHtml).toContain("Share online (GitHub Pages or Hugging Face)");
    expect(studioHtml).toContain('id="pack-host-hint"');
    expect(studioHtml).toContain('id="pack-host-url"');
    expect(studioHtml).toContain('id="pack-host-art-template"');
    expect(studioHtml).toContain('id="pack-host-art-attribution"');
    expect(studioHtml).toContain('type="url"');
    expect(studioHtml).toContain('aria-describedby="pack-host-hint" aria-invalid="false"');
    expect(studioHtml).toContain('id="pack-host-error"');
    expect(studioHtml).toContain('id="btn-download-hosted-zip"');
    expect(studioHtml).toContain('id="pack-host-result"');
    expect(studioHtml).toContain('id="btn-copy-hosted-url" command="--copy" commandfor="pack-host-manifest-url"');
    expect(studioHtml).toContain('href="/packs/#extension"');
    for (const m of studioHtml.matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi)) {
      expect(m[1]).not.toMatch(/<h[1-6]\b/i);
    }
    expect(studioHtml).not.toMatch(/\sstyle="/i);
    expect(studioHtml).not.toMatch(/\sonclick="/i);
    expect(studioHtml).not.toContain("—");
    expect(studioHtml).toContain("Verified on this device");
    expect(studioHtml).toContain("What your viewers do");
    expect(studioHtml).toContain("tabletopcv bridge");
    expect(studioHtml).toContain("tabletopcv serve");
    const studioNav = studioHtml.match(/<nav class="tcv-nav"[\s\S]*?<\/nav>/)?.[0] ?? "";
    expect(Array.from(studioNav.matchAll(/<a\b[^>]*>([^<]+)<\/a>/g), (m) => m[1])).toEqual(["Studio", "Packs", "Docs", "GitHub"]);
    expect(existsSync(join(out, "studio", "studio.js"))).toBe(true);
    expect(existsSync(join(out, "studio", "studio-worker.js"))).toBe(true);
    expect(existsSync(join(out, "studio", "studio.css"))).toBe(true);

    // Security, worker isolation, cursor & CSS regression checks for /packs/ and /studio/.
    const wranglerText = readFileSync(join(siteRoot, "wrangler.jsonc"), "utf-8");
    expect(wranglerText).toContain('"workers_dev": false');
    expect(wranglerText).toContain('"preview_urls": true');

    const studioCss = readFileSync(join(out, "studio", "studio.css"), "utf-8");
    expect(studioCss).toContain("width: fit-content");
    expect(studioCss).toContain("--error-fg");
    expect(studioCss).toContain(".studio-card,\n.studio-card-preview {\n  padding: 18px;");
    expect(studioCss).toContain(".studio-art-frame--landscape");
    expect(studioCss).toContain("max-height: 170px;");
    expect(studioCss).toContain("pointer-events: none;");
    expect(studioCss).not.toContain("cursor: crosshair");
    expect(studioCss).not.toContain("crosshair");

    const studioTs = readFileSync(join(siteRoot, "studio", "studio.ts"), "utf-8");
    expect(studioTs).toContain("resolvePackCardArtUrl");
    expect(studioTs).toContain("suppressAutoSample: true");
    expect(studioTs).toContain("lastTimelineSignature");
    expect(studioTs).toContain("lastStateByCardId");
    expect(studioTs).toContain("hoverPill.offsetWidth");
    expect(studioTs).toContain("canonicalStateLabel");
    expect(studioTs).toContain("sampleClip");
    expect(studioTs).toContain("sampleReplay");
    expect(studioTs).toContain("studio-worker.js");
    expect(studioTs).toContain("groupTimelineEntries");
    expect(studioTs).toContain("formatYoutubeTimestamps");
    expect(studioTs).toContain("stageScrubber");
    expect(studioTs).toContain("analyzeVideo.controls = false");
    expect(studioTs).toContain("reconcileSelectedBoxIndex");
    expect(studioTs).toContain("messageerror");
    expect(studioTs).toContain("adaptiveLoopDelayMs");
    expect(studioTs).toContain("requestAnimationFrame");
    expect(studioTs).toContain("scheduler.yield");
    expect(studioTs).not.toContain("setInterval");
    expect(studioTs).not.toContain("crosshair");
    expect(studioTs).not.toContain("innerHTML");
    expect(studioTs).toContain("!resolvedGameParam && activeSampleGames.has(\"riftbound\")");
    expect(studioTs).toContain("engineLoadToken");
    expect(studioTs).toContain("function cancelPendingHostedExport()");
    expect(studioTs).toMatch(/function cancelPendingHostedExport\(\)[\s\S]*?hostedExportToken \+= 1;[\s\S]*?btnDownloadHostedZip\.disabled = false;/);
    expect(studioTs.match(/cancelPendingHostedExport\(\);/g)?.length).toBeGreaterThanOrEqual(2);
    expect(studioTs).toContain("analyzeVideo.onerror = () =>");
    expect(studioTs).not.toContain("loadRelease(");
    expect(studioTs).not.toContain("configureOrt");

    const studioWorkerTs = readFileSync(join(siteRoot, "studio", "studio-worker.ts"), "utf-8");
    expect(studioWorkerTs).toContain("configureOrt");
    expect(studioWorkerTs).toContain("UNIVERSAL_MODEL_PROFILE");
    expect(studioWorkerTs).toContain("LazyRangeSpatialIndex");
    expect(studioWorkerTs).toContain("allowlistMode: \"boost\"");
    expect(studioWorkerTs).toContain("@tabletopcv/core/experimental");
    expect(studioWorkerTs).toContain("boardGraph: new BoardGraph()");
    expect(studioWorkerTs).toContain("confirmFrames: 1");
    expect(studioWorkerTs).toContain("step.boardStep");
    expect(studioWorkerTs).toContain("byDetIndex.get(detIndex)");
    expect(studioWorkerTs).toContain("snap.lockedCardId");
    expect(studioWorkerTs).toContain("activeScanner?.reset()");
    expect(studioWorkerTs).toContain("detectorInFlight");
    expect(studioWorkerTs).toContain("embedderInFlight");
    expect(studioWorkerTs).toContain("remoteBundleInFlight");
    expect(studioWorkerTs).toContain("lazy.totalBytes !== bundle.spatialBytes");
    expect(studioWorkerTs).toContain("validatePackCatalog(catBytes, val.manifest.catalog)");
    expect(studioWorkerTs).toContain("validatePackBankBytes(bankBytes, bankRef");
    expect(studioWorkerTs).toContain("buildBrowserPack");
    expect(studioWorkerTs).toContain("requestAdapter");
    expect(studioWorkerTs).not.toContain("innerHTML");
    expect(studioWorkerTs).not.toContain("loadRelease(");
    const siteCssCheck = readFileSync(join(publicDir, "site.css"), "utf-8");
    expect(siteCssCheck).toContain("grid-template-columns: repeat(3, minmax(0, 1fr));");
    expect(siteCssCheck).toContain("@container (max-width: 260px)");
    const builtPacksNoMedia = readFileSync(join(out, "packs", "index.html"), "utf-8");
    expect(builtPacksNoMedia).not.toContain("TABLETOPCV_EXTENSION_WALKTHROUGH_MEDIA");
    expect(studioWorkerTs).toContain("buildHostedPackZipFromLocal");
    expect(studioWorkerTs).toContain("buildHostedZip");
    expect(studioWorkerTs).toContain("hostedZipDone");
    expect(studioWorkerTs).toContain("hostedZipError");
    expect(studioWorkerTs).toContain("cdn.kenbunshoku.com");
    expect(studioWorkerTs).toContain("cdn.duelsight.com");
    expect(studioWorkerTs).toContain("6559a54e1a5aae57440b60dd542c310d7ff75661");
    expect(studioTs).toContain("cdn.kenbunshoku.com");
    expect(studioTs).toContain("cdn.duelsight.com");
    expect(studioTs).toContain("5,880");
    const siteJsCheck = readFileSync(join(publicDir, "site.js"), "utf-8");
    expect(siteJsCheck).toContain("Open TabletopCV Pack Manager in Chrome and paste it.");
    expect(siteJsCheck).not.toContain("pass it to tabletopcv serve");
    expect(siteJsCheck).toContain('const TABLETOPCV_EXTENSION_ID = "hhlmlndaafgjmhbppodgmhebpjbpofaf";');
    expect(siteJsCheck).toContain("pingExtension");
    expect(siteJsCheck).toContain("validateInstallPackUrl");
    expect(siteJsCheck).not.toContain("EXT_ID_STORE");
    expect(siteJsCheck).not.toContain("innerHTML");
    expect(siteJsCheck).not.toContain("outerHTML");
    expect(siteJsCheck).not.toContain("—");
    expect(siteJsCheck).toContain("Object.hasOwn(PACK_DIRECTORY");
    expect(siteJsCheck).toContain("response?.ok === true");
    expect(siteJsCheck).toContain("tabletopcv-demo-v024/resolve/6559a54e1a5aae57440b60dd542c310d7ff75661");
    expect(siteJsCheck).not.toContain("toy-game");
    expect(siteJsCheck).not.toContain("Names only");
    expect(siteJsCheck).toContain("54091");
    expect(siteJsCheck).toContain("19800");
    expect(siteJsCheck).toContain("5880");
    expect(siteJsCheck).toContain("3515");

    expect(studioHtml).toContain('id="pack-host-share-box"');
    expect(studioHtml).toContain('id="pack-host-share-url"');
    expect(studioHtml).toContain('id="btn-copy-share-url" command="--copy" commandfor="pack-host-share-url"');
    expect(studioTs).toContain("shareLinkForHostedBaseUrl");
    expect(studioTs).toContain("updateHostedShareLinkPreview");

    const builtPacksForHandoff = readFileSync(join(out, "packs", "index.html"), "utf-8");
    expect(builtPacksForHandoff).toContain('id="pack-handoff"');
    expect(builtPacksForHandoff).toContain('id="pack-handoff-install-btn"');
    expect(builtPacksForHandoff).toContain('id="pack-handoff-store-link"');
    expect(builtPacksForHandoff).toContain('id="pack-handoff-copy-btn"');
    expect(builtPacksForHandoff).toContain('id="pack-handoff-check-btn"');
    expect(builtPacksForHandoff).not.toMatch(/\sstyle="/i);
    expect(builtPacksForHandoff).not.toMatch(/\sonclick="/i);
    expect(builtPacksForHandoff).not.toContain("—");

    // Verify every top-level page shares the unified 3-group footer and credits Bushiroad alongside Riot Games, Pokemon, Bandai, and Konami.
    for (const rel of ["index.html", "packs/index.html", "privacy/index.html", "docs/index.html", "studio/index.html", "inspect/index.html"]) {
      const pageHtml = readFileSync(join(out, rel), "utf-8");
      expect(pageHtml, `${rel} footer must credit Bushiroad`).toContain("Bushiroad");
      expect(pageHtml, `${rel} must include unified 3-group footer-map`).toContain('class="footer-map"');
    }
    expect(inspectHtml).toContain('<a href="/inspect/" aria-current="page">Vision debugger</a>');
    expect(readFileSync(join(out, "docs", "index.html"), "utf-8")).toContain('<b>Project</b><a href="/docs/" aria-current="page">Docs</a>');

    const docsOverviewHtml = readFileSync(join(out, "docs", "index.html"), "utf-8");
    expect(docsOverviewHtml).not.toContain("Chrome Mode A");
    expect(docsOverviewHtml).not.toContain("live browser demo");
    expect(docsOverviewHtml).toContain("Local HTTP API");
    expect(docsOverviewHtml).toContain("Broadcast Bridge");
    const docsNav = docsOverviewHtml.match(/<nav class="tcv-nav"[\s\S]*?<\/nav>/)?.[0] ?? "";
    expect(Array.from(docsNav.matchAll(/<a\b[^>]*>([^<]+)<\/a>/g), (m) => m[1])).toEqual(["Studio", "Packs", "Docs", "GitHub"]);

    // Verify native /docs/ compilation: 32 curated sidebar pages, valid search index, internal link
    // verification, zero internal cws-reviewer-notes exposure, and all 17 Mermaid diagrams rendered
    // to CSP-pure inline SVG with zero <style> tags, zero inline style= attrs, and zero duplicate IDs.
    expect(built.docs.sidebarCount).toBe(32);
    expect(built.docs.searchIndexCount).toBe(32);
    expect(built.docs.mermaidCount).toBe(3);
    expect(built.docs.internalLinksChecked).toBeGreaterThan(30);
    expect(existsSync(join(out, "docs", "cws-reviewer-notes", "index.html"))).toBe(false);

    const searchIndex = JSON.parse(readFileSync(join(out, "docs", "search-index.json"), "utf-8")) as Array<{
      slug: string;
      url: string;
      title: string;
      section: string;
      summary: string;
      headings: Array<{ id: string; text: string }>;
      text: string;
    }>;
    expect(searchIndex.length).toBe(32);
    expect(searchIndex.some((e) => e.slug === "cws-reviewer-notes" || e.slug === "overview")).toBe(false);
    expect(searchIndex.some((e) => e.slug === "pack-spec" && e.url === "/docs/pack-spec/")).toBe(true);
    expect(searchIndex.every((e) => e.title.length > 0 && e.section.length > 0 && e.text.length > 20)).toBe(true);
    // Angle-bracket autolinks (<https://...>) must remain visible in summaries & search text (never stripped as HTML tags).
    const refEntry = searchIndex.find((e) => e.slug === "reference");
    expect(refEntry?.summary).toContain("https://tabletop.cv/docs/");
    expect(refEntry?.summary).toContain("https://tabletop.cv/packs/");
    expect(refEntry?.summary).not.toContain("at  and");

    const howItWorksHtml = readFileSync(join(out, "docs", "how-it-works", "index.html"), "utf-8");
    expect(howItWorksHtml).toContain("Accept rule:");
    expect(howItWorksHtml).not.toContain(">ACC<");
    expect(howItWorksHtml).toContain("data-diagram-expand");
    expect(howItWorksHtml).toContain("data-diagram-newtab");
    const startHereHtml = readFileSync(join(out, "docs", "start-here", "index.html"), "utf-8");
    expect(startHereHtml).not.toContain(">M1<");
    expect(startHereHtml).not.toContain(">F<");

    // Dense specs filter ON THIS PAGE TOC to h2 sections only while keeping all h2+h3 clauses in search-index.json.
    const hoverSpecSearch = searchIndex.find((e) => e.slug === "hover-spec");
    expect(hoverSpecSearch?.headings.length).toBeGreaterThan(70);
    expect(hoverSpecSearch?.headings.some((h) => h.text.includes("S-B3"))).toBe(true);
    const hoverSpecHtml = readFileSync(join(out, "docs", "hover-spec", "index.html"), "utf-8");
    const hoverSpecToc = hoverSpecHtml.match(/<aside class="docs-toc"[\s\S]*?<\/aside>/)?.[0] ?? "";
    expect(hoverSpecToc.match(/class="toc-l2"/g)?.length).toBe(10);
    expect(hoverSpecToc).not.toContain('class="toc-l3"');
    expect(hoverSpecToc).toContain('title="');

    const extSessionHtml = readFileSync(join(out, "docs", "extension-session", "index.html"), "utf-8");
    const extSessionToc = extSessionHtml.match(/<aside class="docs-toc"[\s\S]*?<\/aside>/)?.[0] ?? "";
    expect(extSessionToc.match(/class="toc-l2"/g)?.length).toBe(14);
    expect(extSessionToc).not.toContain('class="toc-l3"');

    const hoverMapHtml = readFileSync(join(out, "docs", "hover-map", "index.html"), "utf-8");
    const hoverMapToc = hoverMapHtml.match(/<aside class="docs-toc"[\s\S]*?<\/aside>/)?.[0] ?? "";
    expect(hoverMapToc).toContain('class="toc-l3"');
    const methodHtml = readFileSync(join(out, "docs", "method", "index.html"), "utf-8");
    const methodToc = methodHtml.match(/<aside class="docs-toc"[\s\S]*?<\/aside>/)?.[0] ?? "";
    expect(methodToc).toContain('class="toc-l3"');

    // Verify CSP-pure lightbox styling, scrollbar styling, and zero el.style.* mutations in docs.js.
    const docsCssText = readFileSync(join(publicDir, "docs.css"), "utf-8");
    expect(docsCssText).toContain("dialog:modal");
    expect(docsCssText).toContain("overscroll-behavior: contain");
    expect(docsCssText).toContain(".docs-lightbox[open]");
    expect(docsCssText).toContain("scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track)");
    expect(docsCssText).toContain("@supports not (scrollbar-color: auto)");
    const docsJsText = readFileSync(join(publicDir, "docs.js"), "utf-8");
    expect(docsJsText).not.toMatch(/\.style\./);
    expect(docsJsText).toContain('closedBy" in HTMLDialogElement.prototype');

    const docsHtmlFiles = built.files.filter((f) => f.rel.startsWith("docs/") && f.rel.endsWith(".html"));
    expect(docsHtmlFiles.length).toBe(34); // /docs/index.html + 32 sidebar pages + unlisted /docs/overview/
    let totalRenderedMermaid = 0;
    for (const file of docsHtmlFiles) {
      const docHtml = readFileSync(file.full, "utf-8");
      expect(docHtml, `${file.rel} must not contain <style>`).not.toMatch(/<style[\s>]/i);
      expect(docHtml, `${file.rel} must not contain inline style=`).not.toMatch(/\sstyle="/i);
      expect(docHtml, `${file.rel} must not contain onclick=`).not.toMatch(/\sonclick="/i);
      expect(docHtml, `${file.rel} must not fetch Google Fonts`).not.toContain("fonts.googleapis.com");
      expect(docHtml, `${file.rel} must not leave raw mermaid blocks`).not.toContain("language-mermaid");
      const title = docHtml.match(/<title>(.*?)<\/title>/)?.[1] ?? "";
      expect(title, `${file.rel} title must not contain em dash`).not.toContain("—");
      expect(docHtml, `${file.rel} header must highlight /docs/`).toContain('<a href="/docs/" aria-current="page">Docs</a>');
      expect(docHtml, `${file.rel} footer must link /privacy/`).toContain('<a href="/privacy/">Privacy</a>');
      expect(docHtml, `${file.rel} must include native modal lightbox dialog`).toContain(
        '<dialog class="docs-lightbox" id="docs-lightbox" closedby="any" aria-labelledby="docs-lightbox-title">',
      );
      expect(docHtml, `${file.rel} modal dialog must not set redundant role/aria-modal`).not.toContain('role="dialog"');
      expect(docHtml, `${file.rel} modal dialog must not set redundant aria-modal`).not.toContain("aria-modal");
      const mmdMatches = docHtml.match(/class="mmd-svg"/g) ?? [];
      totalRenderedMermaid += mmdMatches.length;
      if (mmdMatches.length > 0) {
        expect(docHtml, `${file.rel} Mermaid viewBox must include horizontal breathing room`).toContain('viewBox="-24 ');
        expect(docHtml.match(/data-diagram-expand/g)?.length, `${file.rel} expand button per diagram`).toBe(mmdMatches.length);
        expect(docHtml.match(/data-diagram-newtab/g)?.length, `${file.rel} newtab button per diagram`).toBe(mmdMatches.length);
      }

      const ids = Array.from(docHtml.matchAll(/\sid="([^"]+)"/g), (m) => m[1]!);
      expect(new Set(ids).size, `${file.rel} has duplicate HTML IDs`).toBe(ids.length);
    }
    expect(totalRenderedMermaid).toBe(3);

    // Verify chunked JSEP WASM reassembles byte-for-byte identically to onnxruntime-web's real file.
    const ortDist = dirname(createRequire(import.meta.url).resolve("onnxruntime-web"));
    const realJsep = readFileSync(join(ortDist, "ort-wasm-simd-threaded.jsep.wasm"));
    const realSha = createHash("sha256").update(realJsep).digest("hex");
    const entry = built.chunkManifest["/lib/ort-wasm-simd-threaded.jsep.wasm"];
    expect(entry).toBeDefined();
    expect(entry!.totalBytes).toBe(realJsep.length);
    expect(entry!.sha256).toBe(realSha);

    const reassembled = Buffer.concat(entry!.parts.map((p) => readFileSync(join(out, p.slice(1)))));
    expect(reassembled.length).toBe(realJsep.length);
    expect(createHash("sha256").update(reassembled).digest("hex")).toBe(realSha);

    // Verify generated /packs/toy/ passes @tabletopcv/core Pack v1 validators end-to-end,
    // including Worker CORS `*`, byte caps, SHA-256, binary bank header, and catalog parity.
    const packManifestBytes = readFileSync(join(out, "packs", "toy", "tabletopcv-pack.json"));
    const packCatalogBytes = readFileSync(join(out, "packs", "toy", "catalog.json"));
    const packBankBytes = readFileSync(join(out, "packs", "toy", "bank.bin"));
    const packAssets = makeMemoryAssets({
      "/packs/toy/tabletopcv-pack.json": { body: packManifestBytes, contentType: "application/json; charset=utf-8" },
      "/packs/toy/catalog.json": { body: packCatalogBytes, contentType: "application/json; charset=utf-8" },
      "/packs/toy/bank.bin": { body: packBankBytes, contentType: "application/octet-stream" },
    });
    const { ctx: packCtx } = makeCtx();
    const workerFetch: typeof fetch = async (input, init) => {
      const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return handleRequest(new Request(reqUrl, init), { ASSETS: packAssets }, packCtx);
    };

    const fetchedManifest = await fetchVerifiedPackBytes(
      "https://tabletop.cv/packs/toy/tabletopcv-pack.json",
      "manifest",
      { maxBytes: PACK_LIMITS.manifestBytes, requireCorsWildcard: true, fetchFn: workerFetch },
    );
    expect(fetchedManifest.ok).toBe(true);
    if (!fetchedManifest.ok) throw new Error(fetchedManifest.issue.message);

    const parsedManifest = JSON.parse(new TextDecoder("utf-8").decode(fetchedManifest.bytes));
    const manifestVal = validatePackManifest(parsedManifest, {
      expectedMode: "remote",
      modelProfile: UNIVERSAL_MODEL_PROFILE,
      allowOptInArt: false,
    });
    expect(manifestVal.ok, JSON.stringify(manifestVal.issues)).toBe(true);
    expect(manifestVal.manifest?.packId).toBe("toy-game");
    expect(packOrigins(manifestVal.manifest!)).toEqual(["https://tabletop.cv"]);

    const catRef = manifestVal.manifest!.catalog;
    const bankRef = manifestVal.manifest!.banks[0]!;
    expect(bankRef.dim).toBe(256);
    const fetchedCat = await fetchVerifiedPackBytes(catRef.url!, "catalog", {
      maxBytes: PACK_LIMITS.catalogBytes,
      expectedBytes: catRef.bytes,
      expectedSha256: catRef.sha256,
      requireCorsWildcard: true,
      fetchFn: workerFetch,
    });
    expect(fetchedCat.ok).toBe(true);
    if (!fetchedCat.ok) throw new Error(fetchedCat.issue.message);
    const catCheck = await validatePackCatalog(fetchedCat.bytes, catRef);
    expect(catCheck.issues).toEqual([]);
    const toyCatalogCards = (JSON.parse(readFileSync(join(toy, "release", "catalog.json"), "utf-8")) as { cards: Array<{ id: string }> }).cards;
    expect(catCheck.cardIds).toEqual(toyCatalogCards.map((c) => c.id));

    const fetchedBank = await fetchVerifiedPackBytes(bankRef.url!, "bank", {
      maxBytes: PACK_LIMITS.bankBytes,
      expectedBytes: bankRef.bytes,
      expectedSha256: bankRef.sha256,
      requireCorsWildcard: true,
      fetchFn: workerFetch,
    });
    expect(fetchedBank.ok).toBe(true);
    if (!fetchedBank.ok) throw new Error(fetchedBank.issue.message);
    const bankIssues = await validatePackBankBytes(fetchedBank.bytes, bankRef, {
      catalogCardIds: catCheck.cardIds!,
    });
    expect(bankIssues).toEqual([]);
  }, 30_000);

  it("injects deploy-time real match stills, card thumbs, and reel via --media without committing binaries", async () => {
    const toy = join(work, "toy-media");
    const mediaDir = join(work, "media-in");
    const out = join(work, "dist-media");
    writeSyntheticToy(toy);

    const fiveGames = [
      { id: "riftbound", label: "Riftbound", cardId: "OGN-251", name: "Jinx, Loose Cannon" },
      { id: "onepiece", label: "One Piece", cardId: "OP01-025", name: "Roronoa Zoro" },
      { id: "yugioh", label: "Yu-Gi-Oh!", cardId: "LOB-005", name: "Dark Magician" },
      { id: "pokemon", label: "Pokémon", cardId: "PAL-063", name: "Pikachu ex" },
      { id: "vanguard", label: "Vanguard", cardId: "DZ-BT01-001", name: "Varga Dragres" },
    ];
    for (const g of fiveGames) {
      mkdirSync(join(mediaDir, "games", g.id, "thumbs"), { recursive: true });
      writeFileSync(join(mediaDir, "games", g.id, "still.webp"), Buffer.from(`webp-still-${g.id}`));
      writeFileSync(join(mediaDir, "games", g.id, "thumbs", `${g.cardId}.webp`), Buffer.from(`webp-thumb-${g.id}`));
      if (g.id === "riftbound" || g.id === "pokemon") {
        writeFileSync(join(mediaDir, "games", g.id, "sample-clip.mp4"), Buffer.from(`mp4-clip-${g.id}`));
      }
    }
    writeFileSync(join(mediaDir, "reel-web.mp4"), Buffer.from("mp4-demo"));
    writeFileSync(join(mediaDir, "reel-poster.webp"), Buffer.from("webp-poster"));
    writeFileSync(join(mediaDir, "walkthrough-web.mp4"), Buffer.from("mp4-walkthrough"));
    writeFileSync(join(mediaDir, "walkthrough-poster.webp"), Buffer.from("webp-walkthrough-poster"));
    writeFileSync(join(mediaDir, "ext-walkthrough-web.mp4"), Buffer.from("mp4-ext-walkthrough"));
    writeFileSync(join(mediaDir, "ext-walkthrough-poster.webp"), Buffer.from("webp-ext-walkthrough-poster"));
    writeFileSync(join(mediaDir, "bridge-desk-preview.webp"), Buffer.from("webp-bridge-desk"));
    writeFileSync(
      join(mediaDir, "manifest.json"),
      JSON.stringify({
        reel: "reel-web.mp4",
        reelPoster: "reel-poster.webp",
        walkthrough: "walkthrough-web.mp4",
        walkthroughPoster: "walkthrough-poster.webp",
        extensionWalkthrough: "ext-walkthrough-web.mp4",
        extensionWalkthroughPoster: "ext-walkthrough-poster.webp",
        bridgeDeskPreview: "bridge-desk-preview.webp",
        defaultGame: "riftbound",
        games: fiveGames.map((g, i) => ({
          id: g.id,
          label: g.label,
          still: `games/${g.id}/still.webp`,
          ...(g.id === "riftbound" || g.id === "pokemon" ? { sampleClip: `games/${g.id}/sample-clip.mp4` } : {}),
          width: 1920,
          height: 1080,
          defaultCard: 0,
          hands: i === 0 ? [{ quad: [[0.4, 0.5], [0.5, 0.5], [0.55, 0.9], [0.42, 0.9]] }] : [],
          cards: [
            {
              index: 1,
              name: g.name,
              cardId: g.cardId,
              state: "locked",
              angleDeg: 0,
              stateLabel: "Locked",
              thumb: `games/${g.id}/thumbs/${g.cardId}.webp`,
              quad: [[0.1, 0.2], [0.25, 0.2], [0.25, 0.55], [0.1, 0.55]],
              showTag: true,
            },
          ],
        })),
      }),
    );

    const docsFixture = join(work, "docs-fixture-media");
    await writeSyntheticDocsFixture(docsFixture);
    // @ts-expect-error: plain .mjs build script without declarations
    const { buildSite } = await import("../scripts/build.mjs");
    await buildSite({ toy, toolkitDir: docsFixture, media: mediaDir, out });

    expect(existsSync(join(out, "media", "manifest.json"))).toBe(true);
    expect(existsSync(join(out, "media", "reel-web.mp4"))).toBe(true);
    expect(existsSync(join(out, "media", "walkthrough-web.mp4"))).toBe(true);
    expect(existsSync(join(out, "media", "walkthrough-poster.webp"))).toBe(true);
    expect(existsSync(join(out, "media", "ext-walkthrough-web.mp4"))).toBe(true);
    expect(existsSync(join(out, "media", "ext-walkthrough-poster.webp"))).toBe(true);
    expect(existsSync(join(out, "media", "bridge-desk-preview.webp"))).toBe(true);
    expect(existsSync(join(out, "demo", "index.html"))).toBe(false);
    for (const g of fiveGames) {
      expect(existsSync(join(out, "media", "games", g.id, "still.webp"))).toBe(true);
      expect(existsSync(join(out, "media", "games", g.id, "thumbs", `${g.cardId}.webp`))).toBe(true);
    }

    const html = readFileSync(join(out, "index.html"), "utf-8");
    expect(html).toContain('<meta name="tabletopcv-media" content="/media/manifest.json">');
    expect(html).toContain('<div class="frame" id="stage-frame" data-has-media="true">');
    expect(html).toContain('src="/media/games/riftbound/still.webp"');
    expect(html).toContain('fetchpriority="high"');
    expect(html).toContain('src="/media/games/riftbound/thumbs/OGN-251.webp"');
    expect(html).toContain('src="/media/bridge-desk-preview.webp"');
    expect(html).not.toContain("TABLETOPCV_BRIDGE_PREVIEW");
    expect(html).not.toContain('src="/media/walkthrough-web.mp4"');

    const startHereHtml = readFileSync(join(out, "docs", "start-here", "index.html"), "utf-8");
    expect(startHereHtml).not.toContain('class="docs-walkthrough"');

    const packsMediaHtml = readFileSync(join(out, "packs", "index.html"), "utf-8");
    expect(packsMediaHtml).toContain('class="tcv-video-shell"');
    expect(packsMediaHtml).toContain('src="/media/ext-walkthrough-web.mp4"');
    expect(packsMediaHtml).toContain('poster="/media/ext-walkthrough-poster.webp"');
    expect(packsMediaHtml).not.toContain("TABLETOPCV_EXTENSION_WALKTHROUGH_MEDIA");

    const inspectMediaHtml = readFileSync(join(out, "inspect", "index.html"), "utf-8");
    expect(inspectMediaHtml).toContain("/media/games/riftbound/still.webp");
    expect(inspectMediaHtml).toContain("/media/games/onepiece/still.webp");
    expect(inspectMediaHtml).toContain("/media/games/yugioh/still.webp");

    const manifestOut = JSON.parse(readFileSync(join(out, "media", "manifest.json"), "utf-8")) as {
      reel: string;
      walkthrough: string;
      walkthroughPoster: string;
      games: Array<{ id: string; still: string; sampleClip?: string; cards: Array<{ thumb: string }> }>;
    };
    expect(manifestOut.reel).toBe("/media/reel-web.mp4");
    expect(manifestOut.walkthrough).toBe("/media/walkthrough-web.mp4");
    expect(manifestOut.walkthroughPoster).toBe("/media/walkthrough-poster.webp");
    expect(manifestOut.games.map((g) => g.id)).toEqual(["riftbound", "onepiece", "yugioh", "pokemon", "vanguard"]);
    expect(manifestOut.games[0]!.still).toBe("/media/games/riftbound/still.webp");
    expect(manifestOut.games[0]!.sampleClip).toBe("/media/games/riftbound/sample-clip.mp4");
    expect(existsSync(join(out, "media", "games", "riftbound", "sample-clip.mp4"))).toBe(true);
    expect(manifestOut.games[3]!.sampleClip).toBe("/media/games/pokemon/sample-clip.mp4");
    expect(existsSync(join(out, "media", "games", "pokemon", "sample-clip.mp4"))).toBe(true);
    expect(manifestOut.games[0]!.cards[0]!.thumb).toBe("/media/games/riftbound/thumbs/OGN-251.webp");
    expect(manifestOut.games[4]!.still).toBe("/media/games/vanguard/still.webp");

    // Verify bundleDeployMedia rejects path traversal in sampleClip and extensionWalkthrough.
    const badMediaDir = join(work, "media-bad-sample-clip");
    const badOut = join(work, "dist-bad-sample-clip");
    mkdirSync(join(badMediaDir, "games", "riftbound"), { recursive: true });
    writeFileSync(join(badMediaDir, "games", "riftbound", "still.webp"), Buffer.from("ok"));
    writeFileSync(join(work, "escape.mp4"), Buffer.from("secret"));
    writeFileSync(
      join(badMediaDir, "manifest.json"),
      JSON.stringify({
        defaultGame: "riftbound",
        games: [
          {
            id: "riftbound",
            label: "Riftbound",
            still: "games/riftbound/still.webp",
            sampleClip: "../../escape.mp4",
            cards: [],
          },
        ],
      }),
    );
    // @ts-expect-error: plain .mjs build script without declarations
    const { bundleDeployMedia } = await import("../scripts/build.mjs");
    expect(() => bundleDeployMedia(badMediaDir, badOut)).toThrow(/escapes --media directory/);

    const badExtMediaDir = join(work, "media-bad-ext-walkthrough");
    mkdirSync(join(badExtMediaDir, "games", "riftbound"), { recursive: true });
    writeFileSync(join(badExtMediaDir, "games", "riftbound", "still.webp"), Buffer.from("ok"));
    writeFileSync(
      join(badExtMediaDir, "manifest.json"),
      JSON.stringify({
        defaultGame: "riftbound",
        extensionWalkthrough: "../../escape.mp4",
        games: [{ id: "riftbound", label: "Riftbound", still: "games/riftbound/still.webp", cards: [] }],
      }),
    );
    expect(() => bundleDeployMedia(badExtMediaDir, join(work, "dist-bad-ext-walkthrough"))).toThrow(
      /escapes --media directory/,
    );

    const badExtPosterDir = join(work, "media-bad-ext-poster");
    mkdirSync(join(badExtPosterDir, "games", "riftbound"), { recursive: true });
    writeFileSync(join(badExtPosterDir, "games", "riftbound", "still.webp"), Buffer.from("ok"));
    writeFileSync(join(badExtPosterDir, "ext.mp4"), Buffer.from("mp4"));
    writeFileSync(
      join(badExtPosterDir, "manifest.json"),
      JSON.stringify({
        defaultGame: "riftbound",
        extensionWalkthrough: "ext.mp4",
        extensionWalkthroughPoster: "../../escape.mp4",
        games: [{ id: "riftbound", label: "Riftbound", still: "games/riftbound/still.webp", cards: [] }],
      }),
    );
    expect(() => bundleDeployMedia(badExtPosterDir, join(work, "dist-bad-ext-poster"))).toThrow(
      /escapes --media directory/,
    );

    const badBridgePreviewDir = join(work, "media-bad-bridge-preview");
    mkdirSync(join(badBridgePreviewDir, "games", "riftbound"), { recursive: true });
    writeFileSync(join(badBridgePreviewDir, "games", "riftbound", "still.webp"), Buffer.from("ok"));
    writeFileSync(
      join(badBridgePreviewDir, "manifest.json"),
      JSON.stringify({
        defaultGame: "riftbound",
        bridgeDeskPreview: "../../escape.mp4",
        games: [{ id: "riftbound", label: "Riftbound", still: "games/riftbound/still.webp", cards: [] }],
      }),
    );
    expect(() => bundleDeployMedia(badBridgePreviewDir, join(work, "dist-bad-bridge-preview"))).toThrow(
      /escapes --media directory/,
    );

    // Verify bundleDeployMedia copies safe sample-replay thumbs and rejects thumb traversal.
    const thumbMediaDir = join(work, "media-replay-thumbs");
    const thumbOut = join(work, "dist-replay-thumbs");
    mkdirSync(join(thumbMediaDir, "games", "yugioh", "thumbs"), { recursive: true });
    writeFileSync(join(thumbMediaDir, "games", "yugioh", "still.webp"), Buffer.from("ok"));
    writeFileSync(join(thumbMediaDir, "games", "yugioh", "thumbs", "81196066.webp"), Buffer.from("webp"));
    writeFileSync(
      join(thumbMediaDir, "games", "yugioh", "sample-replay.json"),
      JSON.stringify({
        version: 1,
        game: "yugioh",
        thumbs: { "81196066": "/media/games/yugioh/thumbs/81196066.webp" },
        appearances: [],
        frames: [],
      }),
    );
    writeFileSync(
      join(thumbMediaDir, "manifest.json"),
      JSON.stringify({
        defaultGame: "yugioh",
        games: [
          {
            id: "yugioh",
            label: "Yu-Gi-Oh!",
            still: "games/yugioh/still.webp",
            sampleReplay: "games/yugioh/sample-replay.json",
            cards: [],
          },
        ],
      }),
    );
    bundleDeployMedia(thumbMediaDir, thumbOut);
    expect(existsSync(join(thumbOut, "media", "games", "yugioh", "thumbs", "81196066.webp"))).toBe(true);

    writeFileSync(
      join(thumbMediaDir, "games", "yugioh", "sample-replay.json"),
      JSON.stringify({
        version: 1,
        game: "yugioh",
        thumbs: { BAD: "../../escape.mp4" },
        appearances: [],
        frames: [],
      }),
    );
    expect(() => bundleDeployMedia(thumbMediaDir, join(work, "dist-replay-thumbs-bad"))).toThrow(
      /escapes --media directory/,
    );
  }, 30_000);

  it("strips nested tags and style elements to a fixed point in docs helpers", async () => {
    // @ts-expect-error: plain .mjs build script without declarations
    const { githubSlug, renderMermaidClean } = await import("../scripts/docs-build.mjs");
    const { renderMermaidSVG } = await import("beautiful-mermaid");
    expect(githubSlug("Hello <scr<script>ipt>World")).toBe("hello-world");
    expect(githubSlug("Title <code>v1</code> & <span>v2</span>")).toBe("title-v1--v2");

    const cleaned = renderMermaidClean(
      (src: string) => {
        const raw = renderMermaidSVG(src);
        const openEnd = raw.indexOf(">");
        return `${raw.slice(0, openEnd + 1)}<sty<style>a{}</style>le>b{}</style>${raw.slice(openEnd + 1)}`;
      },
      "flowchart LR\n  A --> B",
      0,
    );
    expect(cleaned).not.toMatch(/<style/i);
    expect(cleaned).not.toMatch(/\sstyle=/i);
    expect(cleaned).toContain('viewBox="-24 0 ');
  });

  it("rejects path traversal, invalid repos, cache collisions, and incomplete caches in ensureToolkitDocs", async () => {
    // @ts-expect-error: plain .mjs build script without declarations
    const { ensureToolkitDocs, toolkitCacheDirName } = await import("../scripts/docs-build.mjs");
    const sandbox = join(work, "docs-cache-guard");
    const cacheDir = join(sandbox, "cache");
    const sentinel = join(sandbox, "sentinel.txt");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(sentinel, "keep-me", "utf-8");

    const prevEnv = process.env.TABLETOPCV_TOOLKIT_DIR;
    delete process.env.TABLETOPCV_TOOLKIT_DIR;
    try {
      for (const badRef of ["..", ".", "a/../b", "release/./1.0", "a//b", "/lead", "trail/", "-branch"]) {
        expect(
          () =>
            ensureToolkitDocs({
              cacheDir,
              toolkitConfig: { repo: "https://github.com/TabletopCV/tabletopcv.git", ref: badRef },
            }),
          `ref=${badRef}`,
        ).toThrow(/invalid ref/i);
        expect(existsSync(sentinel), `sentinel deleted for ref=${badRef}`).toBe(true);
        expect(existsSync(cacheDir), `cacheDir deleted for ref=${badRef}`).toBe(true);
      }
      for (const badRepo of ["http://github.com/TabletopCV/tabletopcv.git", "file:///etc/passwd", "not-a-url", "https://user:pass@github.com/a/b.git"]) {
        expect(
          () =>
            ensureToolkitDocs({
              cacheDir,
              toolkitConfig: { repo: badRepo, ref: "v0.24.0" },
            }),
          `repo=${badRepo}`,
        ).toThrow(/invalid repo/i);
      }

      // Hash-keyed cache dirs avoid collisions across different refs or repos.
      const repoA = "https://github.com/TabletopCV/tabletopcv.git";
      const repoB = "https://github.com/example/tabletopcv.git";
      expect(toolkitCacheDirName(repoA, "release/1.0")).not.toBe(toolkitCacheDirName(repoA, "release_1.0"));
      expect(toolkitCacheDirName(repoA, "v0.24.0")).not.toBe(toolkitCacheDirName(repoB, "v0.24.0"));

      // A cached directory is reused only when `.complete` and `docs/*.md` are present.
      const completeCfg = { repo: repoA, ref: "v0.24.0" };
      const completeDir = join(cacheDir, toolkitCacheDirName(completeCfg.repo, completeCfg.ref));
      mkdirSync(join(completeDir, "docs"), { recursive: true });
      writeFileSync(join(completeDir, "docs", "start-here.md"), "# Start\n", "utf-8");
      writeFileSync(join(completeDir, ".complete"), `${completeCfg.repo}@${completeCfg.ref}\n`, "utf-8");
      expect(ensureToolkitDocs({ cacheDir, toolkitConfig: completeCfg })).toBe(completeDir);

      // Missing `.complete` must not be trusted as a valid cache hit.
      const incompleteCfg = { repo: "https://127.0.0.1:1/unreachable.git", ref: "v0.0.1" };
      const incompleteDir = join(cacheDir, toolkitCacheDirName(incompleteCfg.repo, incompleteCfg.ref));
      mkdirSync(join(incompleteDir, "docs"), { recursive: true });
      writeFileSync(join(incompleteDir, "docs", "start-here.md"), "# Partial\n", "utf-8");
      expect(() => ensureToolkitDocs({ cacheDir, toolkitConfig: incompleteCfg })).toThrow(/Failed to fetch toolkit docs/);
      expect(existsSync(incompleteDir)).toBe(false);

      process.env.TABLETOPCV_TOOLKIT_DIR = join(sandbox, "missing-toolkit");
      expect(() =>
        ensureToolkitDocs({
          cacheDir,
          toolkitConfig: { repo: repoA, ref: "v0.24.0" },
        }),
      ).toThrow(/TABLETOPCV_TOOLKIT_DIR/);
    } finally {
      if (prevEnv === undefined) delete process.env.TABLETOPCV_TOOLKIT_DIR;
      else process.env.TABLETOPCV_TOOLKIT_DIR = prevEnv;
    }
  });

  it("omits the Toy game preset from /inspect/ when built without --toy", async () => {
    const docsFixture = join(work, "docs-fixture-notoy");
    await writeSyntheticDocsFixture(docsFixture);
    const out = join(work, "dist-notoy");
    // @ts-expect-error: plain .mjs build script without declarations
    const { buildSite } = await import("../scripts/build.mjs");
    await buildSite({ toolkitDir: docsFixture, out });
    const inspectHtml = readFileSync(join(out, "inspect", "index.html"), "utf-8");
    expect(inspectHtml).not.toContain("Toy game (practice)");
    expect(inspectHtml).not.toContain("/inspect/games/toy/release/release.json");
  }, 30_000);

  it("defines every CSS var(--*) referenced without a fallback across public/*.css", () => {
    const extractCssVarRefs = (css: string): Array<{ name: string; hasFallback: boolean }> => {
      const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
      const out: Array<{ name: string; hasFallback: boolean }> = [];
      let pos = 0;
      while (pos < stripped.length) {
        const idx = stripped.indexOf("var(", pos);
        if (idx < 0) break;
        // Walk balanced parentheses to split top-level comma (fallback) accurately, even for nested var().
        let depth = 1;
        let i = idx + 4;
        let commaAt = -1;
        while (i < stripped.length && depth > 0) {
          const ch = stripped[i];
          if (ch === "(") depth += 1;
          else if (ch === ")") depth -= 1;
          else if (ch === "," && depth === 1 && commaAt < 0) commaAt = i;
          i += 1;
        }
        const rawName = (commaAt >= 0 ? stripped.slice(idx + 4, commaAt) : stripped.slice(idx + 4, i - 1)).trim();
        if (/^--[A-Za-z0-9_-]+$/.test(rawName)) {
          out.push({ name: rawName, hasFallback: commaAt >= 0 });
        }
        pos = idx + 4; // Continue inside to catch nested var(--fallback) calls too.
      }
      return out;
    };

    const cssFiles = readdirSync(publicDir)
      .filter((f) => f.endsWith(".css"))
      .sort();
    expect(cssFiles.length).toBeGreaterThanOrEqual(3);

    const defined = new Set<string>();
    const allRefs: Array<{ file: string; name: string; hasFallback: boolean }> = [];
    for (const file of cssFiles) {
      const text = readFileSync(join(publicDir, file), "utf-8");
      const stripped = text.replace(/\/\*[\s\S]*?\*\//g, "");
      for (const m of stripped.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)) {
        defined.add(m[1]!);
      }
      for (const ref of extractCssVarRefs(stripped)) {
        allRefs.push({ file, ...ref });
      }
    }

    expect(defined.size).toBeGreaterThan(40);
    expect(allRefs.length).toBeGreaterThan(200);
    const unresolved = allRefs.filter((r) => !r.hasFallback && !defined.has(r.name));
    expect(unresolved, `Undefined CSS custom properties: ${JSON.stringify(unresolved)}`).toEqual([]);

    // Sanity check: an undefined token without a fallback is caught cleanly.
    const probe = extractCssVarRefs(".demo { gap: var(--space-7); color: var(--fg, #000); }").filter(
      (r) => !r.hasFallback && !defined.has(r.name),
    );
    expect(probe.map((r) => r.name)).toEqual(["--space-7"]);
  });
});
