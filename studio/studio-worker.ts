// SPDX-License-Identifier: Apache-2.0
// Dedicated module Web Worker for TabletopCV Studio (/studio/).
// Runs ONNX Runtime Web (WebGPU with automatic WASM fallback), pack verification, spatial
// reranking, BoardGraph tracking, CardAppearanceScanner, and Game Pack building off the main thread.

/// <reference lib="webworker" />

import {
  type BoxResult,
  type BrowserPackItem,
  buildBrowserPack,
  CardAppearanceScanner,
  type CatalogCard,
  configureOrt,
  createModelSessionCache,
  type EmbeddingBank,
  type ExecutionProvider,
  type FrameAnalysis,
  groupsByKey,
  HAND_CLASS,
  type PackArtTemplate,
  packArtOrigin,
  type PackManifestV1,
  parseBankBinary,
  parseCatalog,
  Pipeline,
  type Point,
  type Quad,
  sha256HexWebCrypto,
  UNIVERSAL_MODEL_PROFILE,
  UNIVERSAL_MODEL_PROFILE_V020,
  validatePackBankBytes,
  validatePackCatalog,
  validatePackManifest,
  validatePackSpatialBytes,
} from "@tabletopcv/core";
import {
  BoardGraph,
  type BoardStepResult,
  DEFAULT_SPATIAL_CONFIG,
  type LayoutSuggestion,
  LazyRangeSpatialIndex,
  parseSpatialIndex,
  quadTiltDeg,
  SpatialStage,
  type TableEventV2,
  TableLayout,
  TableStateV2,
  type TrackSnapshot,
} from "@tabletopcv/core/experimental";
import {
  Detector,
  type DetectorSettings,
  Embedder,
  type EmbedderSettings,
  PACK_LIMITS,
  spatialShapeMismatch,
} from "@tabletopcv/core/internal";
import {
  buildHostedPackZipFromLocal,
  type ByteProgressCb,
  createCappedAbortableFetch,
  extractNormalizedHands,
  formatBytes,
  isStudioTableLayout,
  SharedInFlight,
} from "./studio-helpers.js";
import type {
  BoostSummary,
  BuildPackItemMeta,
  BuildPackSpec,
  EngineMetadata,
  EngineSummary,
  EngineTarget,
  MainToWorkerMessage,
  RemoteGameKey,
  StudioTableLayout,
  WorkerStageBox,
  WorkerToMainMessage,
} from "./studio-protocol.js";

const ctx = self as unknown as DedicatedWorkerGlobalScope;

const wasmBase =
  typeof self.location?.origin === "string" && self.location.origin !== "null"
    ? new URL("/lib/", self.location.origin).href
    : "/lib/";
configureOrt({ wasmPaths: wasmBase, wasmThreads: 1 });

// Pinned Hugging Face revisions for Pack v1 manifests (universal-v0.24), shared recognizer weights,
// and the Quad-S v3.3 detector.
const DEMO_V024_PACKS_BASE =
  "https://huggingface.co/ryangdev/tabletopcv-demo-v024/resolve/6559a54e1a5aae57440b60dd542c310d7ff75661";
const DEMO_V024_DATA_BASE =
  "https://huggingface.co/ryangdev/tabletopcv-demo-v024/resolve/40a58427f550b7c4d24fb1046281cca4423d9730";
const DEMO_V020_BASE =
  "https://huggingface.co/ryangdev/tabletopcv-demo-v020/resolve/12628bdd2afaabbb43f75ffc53c80ad9a2af3928";

const DECKLIST_BOOST_DELTA = 0.06;

const REMOTE_GAMES: Readonly<Record<RemoteGameKey, { readonly label: string; readonly packUrl: string }>> = {
  riftbound: { label: "Riftbound", packUrl: `${DEMO_V024_PACKS_BASE}/riftbound-pack.json` },
  pokemon: { label: "Pokémon TCG", packUrl: `${DEMO_V024_PACKS_BASE}/pokemon-pack.json` },
  mtg: { label: "Magic: The Gathering", packUrl: `${DEMO_V024_PACKS_BASE}/mtg-pack.json` },
  lorcana: { label: "Disney Lorcana", packUrl: `${DEMO_V024_PACKS_BASE}/lorcana-pack.json` },
  onepiece: { label: "One Piece", packUrl: `${DEMO_V024_PACKS_BASE}/onepiece-pack.json` },
  yugioh: { label: "Yu-Gi-Oh!", packUrl: `${DEMO_V024_PACKS_BASE}/yugioh-pack.json` },
};

const ALLOWED_ART_HOSTS: ReadonlySet<string> = new Set([
  "assets.riftsight.gg",
  "cards.scryfall.io",
  "assets.tcgdex.net",
  "cards.lorcast.io",
  "cdn.kenbunshoku.com",
  "cdn.duelsight.com",
]);

// Quad-S v3.3 (YOLOX-S 960x544 int8w), pinned to its own immutable Hugging Face commit.
const PINNED_DETECTOR = {
  url: "https://huggingface.co/ryangdev/tabletopcv-demo-v024/resolve/cd45988135f63c0c16e6f5b4bad4c9fff4045a86/yolox_s_quad_v33_960x544-int8w.onnx",
  sha256: "6900232caf0525293bbd6560b6d41ac6beb04a42c2a7a60eea12f778fdc2219b",
  bytes: 9_117_668,
  settings: {
    inputName: "images",
    outputName: "output",
    letterbox: { width: 960, height: 544, pad: 114 },
    anchors: 10710,
    classes: ["face", "back", "hand"],
    decode: { threshold: 0.3, nmsIou: 0.45, maxProposals: 80, handThreshold: 0.55 },
    faceClass: 0,
    minCropPx: 24,
    quadOutput: true,
    handClass: 2,
  } satisfies DetectorSettings,
};

interface RecognizerSpec {
  readonly profile: string;
  readonly url: string;
  readonly id: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly settings: EmbedderSettings;
}

const PINNED_RECOGNIZER: RecognizerSpec = {
  profile: UNIVERSAL_MODEL_PROFILE,
  url: `${DEMO_V024_DATA_BASE}/recognizer.onnx`,
  id: "univ-occ-v4b-soup50-dinov2-s",
  sha256: "705cf597f61d9723bd7d7271cd9834b684119fbf9d1bd318743b1eb6fe4391f8",
  bytes: 22_331_558,
  settings: {
    inputName: "image",
    outputName: "embedding",
    inputSize: 224,
    dim: 256,
  },
};

const LEGACY_RECOGNIZER_V020: RecognizerSpec = {
  profile: UNIVERSAL_MODEL_PROFILE_V020,
  url: `${DEMO_V020_BASE}/recognizer.onnx`,
  id: "univ-occ-v2-dinov2-s",
  sha256: "bd3415e78207d38d8144239aa5b9eb445e1c5d124a600b6f62618d4540ed2e06",
  bytes: 22_331_558,
  settings: {
    inputName: "image",
    outputName: "embedding",
    inputSize: 224,
    dim: 256,
  },
};

const RECOGNIZERS_BY_PROFILE: Readonly<Record<string, RecognizerSpec>> = {
  [UNIVERSAL_MODEL_PROFILE]: PINNED_RECOGNIZER,
  [UNIVERSAL_MODEL_PROFILE_V020]: LEGACY_RECOGNIZER_V020,
};

interface CustomPackBundle {
  label: string;
  packId: string;
  modelProfile: string;
  bankSha256: string;
  bank: EmbeddingBank;
  cards: CatalogCard[];
  artTemplate: PackArtTemplate | null;
  acceptTau: number;
  acceptDelta: number;
  rotationRetry: boolean;
  spatialUrl?: string | null;
  spatialSha256?: string | null;
  spatialBytes?: number | null;
  spatialData?: Uint8Array | null;
}

interface ActiveEngine {
  key: string;
  label: string;
  ep: ExecutionProvider;
  embedderEp: ExecutionProvider;
  cardCount: number;
  pipeline: Pipeline;
  names: Map<string, string>;
  externalIdsById: Map<string, Record<string, string>>;
  artTemplate: PackArtTemplate | null;
  metadata: EngineMetadata;
}

interface PendingPixels {
  resolve: (pixels: { data: Uint8ClampedArray; width: number; height: number }) => void;
  reject: (err: Error) => void;
}

const modelCache = createModelSessionCache();
let forceWasmFallback = false;
let cachedDetector: Detector | null = null;
const cachedEmbedders = new Map<string, Embedder>();
const detectorInFlight = new SharedInFlight<string, Detector>();
const embedderInFlight = new SharedInFlight<string, Embedder>();
const MAX_REMOTE_BUNDLE_CACHE = 2;
const remoteBundleCache = new Map<RemoteGameKey, CustomPackBundle>();
const remoteBundleInFlight = new SharedInFlight<RemoteGameKey, CustomPackBundle>();
const modelBytesCache = new Map<string, Uint8Array>();

function getCachedRemoteBundle(key: RemoteGameKey): CustomPackBundle | undefined {
  const hit = remoteBundleCache.get(key);
  if (!hit) return undefined;
  // Refresh insertion order for LRU eviction.
  remoteBundleCache.delete(key);
  remoteBundleCache.set(key, hit);
  return hit;
}

function setCachedRemoteBundle(key: RemoteGameKey, bundle: CustomPackBundle): void {
  remoteBundleCache.delete(key);
  remoteBundleCache.set(key, bundle);
  while (remoteBundleCache.size > MAX_REMOTE_BUNDLE_CACHE) {
    const oldest = remoteBundleCache.keys().next().value;
    if (oldest === undefined) break;
    remoteBundleCache.delete(oldest);
  }
}

function transferableOwnedBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

let customBuiltBundle: CustomPackBundle | null = null;
let lastBuiltPack: {
  manifest: PackManifestV1;
  catalogBytes: Uint8Array;
  bankBytes: Uint8Array;
  spatialBytes: Uint8Array | null;
} | null = null;
let customLocalBundle: CustomPackBundle | null = null;
let activeEngine: ActiveEngine | null = null;
let activeScanner: CardAppearanceScanner | null = null;
let activeTableState: TableStateV2 | null = null;
let currentTableLayout: StudioTableLayout = "unset";
let tableStateSessionSeq = 0;
const WORKER_BOOT_ID =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().replace(/-/g, "").slice(0, 8)
    : Math.random().toString(36).slice(2, 10) || "boot0001";
let lastBoostKey = "";
let lastBoostIds = new Set<string>();
let lastBoostSummary: BoostSummary = { totalLines: 0, matchedLines: 0, boostedCount: 0 };
let sentMetadataKey: string | null = null;

let latestSessionToken = 0;
let activeEngineAbort: AbortController | null = null;
let activeBuildToken = 0;
let activeBuildAbort: AbortController | null = null;
const pendingPixels = new Map<string, PendingPixels>();
let workQueue: Promise<void> = Promise.resolve();
// ONNX Runtime Web JSEP cannot initialize two WebGPU sessions concurrently (throws "Session
// mismatch" / "Session already started" and falls back to single-threaded CPU WASM). Serialize
// session creation while keeping network downloads parallel.
let sessionInitQueue: Promise<void> = Promise.resolve();
// Superseded model URLs that earlier Studio builds cached in STUDIO_CACHE_NAME.
const SUPERSEDED_CACHE_URLS: readonly string[] = [
  `${DEMO_V024_DATA_BASE}/detector.onnx`,
];

const STUDIO_CACHE_NAME = "tabletopcv-studio-v1";
let prunedSupersededCaches = false;

function withSerializedSessionInit<T>(fn: () => Promise<T>): Promise<T> {
  const run = sessionInitQueue.then(fn, fn);
  sessionInitQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function readCachedBytes(url: string, expectedBytes?: number): Promise<Uint8Array | null> {
  if (typeof caches === "undefined") return null;
  try {
    const cache = await caches.open(STUDIO_CACHE_NAME);
    const hit = await cache.match(url);
    if (!hit || !hit.ok) return null;
    const bytes = new Uint8Array(await hit.arrayBuffer());
    if (expectedBytes !== undefined && bytes.byteLength !== expectedBytes) {
      await cache.delete(url).catch(() => undefined);
      return null;
    }
    return bytes;
  } catch {
    return null;
  }
}

async function writeCachedBytes(url: string, bytes: Uint8Array): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    const cache = await caches.open(STUDIO_CACHE_NAME);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    await cache.put(
      url,
      new Response(copy.buffer, {
        status: 200,
        headers: { "Content-Type": "application/octet-stream", "Content-Length": String(copy.byteLength) },
      }),
    );
  } catch {
    // Ignore cache storage quota or private-browsing errors.
  }
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

function abortActiveEngine(): void {
  if (activeEngineAbort) {
    activeEngineAbort.abort();
    activeEngineAbort = null;
  }
}

function post(msg: WorkerToMainMessage, transfer: Transferable[] = []): void {
  ctx.postMessage(msg, transfer);
}

function targetKey(target: EngineTarget): string {
  return target.kind === "remote" ? target.key : target.kind;
}

function isStale(sessionToken: number): boolean {
  return sessionToken < latestSessionToken;
}

function clearActiveScanner(): void {
  activeScanner?.reset();
  activeScanner = null;
  activeTableState = null;
}

async function probeExecutionProviders(): Promise<ExecutionProvider[]> {
  if (forceWasmFallback) return ["wasm"];
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown | null> } }).gpu;
  if (!gpu || typeof gpu.requestAdapter !== "function") return ["wasm"];
  try {
    const adapter = await gpu.requestAdapter();
    return adapter ? ["webgpu", "wasm"] : ["wasm"];
  } catch {
    return ["wasm"];
  }
}

async function deleteCachedBytes(url: string): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    const cache = await caches.open(STUDIO_CACHE_NAME);
    await cache.delete(url);
  } catch {
    // Ignore cache storage deletion errors.
  }
}

async function pruneSupersededCachedBytes(): Promise<void> {
  if (prunedSupersededCaches) return;
  prunedSupersededCaches = true;
  try {
    if (typeof caches === "undefined") return;
    const cache = await caches.open(STUDIO_CACHE_NAME);
    await Promise.all(
      SUPERSEDED_CACHE_URLS.map((url) =>
        Promise.resolve()
          .then(() => cache.delete(url))
          .catch(() => false),
      ),
    );
  } catch {
    // Ignore cache storage deletion or restricted private-browsing errors.
  }
}

async function releaseSessions(): Promise<void> {
  detectorInFlight.abortAll();
  embedderInFlight.abortAll();
  const seenEmb = new Set<unknown>();
  for (const emb of cachedEmbedders.values()) {
    if (!seenEmb.has(emb)) {
      seenEmb.add(emb);
      await emb.release().catch(() => undefined);
    }
  }
  cachedEmbedders.clear();
  for (const emb of modelCache.embedders.values()) {
    if (!seenEmb.has(emb)) {
      seenEmb.add(emb);
      await emb.release?.().catch(() => undefined);
    }
  }
  modelCache.embedders.clear();

  const seenDet = new Set<unknown>();
  if (cachedDetector) {
    seenDet.add(cachedDetector);
    await cachedDetector.release().catch(() => undefined);
    cachedDetector = null;
  }
  for (const det of modelCache.detectors.values()) {
    if (!seenDet.has(det)) {
      seenDet.add(det);
      await det.release?.().catch(() => undefined);
    }
  }
  modelCache.detectors.clear();
  modelBytesCache.clear();
  clearActiveScanner();
  activeEngine = null;
  sentMetadataKey = null;
}

async function switchToWasmFallback(): Promise<void> {
  if (forceWasmFallback) return;
  forceWasmFallback = true;
  await releaseSessions();
}

async function fetchCappedBytes(
  url: string,
  maxBytes: number,
  expectedBytes: number | undefined,
  label: string,
  onBytes?: ByteProgressCb,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) {
    throw new DOMException(`${label}: aborted`, "AbortError");
  }
  const resp = await fetch(url, {
    mode: "cors",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    ...(signal ? { signal } : {}),
  });
  if (!resp.ok) throw new Error(`${label}: HTTP ${resp.status}`);
  const hardLimit = expectedBytes !== undefined ? Math.min(maxBytes, expectedBytes) : maxBytes;
  const rawCl = resp.headers.get("content-length");
  let declaredTotal = expectedBytes ?? 0;
  if (rawCl !== null) {
    const parsedCl = Number.parseInt(rawCl.trim(), 10);
    if (Number.isFinite(parsedCl) && parsedCl > 0) {
      if (parsedCl > hardLimit) {
        try {
          await resp.body?.cancel();
        } catch {
          // Ignore cancel errors.
        }
        throw new Error(`${label}: declared ${parsedCl} bytes exceeds limit ${hardLimit}`);
      }
      if (!declaredTotal) declaredTotal = parsedCl;
    }
  }
  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let lastReportAt = 0;
    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (true) {
        if (signal?.aborted) {
          throw new DOMException(`${label}: aborted`, "AbortError");
        }
        const { done, value } = await reader.read();
        if (signal?.aborted) {
          throw new DOMException(`${label}: aborted`, "AbortError");
        }
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > hardLimit) {
          await reader.cancel();
          throw new Error(`${label}: streamed size exceeded limit ${hardLimit} bytes`);
        }
        chunks.push(value);
        if (onBytes) {
          const now = performance.now();
          if (now - lastReportAt >= 90) {
            lastReportAt = now;
            onBytes(total, Math.max(declaredTotal, total));
          }
        }
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      reader.releaseLock();
    }
    if (onBytes) onBytes(total, Math.max(declaredTotal, total));
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
  const buf = await resp.arrayBuffer();
  if (signal?.aborted) {
    throw new DOMException(`${label}: aborted`, "AbortError");
  }
  if (buf.byteLength > hardLimit) {
    throw new Error(`${label}: received ${buf.byteLength} bytes, exceeds limit ${hardLimit}`);
  }
  if (onBytes) onBytes(buf.byteLength, Math.max(declaredTotal, buf.byteLength));
  return new Uint8Array(buf);
}

async function fetchPinnedBytes(
  url: string,
  expectedBytes: number,
  expectedSha256: string,
  label: string,
  onBytes?: ByteProgressCb,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const cached = modelBytesCache.get(expectedSha256);
  if (cached) {
    onBytes?.(expectedBytes, expectedBytes);
    return cached;
  }
  const diskCached = await readCachedBytes(url, expectedBytes);
  if (diskCached) {
    const actualSha = await sha256HexWebCrypto(transferableOwnedBuffer(diskCached));
    if (actualSha === expectedSha256) {
      modelBytesCache.set(expectedSha256, diskCached);
      onBytes?.(expectedBytes, expectedBytes);
      return diskCached;
    }
    await deleteCachedBytes(url);
  }
  const bytes = await fetchCappedBytes(url, expectedBytes, expectedBytes, label, onBytes, signal);
  if (signal?.aborted) {
    throw new DOMException(`${label}: aborted`, "AbortError");
  }
  if (bytes.byteLength !== expectedBytes) {
    throw new Error(`${label}: received ${bytes.byteLength} bytes, expected ${expectedBytes}`);
  }
  const actualSha = await sha256HexWebCrypto(transferableOwnedBuffer(bytes));
  if (actualSha !== expectedSha256) {
    throw new Error(`${label}: SHA-256 verification failed`);
  }
  modelBytesCache.set(expectedSha256, bytes);
  void writeCachedBytes(url, bytes);
  return bytes;
}

async function ensureEmbedder(
  modelProfile: string = UNIVERSAL_MODEL_PROFILE,
  onProgress?: (text: string) => void,
  onBytes?: ByteProgressCb,
  signal?: AbortSignal,
): Promise<Embedder> {
  const spec = Object.hasOwn(RECOGNIZERS_BY_PROFILE, modelProfile)
    ? RECOGNIZERS_BY_PROFILE[modelProfile]!
    : null;
  if (!spec) {
    throw new Error(`Unsupported pack modelProfile ${JSON.stringify(modelProfile)}.`);
  }
  const existing = cachedEmbedders.get(spec.profile);
  if (existing) {
    onBytes?.(spec.bytes, spec.bytes);
    return existing;
  }
  const cachedBySha = modelCache.embedders.get(spec.sha256);
  if (cachedBySha instanceof Embedder) {
    cachedEmbedders.set(spec.profile, cachedBySha);
    onBytes?.(spec.bytes, spec.bytes);
    return cachedBySha;
  }
  return embedderInFlight.acquire(
    spec.sha256,
    async (taskSignal, emitProgress, emitBytes) => {
      emitProgress("Downloading card recognizer (~22 MB, cached on device)...");
      const bytes = await fetchPinnedBytes(
        spec.url,
        spec.bytes,
        spec.sha256,
        `recognizer (${spec.profile})`,
        emitBytes,
        taskSignal,
      );
      if (taskSignal.aborted) throw new DOMException("Recognizer load aborted", "AbortError");
      const emb = await withSerializedSessionInit(async () => {
        if (taskSignal.aborted) throw new DOMException("Recognizer load aborted", "AbortError");
        const providers = await probeExecutionProviders();
        emitProgress(
          providers[0] === "webgpu"
            ? "Starting local recognizer (WebGPU)..."
            : "Starting local recognizer (CPU)...",
        );
        const created = await Embedder.create(bytes, spec.settings, providers);
        if (!created) throw new Error("Could not initialize the local recognizer on WebGPU or WASM.");
        return created;
      });
      // CacheStorage persists verified ONNX weights across reloads; drop the RAM copy after init.
      modelBytesCache.delete(spec.sha256);
      if (taskSignal.aborted) {
        await emb.release().catch(() => undefined);
        throw new DOMException("Recognizer load aborted", "AbortError");
      }
      cachedEmbedders.set(spec.profile, emb);
      modelCache.embedders.set(spec.sha256, emb);
      return emb;
    },
    { onProgress, onBytes, signal },
  );
}

async function ensureDetector(
  onProgress?: (text: string) => void,
  onBytes?: ByteProgressCb,
  signal?: AbortSignal,
): Promise<Detector> {
  if (cachedDetector) {
    onBytes?.(PINNED_DETECTOR.bytes, PINNED_DETECTOR.bytes);
    return cachedDetector;
  }
  for (const cached of modelCache.detectors.values()) {
    if (cached instanceof Detector) {
      cachedDetector = cached;
      onBytes?.(PINNED_DETECTOR.bytes, PINNED_DETECTOR.bytes);
      return cached;
    }
  }
  return detectorInFlight.acquire(
    PINNED_DETECTOR.sha256,
    async (taskSignal, emitProgress, emitBytes) => {
      emitProgress("Downloading card detector (~9 MB, cached on device)...");
      const bytes = await fetchPinnedBytes(
        PINNED_DETECTOR.url,
        PINNED_DETECTOR.bytes,
        PINNED_DETECTOR.sha256,
        "detector",
        emitBytes,
        taskSignal,
      );
      if (taskSignal.aborted) throw new DOMException("Detector load aborted", "AbortError");
      const det = await withSerializedSessionInit(async () => {
        if (taskSignal.aborted) throw new DOMException("Detector load aborted", "AbortError");
        const providers = await probeExecutionProviders();
        const created = await Detector.create(bytes, PINNED_DETECTOR.settings, providers);
        if (!created) throw new Error("Could not initialize the local detector on WebGPU or WASM.");
        return created;
      });
      modelBytesCache.delete(PINNED_DETECTOR.sha256);
      if (taskSignal.aborted) {
        await det.release().catch(() => undefined);
        throw new DOMException("Detector load aborted", "AbortError");
      }
      cachedDetector = det;
      modelCache.detectors.set(PINNED_DETECTOR.sha256, det);
      await pruneSupersededCachedBytes();
      return det;
    },
    { onProgress, onBytes, signal },
  );
}

function validatedArtTemplate(manifest: { art: PackArtTemplate | { mode: string } }): PackArtTemplate | null {
  if (manifest.art.mode !== "template") return null;
  const origin = packArtOrigin(manifest as Parameters<typeof packArtOrigin>[0]);
  if (!origin) return null;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return ALLOWED_ART_HOSTS.has(host) ? (manifest.art as PackArtTemplate) : null;
  } catch {
    return null;
  }
}

async function loadRemotePack(
  key: RemoteGameKey,
  onProgress?: (text: string) => void,
  onBytes?: ByteProgressCb,
  signal?: AbortSignal,
): Promise<CustomPackBundle> {
  const cached = getCachedRemoteBundle(key);
  if (cached) return cached;
  return remoteBundleInFlight.acquire(
    key,
    async (taskSignal, emitProgress, emitBytes) => {
      const cfg = REMOTE_GAMES[key];
      emitProgress(`Fetching ${cfg.label} card list...`);
      const manifestBytes = await fetchCappedBytes(
        cfg.packUrl,
        PACK_LIMITS.manifestBytes,
        undefined,
        `${cfg.label} manifest`,
        undefined,
        taskSignal,
      );
      const manifestRaw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes)) as unknown;
      const val = validatePackManifest(manifestRaw, {
        expectedMode: "remote",
        modelProfile: UNIVERSAL_MODEL_PROFILE,
      });
      if (!val.ok || !val.manifest) {
        throw new Error(val.issues.map((i) => i.message).join("; "));
      }
      const manifest = val.manifest;
      const bankRef = manifest.banks.find((b) => b.modelProfile === UNIVERSAL_MODEL_PROFILE);
      if (!bankRef || !manifest.catalog.url || !bankRef.url) {
        throw new Error(`${cfg.label} pack is missing a remote ${UNIVERSAL_MODEL_PROFILE} bank.`);
      }
      const artTemplate = validatedArtTemplate(manifest);
      const packTotal = manifest.catalog.bytes + bankRef.bytes;
      const totalMb = (packTotal / (1024 * 1024)).toFixed(1);
      emitProgress(`Downloading ${cfg.label} index (${totalMb} MB)...`);
      let catLoaded = 0;
      let bankLoaded = 0;
      const reportPack = () => emitBytes(catLoaded + bankLoaded, packTotal);

      const [catBytes, bankBytes] = await Promise.all([
        fetchCappedBytes(
          manifest.catalog.url,
          PACK_LIMITS.catalogBytes,
          manifest.catalog.bytes,
          `${cfg.label} catalog`,
          (loaded) => {
            catLoaded = loaded;
            reportPack();
          },
          taskSignal,
        ),
        fetchCappedBytes(
          bankRef.url,
          PACK_LIMITS.bankBytes,
          bankRef.bytes,
          `${cfg.label} bank`,
          (loaded) => {
            bankLoaded = loaded;
            reportPack();
          },
          taskSignal,
        ),
      ]);

      const catCheck = await validatePackCatalog(catBytes, manifest.catalog);
      const bankIssues = await validatePackBankBytes(bankBytes, bankRef, {
        ...(catCheck.cardIds ? { catalogCardIds: catCheck.cardIds } : {}),
      });
      const allIssues = [...catCheck.issues, ...bankIssues];
      if (allIssues.length > 0) {
        throw new Error(allIssues.map((i) => i.message).join("; "));
      }

      const parsedCat = parseCatalog(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(catBytes)));
      if (typeof parsedCat === "string") throw new Error(parsedCat);
      const parsedBank = parseBankBinary(bankBytes);
      if (!parsedBank) throw new Error(`Could not parse ${cfg.label} bank (expected binary CVBANK v1).`);

      const bundle: CustomPackBundle = {
        label: cfg.label,
        packId: manifest.packId,
        modelProfile: bankRef.modelProfile,
        bankSha256: bankRef.sha256,
        bank: parsedBank,
        cards: parsedCat.cards,
        artTemplate,
        acceptTau: bankRef.acceptTau,
        acceptDelta: bankRef.acceptDelta,
        rotationRetry: bankRef.rotationRetry ?? true,
        spatialUrl: bankRef.spatialUrl ?? null,
        spatialSha256: bankRef.spatialSha256 ?? null,
        spatialBytes: bankRef.spatialBytes ?? null,
      };
      setCachedRemoteBundle(key, bundle);
      return bundle;
    },
    { onProgress, onBytes, signal },
  );
}

async function attachRemoteSpatial(
  engine: ActiveEngine,
  bundle: CustomPackBundle,
  embedder: Embedder,
  signal: AbortSignal,
): Promise<void> {
  if (!bundle.spatialUrl || !bundle.spatialSha256 || !bundle.spatialBytes || !embedder.spatialShape) {
    return;
  }
  const maxBytes = Math.min(bundle.spatialBytes, PACK_LIMITS.spatialBytes);
  const wrapped = createCappedAbortableFetch(fetch, maxBytes, signal);
  try {
    const lazy = await LazyRangeSpatialIndex.open(bundle.spatialUrl, {
      fetchFn: wrapped.fetchFn,
      expectedSha256: bundle.spatialSha256,
      bankSha256: bundle.bankSha256,
      bankIds: [...new Set(bundle.bank.ids)],
    });
    if (signal.aborted) {
      throw new DOMException("Spatial index open aborted", "AbortError");
    }
    if (lazy.totalBytes !== bundle.spatialBytes) {
      throw new Error(`spatial index byte size ${lazy.totalBytes} != manifest ${bundle.spatialBytes}`);
    }
    const shapeProblem = spatialShapeMismatch(lazy, embedder.spatialShape);
    if (shapeProblem) throw new Error(shapeProblem);
    engine.pipeline.setSpatial(new SpatialStage(lazy, DEFAULT_SPATIAL_CONFIG));
  } catch (err) {
    if (signal.aborted) throw err;
    // Spatial reranking is optional; continue with base vector matching.
  } finally {
    wrapped.finishOpen();
  }
}

function attachLocalSpatial(
  engine: ActiveEngine,
  bundle: CustomPackBundle,
  embedder: Embedder,
): void {
  if (!bundle.spatialData || !embedder.spatialShape) return;
  try {
    const parsed = parseSpatialIndex(bundle.spatialData);
    const shapeProblem = spatialShapeMismatch(parsed, embedder.spatialShape);
    if (shapeProblem) return;
    engine.pipeline.setSpatial(new SpatialStage(parsed, DEFAULT_SPATIAL_CONFIG));
  } catch {
    // Spatial reranking is optional; continue with base vector matching.
  }
}

function buildEngineMetadata(
  key: string,
  label: string,
  cardCount: number,
  ep: ExecutionProvider,
  artTemplate: PackArtTemplate | null,
  names: Map<string, string>,
  externalIdsById: Map<string, Record<string, string>>,
): EngineMetadata {
  return {
    key,
    label,
    cardCount,
    ep,
    artTemplate,
    namesEntries: [...names.entries()],
    externalIdsEntries: [...externalIdsById.entries()],
  };
}

function summaryFromEngine(engine: ActiveEngine): EngineSummary {
  return {
    key: engine.key,
    label: engine.label,
    cardCount: engine.cardCount,
    ep: engine.ep,
  };
}

function buildPipelineFromBundle(
  key: string,
  bundle: CustomPackBundle,
  detector: Detector,
  embedder: Embedder,
): ActiveEngine {
  const names = new Map(bundle.cards.map((c) => [c.id, c.name]));
  const externalIdsById = new Map<string, Record<string, string>>();
  for (const c of bundle.cards) {
    if (c.externalIds && Object.keys(c.externalIds).length > 0) {
      externalIdsById.set(c.id, c.externalIds);
    }
  }
  const groupsList = groupsByKey(bundle.bank.ids, names);
  const representative = new Map<string, string>();
  for (const members of groupsList) {
    const rep = members[0]!;
    for (let i = 1; i < members.length; i += 1) {
      representative.set(members[i]!, rep);
    }
  }
  const pipeline = new Pipeline({
    detector,
    embedder,
    bank: bundle.bank,
    names,
    identityGroups: { version: 1, groups: groupsList, representative },
    identityDisplay: "best-printing",
    classNames: PINNED_DETECTOR.settings.classes,
    accept: {
      tau: bundle.acceptTau,
      delta: bundle.acceptDelta,
      rotationRetry: bundle.rotationRetry,
    },
    minCropPx: PINNED_DETECTOR.settings.minCropPx,
    hoverSelection: "accepted-nms",
  });
  const cardCount = key === "built" || key === "local-pack" ? bundle.bank.ids.length : bundle.cards.length;
  return {
    key,
    label: bundle.label,
    ep: detector.ep,
    embedderEp: embedder.ep,
    cardCount,
    pipeline,
    names,
    externalIdsById,
    artTemplate: bundle.artTemplate,
    metadata: buildEngineMetadata(key, bundle.label, cardCount, detector.ep, bundle.artTemplate, names, externalIdsById),
  };
}

function applyBoostLines(engine: ActiveEngine | null, boostLines: readonly string[]): BoostSummary {
  const boostKey = `${engine?.key ?? ""}\0${boostLines.join("\n")}`;
  if (boostKey === lastBoostKey) return lastBoostSummary;
  lastBoostKey = boostKey;
  lastBoostIds = new Set();

  if (boostLines.length === 0) {
    lastBoostSummary = { totalLines: 0, matchedLines: 0, boostedCount: 0 };
    activeScanner?.setAllowlist({});
    return lastBoostSummary;
  }
  if (!engine) {
    lastBoostSummary = { totalLines: boostLines.length, matchedLines: 0, boostedCount: 0 };
    activeScanner?.setAllowlist({});
    return lastBoostSummary;
  }

  const idLookup = new Map<string, string>();
  const nameLookup = new Map<string, string[]>();
  for (const [id, name] of engine.names) {
    idLookup.set(id.toLowerCase(), id);
    const key = name.trim().toLowerCase();
    if (key) {
      const list = nameLookup.get(key);
      if (list) list.push(id);
      else nameLookup.set(key, [id]);
    }
  }

  let matchedLines = 0;
  for (const line of boostLines) {
    const key = line.toLowerCase();
    const idHit = idLookup.get(key);
    if (idHit) {
      lastBoostIds.add(idHit);
      matchedLines += 1;
      continue;
    }
    const nameHits = nameLookup.get(key);
    if (nameHits && nameHits.length > 0) {
      for (const hitId of nameHits) lastBoostIds.add(hitId);
      matchedLines += 1;
    }
  }

  lastBoostSummary = {
    totalLines: boostLines.length,
    matchedLines,
    boostedCount: lastBoostIds.size,
  };
  activeScanner?.setAllowlist(currentAllowlistOpts());
  return lastBoostSummary;
}

function currentAllowlistOpts() {
  if (lastBoostIds.size === 0) return {};
  return {
    allowlist: lastBoostIds,
    allowlistMode: "boost" as const,
    allowlistBoost: DECKLIST_BOOST_DELTA,
  };
}

async function ensureEngine(
  target: EngineTarget,
  requestId: number,
  sessionToken: number,
): Promise<ActiveEngine | null> {
  const key = targetKey(target);
  if (activeEngine && activeEngine.key === key) return activeEngine;
  if (isStale(sessionToken)) return null;

  clearActiveScanner();
  sentMetadataKey = null;
  const targetProfile =
    target.kind === "built"
      ? (customBuiltBundle?.modelProfile ?? UNIVERSAL_MODEL_PROFILE)
      : target.kind === "local-pack"
        ? (customLocalBundle?.modelProfile ?? UNIVERSAL_MODEL_PROFILE)
        : UNIVERSAL_MODEL_PROFILE;
  const targetEmbBytes = Object.hasOwn(RECOGNIZERS_BY_PROFILE, targetProfile)
    ? RECOGNIZERS_BY_PROFILE[targetProfile]!.bytes
    : PINNED_RECOGNIZER.bytes;
  const partLoaded = { det: 0, emb: 0, pack: 0 };
  const partTotal = { det: PINNED_DETECTOR.bytes, emb: targetEmbBytes, pack: 0 };
  let lastMsg = "Getting the card recognizer...";
  const ac = new AbortController();
  abortActiveEngine();
  activeEngineAbort = ac;

  const emitProgress = (message?: string) => {
    if (message) lastMsg = message;
    if (isStale(sessionToken) || ac.signal.aborted) return;
    const loadedBytes = partLoaded.det + partLoaded.emb + partLoaded.pack;
    const totalBytes = partTotal.det + partTotal.emb + partTotal.pack;
    post({
      type: "progress",
      requestId,
      sessionToken,
      message: lastMsg,
      ...(totalBytes > 0 ? { loadedBytes, totalBytes } : {}),
    });
  };
  const onProgress = (message: string) => emitProgress(message);
  const onDetBytes: ByteProgressCb = (loaded, total) => {
    partLoaded.det = loaded;
    if (total > 0) partTotal.det = total;
    emitProgress();
  };
  const onEmbBytes: ByteProgressCb = (loaded, total) => {
    partLoaded.emb = loaded;
    if (total > 0) partTotal.emb = total;
    emitProgress();
  };
  const onPackBytes: ByteProgressCb = (loaded, total) => {
    partLoaded.pack = loaded;
    if (total > 0) partTotal.pack = total;
    emitProgress();
  };

  try {
    if (target.kind === "built") {
      if (!customBuiltBundle) throw new Error("No in-memory built pack is available.");
      onProgress(`Preparing ${customBuiltBundle.label}...`);
      const [detector, embedder] = await Promise.all([
        ensureDetector(onProgress, onDetBytes, ac.signal),
        ensureEmbedder(customBuiltBundle.modelProfile, onProgress, onEmbBytes, ac.signal),
      ]);
      if (isStale(sessionToken) || ac.signal.aborted) return null;
      const builtEngine = buildPipelineFromBundle("built", customBuiltBundle, detector, embedder);
      attachLocalSpatial(builtEngine, customBuiltBundle, embedder);
      activeEngine = builtEngine;
      lastBoostKey = "";
      return activeEngine;
    }

    if (target.kind === "local-pack") {
      if (!customLocalBundle) throw new Error("No local pack folder has been loaded.");
      onProgress(`Preparing ${customLocalBundle.label}...`);
      const [detector, embedder] = await Promise.all([
        ensureDetector(onProgress, onDetBytes, ac.signal),
        ensureEmbedder(customLocalBundle.modelProfile, onProgress, onEmbBytes, ac.signal),
      ]);
      if (isStale(sessionToken) || ac.signal.aborted) return null;
      const localEngine = buildPipelineFromBundle("local-pack", customLocalBundle, detector, embedder);
      attachLocalSpatial(localEngine, customLocalBundle, embedder);
      activeEngine = localEngine;
      lastBoostKey = "";
      return activeEngine;
    }

    const cfg = REMOTE_GAMES[target.key];
    onProgress(`Getting the card recognizer & ${cfg.label} index...`);
    const [bundle, detector, embedder] = await Promise.all([
      loadRemotePack(target.key, onProgress, onPackBytes, ac.signal),
      ensureDetector(onProgress, onDetBytes, ac.signal),
      ensureEmbedder(UNIVERSAL_MODEL_PROFILE, onProgress, onEmbBytes, ac.signal),
    ]);
    if (isStale(sessionToken) || ac.signal.aborted) return null;
    const engine = buildPipelineFromBundle(target.key, bundle, detector, embedder);
    await attachRemoteSpatial(engine, bundle, embedder, ac.signal);
    if (isStale(sessionToken) || ac.signal.aborted) return null;
    activeEngine = engine;
    lastBoostKey = "";
    return engine;
  } catch (err) {
    if (ac.signal.aborted || isStale(sessionToken)) return null;
    throw err;
  } finally {
    if (activeEngineAbort === ac) activeEngineAbort = null;
  }
}

function rawQuadForBox(box: BoxResult): Quad {
  if (box.quad) return box.quad;
  const [x, y, w, h] = box.box;
  return [
    [x, y],
    [x + w, y],
    [x + w, y + h],
    [x, y + h],
  ] satisfies readonly [Point, Point, Point, Point];
}

function boxState(box: BoxResult): "lock" | "rot" | "hold" | "hand" {
  if (box.cls === HAND_CLASS) return "hand";
  if (box.face && box.face.accepted) {
    const tilt = box.quad ? Math.abs(quadTiltDeg(box.quad)) : 0;
    return tilt >= 12 ? "rot" : "lock";
  }
  return "hold";
}

function stageBoxesFromAnalysis(analysis: FrameAnalysis, boardStep?: BoardStepResult | null): WorkerStageBox[] {
  return analysis.boxes.map((box, detIndex) => {
    const quad = rawQuadForBox(box);
    const tiltDeg = box.quad ? Math.abs(quadTiltDeg(box.quad)) : 0;
    const rawAccepted = Boolean(box.face && box.face.accepted && box.face.cardId);
    const snap: TrackSnapshot | undefined =
      box.cls !== HAND_CLASS ? boardStep?.byDetIndex.get(detIndex) : undefined;
    if (snap && snap.confirmed && snap.lockedCardId) {
      const isHandCovered =
        snap.state === "OCCLUDED_BY" && snap.occlusionReasons.includes("HAND");
      const state: "lock" | "rot" | "hold" =
        isHandCovered ? "hold" : tiltDeg >= 12 ? "rot" : "lock";
      const useRawSim = rawAccepted && box.face?.cardId === snap.lockedCardId;
      const pct = Math.round((useRawSim ? box.face!.similarity : snap.lockConfidence) * 100);
      return {
        quad,
        state,
        cardId: snap.lockedCardId,
        name: snap.lockedName ?? snap.lockedCardId,
        confidenceLabel: state === "hold" ? "Covered" : state === "rot" ? "Rotated" : "Locked",
        confidencePct: pct,
        metaLine: snap.lockedCardId,
        tiltDeg,
      };
    }
    const state = boxState(box);
    if (rawAccepted && box.face && box.face.cardId) {
      const pct = Math.round(box.face.similarity * 100);
      return {
        quad,
        state,
        cardId: box.face.cardId,
        name: box.face.name ?? box.face.cardId,
        confidenceLabel: state === "rot" ? "Rotated" : "Locked",
        confidencePct: pct,
        metaLine: box.face.cardId,
        tiltDeg,
      };
    }
    return {
      quad,
      state,
      cardId: null,
      name: state === "hand" ? "Hand" : "Unrecognized card",
      confidenceLabel: `${Math.round(box.score * 100)}%`,
      confidencePct: null,
      metaLine: `${Math.round(box.score * 100)}% detect`,
      tiltDeg,
    };
  });
}

function rejectAllPendingPixels(reason: Error): void {
  for (const [, entry] of pendingPixels) {
    entry.reject(reason);
  }
  pendingPixels.clear();
}

function requestPixelsFromMain(buildToken: number, index: number, signal: AbortSignal): Promise<{
  data: Uint8ClampedArray;
  width: number;
  height: number;
}> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Pack build cancelled", "AbortError"));
  }
  const key = `${buildToken}:${index}`;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      pendingPixels.delete(key);
      reject(new DOMException("Pack build cancelled", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    pendingPixels.set(key, {
      resolve: (pixels) => {
        signal.removeEventListener("abort", onAbort);
        resolve(pixels);
      },
      reject: (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    });
    post({ type: "buildPackNeedPixels", buildToken, index });
  });
}

async function handleRegisterLocalPack(
  requestId: number,
  sessionToken: number,
  manifestRaw: Record<string, unknown>,
  catBuf: ArrayBuffer,
  bankBuf: ArrayBuffer,
  spatialBuf: ArrayBuffer | undefined,
  boostLines: readonly string[],
): Promise<void> {
  if (isStale(sessionToken)) {
    post({ type: "stale", requestId, sessionToken });
    return;
  }
  const val = validatePackManifest(manifestRaw, { expectedMode: "local" });
  if (!val.ok || !val.manifest) {
    throw new Error(val.issues.map((i) => i.message).join("; "));
  }
  const artTemplate = validatedArtTemplate(val.manifest);
  const bankRef =
    val.manifest.banks.find((b) => b.modelProfile === UNIVERSAL_MODEL_PROFILE) ??
    val.manifest.banks.find((b) => b.modelProfile === UNIVERSAL_MODEL_PROFILE_V020);
  if (!bankRef) {
    const avail = val.manifest.banks.map((b) => b.modelProfile).join(", ") || "none";
    throw new Error(
      `Unsupported pack modelProfile (available: ${avail}; supported: ${UNIVERSAL_MODEL_PROFILE}, ${UNIVERSAL_MODEL_PROFILE_V020}).`,
    );
  }
  const catBytes = new Uint8Array(catBuf);
  const bankBytes = new Uint8Array(bankBuf);
  if (catBytes.byteLength > PACK_LIMITS.catalogBytes) {
    throw new Error(`${val.manifest.catalog.path ?? "catalog.json"} exceeds ${formatBytes(PACK_LIMITS.catalogBytes)} cap.`);
  }
  if (bankBytes.byteLength > PACK_LIMITS.bankBytes) {
    throw new Error(`${bankRef.path ?? "bank.bin"} exceeds ${formatBytes(PACK_LIMITS.bankBytes)} cap.`);
  }
  const catCheck = await validatePackCatalog(catBytes, val.manifest.catalog);
  const bankIssues = await validatePackBankBytes(bankBytes, bankRef, {
    ...(catCheck.cardIds ? { catalogCardIds: catCheck.cardIds } : {}),
  });
  const allIssues = [...catCheck.issues, ...bankIssues];
  let spatialData: Uint8Array | null = null;
  if (spatialBuf && bankRef.spatialSha256 && bankRef.spatialBytes !== undefined) {
    const candidateSpatial = new Uint8Array(spatialBuf);
    if (candidateSpatial.byteLength > PACK_LIMITS.spatialBytes) {
      throw new Error(`${bankRef.spatialPath ?? "spatial.bin"} exceeds ${formatBytes(PACK_LIMITS.spatialBytes)} cap.`);
    }
    const spIssues = await validatePackSpatialBytes(candidateSpatial, bankRef);
    allIssues.push(...spIssues);
    if (spIssues.length === 0) {
      spatialData = candidateSpatial;
    }
  }
  if (allIssues.length > 0) throw new Error(allIssues.map((i) => i.message).join("; "));

  const parsedCat = parseCatalog(JSON.parse(new TextDecoder().decode(catBytes)));
  if (typeof parsedCat === "string") throw new Error(parsedCat);
  const parsedBank = parseBankBinary(bankBytes);
  if (!parsedBank) throw new Error("Could not parse bank.bin (expected binary CVBANK v1).");

  if (isStale(sessionToken)) {
    post({ type: "stale", requestId, sessionToken });
    return;
  }

  customLocalBundle = {
    label: val.manifest.displayName,
    packId: val.manifest.packId,
    modelProfile: bankRef.modelProfile,
    bankSha256: bankRef.sha256,
    bank: parsedBank,
    cards: parsedCat.cards,
    artTemplate,
    acceptTau: bankRef.acceptTau,
    acceptDelta: bankRef.acceptDelta,
    rotationRetry: bankRef.rotationRetry ?? true,
    spatialSha256: spatialData ? (bankRef.spatialSha256 ?? null) : null,
    spatialBytes: spatialData ? spatialData.byteLength : null,
    spatialData,
  };
  if (activeEngine?.key === "local-pack") {
    activeEngine = null;
    sentMetadataKey = null;
    clearActiveScanner();
  }
  const engine = await ensureEngine({ kind: "local-pack" }, requestId, sessionToken);
  if (!engine || isStale(sessionToken)) {
    post({ type: "stale", requestId, sessionToken });
    return;
  }
  applyBoostLines(engine, boostLines);
  sentMetadataKey = engine.key;
  post({
    type: "packRegistered",
    requestId,
    sessionToken,
    label: val.manifest.displayName,
    packId: val.manifest.packId,
    cardCount: engine.cardCount,
    metadata: engine.metadata,
  });
}

async function handleAnalyzeImage(
  requestId: number,
  sessionToken: number,
  target: EngineTarget,
  width: number,
  height: number,
  rgba: ArrayBuffer,
  boostLines: readonly string[],
): Promise<void> {
  if (isStale(sessionToken)) {
    post({ type: "stale", requestId, sessionToken });
    return;
  }
  const frameData = new Uint8ClampedArray(rgba);
  const runOnce = async () => {
    const engine = await ensureEngine(target, requestId, sessionToken);
    if (!engine || isStale(sessionToken)) return null;
    post({
      type: "progress",
      requestId,
      sessionToken,
      message:
        engine.ep === "webgpu"
          ? "Recognizing cards (WebGPU)..."
          : "Recognizing cards on your device...",
    });
    const boost = applyBoostLines(engine, boostLines);
    const result = await engine.pipeline.analyze(
      { data: frameData, width, height },
      0,
      { tracks: false, reuseCropDiff: false, ...currentAllowlistOpts() },
    );
    return { engine, result, boost };
  };

  let out;
  try {
    out = await runOnce();
  } catch (err) {
    if (!forceWasmFallback && (activeEngine?.ep === "webgpu" || activeEngine?.embedderEp === "webgpu")) {
      post({ type: "progress", requestId, sessionToken, message: "WebGPU error; falling back to WASM..." });
      await switchToWasmFallback();
      out = await runOnce();
    } else {
      throw err;
    }
  }
  if (!out || isStale(sessionToken)) {
    post({ type: "stale", requestId, sessionToken });
    return;
  }
  const stageBoxes = stageBoxesFromAnalysis(out.result);
  const hits = out.result.boxes.filter((b) => b.face?.accepted).length;
  const includeMeta = sentMetadataKey !== out.engine.key;
  if (includeMeta) sentMetadataKey = out.engine.key;
  post({
    type: "imageResult",
    requestId,
    sessionToken,
    summary: summaryFromEngine(out.engine),
    ...(includeMeta ? { metadata: out.engine.metadata } : {}),
    stageBoxes,
    frameWidth: out.result.frame.width,
    frameHeight: out.result.frame.height,
    analyzeMs: out.result.timings.analyzeMs,
    hits,
    boost: out.boost,
  });
}

async function handlePushFrame(
  requestId: number,
  sessionToken: number,
  target: EngineTarget,
  width: number,
  height: number,
  rgba: ArrayBuffer,
  tSec: number,
  boostLines: readonly string[],
  requestedLayout?: StudioTableLayout,
): Promise<void> {
  if (isStale(sessionToken)) {
    post({ type: "stale", requestId, sessionToken });
    return;
  }
  if (requestedLayout !== undefined) {
    if (!isStudioTableLayout(requestedLayout)) {
      throw new Error(`Unsupported table layout ${JSON.stringify(requestedLayout)}.`);
    }
    currentTableLayout = requestedLayout;
  }
  const frameData = new Uint8ClampedArray(rgba);
  const runOnce = async () => {
    const engine = await ensureEngine(target, requestId, sessionToken);
    if (!engine || isStale(sessionToken)) return null;
    const boost = applyBoostLines(engine, boostLines);
    if (!activeScanner) {
      activeScanner = new CardAppearanceScanner(engine.pipeline, {
        boardGraph: new BoardGraph(),
        confirmFrames: 1,
        confirmWindowSec: 3.0,
        disappearAfterSec: 4.0,
        ...currentAllowlistOpts(),
      });
      tableStateSessionSeq += 1;
      activeTableState = new TableStateV2(TableLayout.preset(currentTableLayout), {
        sessionId: `studio-${WORKER_BOOT_ID}-${tableStateSessionSeq}`,
        emitSnapshots: false,
      });
    } else if (!activeTableState) {
      tableStateSessionSeq += 1;
      activeTableState = new TableStateV2(TableLayout.preset(currentTableLayout), {
        sessionId: `studio-${WORKER_BOOT_ID}-${tableStateSessionSeq}`,
        emitSnapshots: false,
      });
    }
    const scanner = activeScanner;
    const tableState = activeTableState;
    const step = await scanner.push({ data: frameData, width, height }, tSec);
    if (isStale(sessionToken) || activeScanner !== scanner || activeTableState !== tableState) {
      return null;
    }
    const preludeEvents: TableEventV2[] = [];
    if (tableState.layout.layout !== currentTableLayout) {
      preludeEvents.push(tableState.setLayout(TableLayout.preset(currentTableLayout), { tSec }));
    }
    let newTableEvents: readonly TableEventV2[] = preludeEvents;
    let layoutSuggestion: LayoutSuggestion | null = null;
    if (step.boardStep) {
      const fw = step.analysis?.frame.width ?? width;
      const fh = step.analysis?.frame.height ?? height;
      const hands = step.analysis
        ? extractNormalizedHands(step.analysis.boxes, HAND_CLASS, fw, fh)
        : [];
      const tableStep = tableState.step(step.boardStep, {
        frameSize: [fw, fh],
        hands,
        emitSnapshot: false,
      });
      newTableEvents = preludeEvents.length > 0 ? [...preludeEvents, ...tableStep.events] : tableStep.events;
      if (currentTableLayout === "unset") {
        layoutSuggestion = tableState.suggestLayout({ hands: tableStep.hands });
      }
    }
    return { engine, scanner, tableState, step, boost, newTableEvents, layoutSuggestion };
  };

  let out;
  try {
    out = await runOnce();
  } catch (err) {
    if (!forceWasmFallback && (activeEngine?.ep === "webgpu" || activeEngine?.embedderEp === "webgpu")) {
      post({ type: "progress", requestId, sessionToken, message: "WebGPU error; falling back to WASM..." });
      await switchToWasmFallback();
      out = await runOnce();
    } else {
      throw err;
    }
  }
  if (!out || isStale(sessionToken) || activeScanner !== out.scanner || activeTableState !== out.tableState) {
    post({ type: "stale", requestId, sessionToken });
    return;
  }

  const stageBoxes = out.step.analysis
    ? stageBoxesFromAnalysis(out.step.analysis, out.step.boardStep ?? null)
    : null;
  const includeMeta = sentMetadataKey !== out.engine.key;
  if (includeMeta) sentMetadataKey = out.engine.key;

  post({
    type: "frameResult",
    requestId,
    sessionToken,
    summary: summaryFromEngine(out.engine),
    ...(includeMeta ? { metadata: out.engine.metadata } : {}),
    analysisUpdated: stageBoxes !== null,
    stageBoxes,
    frameWidth: out.step.analysis?.frame.width ?? width,
    frameHeight: out.step.analysis?.frame.height ?? height,
    appearances: out.scanner.appearances(),
    analyzeMs: out.step.analysis?.timings.analyzeMs ?? null,
    boost: out.boost,
    tableSessionId: out.tableState.config.sessionId,
    tableLayout: currentTableLayout,
    newTableEvents: out.newTableEvents,
    layoutSuggestion: out.layoutSuggestion,
  });
}

async function handleBuildPack(
  requestId: number,
  buildToken: number,
  spec: BuildPackSpec,
  itemsMeta: readonly BuildPackItemMeta[],
): Promise<void> {
  if (buildToken !== activeBuildToken || activeBuildAbort?.signal.aborted) {
    post({ type: "buildPackCancelled", requestId, buildToken });
    return;
  }
  const abortController = activeBuildAbort!;
  try {
    let embedder = await ensureEmbedder(
      UNIVERSAL_MODEL_PROFILE,
      (message) => {
        if (buildToken === activeBuildToken) post({ type: "buildPackStatus", buildToken, message });
      },
      undefined,
      abortController.signal,
    );
    if (abortController.signal.aborted || buildToken !== activeBuildToken) {
      post({ type: "buildPackCancelled", requestId, buildToken });
      return;
    }
    const items: BrowserPackItem[] = itemsMeta.map((meta, index) => ({
      id: meta.id,
      name: meta.name,
      loadPixels: () => requestPixelsFromMain(buildToken, index, abortController.signal),
      ...(meta.externalIds ? { externalIds: meta.externalIds } : {}),
    }));
    const runBuildPack = (activeEmb: Embedder) =>
      buildBrowserPack({
        embedder: activeEmb,
        items,
        packId: spec.packId,
        displayName: spec.displayName,
        shortName: spec.shortName,
        cardFormat: spec.cardFormat,
        languages: ["en"],
        license: "Apache-2.0",
        modelProfile: UNIVERSAL_MODEL_PROFILE,
        recognizerId: PINNED_RECOGNIZER.id,
        dim: PINNED_RECOGNIZER.settings.dim,
        preprocessing: "dinov2_224",
        acceptTau: 0.56,
        acceptDelta: 0.05,
        rotationRetry: true,
        streamMatchers: { twitchCategories: [...spec.twitchCategories], youtubeTitlePatterns: [] },
        spatial: "auto",
        batchSize: 8,
        signal: abortController.signal,
        onProgress: (done, total, elapsedMs) => {
          if (buildToken === activeBuildToken) {
            post({ type: "buildPackProgress", buildToken, done, total, elapsedMs, ep: activeEmb.ep });
          }
        },
      });
    post({
      type: "buildPackStatus",
      buildToken,
      message: `Embedding 0 / ${items.length} cards on ${embedder.ep}...`,
    });

    let built;
    try {
      built = await runBuildPack(embedder);
    } catch (buildErr) {
      if (
        !abortController.signal.aborted &&
        buildToken === activeBuildToken &&
        !isAbortError(buildErr) &&
        !forceWasmFallback &&
        embedder.ep === "webgpu"
      ) {
        post({
          type: "buildPackStatus",
          buildToken,
          message: "WebGPU error during embedding; retrying on CPU (WASM)...",
        });
        await switchToWasmFallback();
        embedder = await ensureEmbedder(
          UNIVERSAL_MODEL_PROFILE,
          (message) => {
            if (buildToken === activeBuildToken) post({ type: "buildPackStatus", buildToken, message });
          },
          undefined,
          abortController.signal,
        );
        if (abortController.signal.aborted || buildToken !== activeBuildToken) {
          post({ type: "buildPackCancelled", requestId, buildToken });
          return;
        }
        built = await runBuildPack(embedder);
      } else {
        throw buildErr;
      }
    }

    if (abortController.signal.aborted || buildToken !== activeBuildToken) {
      post({ type: "buildPackCancelled", requestId, buildToken });
      return;
    }
    const parsedBank = parseBankBinary(built.bankBytes);
    if (!parsedBank) throw new Error("Built bank failed binary parsing.");
    const parsedCat = parseCatalog(JSON.parse(new TextDecoder().decode(built.catalogBytes)));
    if (typeof parsedCat === "string") throw new Error(parsedCat);

    const spatialBytes = built.spatialBytes ?? null;
    customBuiltBundle = {
      label: spec.displayName,
      packId: spec.packId,
      modelProfile: UNIVERSAL_MODEL_PROFILE,
      bankSha256: built.manifest.banks[0]!.sha256,
      bank: parsedBank,
      cards: parsedCat.cards,
      artTemplate: null,
      acceptTau: built.manifest.banks[0]!.acceptTau,
      acceptDelta: built.manifest.banks[0]!.acceptDelta,
      rotationRetry: built.manifest.banks[0]!.rotationRetry ?? true,
      spatialSha256: built.manifest.banks[0]!.spatialSha256 ?? null,
      spatialBytes: spatialBytes ? spatialBytes.byteLength : null,
      spatialData: spatialBytes,
    };
    lastBuiltPack = {
      manifest: built.manifest,
      catalogBytes: built.catalogBytes,
      bankBytes: built.bankBytes,
      spatialBytes,
    };
    if (activeEngine?.key === "built") {
      activeEngine = null;
      sentMetadataKey = null;
      clearActiveScanner();
    }

    const names = new Map(parsedCat.cards.map((c) => [c.id, c.name]));
    const externalIdsById = new Map<string, Record<string, string>>();
    for (const c of parsedCat.cards) {
      if (c.externalIds && Object.keys(c.externalIds).length > 0) {
        externalIdsById.set(c.id, c.externalIds);
      }
    }
    const metadata = buildEngineMetadata(
      "built",
      spec.displayName,
      parsedCat.cards.length,
      embedder.ep,
      null,
      names,
      externalIdsById,
    );
    const zipBuf = transferableOwnedBuffer(built.zipBytes);
    post(
      {
        type: "buildPackDone",
        requestId,
        buildToken,
        packId: built.manifest.packId,
        displayName: spec.displayName,
        cardCount: parsedCat.cards.length,
        bankSize: built.bankBytes.byteLength,
        spatialSize: spatialBytes ? spatialBytes.byteLength : null,
        fileCount: spatialBytes ? 4 : 3,
        sha256: built.manifest.banks[0]!.sha256,
        metadata,
        zipBytes: zipBuf,
      },
      [zipBuf],
    );
  } catch (err) {
    if (abortController.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
      post({ type: "buildPackCancelled", requestId, buildToken });
    } else {
      post({
        type: "buildPackError",
        requestId,
        buildToken,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  } finally {
    if (activeBuildToken === buildToken) {
      activeBuildAbort = null;
      rejectAllPendingPixels(new DOMException("Pack build finished", "AbortError"));
    }
  }
}

function enqueue(job: () => Promise<void>, onError: (err: unknown) => void): void {
  workQueue = workQueue
    .then(job)
    .catch((err) => {
      onError(err);
    });
}

ctx.addEventListener("message", (event: MessageEvent<MainToWorkerMessage>) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  switch (msg.type) {
    case "resetScanner": {
      if (msg.sessionToken < latestSessionToken) return;
      const resetToken = msg.sessionToken;
      latestSessionToken = resetToken;
      abortActiveEngine();
      enqueue(
        async () => {
          if (isStale(resetToken)) return;
          clearActiveScanner();
          if (msg.clearEngine) {
            activeEngine = null;
            sentMetadataKey = null;
            lastBoostKey = "";
          }
        },
        () => undefined,
      );
      return;
    }

    case "buildPackPixels": {
      const key = `${msg.buildToken}:${msg.index}`;
      const pending = pendingPixels.get(key);
      if (pending) {
        pendingPixels.delete(key);
        pending.resolve({
          data: new Uint8ClampedArray(msg.rgba),
          width: msg.width,
          height: msg.height,
        });
      }
      return;
    }

    case "buildPackPixelError": {
      const key = `${msg.buildToken}:${msg.index}`;
      const pending = pendingPixels.get(key);
      if (pending) {
        pendingPixels.delete(key);
        pending.reject(new Error(msg.message));
      }
      return;
    }

    case "buildPackCancel": {
      if (msg.buildToken === activeBuildToken && activeBuildAbort) {
        activeBuildAbort.abort();
        rejectAllPendingPixels(new DOMException("Pack build cancelled", "AbortError"));
      }
      return;
    }

    case "buildHostedZip": {
      if (!lastBuiltPack) {
        post({
          type: "hostedZipError",
          requestId: msg.requestId,
          message: "Build a pack first before exporting a hosted zip.",
        });
        return;
      }
      try {
        const res = buildHostedPackZipFromLocal({
          manifest: lastBuiltPack.manifest,
          catalogBytes: lastBuiltPack.catalogBytes,
          bankBytes: lastBuiltPack.bankBytes,
          ...(lastBuiltPack.spatialBytes ? { spatialBytes: lastBuiltPack.spatialBytes } : {}),
          baseUrl: msg.baseUrl,
          ...(msg.artUrlTemplate !== undefined ? { artUrlTemplate: msg.artUrlTemplate } : {}),
          ...(msg.artAttribution !== undefined ? { artAttribution: msg.artAttribution } : {}),
        });
        if (!res.ok) {
          post({
            type: "hostedZipError",
            requestId: msg.requestId,
            message: res.error,
          });
          return;
        }
        const zipBuf = transferableOwnedBuffer(res.zipBytes);
        post(
          {
            type: "hostedZipDone",
            requestId: msg.requestId,
            packId: lastBuiltPack.manifest.packId,
            manifestUrl: res.manifestUrl,
            fileCount: res.fileCount,
            zipBytes: zipBuf,
          },
          [zipBuf],
        );
      } catch (err) {
        post({
          type: "hostedZipError",
          requestId: msg.requestId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    case "buildPackStart": {
      activeBuildAbort?.abort();
      rejectAllPendingPixels(new DOMException("Pack build superseded", "AbortError"));
      activeBuildToken = msg.buildToken;
      activeBuildAbort = new AbortController();
      enqueue(
        () => handleBuildPack(msg.requestId, msg.buildToken, msg.spec, msg.itemsMeta),
        (err) => {
          post({
            type: "buildPackError",
            requestId: msg.requestId,
            buildToken: msg.buildToken,
            message: err instanceof Error ? err.message : String(err),
          });
        },
      );
      return;
    }

    case "ensureEngine": {
      if (msg.sessionToken > latestSessionToken) {
        latestSessionToken = msg.sessionToken;
        abortActiveEngine();
      }
      enqueue(
        async () => {
          if (isStale(msg.sessionToken)) {
            post({ type: "stale", requestId: msg.requestId, sessionToken: msg.sessionToken });
            return;
          }
          const engine = await ensureEngine(msg.target, msg.requestId, msg.sessionToken);
          if (!engine || isStale(msg.sessionToken)) {
            post({ type: "stale", requestId: msg.requestId, sessionToken: msg.sessionToken });
            return;
          }
          const boost = applyBoostLines(engine, msg.boostLines);
          sentMetadataKey = engine.key;
          post({
            type: "engineReady",
            requestId: msg.requestId,
            sessionToken: msg.sessionToken,
            metadata: engine.metadata,
            boost,
          });
        },
        (err) => {
          if (isStale(msg.sessionToken) || isAbortError(err)) {
            post({ type: "stale", requestId: msg.requestId, sessionToken: msg.sessionToken });
            return;
          }
          post({
            type: "error",
            requestId: msg.requestId,
            sessionToken: msg.sessionToken,
            message: err instanceof Error ? err.message : String(err),
          });
        },
      );
      return;
    }

    case "registerLocalPack": {
      if (msg.sessionToken > latestSessionToken) {
        latestSessionToken = msg.sessionToken;
        abortActiveEngine();
      }
      enqueue(
        () =>
          handleRegisterLocalPack(
            msg.requestId,
            msg.sessionToken,
            msg.manifestRaw,
            msg.catBytes,
            msg.bankBytes,
            msg.spatialBytes,
            msg.boostLines,
          ),
        (err) => {
          if (isStale(msg.sessionToken) || isAbortError(err)) {
            post({ type: "stale", requestId: msg.requestId, sessionToken: msg.sessionToken });
            return;
          }
          post({
            type: "error",
            requestId: msg.requestId,
            sessionToken: msg.sessionToken,
            message: err instanceof Error ? err.message : String(err),
          });
        },
      );
      return;
    }

    case "setBoost": {
      enqueue(
        async () => {
          if (isStale(msg.sessionToken)) {
            post({ type: "stale", requestId: msg.requestId, sessionToken: msg.sessionToken });
            return;
          }
          const boost = applyBoostLines(activeEngine, msg.boostLines);
          post({ type: "boostResult", requestId: msg.requestId, sessionToken: msg.sessionToken, boost });
        },
        (err) => {
          if (!isStale(msg.sessionToken)) {
            post({
              type: "error",
              requestId: msg.requestId,
              sessionToken: msg.sessionToken,
              message: err instanceof Error ? err.message : String(err),
            });
          }
        },
      );
      return;
    }

    case "setTableLayout": {
      enqueue(
        async () => {
          if (isStale(msg.sessionToken)) {
            post({ type: "stale", requestId: msg.requestId, sessionToken: msg.sessionToken });
            return;
          }
          if (!isStudioTableLayout(msg.layout)) {
            throw new Error(`Unsupported table layout ${JSON.stringify(msg.layout)}.`);
          }
          currentTableLayout = msg.layout;
          const newTableEvents: TableEventV2[] = [];
          let tableSessionId: string | null = null;
          let layoutSuggestion: LayoutSuggestion | null = null;
          if (activeTableState) {
            tableSessionId = activeTableState.config.sessionId;
            newTableEvents.push(activeTableState.setLayout(TableLayout.preset(currentTableLayout)));
            if (currentTableLayout === "unset") {
              layoutSuggestion = activeTableState.suggestLayout();
            }
          }
          post({
            type: "tableLayoutResult",
            requestId: msg.requestId,
            sessionToken: msg.sessionToken,
            layout: currentTableLayout,
            tableSessionId,
            newTableEvents,
            layoutSuggestion,
          });
        },
        (err) => {
          if (!isStale(msg.sessionToken)) {
            post({
              type: "error",
              requestId: msg.requestId,
              sessionToken: msg.sessionToken,
              message: err instanceof Error ? err.message : String(err),
            });
          }
        },
      );
      return;
    }

    case "analyzeImage": {
      if (msg.sessionToken > latestSessionToken) {
        latestSessionToken = msg.sessionToken;
        abortActiveEngine();
      }
      enqueue(
        () =>
          handleAnalyzeImage(
            msg.requestId,
            msg.sessionToken,
            msg.target,
            msg.width,
            msg.height,
            msg.rgba,
            msg.boostLines,
          ),
        (err) => {
          if (!isStale(msg.sessionToken)) {
            post({
              type: "error",
              requestId: msg.requestId,
              sessionToken: msg.sessionToken,
              message: err instanceof Error ? err.message : String(err),
            });
          }
        },
      );
      return;
    }

    case "pushFrame": {
      if (msg.sessionToken > latestSessionToken) {
        latestSessionToken = msg.sessionToken;
        abortActiveEngine();
      }
      enqueue(
        () =>
          handlePushFrame(
            msg.requestId,
            msg.sessionToken,
            msg.target,
            msg.width,
            msg.height,
            msg.rgba,
            msg.tSec,
            msg.boostLines,
            msg.tableLayout,
          ),
        (err) => {
          if (!isStale(msg.sessionToken)) {
            post({
              type: "error",
              requestId: msg.requestId,
              sessionToken: msg.sessionToken,
              message: err instanceof Error ? err.message : String(err),
            });
          }
        },
      );
      return;
    }

    case "release": {
      abortActiveEngine();
      activeBuildAbort?.abort();
      remoteBundleInFlight.abortAll();
      rejectAllPendingPixels(new DOMException("Worker releasing", "AbortError"));
      enqueue(
        () => releaseSessions(),
        () => undefined,
      );
      return;
    }
  }
});
