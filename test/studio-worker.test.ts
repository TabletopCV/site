// SPDX-License-Identifier: Apache-2.0
// Worker message-loop tests for `studio/studio-worker.ts`: shared in-flight abort isolation,
// session-token ordering for scanner resets, abortable byte-capped spatial loading,
// corrupt cache eviction, bounded bundle caches, and hosted-zip error handling.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MainToWorkerMessage, WorkerToMainMessage } from "../studio/studio-protocol.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function abortErr(msg = "aborted"): DOMException {
  return new DOMException(msg, "AbortError");
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeStreamingBytesResponse(bytes: Uint8Array, init?: { status?: number; headers?: Record<string, string> }): Response {
  const half = Math.max(1, Math.floor(bytes.byteLength / 2));
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= bytes.byteLength) {
        controller.close();
        return;
      }
      const next = Math.min(bytes.byteLength, sent + half);
      controller.enqueue(bytes.subarray(sent, next));
      sent = next;
    },
  });
  return new Response(body, {
    status: init?.status ?? 200,
    headers: init?.headers,
  });
}

// Track mock runtime hooks across dynamically imported worker instances.
const mockState = {
  scannerResetCalls: 0,
  scannerPushStarted: null as Deferred<void> | null,
  scannerPushGate: null as Deferred<void> | null,
  scannerPushActive: false,
  scannerResetDuringPush: false,
  scannerNextStep: null as (() => { analysis: unknown; boardStep: unknown }) | null,
  spatialOpenSignals: [] as AbortSignal[],
  spatialOpenGate: null as Deferred<void> | null,
  spatialFetchBehavior: null as ((url: string, init?: RequestInit) => Promise<Response>) | null,
  spatialAttachedCount: 0,
  embedderCreateCount: 0,
  detectorCreateCount: 0,
  embedderShouldThrowWebGpu: false,
  buildEmbedCallCount: 0,
  buildReturnsSpatial: false,
  corruptFirstDetectorSha: false,
  shaCheckCount: 0,
};

function resetMockState(): void {
  mockState.scannerResetCalls = 0;
  mockState.scannerPushStarted = null;
  mockState.scannerPushGate = null;
  mockState.scannerPushActive = false;
  mockState.scannerResetDuringPush = false;
  mockState.scannerNextStep = null;
  mockState.spatialOpenSignals = [];
  mockState.spatialOpenGate = null;
  mockState.spatialFetchBehavior = null;
  mockState.spatialAttachedCount = 0;
  mockState.embedderCreateCount = 0;
  mockState.detectorCreateCount = 0;
  mockState.embedderShouldThrowWebGpu = false;
  mockState.buildEmbedCallCount = 0;
  mockState.buildReturnsSpatial = false;
  mockState.corruptFirstDetectorSha = false;
  mockState.shaCheckCount = 0;
}

const VALID_DETECTOR_BYTES = 9_117_668;
const VALID_RECOGNIZER_BYTES = 22_331_558;
const VALID_DETECTOR_URL =
  "https://huggingface.co/ryangdev/tabletopcv-demo-v024/resolve/cd45988135f63c0c16e6f5b4bad4c9fff4045a86/yolox_s_quad_v33_960x544-int8w.onnx";
const VALID_RECOGNIZER_URL =
  "https://huggingface.co/ryangdev/tabletopcv-demo-v024/resolve/40a58427f550b7c4d24fb1046281cca4423d9730/recognizer.onnx";
const LEGACY_DETECTOR_URL =
  "https://huggingface.co/ryangdev/tabletopcv-demo-v024/resolve/40a58427f550b7c4d24fb1046281cca4423d9730/detector.onnx";
const VALID_DETECTOR_SHA = "6900232caf0525293bbd6560b6d41ac6beb04a42c2a7a60eea12f778fdc2219b";
const VALID_RECOGNIZER_SHA = "705cf597f61d9723bd7d7271cd9834b684119fbf9d1bd318743b1eb6fe4391f8";

const makePackManifest = (
  game: string,
  opts?: { spatial?: { url: string; bytes: number; sha256: string } },
) => {
  const catBytes = new TextEncoder().encode(
    JSON.stringify({ game, locale: "en", cards: [{ id: `${game.toUpperCase()}-1`, name: `${game} One`, art: null }] }),
  );
  const bankBytes = new Uint8Array([0x43, 0x56, 0x42, 0x41, 0x4e, 0x4b, 0x00, 0x01, 0x01, 0x00, 0x00, 0x00]);
  return {
    catBytes,
    bankBytes,
    manifest: {
      schemaVersion: 1,
      packId: game,
      displayName: game,
      shortName: game,
      version: "1.0.0",
      cardFormat: "standard",
      languages: ["en"],
      catalog: {
        url: `https://huggingface.co/test/${game}/catalog.json`,
        sha256: sha256Hex(catBytes),
        bytes: catBytes.byteLength,
        cardCount: 1,
      },
      banks: [
        {
          modelProfile: "universal-v0.24",
          recognizerId: "univ-occ-v4b-soup50-dinov2-s",
          dim: 256,
          url: `https://huggingface.co/test/${game}/bank.bin`,
          sha256: sha256Hex(bankBytes),
          bytes: bankBytes.byteLength,
          acceptTau: 0.56,
          acceptDelta: 0.05,
          rotationRetry: true,
          ...(opts?.spatial
            ? {
                spatialUrl: opts.spatial.url,
                spatialSha256: opts.spatial.sha256,
                spatialBytes: opts.spatial.bytes,
              }
            : {}),
        },
      ],
      art: { mode: "namesOnly" },
      streamMatchers: { twitchCategories: [], youtubeTitlePatterns: [] },
      homepage: "https://example.org",
      license: "Apache-2.0",
    },
  };
};

vi.mock("@tabletopcv/core", () => {
  class MockScanner {
    reset(): void {
      if (mockState.scannerPushActive) mockState.scannerResetDuringPush = true;
      mockState.scannerResetCalls += 1;
    }
    setAllowlist(): void {}
    async push(): Promise<{ analysis: unknown; boardStep: unknown }> {
      mockState.scannerPushActive = true;
      mockState.scannerPushStarted?.resolve();
      try {
        if (mockState.scannerPushGate) {
          await mockState.scannerPushGate.promise;
        }
      } finally {
        mockState.scannerPushActive = false;
      }
      if (mockState.scannerNextStep) {
        return mockState.scannerNextStep();
      }
      return { analysis: null, boardStep: null };
    }
    appearances(): readonly unknown[] {
      return [];
    }
  }
  class MockPipeline {
    setSpatial(): void {
      mockState.spatialAttachedCount += 1;
    }
    async analyze() {
      return {
        frame: { width: 64, height: 64 },
        boxes: [],
        timings: { analyzeMs: 1 },
      };
    }
  }
  return {
    CardAppearanceScanner: MockScanner,
    Pipeline: MockPipeline,
    HAND_CLASS: 2,
    UNIVERSAL_MODEL_PROFILE: "universal-v0.24",
    UNIVERSAL_MODEL_PROFILE_V020: "universal-v0.20",
    configureOrt: () => {},
    createModelSessionCache: () => ({ detectors: new Map(), embedders: new Map() }),
    groupsByKey: (ids: readonly string[]) => ids.map((id) => [id]),
    packArtOrigin: () => null,
    parseBankBinary: () => ({ ids: ["CARD-1"], dim: 256, vectors: new Float32Array(256) }),
    parseCatalog: (raw: { cards: Array<{ id: string; name: string }> }) => ({ cards: raw.cards }),
    sha256HexWebCrypto: async (buf: ArrayBuffer) => {
      const len = buf.byteLength;
      if (len === VALID_DETECTOR_BYTES) {
        mockState.shaCheckCount += 1;
        if (mockState.corruptFirstDetectorSha && mockState.shaCheckCount === 1) {
          return "0".repeat(64);
        }
        return VALID_DETECTOR_SHA;
      }
      if (len === VALID_RECOGNIZER_BYTES) return VALID_RECOGNIZER_SHA;
      return sha256Hex(new Uint8Array(buf));
    },
    validatePackManifest: (raw: Record<string, unknown>) => ({ ok: true, manifest: raw, issues: [] }),
    validatePackCatalog: async (_bytes: Uint8Array, ref: { cardCount?: number }) => ({
      issues: [],
      cardIds: new Set(["RIFTBOUND-1", "POKEMON-1", "MTG-1", "LORCANA-1", "CARD-1"].slice(0, ref.cardCount ? 5 : 5)),
    }),
    validatePackBankBytes: async () => [],
    validatePackSpatialBytes: async (bytes: Uint8Array, ref: { spatialSha256?: string; spatialBytes?: number }) => {
      if (ref.spatialBytes !== undefined && bytes.byteLength !== ref.spatialBytes) {
        return [{ code: "bytes_mismatch", path: "spatial.bin", message: "spatial.bin size mismatch" }];
      }
      if (ref.spatialSha256 && sha256Hex(bytes) !== ref.spatialSha256) {
        return [{ code: "sha256_mismatch", path: "spatial.bin", message: "spatial.bin SHA-256 mismatch" }];
      }
      return [];
    },
    buildBrowserPack: async () => {
      mockState.buildEmbedCallCount += 1;
      if (mockState.embedderShouldThrowWebGpu && mockState.buildEmbedCallCount === 1) {
        throw new Error("WebGPU device lost during embed");
      }
      const spatialBytes = mockState.buildReturnsSpatial ? new Uint8Array([0x43, 0x56, 0x53, 0x50, 0x41, 0x54, 0x00, 0x02]) : null;
      const pack = makePackManifest("custom-pack");
      if (spatialBytes) {
        const bank = pack.manifest.banks[0] as Record<string, unknown>;
        bank.spatialPath = "spatial.bin";
        bank.spatialSha256 = sha256Hex(spatialBytes);
        bank.spatialBytes = spatialBytes.byteLength;
      }
      return {
        manifest: pack.manifest,
        catalogBytes: pack.catBytes,
        bankBytes: pack.bankBytes,
        spatialBytes,
        zipBytes: new Uint8Array([0x50, 0x4b, 0x05, 0x06]),
      };
    },
    buildZipBytes: () => new Uint8Array([0x50, 0x4b, 0x05, 0x06]),
  };
});

vi.mock("@tabletopcv/core/experimental", async () => {
  const actual = await vi.importActual<typeof import("@tabletopcv/core/experimental")>("@tabletopcv/core/experimental");
  class MockBoardGraph {
    reset(): void {}
  }
  class MockSpatialStage {}
  return {
    ...actual,
    BoardGraph: MockBoardGraph,
    DEFAULT_SPATIAL_CONFIG: {},
    SpatialStage: MockSpatialStage,
    parseSpatialIndex: (bytes: Uint8Array) => ({ totalBytes: bytes.byteLength }),
    quadTiltDeg: () => 0,
    LazyRangeSpatialIndex: {
      async open(url: string, options: { fetchFn?: typeof fetch } = {}) {
        const fetchFn = options.fetchFn ?? fetch;
        const controller = new AbortController();
        const res = await fetchFn(url, {
          headers: { Range: "bytes=0-65535" },
          signal: controller.signal,
        });
        if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        return { totalBytes: buf.byteLength };
      },
    },
  };
});

vi.mock("@tabletopcv/core/internal", () => {
  class MockDetector {
    readonly ep: string;
    constructor(ep: string) {
      this.ep = ep;
    }
    static async create(_bytes: Uint8Array, _settings: unknown, providers: readonly string[]) {
      mockState.detectorCreateCount += 1;
      return new MockDetector(providers[0] ?? "wasm");
    }
    async release(): Promise<void> {}
  }
  class MockEmbedder {
    readonly ep: string;
    readonly spatialShape = { gridH: 16, gridW: 16, channels: 384 };
    constructor(ep: string) {
      this.ep = ep;
    }
    static async create(_bytes: Uint8Array, _settings: unknown, providers: readonly string[]) {
      mockState.embedderCreateCount += 1;
      return new MockEmbedder(providers[0] ?? "wasm");
    }
    async release(): Promise<void> {}
  }
  return {
    Detector: MockDetector,
    Embedder: MockEmbedder,
    PACK_LIMITS: {
      manifestBytes: 256 * 1024,
      catalogBytes: 15 * 1024 * 1024,
      bankBytes: 50 * 1024 * 1024,
      spatialBytes: 40 * 1024 * 1024,
    },
    spatialShapeMismatch: () => null,
    validatePackHttpsUrl: (url: string, path: string) => {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== "https:") return { code: "bad_url", path, message: "must use https://" };
        return null;
      } catch {
        return { code: "bad_url", path, message: "invalid URL" };
      }
    },
  };
});

interface WorkerHarness {
  messages: WorkerToMainMessage[];
  send: (msg: MainToWorkerMessage) => void;
  waitFor: (predicate: (m: WorkerToMainMessage) => boolean, timeoutMs?: number) => Promise<WorkerToMainMessage>;
}

async function bootWorker(opts?: { caches?: unknown; navigator?: unknown }): Promise<WorkerHarness> {
  const messages: WorkerToMainMessage[] = [];
  const listeners = new Set<(event: MessageEvent<MainToWorkerMessage>) => void>();
  const waiters: Array<{
    predicate: (m: WorkerToMainMessage) => boolean;
    resolve: (m: WorkerToMainMessage) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  const fakeSelf = {
    location: { origin: "https://tabletop.cv" },
    addEventListener(type: string, fn: (event: MessageEvent<MainToWorkerMessage>) => void) {
      if (type === "message") listeners.add(fn);
    },
    postMessage(msg: WorkerToMainMessage) {
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i]!;
        if (w.predicate(msg)) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    },
  };

  vi.stubGlobal("self", fakeSelf);
  vi.stubGlobal("navigator", opts?.navigator ?? {});
  vi.stubGlobal("caches", opts?.caches);
  await import("../studio/studio-worker.js");

  return {
    messages,
    send(msg: MainToWorkerMessage) {
      const ev = { data: msg } as MessageEvent<MainToWorkerMessage>;
      for (const fn of listeners) fn(ev);
    },
    waitFor(predicate, timeoutMs = 2000) {
      const hit = messages.find(predicate);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for worker message. Saw: ${JSON.stringify(messages.map((m) => ({ type: m.type, token: "sessionToken" in m ? m.sessionToken : undefined })))}`));
        }, timeoutMs);
        waiters.push({ predicate, resolve, reject, timer });
      });
    },
  };
}

describe("studio-worker", () => {
  beforeEach(() => {
    vi.resetModules();
    resetMockState();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("isolates caller aborts on shared recognizer download and fans progress out to later callers", async () => {
    const riftbound = makePackManifest("riftbound");
    const pokemon = makePackManifest("pokemon");
    const recognizerStarted = deferred<void>();
    const recognizerRelease = deferred<void>();
    let recognizerFetchCount = 0;
    let recognizerFirstAborted = false;

    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("riftbound-pack.json")) {
        return new Promise<Response>((_res, rej) => {
          if (init?.signal?.aborted) {
            rej(abortErr("manifest aborted"));
            return;
          }
          init?.signal?.addEventListener("abort", () => rej(abortErr("manifest aborted")), { once: true });
        });
      }
      if (url.endsWith("pokemon-pack.json")) {
        return new Response(JSON.stringify(pokemon.manifest), { status: 200 });
      }
      if (url.includes("/pokemon/catalog.json")) {
        return new Response(new Uint8Array(pokemon.catBytes), { status: 200 });
      }
      if (url.includes("/pokemon/bank.bin")) {
        return new Response(new Uint8Array(pokemon.bankBytes), { status: 200 });
      }
      if (url.includes("/riftbound/catalog.json")) {
        return new Response(new Uint8Array(riftbound.catBytes), { status: 200 });
      }
      if (url.includes("/riftbound/bank.bin")) {
        return new Response(new Uint8Array(riftbound.bankBytes), { status: 200 });
      }
      if (url === VALID_DETECTOR_URL) {
        return new Response(new Uint8Array(VALID_DETECTOR_BYTES), { status: 200 });
      }
      if (url.endsWith("recognizer.onnx")) {
        recognizerFetchCount += 1;
        const callNum = recognizerFetchCount;
        if (callNum === 1) {
          init?.signal?.addEventListener("abort", () => {
            recognizerFirstAborted = true;
          }, { once: true });
          recognizerStarted.resolve();
          // Simulate a fetch whose underlying body/reader does not settle until after caller 2 joins.
          await recognizerRelease.promise;
          if (init?.signal?.aborted) throw abortErr("recognizer aborted");
        }
        return makeStreamingBytesResponse(new Uint8Array(VALID_RECOGNIZER_BYTES), {
          headers: { "Content-Length": String(VALID_RECOGNIZER_BYTES) },
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    vi.stubGlobal("fetch", fakeFetch);

    const w = await bootWorker();
    w.send({
      type: "ensureEngine",
      requestId: 1,
      sessionToken: 1,
      target: { kind: "remote", key: "riftbound" },
      boostLines: [],
    });
    await recognizerStarted.promise;

    // Immediately switch to pokemon: manifest aborts right away, so token 2 enters ensureEmbedder
    // while token 1's recognizer.onnx promise is still in flight.
    w.send({
      type: "ensureEngine",
      requestId: 2,
      sessionToken: 2,
      target: { kind: "remote", key: "pokemon" },
      boostLines: [],
    });

    const res1 = await w.waitFor((m) => "requestId" in m && m.requestId === 1 && m.type !== "progress");
    expect(res1.type).toBe("stale");
    // Give token 2 a microtask turn to attach to the in-flight recognizer before releasing fetch 1.
    await new Promise((r) => setTimeout(r, 20));
    recognizerRelease.resolve();

    const res2 = await w.waitFor((m) => "requestId" in m && m.requestId === 2 && m.type !== "progress");
    expect(res2.type).toBe("engineReady");
    // Caller 1 was the sole waiter when cancelled, so SharedInFlight aborts and removes the
    // cancelled entry synchronously; caller 2 starts fresh and completes cleanly with progress.
    expect(recognizerFirstAborted).toBe(true);
    expect(recognizerFetchCount).toBe(2);
    const token2Progress = w.messages.filter((m) => m.type === "progress" && m.sessionToken === 2);
    expect(token2Progress.length).toBeGreaterThan(0);
  });

  it("aborts older in-flight ensureEngine when analyzeImage or pushFrame arrives with newer sessionToken", async () => {
    const riftbound = makePackManifest("riftbound");
    const pokemon = makePackManifest("pokemon");
    let riftboundManifestAborted = false;
    const riftboundStarted = deferred<void>();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("riftbound-pack.json")) {
          riftboundStarted.resolve();
          return new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                riftboundManifestAborted = true;
                rej(abortErr("manifest aborted"));
              },
              { once: true },
            );
          });
        }
        if (url.endsWith("pokemon-pack.json")) return new Response(JSON.stringify(pokemon.manifest), { status: 200 });
        if (url.includes("/pokemon/catalog.json")) return new Response(new Uint8Array(pokemon.catBytes), { status: 200 });
        if (url.includes("/pokemon/bank.bin")) return new Response(new Uint8Array(pokemon.bankBytes), { status: 200 });
        if (url.includes("/riftbound/catalog.json")) return new Response(new Uint8Array(riftbound.catBytes), { status: 200 });
        if (url.includes("/riftbound/bank.bin")) return new Response(new Uint8Array(riftbound.bankBytes), { status: 200 });
        if (url === VALID_DETECTOR_URL) return new Response(new Uint8Array(VALID_DETECTOR_BYTES), { status: 200 });
        if (url.endsWith("recognizer.onnx")) return new Response(new Uint8Array(VALID_RECOGNIZER_BYTES), { status: 200 });
        throw new Error(`Unexpected URL ${url}`);
      }),
    );

    const w = await bootWorker();
    w.send({
      type: "ensureEngine",
      requestId: 1,
      sessionToken: 1,
      target: { kind: "remote", key: "riftbound" },
      boostLines: [],
    });
    await riftboundStarted.promise;

    w.send({
      type: "analyzeImage",
      requestId: 2,
      sessionToken: 2,
      target: { kind: "remote", key: "pokemon" },
      width: 4,
      height: 4,
      rgba: new ArrayBuffer(64),
      boostLines: [],
    });
    const res1 = await w.waitFor((m) => "requestId" in m && m.requestId === 1 && m.type !== "progress", 1000);
    const res2 = await w.waitFor((m) => "requestId" in m && m.requestId === 2 && m.type !== "progress", 1000);
    expect(riftboundManifestAborted).toBe(true);
    expect(res1.type).toBe("stale");
    expect(res2.type).toBe("imageResult");
  });

  it("ignores stale resetScanner without cancelling an active pushFrame", async () => {
    const riftbound = makePackManifest("riftbound");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("riftbound-pack.json")) return new Response(JSON.stringify(riftbound.manifest), { status: 200 });
        if (url.includes("/catalog.json")) return new Response(new Uint8Array(riftbound.catBytes), { status: 200 });
        if (url.includes("/bank.bin")) return new Response(new Uint8Array(riftbound.bankBytes), { status: 200 });
        if (url === VALID_DETECTOR_URL) return new Response(new Uint8Array(VALID_DETECTOR_BYTES), { status: 200 });
        if (url.endsWith("recognizer.onnx")) return new Response(new Uint8Array(VALID_RECOGNIZER_BYTES), { status: 200 });
        throw new Error(`Unexpected URL ${url}`);
      }),
    );

    const w = await bootWorker();
    w.send({
      type: "ensureEngine",
      requestId: 1,
      sessionToken: 2,
      target: { kind: "remote", key: "riftbound" },
      boostLines: [],
    });
    const ready = await w.waitFor((m) => "requestId" in m && m.requestId === 1 && m.type === "engineReady");
    expect(ready.type).toBe("engineReady");

    mockState.scannerPushStarted = deferred<void>();
    mockState.scannerPushGate = deferred<void>();
    w.send({
      type: "pushFrame",
      requestId: 2,
      sessionToken: 2,
      target: { kind: "remote", key: "riftbound" },
      width: 4,
      height: 4,
      rgba: new ArrayBuffer(64),
      tSec: 0,
      boostLines: [],
    });
    await mockState.scannerPushStarted.promise;

    // Stale resetScanner (token 1 < 2) must be ignored completely, both synchronously and in workQueue.
    w.send({ type: "resetScanner", sessionToken: 1, clearEngine: true });
    mockState.scannerPushGate.resolve();
    const pushReply = await w.waitFor((m) => "requestId" in m && m.requestId === 2 && m.type !== "progress");
    await new Promise((r) => setTimeout(r, 20));
    expect(pushReply.type).toBe("frameResult");
    expect(mockState.scannerResetDuringPush).toBe(false);
    expect(mockState.scannerResetCalls).toBe(0);
  });

  it("serializes valid resetScanner inside workQueue after an active pushFrame settles", async () => {
    const riftbound = makePackManifest("riftbound");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("riftbound-pack.json")) return new Response(JSON.stringify(riftbound.manifest), { status: 200 });
        if (url.includes("/catalog.json")) return new Response(new Uint8Array(riftbound.catBytes), { status: 200 });
        if (url.includes("/bank.bin")) return new Response(new Uint8Array(riftbound.bankBytes), { status: 200 });
        if (url === VALID_DETECTOR_URL) return new Response(new Uint8Array(VALID_DETECTOR_BYTES), { status: 200 });
        if (url.endsWith("recognizer.onnx")) return new Response(new Uint8Array(VALID_RECOGNIZER_BYTES), { status: 200 });
        throw new Error(`Unexpected URL ${url}`);
      }),
    );

    const w = await bootWorker();
    w.send({
      type: "ensureEngine",
      requestId: 1,
      sessionToken: 2,
      target: { kind: "remote", key: "riftbound" },
      boostLines: [],
    });
    const ready = await w.waitFor((m) => "requestId" in m && m.requestId === 1 && m.type === "engineReady");
    expect(ready.type).toBe("engineReady");

    mockState.scannerPushStarted = deferred<void>();
    mockState.scannerPushGate = deferred<void>();
    w.send({
      type: "pushFrame",
      requestId: 2,
      sessionToken: 2,
      target: { kind: "remote", key: "riftbound" },
      width: 4,
      height: 4,
      rgba: new ArrayBuffer(64),
      tSec: 0,
      boostLines: [],
    });
    await mockState.scannerPushStarted.promise;

    // Valid resetScanner (token 3 >= 2) must wait until scanner.push finishes.
    w.send({ type: "resetScanner", sessionToken: 3, clearEngine: true });
    expect(mockState.scannerResetDuringPush).toBe(false);
    expect(mockState.scannerResetCalls).toBe(0);

    mockState.scannerPushGate.resolve();
    const pushReply = await w.waitFor((m) => "requestId" in m && m.requestId === 2 && m.type !== "progress");
    await new Promise((r) => setTimeout(r, 20));
    expect(pushReply.type).toBe("stale");
    expect(mockState.scannerResetDuringPush).toBe(false);
    expect(mockState.scannerResetCalls).toBe(1);
  });

  it("falls back to base vector matching when spatial.bin times out internally with AbortError", async () => {
    const spatialUrl = "https://huggingface.co/test/riftbound/spatial.bin";
    const riftbound = makePackManifest("riftbound", {
      spatial: { url: spatialUrl, bytes: 128, sha256: sha256Hex(new Uint8Array(128)) },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("riftbound-pack.json")) return new Response(JSON.stringify(riftbound.manifest), { status: 200 });
        if (url.includes("/riftbound/catalog.json")) return new Response(new Uint8Array(riftbound.catBytes), { status: 200 });
        if (url.includes("/riftbound/bank.bin")) return new Response(new Uint8Array(riftbound.bankBytes), { status: 200 });
        if (url === VALID_DETECTOR_URL) return new Response(new Uint8Array(VALID_DETECTOR_BYTES), { status: 200 });
        if (url.endsWith("recognizer.onnx")) return new Response(new Uint8Array(VALID_RECOGNIZER_BYTES), { status: 200 });
        if (url === spatialUrl) {
          throw new DOMException("aborted", "AbortError");
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );

    const w = await bootWorker();
    w.send({
      type: "ensureEngine",
      requestId: 1,
      sessionToken: 1,
      target: { kind: "remote", key: "riftbound" },
      boostLines: [],
    });
    const res = await w.waitFor((m) => "requestId" in m && m.requestId === 1 && m.type !== "progress", 1000);
    expect(res.type).toBe("engineReady");
  });

  it("aborts in-flight spatial.bin requests when superseded and caps 200 OK spatial fallback bytes", async () => {
    const spatialUrl = "https://huggingface.co/test/riftbound/spatial.bin";
    const riftbound = makePackManifest("riftbound", {
      spatial: { url: spatialUrl, bytes: 128, sha256: sha256Hex(new Uint8Array(128)) },
    });
    const pokemon = makePackManifest("pokemon");
    const spatialStarted = deferred<void>();
    let spatialAborted = false;
    let oversizedCancelled = false;

    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("riftbound-pack.json")) return new Response(JSON.stringify(riftbound.manifest), { status: 200 });
      if (url.includes("/riftbound/catalog.json")) return new Response(new Uint8Array(riftbound.catBytes), { status: 200 });
      if (url.includes("/riftbound/bank.bin")) return new Response(new Uint8Array(riftbound.bankBytes), { status: 200 });
      if (url.endsWith("pokemon-pack.json")) return new Response(JSON.stringify(pokemon.manifest), { status: 200 });
      if (url.includes("/pokemon/catalog.json")) return new Response(new Uint8Array(pokemon.catBytes), { status: 200 });
      if (url.includes("/pokemon/bank.bin")) return new Response(new Uint8Array(pokemon.bankBytes), { status: 200 });
      if (url === VALID_DETECTOR_URL) return new Response(new Uint8Array(VALID_DETECTOR_BYTES), { status: 200 });
      if (url.endsWith("recognizer.onnx")) return new Response(new Uint8Array(VALID_RECOGNIZER_BYTES), { status: 200 });
      if (url === spatialUrl) {
        if (mockState.spatialFetchBehavior) {
          return mockState.spatialFetchBehavior(url, init);
        }
        spatialStarted.resolve();
        return new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              spatialAborted = true;
              rej(abortErr("spatial aborted"));
            },
            { once: true },
          );
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    vi.stubGlobal("fetch", fakeFetch);

    const w = await bootWorker();
    w.send({
      type: "ensureEngine",
      requestId: 1,
      sessionToken: 1,
      target: { kind: "remote", key: "riftbound" },
      boostLines: [],
    });
    await spatialStarted.promise;

    // Supersede with pokemon; spatial.bin must abort promptly instead of waiting 15 s.
    w.send({
      type: "ensureEngine",
      requestId: 2,
      sessionToken: 2,
      target: { kind: "remote", key: "pokemon" },
      boostLines: [],
    });
    const res2 = await w.waitFor((m) => "requestId" in m && m.requestId === 2 && m.type !== "progress", 1000);
    expect(res2.type).toBe("engineReady");
    expect(spatialAborted).toBe(true);

    // Oversized 200 OK spatial fallback without Content-Length must cancel stream at byte cap.
    mockState.spatialFetchBehavior = async () => {
      let emitted = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          emitted += 128;
          if (emitted > 4096) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(128));
        },
        cancel() {
          oversizedCancelled = true;
        },
      });
      return new Response(body, { status: 200 });
    };
    w.send({
      type: "ensureEngine",
      requestId: 3,
      sessionToken: 3,
      target: { kind: "remote", key: "riftbound" },
      boostLines: [],
    });
    const res3 = await w.waitFor((m) => "requestId" in m && m.requestId === 3 && m.type !== "progress", 1000);
    expect(res3.type).toBe("engineReady");
    expect(oversizedCancelled).toBe(true);
  });

  it("evicts corrupt CacheStorage entries when SHA-256 verification fails", async () => {
    const deleteMock = vi.fn(async () => true);
    const corrupt = new Uint8Array(VALID_DETECTOR_BYTES).fill(0xaa);
    const fakeCaches = {
      async open() {
        return {
          async match() {
            return new Response(corrupt, { status: 200 });
          },
          delete: deleteMock,
          async put() {},
        };
      },
    };
    // Force sha256 mismatch on the first detector hash check (the cached copy), then succeed.
    mockState.corruptFirstDetectorSha = true;

    const riftbound = makePackManifest("riftbound");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("riftbound-pack.json")) return new Response(JSON.stringify(riftbound.manifest), { status: 200 });
        if (url.includes("/catalog.json")) return new Response(new Uint8Array(riftbound.catBytes), { status: 200 });
        if (url.includes("/bank.bin")) return new Response(new Uint8Array(riftbound.bankBytes), { status: 200 });
        if (url === VALID_DETECTOR_URL) return new Response(new Uint8Array(VALID_DETECTOR_BYTES), { status: 200 });
        if (url.endsWith("recognizer.onnx")) return new Response(new Uint8Array(VALID_RECOGNIZER_BYTES), { status: 200 });
        throw new Error(`Unexpected URL ${url}`);
      }),
    );

    const w = await bootWorker({ caches: fakeCaches });
    w.send({
      type: "ensureEngine",
      requestId: 1,
      sessionToken: 1,
      target: { kind: "remote", key: "riftbound" },
      boostLines: [],
    });
    await w.waitFor((m) => "requestId" in m && m.requestId === 1 && m.type !== "progress");
    expect(deleteMock).toHaveBeenCalledWith(VALID_DETECTOR_URL);
  });

  it("prunes superseded detector.onnx on warm cache hit, keeps active weights, and prunes once across release", async () => {
    const store = new Map<string, Uint8Array>([
      [LEGACY_DETECTOR_URL, new Uint8Array([1, 2, 3, 4])],
      [VALID_DETECTOR_URL, new Uint8Array(VALID_DETECTOR_BYTES)],
      [VALID_RECOGNIZER_URL, new Uint8Array(VALID_RECOGNIZER_BYTES)],
    ]);
    const openedCaches: string[] = [];
    const deleteMock = vi.fn(async (url: string) => store.delete(url));
    const fakeCaches = {
      async open(name: string) {
        openedCaches.push(name);
        return {
          async match(url: string) {
            const bytes = store.get(url);
            return bytes ? new Response(new Uint8Array(bytes), { status: 200 }) : undefined;
          },
          delete: deleteMock,
          async put(url: string, res: Response) {
            store.set(url, new Uint8Array(await res.arrayBuffer()));
          },
        };
      },
    };

    const riftbound = makePackManifest("riftbound");
    const pokemon = makePackManifest("pokemon");
    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        fetchedUrls.push(url);
        if (url.endsWith("riftbound-pack.json")) return new Response(JSON.stringify(riftbound.manifest), { status: 200 });
        if (url.includes("/riftbound/catalog.json")) return new Response(new Uint8Array(riftbound.catBytes), { status: 200 });
        if (url.includes("/riftbound/bank.bin")) return new Response(new Uint8Array(riftbound.bankBytes), { status: 200 });
        if (url.endsWith("pokemon-pack.json")) return new Response(JSON.stringify(pokemon.manifest), { status: 200 });
        if (url.includes("/pokemon/catalog.json")) return new Response(new Uint8Array(pokemon.catBytes), { status: 200 });
        if (url.includes("/pokemon/bank.bin")) return new Response(new Uint8Array(pokemon.bankBytes), { status: 200 });
        throw new Error(`Unexpected network fetch ${url}`);
      }),
    );

    const w = await bootWorker({ caches: fakeCaches });
    w.send({
      type: "ensureEngine",
      requestId: 1,
      sessionToken: 1,
      target: { kind: "remote", key: "riftbound" },
      boostLines: [],
    });
    const ready1 = await w.waitFor((m) => "requestId" in m && m.requestId === 1 && m.type !== "progress");
    expect(ready1.type).toBe("engineReady");
    expect(fetchedUrls).not.toContain(VALID_DETECTOR_URL);
    expect(fetchedUrls).not.toContain(VALID_RECOGNIZER_URL);
    expect(openedCaches.length).toBeGreaterThan(0);
    expect(openedCaches.every((name) => name === "tabletopcv-studio-v1")).toBe(true);
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).toHaveBeenCalledWith(LEGACY_DETECTOR_URL);
    expect(store.has(LEGACY_DETECTOR_URL)).toBe(false);
    expect(store.has(VALID_DETECTOR_URL)).toBe(true);
    expect(store.has(VALID_RECOGNIZER_URL)).toBe(true);
    expect(mockState.detectorCreateCount).toBe(1);

    // Releasing clears cachedDetector so the next ensureEngine re-enters ensureDetector(),
    // confirming the once-per-worker pruning guard skips redundant CacheStorage deletes.
    w.send({ type: "release" });
    w.send({
      type: "ensureEngine",
      requestId: 2,
      sessionToken: 2,
      target: { kind: "remote", key: "pokemon" },
      boostLines: [],
    });
    const ready2 = await w.waitFor((m) => "requestId" in m && m.requestId === 2 && m.type !== "progress");
    expect(ready2.type).toBe("engineReady");
    expect(mockState.detectorCreateCount).toBe(2);
    expect(deleteMock).toHaveBeenCalledTimes(1);
  });

  it("ignores caches.open errors during CacheStorage pruning", async () => {
    const riftbound = makePackManifest("riftbound");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("riftbound-pack.json")) return new Response(JSON.stringify(riftbound.manifest), { status: 200 });
        if (url.includes("/riftbound/catalog.json")) return new Response(new Uint8Array(riftbound.catBytes), { status: 200 });
        if (url.includes("/riftbound/bank.bin")) return new Response(new Uint8Array(riftbound.bankBytes), { status: 200 });
        if (url === VALID_DETECTOR_URL) return new Response(new Uint8Array(VALID_DETECTOR_BYTES), { status: 200 });
        if (url === VALID_RECOGNIZER_URL) return new Response(new Uint8Array(VALID_RECOGNIZER_BYTES), { status: 200 });
        throw new Error(`Unexpected URL ${url}`);
      }),
    );

    const w = await bootWorker({
      caches: {
        open() {
          return Promise.reject(new DOMException("Blocked", "SecurityError"));
        },
      },
    });
    w.send({
      type: "ensureEngine",
      requestId: 1,
      sessionToken: 1,
      target: { kind: "remote", key: "riftbound" },
      boostLines: [],
    });
    expect((await w.waitFor((m) => "requestId" in m && m.requestId === 1 && m.type !== "progress")).type).toBe(
      "engineReady",
    );
  });

  it("ignores synchronous cache.delete throws during CacheStorage pruning", async () => {
    const riftbound = makePackManifest("riftbound");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("riftbound-pack.json")) return new Response(JSON.stringify(riftbound.manifest), { status: 200 });
        if (url.includes("/riftbound/catalog.json")) return new Response(new Uint8Array(riftbound.catBytes), { status: 200 });
        if (url.includes("/riftbound/bank.bin")) return new Response(new Uint8Array(riftbound.bankBytes), { status: 200 });
        if (url === VALID_DETECTOR_URL) return new Response(new Uint8Array(VALID_DETECTOR_BYTES), { status: 200 });
        if (url === VALID_RECOGNIZER_URL) return new Response(new Uint8Array(VALID_RECOGNIZER_BYTES), { status: 200 });
        throw new Error(`Unexpected URL ${url}`);
      }),
    );

    const w = await bootWorker({
      caches: {
        async open() {
          return {
            async match() {
              return undefined;
            },
            delete() {
              throw new Error("Quota error");
            },
            async put() {},
          };
        },
      },
    });
    w.send({
      type: "ensureEngine",
      requestId: 1,
      sessionToken: 1,
      target: { kind: "remote", key: "riftbound" },
      boostLines: [],
    });
    expect((await w.waitFor((m) => "requestId" in m && m.requestId === 1 && m.type !== "progress")).type).toBe(
      "engineReady",
    );
  });

  it("retains superseded detector.onnx in CacheStorage when Quad-S v3.3 download fails", async () => {
    const riftbound = makePackManifest("riftbound");
    const store = new Map<string, Uint8Array>([[LEGACY_DETECTOR_URL, new Uint8Array([9, 8, 7])]]);
    const deleteMock = vi.fn(async (url: string) => store.delete(url));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("riftbound-pack.json")) return new Response(JSON.stringify(riftbound.manifest), { status: 200 });
        if (url.includes("/riftbound/catalog.json")) return new Response(new Uint8Array(riftbound.catBytes), { status: 200 });
        if (url.includes("/riftbound/bank.bin")) return new Response(new Uint8Array(riftbound.bankBytes), { status: 200 });
        if (url === VALID_DETECTOR_URL) return new Response("upstream error", { status: 500 });
        if (url === VALID_RECOGNIZER_URL) return new Response(new Uint8Array(VALID_RECOGNIZER_BYTES), { status: 200 });
        throw new Error(`Unexpected URL ${url}`);
      }),
    );

    const w = await bootWorker({
      caches: {
        async open() {
          return {
            async match(url: string) {
              const bytes = store.get(url);
              return bytes ? new Response(new Uint8Array(bytes), { status: 200 }) : undefined;
            },
            delete: deleteMock,
            async put() {},
          };
        },
      },
    });
    w.send({
      type: "ensureEngine",
      requestId: 1,
      sessionToken: 1,
      target: { kind: "remote", key: "riftbound" },
      boostLines: [],
    });
    const errRes = await w.waitFor((m) => "requestId" in m && m.requestId === 1 && m.type !== "progress");
    expect(errRes.type).toBe("error");
    expect(deleteMock).not.toHaveBeenCalledWith(LEGACY_DETECTOR_URL);
    expect(store.has(LEGACY_DETECTOR_URL)).toBe(true);
  });

  it("evicts remote bundles past LRU limit 2, falls back to WASM on build error, and surfaces hosted-zip exceptions", async () => {
    const packs = {
      riftbound: makePackManifest("riftbound"),
      pokemon: makePackManifest("pokemon"),
      mtg: makePackManifest("mtg"),
    };
    const manifestFetches: Record<string, number> = { riftbound: 0, pokemon: 0, mtg: 0 };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        for (const [key, pack] of Object.entries(packs)) {
          if (url.endsWith(`${key}-pack.json`)) {
            manifestFetches[key] = (manifestFetches[key] ?? 0) + 1;
            return new Response(JSON.stringify(pack.manifest), { status: 200 });
          }
          if (url.includes(`/${key}/catalog.json`)) return new Response(new Uint8Array(pack.catBytes), { status: 200 });
          if (url.includes(`/${key}/bank.bin`)) return new Response(new Uint8Array(pack.bankBytes), { status: 200 });
        }
        if (url === VALID_DETECTOR_URL) return new Response(new Uint8Array(VALID_DETECTOR_BYTES), { status: 200 });
        if (url.endsWith("recognizer.onnx")) return new Response(new Uint8Array(VALID_RECOGNIZER_BYTES), { status: 200 });
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    // Simulate WebGPU device availability so buildPackStart tries WebGPU first and falls back to WASM.
    mockState.embedderShouldThrowWebGpu = true;

    const w = await bootWorker({ navigator: { gpu: { requestAdapter: async () => ({}) } } });
    for (const [idx, key] of (["riftbound", "pokemon", "mtg", "mtg", "riftbound"] as const).entries()) {
      const reqId = idx + 1;
      w.send({
        type: "ensureEngine",
        requestId: reqId,
        sessionToken: reqId,
        target: { kind: "remote", key },
        boostLines: [],
      });
      const res = await w.waitFor((m) => "requestId" in m && m.requestId === reqId && m.type !== "progress");
      expect(res.type).toBe("engineReady");
    }
    // LRU max 2 kept pokemon & mtg, evicted riftbound after mtg loaded.
    expect(manifestFetches.mtg).toBe(1);
    expect(manifestFetches.riftbound).toBe(2);

    // WebGPU embedding error retries cleanly on WASM.
    w.send({
      type: "buildPackStart",
      requestId: 10,
      buildToken: 1,
      spec: { packId: "custom", displayName: "Custom", shortName: "Custom", cardFormat: "standard", twitchCategories: [] },
      itemsMeta: [{ id: "C1", name: "Card 1" }],
    });
    const built = await w.waitFor((m) => "requestId" in m && m.requestId === 10 && m.type !== "progress");
    expect(built.type).toBe("buildPackDone");
    expect(mockState.buildEmbedCallCount).toBe(2);

    // Throwing inside buildHostedZip emits hostedZipError instead of crashing the worker.
    const helpers = await import("../studio/studio-helpers.js");
    const zipSpy = vi.spyOn(helpers, "buildHostedPackZipFromLocal").mockImplementationOnce(() => {
      throw new Error("boom in hosted zip");
    });
    w.send({ type: "buildHostedZip", requestId: 11, baseUrl: "https://you.github.io/pack/" });
    const zipErr = await w.waitFor((m) => "requestId" in m && m.requestId === 11);
    expect(zipErr.type).toBe("hostedZipError");
    if (zipErr.type === "hostedZipError") {
      expect(zipErr.message).toContain("boom in hosted zip");
    }
    zipSpy.mockRestore();
  });

  it("streams TableStateV2 play-by-play events, updates layouts mid-session, and resets on scanner reset", async () => {
    const riftbound = makePackManifest("riftbound");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("riftbound-pack.json")) return new Response(JSON.stringify(riftbound.manifest), { status: 200 });
        if (url.includes("/riftbound/catalog.json")) return new Response(new Uint8Array(riftbound.catBytes), { status: 200 });
        if (url.includes("/riftbound/bank.bin")) return new Response(new Uint8Array(riftbound.bankBytes), { status: 200 });
        if (url === VALID_DETECTOR_URL) return new Response(new Uint8Array(VALID_DETECTOR_BYTES), { status: 200 });
        if (url === VALID_RECOGNIZER_URL) return new Response(new Uint8Array(VALID_RECOGNIZER_BYTES), { status: 200 });
        throw new Error(`Unexpected URL ${url}`);
      }),
    );

    const uprightQuad: readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]] = [
      [100, 100],
      [200, 100],
      [200, 240],
      [100, 240],
    ];
    let frameIdx = 0;
    mockState.scannerNextStep = () => {
      const idx = frameIdx++;
      return {
        analysis: {
          frame: { width: 1000, height: 600 },
          boxes: [
            {
              cls: 2,
              score: 0.9,
              box: [80, 90, 140, 160],
              quad: null,
              face: null,
            },
          ],
          timings: { analyzeMs: 5 },
        },
        boardStep: {
          frameIndex: idx,
          tSec: idx * 0.5,
          discontinuity: false,
          tracks: [
            {
              trackId: "t1",
              cls: 0,
              state: "VISIBLE",
              confirmed: true,
              lockedCardId: "RIFTBOUND-1",
              lockedName: "Riftbound One",
              lockedIdentity: "Riftbound One",
              lockConfidence: 0.92,
              box: [100, 100, 100, 140],
              settledBox: [100, 100, 100, 140],
              quad: uprightQuad,
              settledQuad: uprightQuad,
              observedLook: 0,
              observedMatchesLock: true,
              occludedBy: [],
              occlusionReasons: [],
              provenance: "observed",
            },
          ],
          byDetIndex: new Map(),
          removedTracks: [],
        },
      };
    };

    const w = await bootWorker();
    w.send({
      type: "pushFrame",
      requestId: 1,
      sessionToken: 1,
      target: { kind: "remote", key: "riftbound" },
      width: 1000,
      height: 600,
      rgba: new ArrayBuffer(16),
      tSec: 0,
      boostLines: [],
      tableLayout: "2p_lr",
    });
    let firstSessionId = "";
    const res1 = await w.waitFor((m) => "requestId" in m && m.requestId === 1 && m.type !== "progress");
    expect(res1.type).toBe("frameResult");
    if (res1.type === "frameResult") {
      expect(res1.tableLayout).toBe("2p_lr");
      expect(res1.tableSessionId).toMatch(/^studio-[a-z0-9]+-\d+$/);
      firstSessionId = res1.tableSessionId;
      const kinds = res1.newTableEvents.map((e) => e.kind);
      expect(kinds).toContain("table.layout");
      expect(kinds).toContain("card.entered");
      const entered = res1.newTableEvents.find((e) => e.kind === "card.entered");
      expect(entered?.payload.transition).toBe("hand_to_board");
    }

    // Switch layout mid-session and confirm a new table.layout event is returned.
    w.send({
      type: "setTableLayout",
      requestId: 2,
      sessionToken: 1,
      layout: "2p_tb",
    });
    const layoutRes = await w.waitFor((m) => "requestId" in m && m.requestId === 2);
    expect(layoutRes.type).toBe("tableLayoutResult");
    if (layoutRes.type === "tableLayoutResult") {
      expect(layoutRes.layout).toBe("2p_tb");
      expect(layoutRes.newTableEvents).toHaveLength(1);
      expect(layoutRes.newTableEvents[0]!.kind).toBe("table.layout");
    }

    // Reject unknown table layout strings cleanly on both setTableLayout and pushFrame.
    w.send({
      type: "setTableLayout",
      requestId: 3,
      sessionToken: 1,
      layout: "invalid_layout" as never,
    });
    const badLayout = await w.waitFor((m) => "requestId" in m && m.requestId === 3);
    expect(badLayout.type).toBe("error");

    w.send({
      type: "pushFrame",
      requestId: 4,
      sessionToken: 1,
      target: { kind: "remote", key: "riftbound" },
      width: 1000,
      height: 600,
      rgba: new ArrayBuffer(16),
      tSec: 0.5,
      boostLines: [],
      tableLayout: "invalid_layout" as never,
    });
    const badFrameLayout = await w.waitFor((m) => "requestId" in m && m.requestId === 4);
    expect(badFrameLayout.type).toBe("error");

    // Reset scanner advances sessionToken and resets TableStateV2 with a fresh tableSessionId and seq=1.
    w.send({ type: "resetScanner", sessionToken: 2 });

    // Stale setTableLayout from an earlier sessionToken is ignored without mutating currentTableLayout.
    w.send({
      type: "setTableLayout",
      requestId: 5,
      sessionToken: 1,
      layout: "solo",
    });
    const staleLayout = await w.waitFor((m) => "requestId" in m && m.requestId === 5);
    expect(staleLayout.type).toBe("stale");

    // Valid setTableLayout right after resetScanner must see activeTableState === null (no dead-session events).
    w.send({
      type: "setTableLayout",
      requestId: 55,
      sessionToken: 2,
      layout: "2p_tb",
    });
    const postResetLayout = await w.waitFor((m) => "requestId" in m && m.requestId === 55);
    expect(postResetLayout.type).toBe("tableLayoutResult");
    if (postResetLayout.type === "tableLayoutResult") {
      expect(postResetLayout.tableSessionId).toBeNull();
      expect(postResetLayout.newTableEvents).toEqual([]);
    }

    w.send({
      type: "pushFrame",
      requestId: 6,
      sessionToken: 2,
      target: { kind: "remote", key: "riftbound" },
      width: 1000,
      height: 600,
      rgba: new ArrayBuffer(16),
      tSec: 0,
      boostLines: [],
    });
    const resAfterReset = await w.waitFor((m) => "requestId" in m && m.requestId === 6 && m.type !== "progress");
    expect(resAfterReset.type).toBe("frameResult");
    if (resAfterReset.type === "frameResult") {
      expect(resAfterReset.tableSessionId).not.toBe(firstSessionId);
      expect(resAfterReset.tableLayout).toBe("2p_tb");
      expect(resAfterReset.newTableEvents[0]!.seq).toBe(1);
    }
  });

  it("propagates single-pass spatial.bin from buildPackStart to built engine and 4-file hosted ZIP", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === VALID_DETECTOR_URL) return new Response(new Uint8Array(VALID_DETECTOR_BYTES), { status: 200 });
        if (url === VALID_RECOGNIZER_URL) return new Response(new Uint8Array(VALID_RECOGNIZER_BYTES), { status: 200 });
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    mockState.buildReturnsSpatial = true;

    const w = await bootWorker();
    w.send({
      type: "buildPackStart",
      requestId: 20,
      buildToken: 1,
      spec: { packId: "sp-pack", displayName: "Spatial Pack", shortName: "SP", cardFormat: "standard", twitchCategories: [] },
      itemsMeta: [{ id: "C1", name: "Card 1" }],
    });
    const built = await w.waitFor((m) => "requestId" in m && m.requestId === 20 && m.type !== "progress");
    expect(built.type).toBe("buildPackDone");
    if (built.type === "buildPackDone") {
      expect(built.spatialSize).toBe(8);
      expect(built.fileCount).toBe(4);
    }

    // Loading the built pack attaches the in-memory spatial index to the pipeline.
    w.send({
      type: "ensureEngine",
      requestId: 21,
      sessionToken: 1,
      target: { kind: "built" },
      boostLines: [],
    });
    const ready = await w.waitFor((m) => "requestId" in m && m.requestId === 21 && m.type !== "progress");
    expect(ready.type).toBe("engineReady");
    expect(mockState.spatialAttachedCount).toBe(1);

    // Hosted zip export automatically includes spatial.bin as file 4.
    w.send({
      type: "buildHostedZip",
      requestId: 22,
      baseUrl: "https://you.github.io/sp-pack/",
    });
    const hosted = await w.waitFor((m) => "requestId" in m && m.requestId === 22);
    expect(hosted.type).toBe("hostedZipDone");
    if (hosted.type === "hostedZipDone") {
      expect(hosted.fileCount).toBe(4);
    }

    // Local pack registration rejects tampered spatial.bin bytes when manifest pins spatialSha256.
    const localPack = makePackManifest("local-sp");
    const goodSpatial = new Uint8Array([0x43, 0x56, 0x53, 0x50, 0x41, 0x54, 0x00, 0x02]);
    const badSpatial = new Uint8Array([0x43, 0x56, 0x53, 0x50, 0x41, 0x54, 0x00, 0xff]);
    const localBank = localPack.manifest.banks[0] as Record<string, unknown>;
    delete localBank.url;
    localBank.path = "bank.bin";
    localBank.spatialPath = "spatial.bin";
    localBank.spatialSha256 = sha256Hex(goodSpatial);
    localBank.spatialBytes = goodSpatial.byteLength;
    const localCat = localPack.manifest.catalog as Record<string, unknown>;
    delete localCat.url;
    localCat.path = "catalog.json";

    w.send({
      type: "registerLocalPack",
      requestId: 23,
      sessionToken: 2,
      manifestRaw: localPack.manifest as unknown as Record<string, unknown>,
      catBytes: localPack.catBytes.buffer.slice(0),
      bankBytes: localPack.bankBytes.buffer.slice(0),
      spatialBytes: badSpatial.buffer.slice(0),
      boostLines: [],
    });
    const badReg = await w.waitFor((m) => "requestId" in m && m.requestId === 23 && m.type !== "progress");
    expect(badReg.type).toBe("error");

    w.send({
      type: "registerLocalPack",
      requestId: 24,
      sessionToken: 3,
      manifestRaw: localPack.manifest as unknown as Record<string, unknown>,
      catBytes: localPack.catBytes.buffer.slice(0),
      bankBytes: localPack.bankBytes.buffer.slice(0),
      spatialBytes: goodSpatial.buffer.slice(0),
      boostLines: [],
    });
    const okReg = await w.waitFor((m) => "requestId" in m && m.requestId === 24 && m.type !== "progress");
    expect(okReg.type).toBe("packRegistered");
    expect(mockState.spatialAttachedCount).toBe(2);

    // Reject oversized spatial.bin above PACK_LIMITS.spatialBytes before hashing.
    const oversizedSpatial = new ArrayBuffer(40 * 1024 * 1024 + 1);
    w.send({
      type: "registerLocalPack",
      requestId: 25,
      sessionToken: 4,
      manifestRaw: localPack.manifest as unknown as Record<string, unknown>,
      catBytes: localPack.catBytes.buffer.slice(0),
      bankBytes: localPack.bankBytes.buffer.slice(0),
      spatialBytes: oversizedSpatial,
      boostLines: [],
    });
    const overReg = await w.waitFor((m) => "requestId" in m && m.requestId === 25 && m.type !== "progress");
    expect(overReg.type).toBe("error");
    if (overReg.type === "error") {
      expect(overReg.message).toMatch(/exceeds .* cap/i);
    }
  });
});
