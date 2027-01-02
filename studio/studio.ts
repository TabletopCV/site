// SPDX-License-Identifier: Apache-2.0
// TabletopCV Studio (/studio/): 100% browser-local Analyze Workbench + Game Pack Builder.
// All ML inference, pack validation, spatial reranking, BoardGraph tracking, and pack building run
// inside `studio-worker.ts` so the UI thread, pointer events, and video playback stay responsive.

import {
  analysisSize,
  type CardAppearance,
  type PackArtTemplate,
  type Point,
  type Quad,
  resolvePackCardArtUrl,
} from "@tabletopcv/core";
import type { LayoutSuggestion, TableEventV2 } from "@tabletopcv/core/experimental";
import { PACK_LIMITS } from "@tabletopcv/core/internal";
import {
  adaptiveLoopDelayMs,
  appendBoundedTableEvents,
  applyCorrectionsToAppearances,
  applyCorrectionsToBoxes,
  applyCsvCatalogToCards,
  applyJsonCatalogToCards,
  buildHostingCommandSnippets,
  type CardCatalogChoice,
  type CardCorrection,
  collectPackExternalIdKeys,
  computeFastScanPlan,
  computeRecordedPlayByPlay,
  correctedDisplayKeys,
  csvCell,
  cursorForStageHit,
  deriveCardFromFilename,
  displayCardIdLabel,
  findReplayFrameAtTime,
  formatBytes,
  formatCardListText,
  formatFastScanProgress,
  formatPlainDecklistText,
  formatPlayByPlayRows,
  formatShortTime,
  formatTableEventsJsonl,
  formatTimestamp,
  formatYoutubeChapters,
  formatYoutubeTimestamps,
  type GenericCatalogCard,
  groupDecklistEntries,
  groupTimelineEntries,
  hitTestStageBoxes,
  isCustomCardId,
  isStudioTableLayout,
  LIVE_ANALYSIS_WIDTH,
  makeCustomCardId,
  MAX_IMPORTED_CORRECTIONS_BYTES,
  type PackSampleCard,
  parseCsvRows,
  parseDecklistBoostLines,
  parseImportedCorrectionsJson,
  parseSampleReplay,
  type PlayByPlayRow,
  previewArtTemplateForPack,
  reconcileSelectedBoxIndex,
  SAFE_CARD_ID_RE,
  safeHttpsUrl,
  safeMediaUrl,
  type SampleReplayData,
  sanitizeCustomCardName,
  searchCardCatalog,
  serializeCorrectionsForExport,
  shareLinkForHostedBaseUrl,
  slugifyPackId,
  STILL_ANALYSIS_WIDTH,
  STUDIO_TABLE_LAYOUT_LABELS,
  summarizeCorrections,
} from "./studio-helpers.js";
import type {
  BoostSummary,
  BuildPackItemMeta,
  EngineMetadata,
  EngineSummary,
  EngineTarget,
  MainToWorkerMessage,
  RemoteGameKey,
  StudioTableLayout,
  WorkerStageBox,
  WorkerToMainMessage,
} from "./studio-protocol.js";

const DECKLIST_BOOST_DELTA = 0.06;

const REMOTE_GAMES: Readonly<Record<RemoteGameKey, { readonly label: string; readonly countLabel: string }>> = {
  riftbound: { label: "Riftbound", countLabel: "1,534" },
  pokemon: { label: "Pokémon TCG", countLabel: "19,800" },
  mtg: { label: "Magic: The Gathering", countLabel: "54,091" },
  lorcana: { label: "Disney Lorcana", countLabel: "3,515" },
  onepiece: { label: "One Piece", countLabel: "5,880" },
  yugioh: { label: "Yu-Gi-Oh!", countLabel: "14,639" },
};

const GAME_ALIASES: Readonly<Record<string, RemoteGameKey>> = {
  riftbound: "riftbound",
  pokemon: "pokemon",
  mtg: "mtg",
  magic: "mtg",
  lorcana: "lorcana",
  onepiece: "onepiece",
  "one-piece": "onepiece",
  yugioh: "yugioh",
  "yu-gi-oh": "yugioh",
};

const ALLOWED_ART_HOSTS: ReadonlySet<string> = new Set([
  "assets.riftsight.gg",
  "cards.scryfall.io",
  "assets.tcgdex.net",
  "cards.lorcast.io",
  "cdn.kenbunshoku.com",
  "cdn.duelsight.com",
]);

const OPEN_LOCAL_FOLDER_VALUE = "open-local-folder";

interface ResolvedCardArt {
  url: string;
  attribution: string | null;
  attributionUrl: string | null;
  landscape?: boolean;
}

interface SampleCardEntry {
  index: number;
  name: string;
  cardId: string;
  state: "locked" | "held" | "rotated";
  angleDeg: number;
  stateLabel: string;
  thumb: string | null;
  landscape: boolean;
  quad: readonly [Point, Point, Point, Point];
}

interface SampleGameEntry {
  id: RemoteGameKey;
  label: string;
  still: string;
  sampleClip: string | null;
  sampleReplay: string | null;
  width: number;
  height: number;
  defaultCard: number;
  hands: ReadonlyArray<readonly Point[]>;
  cards: SampleCardEntry[];
  thumbsById: Map<string, { url: string; landscape: boolean }>;
}

interface StageBox extends WorkerStageBox {
  sampleThumb: string | null;
  landscape: boolean;
  rawCardId?: string | null;
  corrected?: boolean;
}

interface ActiveEngineMeta {
  key: string;
  label: string;
  cardCount: number;
  ep: string;
  names: Map<string, string>;
  namesEntries: readonly (readonly [string, string])[];
  externalIdsById: Map<string, Record<string, string>>;
  artTemplate: PackArtTemplate | null;
}

interface QueuedCard {
  file: File;
  filename: string;
  id: string;
  name: string;
  externalIds?: Record<string, string>;
}

interface PendingWorkerRequest {
  sessionToken: number;
  resolve: (msg: WorkerToMainMessage) => void;
  reject: (err: Error) => void;
  onProgress?: (message: string, loadedBytes?: number, totalBytes?: number) => void;
}

const byId = <T extends Element>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required element #${id}`);
  return el as unknown as T;
};

// Header & view containers.
const studioTitle = byId<HTMLHeadingElement>("studio-title");
const studioLead = byId<HTMLParagraphElement>("studio-lead");
const studioLiveStatus = byId<HTMLParagraphElement>("studio-live-status");
const panelAnalyze = byId<HTMLElement>("panel-analyze");
const panelBuild = byId<HTMLElement>("panel-build");
const btnOpenBuild = byId<HTMLButtonElement>("btn-open-build");
const btnBackAnalyze = byId<HTMLButtonElement>("btn-back-analyze");

// Source bar DOM.
const gameSelect = byId<HTMLSelectElement>("analyze-game");
const optBuiltPack = byId<HTMLOptionElement>("opt-built-pack");
const optLocalPack = byId<HTMLOptionElement>("opt-local-pack");
const sourceSegment = byId<HTMLDivElement>("source-segment");
const btnSrcSample = byId<HTMLButtonElement>("src-sample");
const srcSampleLabel = byId<HTMLSpanElement>("src-sample-label");
const btnSrcUpload = byId<HTMLButtonElement>("src-upload");
const btnSrcWebcam = byId<HTMLButtonElement>("src-webcam");
const mediaInput = byId<HTMLInputElement>("media-input");
const localPackInput = byId<HTMLInputElement>("local-pack-input");

// Stage & overlays DOM.
const analyzeStage = byId<HTMLDivElement>("analyze-stage");
const stageChip = byId<HTMLSpanElement>("stage-chip");
const stageChipDot = byId<HTMLElement>("stage-chip-dot");
const stageChipText = byId<HTMLSpanElement>("stage-chip-text");
const stageEmptyDrop = byId<HTMLDivElement>("stage-empty-drop");
const dropHeading = byId<HTMLHeadingElement>("drop-heading");
const dropSub = byId<HTMLParagraphElement>("drop-sub");
const dropFallbackWrap = byId<HTMLParagraphElement>("drop-fallback-wrap");
const btnTryRiftboundFallback = byId<HTMLButtonElement>("btn-try-riftbound-fallback");
const btnWebcamFromDrop = byId<HTMLButtonElement>("btn-webcam-from-drop");
const dropDownloadNote = byId<HTMLParagraphElement>("drop-download-note");
const stageEmptyWebcam = byId<HTMLDivElement>("stage-empty-webcam");
const btnWebcamStart = byId<HTMLButtonElement>("btn-webcam-start");
const webcamDownloadNote = byId<HTMLParagraphElement>("webcam-download-note");
const stageEmptyPack = byId<HTMLDivElement>("stage-empty-pack");
const btnBuildFromPack = byId<HTMLButtonElement>("btn-build-from-pack");
const stageLoading = byId<HTMLDivElement>("stage-loading");
const loadingTitle = byId<HTMLHeadingElement>("loading-title");
const loadingSub = byId<HTMLParagraphElement>("loading-sub");
const loadingProgress = byId<HTMLDivElement>("loading-progress");
const loadingProgressFill = byId<HTMLSpanElement>("loading-progress-fill");
const loadingDetail = byId<HTMLSpanElement>("loading-detail");
const btnLoadingCancel = byId<HTMLButtonElement>("btn-loading-cancel");

// Active media & hover DOM.
const analyzeMediaWrap = byId<HTMLDivElement>("analyze-media-wrap");
const analyzeImg = byId<HTMLImageElement>("analyze-img");
const analyzeVideo = byId<HTMLVideoElement>("analyze-video");
const analyzeCanvas = byId<HTMLCanvasElement>("analyze-canvas");
const hoverPill = byId<HTMLDivElement>("analyze-hover-pill");
const hoverPillArtWrap = byId<HTMLDivElement>("hover-pill-art-wrap");
const hoverPillArt = byId<HTMLImageElement>("hover-pill-art");
const hoverPillName = byId<HTMLElement>("hover-pill-name");
const hoverPillMeta = byId<HTMLSpanElement>("hover-pill-meta");
const hoverPillAttr = byId<HTMLSpanElement>("hover-pill-attr");

// Transport, webcam bar, caption DOM.
const stageTransport = byId<HTMLDivElement>("stage-transport");
const btnPlayPause = byId<HTMLButtonElement>("btn-play-pause");
const icoPlay = byId<SVGElement>("ico-play");
const icoPause = byId<SVGElement>("ico-pause");
const stageTimecodeCur = byId<HTMLSpanElement>("stage-timecode-cur");
const stageTimecodeDur = byId<HTMLSpanElement>("stage-timecode-dur");
const stageTicks = byId<HTMLDivElement>("stage-ticks");
const stageScrubber = byId<HTMLInputElement>("stage-scrubber");
const toggleAllBoxes = byId<HTMLInputElement>("toggle-all-boxes");
const stageMediaBar = byId<HTMLDivElement>("stage-media-bar");
const toggleAllBoxesAlt = byId<HTMLInputElement>("toggle-all-boxes-alt");
const btnWebcamPause = byId<HTMLButtonElement>("btn-webcam-pause");
const btnWebcamMirror = byId<HTMLButtonElement>("btn-webcam-mirror");
const btnWebcamStop = byId<HTMLButtonElement>("btn-webcam-stop");
const stageFastScan = byId<HTMLDivElement>("stage-fast-scan");
const btnFastScan = byId<HTMLButtonElement>("btn-fast-scan");
const btnFastScanLabel = byId<HTMLSpanElement>("btn-fast-scan-label");
const fastScanStatus = byId<HTMLSpanElement>("fast-scan-status");
const fastScanProgress = byId<HTMLProgressElement>("fast-scan-progress");
const stageCaption = byId<HTMLDivElement>("stage-caption");
const stageCaptionText = byId<HTMLSpanElement>("stage-caption-text");
const btnRunLive = byId<HTMLButtonElement>("btn-run-live");
const btnAnalyzeClear = byId<HTMLButtonElement>("btn-analyze-clear");
const analyzeError = byId<HTMLParagraphElement>("analyze-error");

// Unified right-panel DOM.
const resultPanel = byId<HTMLDivElement>("result-panel");
const whatYouGetPanel = byId<HTMLDivElement>("what-you-get-panel");
const tabTimeline = byId<HTMLButtonElement>("tab-timeline");
const tabDecklist = byId<HTMLButtonElement>("tab-decklist");
const tabOnscreen = byId<HTMLButtonElement>("tab-onscreen");
const decklistCountEl = byId<HTMLElement>("decklist-count");
const detectedCountEl = byId<HTMLElement>("detected-count");
const panelTimeline = byId<HTMLDivElement>("panel-timeline");
const panelDecklist = byId<HTMLDivElement>("panel-decklist");
const panelOnscreen = byId<HTMLDivElement>("panel-onscreen");
const selectedCardEmpty = byId<HTMLDivElement>("selected-card-empty");
const selectedCardBody = byId<HTMLDivElement>("selected-card-body");
const selectedArtFrame = byId<HTMLDivElement>("selected-art-frame");
const selectedArtImg = byId<HTMLImageElement>("selected-art-img");
const selectedArtPlaceholder = byId<HTMLDivElement>("selected-art-placeholder");
const selectedArtFallbackName = byId<HTMLElement>("selected-art-fallback-name");
const selectedArtFallbackId = byId<HTMLSpanElement>("selected-art-fallback-id");
const selectedCardName = byId<HTMLElement>("selected-card-name");
const selectedCardMeta = byId<HTMLSpanElement>("selected-card-meta");
const selectedCardAttr = byId<HTMLAnchorElement>("selected-card-attr");
const selectedStateBadge = byId<HTMLSpanElement>("selected-state-badge");
const cardFixSummaryBar = byId<HTMLDivElement>("card-fix-summary-bar");
const cardFixSummaryText = byId<HTMLSpanElement>("card-fix-summary-text");
const btnFixUndo = byId<HTMLButtonElement>("btn-fix-undo");
const btnFixReset = byId<HTMLButtonElement>("btn-fix-reset");
const btnFixCard = byId<HTMLButtonElement>("btn-fix-card");
const btnRevertCard = byId<HTMLButtonElement>("btn-revert-card");
const cardFixEditor = byId<HTMLDivElement>("card-fix-editor");
const cardFixLabel = byId<HTMLLabelElement>("card-fix-label");
const cardFixInput = byId<HTMLInputElement>("card-fix-input");
const cardFixHint = byId<HTMLParagraphElement>("card-fix-hint");
const cardFixResults = byId<HTMLUListElement>("card-fix-results");
const btnDismissCard = byId<HTMLButtonElement>("btn-dismiss-card");
const btnFixCancel = byId<HTMLButtonElement>("btn-fix-cancel");
const timelineControls = byId<HTMLDivElement>("timeline-controls");
const btnTimelineAppearances = byId<HTMLButtonElement>("btn-timeline-appearances");
const btnTimelinePlaybyplay = byId<HTMLButtonElement>("btn-timeline-playbyplay");
const playbyplayCountEl = byId<HTMLElement>("playbyplay-count");
const tableLayoutSelect = byId<HTMLSelectElement>("table-layout-select");
const layoutSuggestionBar = byId<HTMLDivElement>("layout-suggestion-bar");
const layoutSuggestionText = byId<HTMLSpanElement>("layout-suggestion-text");
const btnApplyLayoutSuggestion = byId<HTMLButtonElement>("btn-apply-layout-suggestion");
const btnDismissLayoutSuggestion = byId<HTMLButtonElement>("btn-dismiss-layout-suggestion");
const timelineEmpty = byId<HTMLParagraphElement>("timeline-empty");
const timelineList = byId<HTMLOListElement>("timeline-list");
const playbyplayEmpty = byId<HTMLParagraphElement>("playbyplay-empty");
const playbyplayList = byId<HTMLOListElement>("playbyplay-list");
const decklistEmpty = byId<HTMLParagraphElement>("decklist-empty");
const decklistList = byId<HTMLOListElement>("decklist-list");
const detectedEmpty = byId<HTMLParagraphElement>("detected-empty");
const detectedList = byId<HTMLOListElement>("detected-list");
const decklistBoostBadge = byId<HTMLSpanElement>("decklist-boost-badge");
const decklistBoostInput = byId<HTMLTextAreaElement>("decklist-boost-input");
const btnBoostApply = byId<HTMLButtonElement>("btn-boost-apply");
const btnBoostClear = byId<HTMLButtonElement>("btn-boost-clear");
const decklistBoostStatus = byId<HTMLParagraphElement>("decklist-boost-status");
const btnCopyPrimary = byId<HTMLButtonElement>("btn-copy-primary");
const btnCopyPrimaryLabel = byId<HTMLSpanElement>("btn-copy-primary-label");
const exportTsModeWrap = byId<HTMLDivElement>("export-ts-mode-wrap");
const btnTsChapters = byId<HTMLButtonElement>("btn-ts-chapters");
const btnTsIndex = byId<HTMLButtonElement>("btn-ts-index");
const exportHint = byId<HTMLParagraphElement>("export-hint");
const btnExportCsv = byId<HTMLButtonElement>("btn-export-csv");
const btnExportJson = byId<HTMLButtonElement>("btn-export-json");
const btnExportJsonl = byId<HTMLButtonElement>("btn-export-jsonl");
const btnImportFixes = byId<HTMLButtonElement>("btn-import-fixes");
const fixesJsonInput = byId<HTMLInputElement>("fixes-json-input");
const exportNote = byId<HTMLParagraphElement>("export-note");

// Build DOM.
const buildDrop = byId<HTMLDivElement>("build-drop");
const cardFolderInput = byId<HTMLInputElement>("card-folder-input");
const cardFilesInput = byId<HTMLInputElement>("card-files-input");
const csvMapInput = byId<HTMLInputElement>("csv-map-input");
const jsonMapInput = byId<HTMLInputElement>("json-map-input");
const mappingStatus = byId<HTMLParagraphElement>("mapping-status");
const queuedCount = byId<HTMLSpanElement>("queued-count");
const queuedEmpty = byId<HTMLParagraphElement>("queued-empty");
const queuedList = byId<HTMLUListElement>("queued-list");
const packDisplayName = byId<HTMLInputElement>("pack-display-name");
const packShortName = byId<HTMLInputElement>("pack-short-name");
const packFormat = byId<HTMLSelectElement>("pack-format");
const packTwitchCat = byId<HTMLInputElement>("pack-twitch-cat");
const btnBuildPack = byId<HTMLButtonElement>("btn-build-pack");
const btnBuildCancel = byId<HTMLButtonElement>("btn-build-cancel");
const buildProgressWrap = byId<HTMLDivElement>("build-progress-wrap");
const buildProgressBar = byId<HTMLDivElement>("build-progress-bar");
const buildProgressFill = byId<HTMLDivElement>("build-progress-fill");
const buildProgressText = byId<HTMLParagraphElement>("build-progress-text");
const buildError = byId<HTMLParagraphElement>("build-error");
const buildReceipt = byId<HTMLDivElement>("build-receipt");
const receiptPackId = byId<HTMLElement>("receipt-pack-id");
const receiptCardCount = byId<HTMLElement>("receipt-card-count");
const receiptBankSize = byId<HTMLElement>("receipt-bank-size");
const receiptSpatialRow = byId<HTMLDivElement>("receipt-spatial-row");
const receiptSpatialSize = byId<HTMLElement>("receipt-spatial-size");
const receiptSha = byId<HTMLElement>("receipt-sha");
const btnTestAnalyze = byId<HTMLButtonElement>("btn-test-analyze");
const btnDownloadZip = byId<HTMLButtonElement>("btn-download-zip");
const hostPackDisclosure = byId<HTMLDetailsElement>("host-pack-disclosure");
const packHostHint = byId<HTMLParagraphElement>("pack-host-hint");
const packHostUrl = byId<HTMLInputElement>("pack-host-url");
const packHostStepUpload = byId<HTMLLIElement>("pack-host-step-upload");
const packHostArtTemplate = byId<HTMLInputElement>("pack-host-art-template");
const packHostArtChips = byId<HTMLDivElement>("pack-host-art-chips");
const packHostArtPreview = byId<HTMLDivElement>("pack-host-art-preview");
const packHostArtStatus = byId<HTMLSpanElement>("pack-host-art-status");
const btnArtPreviewNext = byId<HTMLButtonElement>("btn-art-preview-next");
const packHostArtCard = byId<HTMLParagraphElement>("pack-host-art-card");
const packHostArtUrl = byId<HTMLElement>("pack-host-art-url");
const packHostArtTestLink = byId<HTMLAnchorElement>("pack-host-art-test-link");
const packHostArtAttribution = byId<HTMLInputElement>("pack-host-art-attribution");
const packHostError = byId<HTMLParagraphElement>("pack-host-error");
const btnDownloadHostedZip = byId<HTMLButtonElement>("btn-download-hosted-zip");
const packHostShareBox = byId<HTMLDivElement>("pack-host-share-box");
const packHostShareUrl = byId<HTMLElement>("pack-host-share-url");
const btnCopyShareUrl = byId<HTMLButtonElement>("btn-copy-share-url");
const packHostResult = byId<HTMLDivElement>("pack-host-result");
const packHostCmdBox = byId<HTMLDivElement>("pack-host-cmd-box");
const packHostCmdLabel = byId<HTMLParagraphElement>("pack-host-cmd-label");
const packHostCmd = byId<HTMLElement>("pack-host-cmd");
const packHostCmdHint = byId<HTMLParagraphElement>("pack-host-cmd-hint");
const btnCopyHostCmd = byId<HTMLButtonElement>("btn-copy-host-cmd");
const packHostManifestUrl = byId<HTMLElement>("pack-host-manifest-url");
const btnCopyHostedUrl = byId<HTMLButtonElement>("btn-copy-hosted-url");

// Worker state.
let studioWorker: Worker | null = null;
let nextRequestId = 1;
const pendingRequests = new Map<number, PendingWorkerRequest>();
let engineLoadToken = 0;
let activeEngineMeta: ActiveEngineMeta | null = null;
let modelsLoadedOnce = false;
let hasBuiltPack = false;
let lastBuiltZipBytes: ArrayBuffer | null = null;
let lastBuiltPackId = "";
let lastBuiltHasSpatial = false;
let lastBuiltSampleCards: PackSampleCard[] = [];
let artPreviewSampleIndex = 0;
let activeBuildToken = 0;
let buildFiles: File[] = [];
let buildDecodeDeadline = 0;

// Analyze state.
type SourceMode = "sample" | "upload" | "webcam";
type MediaMode = "none" | "recorded-clip" | "sample-photo" | "image" | "video" | "webcam";
type ResultTab = "timeline" | "decklist" | "onscreen";
type TimelineViewMode = "appearances" | "playbyplay";

let sourceMode: SourceMode = "sample";
let mediaMode: MediaMode = "none";
let activeResultTab: ResultTab = "timeline";
let timelineViewMode: TimelineViewMode = "appearances";
let selectedTableLayout: StudioTableLayout = "unset";
let activeTableSessionId: string | null = null;
let rawTableEvents: TableEventV2[] = [];
const MAX_STUDIO_TABLE_EVENTS = 5000;
let activeLayoutSuggestion: LayoutSuggestion | null = null;
let dismissedLayoutSuggestion: LayoutSuggestion["layout"] | null = null;
let lastPlayByPlaySignature = "";
let lastRealGameValue = "riftbound";
let activeSampleGames = new Map<RemoteGameKey, SampleGameEntry>();
let sampleReplayCache = new Map<RemoteGameKey, SampleReplayData>();
let activeSampleKey: RemoteGameKey | null = null;
let activeRecordedReplay: SampleReplayData | null = null;
let lastRecordedFrameIdx = -1;
let loadingCancelRestoreSample: RemoteGameKey | null = null;

let boostRawLines: string[] = [];
let lastRawStageBoxes: readonly WorkerStageBox[] = [];
let lastSourceStageBoxes: StageBox[] = [];
let lastStageBoxes: StageBox[] = [];
let lastStageFrameSize: { width: number; height: number } | null = null;
let lastRawAppearances: readonly CardAppearance[] = [];
let lastAppearances: readonly CardAppearance[] = [];
let hoveredBoxIdx: number | null = null;
let selectedBoxIdx: number | null = null;
let selectedCardId: string | null = null;
let selectedRawCardId: string | null = null;
let selectedOriginalName = "";
let selectedCardState: "lock" | "rot" | "hold" | "hand" = "lock";
let cardCorrections = new Map<string, CardCorrection>();
let hasUnsavedCardFixes = false;
const cardCorrectionUndoStack: Array<Map<string, CardCorrection>> = [];
const MAX_CORRECTION_UNDO = 50;
let fixTargetRawCardId: string | null = null;
let fixTargetOriginalName = "";
let fixRenderedOptions: Array<
  | { readonly kind: "catalog"; readonly choice: CardCatalogChoice }
  | { readonly kind: "custom"; readonly name: string }
> = [];
let fixActiveOptionIdx = -1;
let seekHighlight: {
  box: { x: number; y: number; width: number; height: number };
  cardId: string;
  name: string | null;
  tSec: number;
} | null = null;
let lastHandPolys: ReadonlyArray<readonly Point[]> = [];
let lastTimelineSignature = "";
const lastStateByCardId = new Map<string, { state: "lock" | "rot" | "hold"; tiltDeg: number }>();

let mediaObjectUrl: string | null = null;
let activeMediaFilename = "";
let webcamStream: MediaStream | null = null;
let webcamStartToken = 0;
let webcamEngineReady = false;
let webcamEngineFailed = false;
let webcamPaused = false;
let webcamMirrored = false;
let userInteracted = false;
let loopTimer: number | null = null;
let loopGeneration = 0;
let consecutiveLoopFailures = 0;
const MAX_CONSECUTIVE_LOOP_FAILURES = 3;
const LONG_CLIP_PROMPT_SEC = 20;
let analyzeInFlight = false;
let fastScanning = false;
let fastScanToken = 0;
let fastScanAbort: AbortController | null = null;
let timestampExportMode: "chapters" | "index" = "chapters";
let lastWebcamStartMs = 0;
let scrubberDragging = false;

let pointerRafId: number | null = null;
let pendingPointer: { clientX: number; clientY: number } | null = null;
let lastPointerPos: { clientX: number; clientY: number } | null = null;

// Build UI state.
let queuedCards: QueuedCard[] = [];
let buildingPack = false;

const offscreenCanvas = document.createElement("canvas");
const offscreenCtx = offscreenCanvas.getContext("2d", { willReadFrequently: true });
const reducedMotionMql = window.matchMedia("(prefers-reduced-motion: reduce)");

// ---- Utilities ---------------------------------------------------------------

function announce(text: string): void {
  studioLiveStatus.textContent = text;
}

function setStageChip(tone: "ready" | "busy" | "error", text: string | null): void {
  if (!text) {
    stageChip.hidden = true;
    return;
  }
  stageChipDot.dataset.tone = tone;
  stageChipText.textContent = text;
  stageChip.hidden = false;
}

function showError(el: HTMLElement, text: string | null): void {
  el.textContent = text ?? "";
  el.hidden = text === null;
}

function isRemoteGame(val: string): val is RemoteGameKey {
  return val in REMOTE_GAMES;
}

function currentGameLabel(): string {
  const val = gameSelect.value;
  if (isRemoteGame(val)) return REMOTE_GAMES[val].label;
  if (val === "built" && optBuiltPack.textContent) return optBuiltPack.textContent.replace(/\s*\(in memory\)$/, "");
  if (val === "local-pack" && optLocalPack.textContent) return optLocalPack.textContent.replace(/\s*\(local folder\)$/, "");
  return "selected game";
}

function currentEngineTarget(): EngineTarget {
  const choice = gameSelect.value;
  if (choice === "built") return { kind: "built" };
  if (choice === "local-pack") return { kind: "local-pack" };
  const key: RemoteGameKey = isRemoteGame(choice) ? choice : "riftbound";
  return { kind: "remote", key };
}

function showOutlinesEnabled(): boolean {
  return toggleAllBoxes.checked;
}

function syncOutlineToggles(checked: boolean): void {
  toggleAllBoxes.checked = checked;
  toggleAllBoxesAlt.checked = checked;
}

function showStageLoading(title: string, sub: string, detail: string, pct: number | null): void {
  loadingTitle.textContent = title;
  loadingSub.textContent = sub;
  loadingDetail.textContent = detail;
  const clamped = pct === null ? 15 : Math.max(4, Math.min(100, Math.round(pct)));
  loadingProgress.setAttribute("aria-valuenow", String(clamped));
  loadingProgressFill.style.width = `${clamped}%`;
  stageLoading.hidden = false;
}

function updateStageLoadingProgress(message: string, loadedBytes?: number, totalBytes?: number): void {
  if (stageLoading.hidden) return;
  if (
    typeof loadedBytes === "number" &&
    typeof totalBytes === "number" &&
    totalBytes > 0 &&
    loadedBytes < totalBytes
  ) {
    const loadedMb = (loadedBytes / (1024 * 1024)).toFixed(1);
    const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
    const pct = Math.max(4, Math.min(95, Math.round((loadedBytes / totalBytes) * 100)));
    loadingProgress.setAttribute("aria-valuenow", String(pct));
    loadingProgressFill.style.width = `${pct}%`;
    loadingDetail.textContent = `${loadedMb} of ${totalMb} MB · one time, then kept on this device`;
  } else {
    loadingProgress.setAttribute("aria-valuenow", "98");
    loadingProgressFill.style.width = "98%";
    loadingDetail.textContent = message;
  }
}

function hideStageLoading(): void {
  stageLoading.hidden = true;
  loadingCancelRestoreSample = null;
}

function updateDownloadFootnotes(): void {
  const readyText = "Card recognizer is ready on this device. Your media never leaves this browser.";
  const coldDrop =
    "First run downloads the card recognizer (31 MB) and this game's card list once. Your file never leaves this device.";
  const coldCam =
    "First run downloads the card recognizer (31 MB) and this game's card list once. Video never leaves this device.";
  dropDownloadNote.textContent = modelsLoadedOnce ? readyText : coldDrop;
  webcamDownloadNote.textContent = modelsLoadedOnce ? readyText : coldCam;
}

function applyEngineMetadata(meta: EngineMetadata): ActiveEngineMeta {
  modelsLoadedOnce = true;
  updateDownloadFootnotes();
  const next: ActiveEngineMeta = {
    key: meta.key,
    label: meta.label,
    cardCount: meta.cardCount,
    ep: meta.ep,
    names: new Map(meta.namesEntries),
    namesEntries: meta.namesEntries,
    externalIdsById: new Map(meta.externalIdsEntries),
    artTemplate: meta.artTemplate,
  };
  activeEngineMeta = next;
  return next;
}

function updateEngineSummary(summary: EngineSummary): void {
  if (activeEngineMeta && activeEngineMeta.key === summary.key) {
    activeEngineMeta.ep = summary.ep;
    activeEngineMeta.cardCount = summary.cardCount;
    activeEngineMeta.label = summary.label;
  }
}

async function yieldToMainThread(): Promise<void> {
  const nav = globalThis as typeof globalThis & {
    scheduler?: { yield?: () => Promise<void> };
  };
  if (nav.scheduler && typeof nav.scheduler.yield === "function") {
    await nav.scheduler.yield();
  } else {
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, 0);
    });
  }
}

function renderBoostSummary(boost: BoostSummary): void {
  if (boost.totalLines === 0) {
    decklistBoostBadge.hidden = true;
    decklistBoostStatus.hidden = true;
    decklistBoostStatus.textContent = "";
    return;
  }
  if (!activeEngineMeta || activeEngineMeta.key !== gameSelect.value) {
    decklistBoostBadge.textContent = `${boost.totalLines} queued`;
    decklistBoostBadge.hidden = false;
    decklistBoostStatus.textContent = `${boost.totalLines} line${boost.totalLines === 1 ? "" : "s"} queued · applies when live recognition runs.`;
    decklistBoostStatus.hidden = false;
    return;
  }
  if (boost.boostedCount > 0) {
    decklistBoostBadge.textContent = `${boost.boostedCount} boosted`;
    decklistBoostBadge.hidden = false;
    decklistBoostStatus.textContent = `Matched ${boost.matchedLines} of ${boost.totalLines} lines · soft boost active.`;
  } else {
    decklistBoostBadge.hidden = true;
    decklistBoostStatus.textContent = `Matched 0 of ${boost.totalLines} lines in ${activeEngineMeta.label}.`;
  }
  decklistBoostStatus.hidden = false;
}

function previewLocalBoost(): void {
  if (boostRawLines.length === 0) {
    renderBoostSummary({ totalLines: 0, matchedLines: 0, boostedCount: 0 });
    return;
  }
  if (!activeEngineMeta || activeEngineMeta.key !== gameSelect.value) {
    renderBoostSummary({ totalLines: boostRawLines.length, matchedLines: 0, boostedCount: 0 });
    return;
  }
  const idLookup = new Map<string, string>();
  const nameLookup = new Map<string, string[]>();
  for (const [id, name] of activeEngineMeta.names) {
    idLookup.set(id.toLowerCase(), id);
    const key = name.trim().toLowerCase();
    if (key) {
      const list = nameLookup.get(key);
      if (list) list.push(id);
      else nameLookup.set(key, [id]);
    }
  }
  const boosted = new Set<string>();
  let matched = 0;
  for (const line of boostRawLines) {
    const key = line.toLowerCase();
    const idHit = idLookup.get(key);
    if (idHit) {
      boosted.add(idHit);
      matched += 1;
      continue;
    }
    const nameHits = nameLookup.get(key);
    if (nameHits && nameHits.length > 0) {
      for (const hitId of nameHits) boosted.add(hitId);
      matched += 1;
    }
  }
  renderBoostSummary({
    totalLines: boostRawLines.length,
    matchedLines: matched,
    boostedCount: boosted.size,
  });
}

function resolveCardArt(
  cardId: string | null,
  sampleHint?: { thumb: string | null; landscape: boolean },
): ResolvedCardArt | null {
  if (!cardId || isCustomCardId(cardId)) return null;
  const choice = gameSelect.value;

  if (activeEngineMeta && activeEngineMeta.key === choice && activeEngineMeta.artTemplate) {
    const ext = activeEngineMeta.externalIdsById.get(cardId);
    const url = resolvePackCardArtUrl(activeEngineMeta.artTemplate, {
      id: cardId,
      ...(ext ? { externalIds: ext } : {}),
    });
    if (url) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === "https:" && ALLOWED_ART_HOSTS.has(parsed.hostname.toLowerCase())) {
          return {
            url: parsed.href,
            attribution: activeEngineMeta.artTemplate.attribution,
            attributionUrl: activeEngineMeta.artTemplate.attributionUrl ?? null,
            landscape: Boolean(sampleHint?.landscape),
          };
        }
      } catch {
        // Ignore unparseable resolved URL.
      }
    }
  }

  if (activeRecordedReplay && activeRecordedReplay.game === choice && activeRecordedReplay.artTemplate) {
    const ext = activeRecordedReplay.externalIds.get(cardId);
    const url = resolvePackCardArtUrl(activeRecordedReplay.artTemplate, {
      id: cardId,
      ...(ext ? { externalIds: ext } : {}),
    });
    if (url) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === "https:" && ALLOWED_ART_HOSTS.has(parsed.hostname.toLowerCase())) {
          return {
            url: parsed.href,
            attribution: activeRecordedReplay.artTemplate.attribution,
            attributionUrl: activeRecordedReplay.artTemplate.attributionUrl ?? null,
            landscape: Boolean(sampleHint?.landscape),
          };
        }
      } catch {
        // Ignore unparseable resolved URL.
      }
    }
  }

  if (activeRecordedReplay && activeRecordedReplay.game === choice) {
    const replayThumb = activeRecordedReplay.thumbs.get(cardId);
    if (replayThumb) {
      return {
        url: replayThumb,
        attribution: null,
        attributionUrl: null,
        landscape: Boolean(sampleHint?.landscape),
      };
    }
  }

  if (sampleHint?.thumb) {
    const safeLocal = safeMediaUrl(sampleHint.thumb);
    if (safeLocal) {
      return {
        url: safeLocal,
        attribution: null,
        attributionUrl: null,
        landscape: sampleHint.landscape,
      };
    }
  }

  const activeSample = activeSampleKey ? activeSampleGames.get(activeSampleKey) : undefined;
  if (choice === activeSampleKey && activeSample?.thumbsById.has(cardId)) {
    const hit = activeSample.thumbsById.get(cardId)!;
    return {
      url: hit.url,
      attribution: null,
      attributionUrl: null,
      landscape: hit.landscape,
    };
  }

  if (choice === "riftbound" && SAFE_CARD_ID_RE.test(cardId)) {
    return {
      url: `https://assets.riftsight.gg/cards/${encodeURIComponent(cardId)}.webp`,
      attribution: "Card art via RiftSight",
      attributionUrl: "https://riftsight.gg",
      landscape: Boolean(sampleHint?.landscape),
    };
  }
  return null;
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function resetStageCursor(): void {
  analyzeMediaWrap.style.cursor = "";
}

function cancelPendingPointer(): void {
  if (pointerRafId !== null) {
    window.cancelAnimationFrame(pointerRafId);
    pointerRafId = null;
  }
  pendingPointer = null;
}

// ---- Source Controls, Empty States & Right Panel Chrome ----------------------

function sampleForCurrentGame(): SampleGameEntry | null {
  const val = gameSelect.value;
  if (!isRemoteGame(val)) return null;
  return activeSampleGames.get(val) ?? null;
}

function syncSourceControls(): void {
  const isOwnFolder = gameSelect.value === OPEN_LOCAL_FOLDER_VALUE;
  sourceSegment.dataset.disabled = String(isOwnFolder);
  const sample = sampleForCurrentGame();
  const hasSample = sample !== null;
  const hasClip = Boolean(sample?.sampleClip);

  btnSrcSample.hidden = !hasSample;
  srcSampleLabel.textContent = hasClip ? "Sample match" : "Sample photo";

  if (!hasSample && sourceMode === "sample") {
    sourceMode = "upload";
  }

  btnSrcSample.setAttribute("aria-pressed", String(!isOwnFolder && sourceMode === "sample"));
  btnSrcUpload.setAttribute("aria-pressed", String(!isOwnFolder && sourceMode === "upload"));
  btnSrcWebcam.setAttribute("aria-pressed", String(!isOwnFolder && sourceMode === "webcam"));

  // Honest game-aware empty-drop copy (never promise a sample for MTG or Lorcana).
  const gameVal = gameSelect.value;
  if (isRemoteGame(gameVal) && !hasSample) {
    const cfg = REMOTE_GAMES[gameVal];
    dropHeading.textContent = `Drop a ${cfg.label} clip or photo`;
    dropSub.textContent = `There is no sample match for ${cfg.label} yet (${cfg.countLabel} cards ready on your device). Drop a file, paste with Cmd+V / Ctrl+V, or hold a card up to your webcam.`;
    dropFallbackWrap.hidden = !activeSampleGames.has("riftbound");
  } else {
    dropHeading.textContent = "Drop a clip or photo";
    dropSub.textContent = "Or paste a screenshot with Cmd+V / Ctrl+V. MP4, WebM, MOV, PNG, JPG, or WebP.";
    dropFallbackWrap.hidden = true;
  }
}

function syncEmptyOverlays(): void {
  const hasMedia = mediaMode !== "none";
  analyzeStage.dataset.empty = String(!hasMedia);
  analyzeStage.dataset.media = mediaMode;
  analyzeMediaWrap.hidden = !hasMedia;
  resultPanel.hidden = !hasMedia;
  whatYouGetPanel.hidden = hasMedia;

  if (hasMedia) {
    stageEmptyDrop.hidden = true;
    stageEmptyWebcam.hidden = true;
    stageEmptyPack.hidden = true;
    return;
  }

  stageChip.hidden = true;
  stageTransport.hidden = true;
  stageMediaBar.hidden = true;
  stageFastScan.hidden = true;
  fastScanProgress.hidden = true;
  fastScanProgress.value = 0;
  fastScanStatus.textContent = "";
  btnFastScan.dataset.scanning = "false";
  btnFastScanLabel.textContent = "Scan full clip";
  stageCaption.hidden = true;
  btnRunLive.hidden = true;
  btnAnalyzeClear.hidden = true;

  const isOwnFolder = gameSelect.value === OPEN_LOCAL_FOLDER_VALUE;
  stageEmptyPack.hidden = !isOwnFolder;
  stageEmptyWebcam.hidden = isOwnFolder || sourceMode !== "webcam";
  stageEmptyDrop.hidden = isOwnFolder || sourceMode === "webcam";
}

function isPhotoMode(): boolean {
  return mediaMode === "sample-photo" || mediaMode === "image";
}

function isLiveMovingMode(): boolean {
  return mediaMode === "video" || mediaMode === "webcam";
}

function isMovingMediaMode(): boolean {
  return mediaMode === "recorded-clip" || mediaMode === "video" || mediaMode === "webcam";
}

function syncImportFixesVisibility(): void {
  btnImportFixes.hidden = mediaMode === "recorded-clip" && cardCorrections.size === 0;
}

function syncTimelineModeUi(): void {
  const moving = isMovingMediaMode();
  timelineControls.hidden = !moving;
  if (!moving && timelineViewMode !== "appearances") {
    timelineViewMode = "appearances";
  }
  const showPlayByPlay = moving && timelineViewMode === "playbyplay";
  btnTimelineAppearances.setAttribute("aria-pressed", String(!showPlayByPlay));
  btnTimelinePlaybyplay.setAttribute("aria-pressed", String(showPlayByPlay));

  if (showPlayByPlay) {
    timelineEmpty.hidden = true;
    timelineList.hidden = true;
    const hasRows = playbyplayList.childElementCount > 0;
    playbyplayEmpty.hidden = hasRows;
    playbyplayList.hidden = !hasRows;
  } else {
    playbyplayEmpty.hidden = true;
    playbyplayList.hidden = true;
    const hasAppearances = lastAppearances.length > 0;
    timelineEmpty.hidden = hasAppearances;
    timelineList.hidden = !hasAppearances;
  }

  renderLayoutSuggestionBar();
}

function setTimelineViewMode(mode: TimelineViewMode): void {
  timelineViewMode = isMovingMediaMode() ? mode : "appearances";
  syncTimelineModeUi();
}

function renderLayoutSuggestionBar(): void {
  const moving = isMovingMediaMode();
  if (
    !moving ||
    selectedTableLayout !== "unset" ||
    !activeLayoutSuggestion ||
    dismissedLayoutSuggestion === activeLayoutSuggestion.layout
  ) {
    layoutSuggestionBar.hidden = true;
    return;
  }
  const label = STUDIO_TABLE_LAYOUT_LABELS[activeLayoutSuggestion.layout];
  const pct = Math.round(activeLayoutSuggestion.overallPurity * 100);
  layoutSuggestionText.textContent = `Looks like ${label} (${pct}% match)`;
  layoutSuggestionBar.hidden = false;
}

function syncExportPrimaryUi(): void {
  const photo = isPhotoMode();
  if (photo || activeResultTab === "onscreen") {
    exportTsModeWrap.hidden = true;
    btnCopyPrimaryLabel.textContent = "Copy card list";
    exportHint.hidden = true;
    return;
  }
  if (activeResultTab === "decklist") {
    exportTsModeWrap.hidden = true;
    btnCopyPrimaryLabel.textContent = "Copy decklist (text)";
    exportHint.textContent = "Paste into Discord, YouTube, or a deckbuilder.";
    exportHint.hidden = false;
    return;
  }
  exportTsModeWrap.hidden = false;
  const chaptersMode = timestampExportMode === "chapters";
  btnTsChapters.setAttribute("aria-pressed", String(chaptersMode));
  btnTsIndex.setAttribute("aria-pressed", String(!chaptersMode));
  btnCopyPrimaryLabel.textContent = chaptersMode ? "Copy YouTube chapters" : "Copy card timestamps";
  exportHint.textContent = chaptersMode
    ? "Paste into your YouTube description (10s+ chapter spacing)."
    : "Paste into a YouTube pinned comment or match notes.";
  exportHint.hidden = false;
}

function syncResultChromeForMedia(): void {
  const photo = isPhotoMode();
  tabTimeline.hidden = photo;
  tabDecklist.hidden = photo;
  tabOnscreen.hidden = false;

  if (photo && activeResultTab !== "onscreen") {
    setResultTab("onscreen");
  } else if (!photo && (mediaMode === "recorded-clip" || mediaMode === "video" || mediaMode === "webcam")) {
    // Keep user's selected tab if valid; default to Timeline when entering moving media.
  }

  btnExportJsonl.hidden = !isMovingMediaMode();
  syncExportPrimaryUi();
  syncImportFixesVisibility();
  syncTimelineModeUi();
  updateExportButtonState();
}

function setResultTab(tab: ResultTab): void {
  const photo = isPhotoMode();
  const effective: ResultTab = photo ? "onscreen" : tab;
  activeResultTab = effective;

  const pairs: readonly [ResultTab, HTMLButtonElement, HTMLDivElement][] = [
    ["timeline", tabTimeline, panelTimeline],
    ["decklist", tabDecklist, panelDecklist],
    ["onscreen", tabOnscreen, panelOnscreen],
  ];
  for (const [id, btn, panel] of pairs) {
    const selected = id === effective;
    btn.setAttribute("aria-selected", String(selected));
    btn.tabIndex = selected ? 0 : -1;
    panel.hidden = !selected;
  }
  syncExportPrimaryUi();
  updateExportButtonState();
}

for (const [id, btn] of [
  ["timeline", tabTimeline],
  ["decklist", tabDecklist],
  ["onscreen", tabOnscreen],
] as const) {
  btn.addEventListener("click", () => setResultTab(id));
  btn.addEventListener("keydown", (event) => {
    const visibleTabs = [tabTimeline, tabDecklist, tabOnscreen].filter((t) => !t.hidden);
    if (visibleTabs.length <= 1) return;
    const cur = visibleTabs.indexOf(btn);
    if (cur < 0) return;
    let nextIdx = -1;
    if (event.key === "ArrowRight") nextIdx = (cur + 1) % visibleTabs.length;
    else if (event.key === "ArrowLeft") nextIdx = (cur - 1 + visibleTabs.length) % visibleTabs.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = visibleTabs.length - 1;
    if (nextIdx >= 0) {
      event.preventDefault();
      const target = visibleTabs[nextIdx]!;
      const targetId: ResultTab =
        target === tabTimeline ? "timeline" : target === tabDecklist ? "decklist" : "onscreen";
      setResultTab(targetId);
      target.focus();
    }
  });
}

// ---- Worker lifecycle --------------------------------------------------------

function postToWorker(msg: MainToWorkerMessage, transfer: Transferable[] = []): void {
  getWorker().postMessage(msg, transfer);
}

function rejectPendingRequests(reason: Error): void {
  for (const [, pending] of pendingRequests) {
    pending.reject(reason);
  }
  pendingRequests.clear();
}

function terminateWorker(): void {
  if (!studioWorker) return;
  const w = studioWorker;
  studioWorker = null;
  activeEngineMeta = null;
  buildFiles = [];
  rejectPendingRequests(new Error("Studio worker terminated."));
  w.terminate();
}

function handleWorkerFailure(worker: Worker, message: string): void {
  if (studioWorker !== worker) return;
  const hadBuiltPack = hasBuiltPack;
  studioWorker = null;
  activeEngineMeta = null;
  webcamEngineReady = false;
  buildFiles = [];
  activeHostedRequestId = null;
  activeTableSessionId = null;
  rawTableEvents = [];
  activeLayoutSuggestion = null;
  dismissedLayoutSuggestion = null;
  lastPlayByPlaySignature = "";
  playbyplayCountEl.textContent = "0";
  playbyplayList.replaceChildren();
  layoutSuggestionBar.hidden = true;
  syncTimelineModeUi();
  updateExportButtonState();
  stopLoop();
  hideStageLoading();
  rejectPendingRequests(new Error(message));
  try {
    worker.terminate();
  } catch {
    // Already terminated.
  }

  // Clear in-memory pack UI whenever the worker dies so no button calls an empty replacement worker.
  if (hadBuiltPack || !optBuiltPack.hidden || !buildReceipt.hidden) {
    hasBuiltPack = false;
    lastBuiltHasSpatial = false;
    lastBuiltSampleCards = [];
    artPreviewSampleIndex = 0;
    optBuiltPack.hidden = true;
    optBuiltPack.textContent = "Built pack (in memory)";
    if (gameSelect.value === "built") {
      gameSelect.value = "riftbound";
      lastRealGameValue = "riftbound";
    }
    buildReceipt.hidden = true;
    receiptSpatialRow.hidden = true;
    updateHostedPackFileCopy(false);
    resetHostedPackUi(true, false);
    renderArtTemplateChips();
    updateArtTemplatePreview();
    btnTestAnalyze.disabled = true;
    btnDownloadHostedZip.disabled = true;
  }

  if (buildingPack) {
    buildingPack = false;
    btnBuildCancel.hidden = true;
    syncBuildButtonLabel();
    showError(buildError, message);
    buildProgressText.textContent = "Build failed.";
  } else if (hadBuiltPack) {
    showError(
      buildError,
      "The background worker restarted and cleared the in-memory pack. Rebuild the pack to test or share it online.",
    );
    buildProgressText.textContent = "Worker restarted. Rebuild the pack to continue.";
  }

  if (mediaMode !== "none") {
    setStageChip("error", "Recognizer stopped");
    showError(analyzeError, message);
  }
}

async function handleBuildNeedPixels(buildToken: number, index: number): Promise<void> {
  if (buildToken !== activeBuildToken || !buildingPack) return;
  const file = buildFiles[index];
  if (!file) {
    if (studioWorker) {
      studioWorker.postMessage({
        type: "buildPackPixelError",
        buildToken,
        index,
        message: `Missing queued image at index ${index}.`,
      } satisfies MainToWorkerMessage);
    }
    return;
  }
  try {
    if (performance.now() >= buildDecodeDeadline) {
      await yieldToMainThread();
      buildDecodeDeadline = performance.now() + 50;
    }
    const decoded = await decodeFileToImageData(file);
    if (buildToken !== activeBuildToken || !buildingPack || !studioWorker) return;
    if (performance.now() >= buildDecodeDeadline) {
      await yieldToMainThread();
      buildDecodeDeadline = performance.now() + 50;
    }
    const rgbaBuf = ownedArrayBuffer(decoded.data);
    studioWorker.postMessage(
      {
        type: "buildPackPixels",
        buildToken,
        index,
        width: decoded.width,
        height: decoded.height,
        rgba: rgbaBuf,
      } satisfies MainToWorkerMessage,
      [rgbaBuf],
    );
  } catch (err) {
    if (buildToken !== activeBuildToken || !studioWorker) return;
    studioWorker.postMessage({
      type: "buildPackPixelError",
      buildToken,
      index,
      message: err instanceof Error ? err.message : String(err),
    } satisfies MainToWorkerMessage);
  }
}

function handleWorkerMessage(msg: WorkerToMainMessage): void {
  if (msg.type === "buildPackNeedPixels") {
    void handleBuildNeedPixels(msg.buildToken, msg.index);
    return;
  }
  if (msg.type === "buildPackStatus") {
    if (msg.buildToken === activeBuildToken && buildingPack) {
      buildProgressText.textContent = msg.message;
    }
    return;
  }
  if (msg.type === "buildPackProgress") {
    if (msg.buildToken === activeBuildToken && buildingPack) {
      const pct = Math.round((msg.done / Math.max(1, msg.total)) * 100);
      buildProgressFill.style.width = `${pct}%`;
      buildProgressBar.setAttribute("aria-valuenow", String(pct));
      buildProgressText.textContent = `Embedded ${msg.done} / ${msg.total} cards (${(msg.elapsedMs / 1000).toFixed(1)}s on ${msg.ep})...`;
    }
    return;
  }
  if (msg.type === "buildPackDone") {
    if (msg.buildToken === activeBuildToken) {
      buildingPack = false;
      btnBuildCancel.hidden = true;
      syncBuildButtonLabel();
      hasBuiltPack = true;
      lastBuiltZipBytes = msg.zipBytes;
      lastBuiltPackId = msg.packId;
      const spatialSize = typeof msg.spatialSize === "number" && msg.spatialSize > 0 ? msg.spatialSize : null;
      lastBuiltHasSpatial = spatialSize !== null;
      const builtExtById = new Map(msg.metadata.externalIdsEntries);
      lastBuiltSampleCards = msg.metadata.namesEntries.map(([id, name]) => {
        const ext = builtExtById.get(id);
        return { id, name, ...(ext ? { externalIds: ext } : {}) };
      });
      artPreviewSampleIndex = 0;
      renderArtTemplateChips();
      updateArtTemplatePreview();
      updateHostedPackFileCopy(lastBuiltHasSpatial);
      optBuiltPack.hidden = false;
      optBuiltPack.textContent = `${msg.displayName} (in memory)`;
      receiptPackId.textContent = msg.packId;
      receiptCardCount.textContent = String(msg.cardCount);
      receiptBankSize.textContent = formatBytes(msg.bankSize + (spatialSize ?? 0));
      if (spatialSize !== null) {
        receiptSpatialSize.textContent = `Included (${formatBytes(spatialSize)})`;
        receiptSpatialRow.hidden = false;
      } else {
        receiptSpatialSize.textContent = "-";
        receiptSpatialRow.hidden = true;
      }
      receiptSha.textContent = msg.sha256.slice(0, 12);
      btnTestAnalyze.disabled = false;
      btnDownloadHostedZip.disabled = false;
      buildReceipt.hidden = false;
      buildProgressText.textContent =
        spatialSize !== null
          ? `Done: ${msg.cardCount} cards + spatial index verified locally.`
          : `Done: ${msg.cardCount} cards verified locally.`;
      if (gameSelect.value === "built") applyEngineMetadata(msg.metadata);
    }
    pendingRequests.delete(msg.requestId);
    return;
  }
  if (msg.type === "buildPackCancelled") {
    if (msg.buildToken === activeBuildToken) {
      buildingPack = false;
      btnBuildCancel.hidden = true;
      syncBuildButtonLabel();
      buildProgressText.textContent = "Build cancelled.";
    }
    pendingRequests.delete(msg.requestId);
    return;
  }
  if (msg.type === "buildPackError") {
    if (msg.buildToken === activeBuildToken) {
      buildingPack = false;
      btnBuildCancel.hidden = true;
      syncBuildButtonLabel();
      showError(buildError, msg.message);
      buildProgressText.textContent = "Build failed.";
    }
    pendingRequests.delete(msg.requestId);
    return;
  }

  if (msg.type === "hostedZipDone" || msg.type === "hostedZipError") {
    if (activeHostedRequestId === msg.requestId) activeHostedRequestId = null;
    const pendingHost = pendingRequests.get(msg.requestId);
    if (!pendingHost) return;
    pendingRequests.delete(msg.requestId);
    if (msg.type === "hostedZipError") {
      pendingHost.reject(new Error(msg.message));
    } else {
      pendingHost.resolve(msg);
    }
    return;
  }

  const pending = pendingRequests.get(msg.requestId);
  if (!pending) return;

  if (msg.type === "progress") {
    if (msg.sessionToken === pending.sessionToken && msg.sessionToken === engineLoadToken) {
      pending.onProgress?.(msg.message, msg.loadedBytes, msg.totalBytes);
    }
    return;
  }

  pendingRequests.delete(msg.requestId);
  if (msg.type === "error") {
    pending.reject(new Error(msg.message));
    return;
  }
  pending.resolve(msg);
}

function getWorker(): Worker {
  if (studioWorker) return studioWorker;
  const worker = new Worker(new URL("./studio-worker.js", import.meta.url), { type: "module" });
  worker.addEventListener("message", (event: MessageEvent<WorkerToMainMessage>) => {
    if (studioWorker !== worker) return;
    handleWorkerMessage(event.data);
  });
  worker.addEventListener("error", (event) => {
    handleWorkerFailure(worker, event.message || "Studio worker failed unexpectedly.");
  });
  worker.addEventListener("messageerror", () => {
    handleWorkerFailure(worker, "Studio worker sent an unreadable message.");
  });
  studioWorker = worker;
  return worker;
}

function sendWorkerRequest<T extends WorkerToMainMessage>(
  msg: MainToWorkerMessage & { readonly requestId: number; readonly sessionToken: number },
  transfer: Transferable[] = [],
  onProgress?: (message: string, loadedBytes?: number, totalBytes?: number) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    pendingRequests.set(msg.requestId, {
      sessionToken: msg.sessionToken,
      resolve: (reply) => resolve(reply as T),
      reject,
      onProgress,
    });
    postToWorker(msg, transfer);
  });
}

function ownedArrayBuffer(view: Uint8ClampedArray | Uint8Array): ArrayBuffer {
  if (view.byteOffset === 0 && view.byteLength === view.buffer.byteLength && view.buffer instanceof ArrayBuffer) {
    return view.buffer;
  }
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}

// ---- Studio View Switching (Analyze vs #build) -------------------------------

function setStudioView(
  view: "analyze" | "build",
  updateHash = true,
  opts?: { suppressAutoSample?: boolean },
): void {
  const isAnalyze = view === "analyze";
  if (!isAnalyze) {
    engineLoadToken += 1;
    webcamStartToken += 1;
    hideStageLoading();
    if (mediaMode !== "none") {
      stopMedia();
    } else if (studioWorker) {
      studioWorker.postMessage({ type: "resetScanner", sessionToken: engineLoadToken } satisfies MainToWorkerMessage);
    }
    studioTitle.textContent = "Build a game pack.";
    studioLead.textContent = "Drop card images, name your game, and build a verified pack right in your browser.";
  } else {
    studioTitle.textContent = "Every card in your match, named and timestamped.";
    studioLead.textContent = "Clip, photo, or webcam in. Timeline, decklist, and YouTube timestamps out.";
  }
  panelAnalyze.hidden = !isAnalyze;
  panelBuild.hidden = isAnalyze;
  if (isAnalyze) {
    if (gameSelect.value === OPEN_LOCAL_FOLDER_VALUE) {
      gameSelect.value = lastRealGameValue;
    }
    syncSourceControls();
    if (mediaMode === "none" && !opts?.suppressAutoSample && sourceMode === "sample") {
      const sample = sampleForCurrentGame();
      if (sample) void openBestSampleForGame(sample.id);
      else syncEmptyOverlays();
    } else {
      syncEmptyOverlays();
    }
  }
  if (updateHash) {
    const nextHash = isAnalyze ? "#analyze" : "#build";
    if (location.hash !== nextHash) history.replaceState(null, "", nextHash);
  }
}

btnOpenBuild.addEventListener("click", () => {
  userInteracted = true;
  setStudioView("build");
});
btnBuildFromPack.addEventListener("click", () => {
  userInteracted = true;
  setStudioView("build");
});
btnBackAnalyze.addEventListener("click", () => setStudioView("analyze"));

window.addEventListener("hashchange", () => {
  if (location.hash === "#build") setStudioView("build", false);
  else if (location.hash === "#analyze") setStudioView("analyze", false);
});

window.addEventListener("blur", () => {
  cancelPendingPointer();
  lastPointerPos = null;
  hoverPill.hidden = true;
  if (hoveredBoxIdx !== null && lastStageFrameSize) {
    hoveredBoxIdx = null;
    drawStageBoxes(lastStageBoxes, lastStageFrameSize.width, lastStageFrameSize.height);
  }
  resetStageCursor();
});

window.addEventListener("beforeunload", (event) => {
  if (hasUnsavedCardFixes && cardCorrections.size > 0) {
    event.preventDefault();
    event.returnValue = "";
  }
});

window.addEventListener("pagehide", () => {
  webcamStartToken += 1;
  stopMedia();
  if (buildingPack && studioWorker) {
    studioWorker.postMessage({ type: "buildPackCancel", buildToken: activeBuildToken } satisfies MainToWorkerMessage);
    buildingPack = false;
  }
  terminateWorker();
});

// ---- Engine Coordination via Worker ------------------------------------------

async function ensureActiveEngine(
  contextLabel: string,
  restoreSampleOnCancel: RemoteGameKey | null = null,
): Promise<ActiveEngineMeta | null> {
  const token = engineLoadToken;
  const choice = gameSelect.value;
  const target = currentEngineTarget();
  const isCurrent = () => token === engineLoadToken && gameSelect.value === choice;
  if (activeEngineMeta && activeEngineMeta.key === choice) return activeEngineMeta;

  showError(analyzeError, null);
  loadingCancelRestoreSample = restoreSampleOnCancel;
  const label = currentGameLabel();
  showStageLoading(
    modelsLoadedOnce ? `Loading ${label}` : "Getting the card recognizer",
    contextLabel,
    modelsLoadedOnce ? `Loading ${label} card index...` : "Starting download (~31 MB one time)...",
    modelsLoadedOnce ? 35 : 8,
  );
  setStageChip("busy", "Loading recognizer...");

  try {
    const sentBoostLines = [...boostRawLines];
    const reply = await sendWorkerRequest<WorkerToMainMessage>(
      {
        type: "ensureEngine",
        requestId: nextRequestId++,
        sessionToken: token,
        target,
        boostLines: sentBoostLines,
      },
      [],
      (message, loadedBytes, totalBytes) => {
        if (isCurrent()) updateStageLoadingProgress(message, loadedBytes, totalBytes);
      },
    );
    if (!isCurrent() || reply.type === "stale") return null;
    if (reply.type !== "engineReady") return null;
    const meta = applyEngineMetadata(reply.metadata);
    const boostChanged =
      sentBoostLines.length !== boostRawLines.length ||
      sentBoostLines.some((line, idx) => line !== boostRawLines[idx]);
    if (boostChanged) {
      previewLocalBoost();
      void sendWorkerRequest<WorkerToMainMessage>({
        type: "setBoost",
        requestId: nextRequestId++,
        sessionToken: token,
        boostLines: boostRawLines,
      })
        .then((boostReply) => {
          if (isCurrent() && boostReply.type === "boostResult") {
            renderBoostSummary(boostReply.boost);
          }
        })
        .catch(() => undefined);
    } else {
      renderBoostSummary(reply.boost);
    }
    hideStageLoading();
    announce(`${meta.label} ready on ${meta.ep}.`);
    return meta;
  } catch (err) {
    if (isCurrent()) hideStageLoading();
    throw err;
  }
}

btnLoadingCancel.addEventListener("click", () => {
  const restoreKey = loadingCancelRestoreSample;
  engineLoadToken += 1;
  webcamStartToken += 1;
  hideStageLoading();
  stopMedia();
  if (restoreKey && activeSampleGames.has(restoreKey)) {
    sourceMode = "sample";
    syncSourceControls();
    void openBestSampleForGame(restoreKey);
  } else {
    syncSourceControls();
    syncEmptyOverlays();
  }
  announce("Loading cancelled.");
});

// ---- Game & Source Switching -------------------------------------------------

gameSelect.addEventListener("change", () => {
  userInteracted = true;
  engineLoadToken += 1;
  const token = engineLoadToken;
  const choice = gameSelect.value;

  if (choice === OPEN_LOCAL_FOLDER_VALUE) {
    stopMedia();
    syncSourceControls();
    syncEmptyOverlays();
    return;
  }

  lastRealGameValue = choice;
  cancelFastScan();
  stopLoop();
  activeEngineMeta = null;
  lastRawStageBoxes = [];
  lastSourceStageBoxes = [];
  lastStageBoxes = [];
  lastHandPolys = [];
  lastStageFrameSize = null;
  lastRawAppearances = [];
  lastAppearances = [];
  hoveredBoxIdx = null;
  selectedBoxIdx = null;
  selectedCardId = null;
  selectedRawCardId = null;
  selectedOriginalName = "";
  seekHighlight = null;
  resetStageCursor();
  resetCardCorrections();
  resetDecklistBoost();
  resetTimelineUi();
  clearCanvas();
  renderDetectedStageList([]);
  resetSelectedCard();
  if (studioWorker) {
    studioWorker.postMessage({ type: "resetScanner", sessionToken: token, clearEngine: true } satisfies MainToWorkerMessage);
  }

  const wasSampleOrEmpty =
    mediaMode === "none" ||
    mediaMode === "recorded-clip" ||
    mediaMode === "sample-photo" ||
    (mediaMode === "video" && activeSampleKey !== null) ||
    (mediaMode === "image" && activeSampleKey !== null);

  if (wasSampleOrEmpty) {
    stopMedia();
    const sample = sampleForCurrentGame();
    if (sample && sourceMode === "sample") {
      syncSourceControls();
      void openBestSampleForGame(sample.id);
    } else if (sample && sourceMode !== "webcam") {
      sourceMode = "sample";
      syncSourceControls();
      void openBestSampleForGame(sample.id);
    } else {
      if (!sample && sourceMode === "sample") sourceMode = "upload";
      syncSourceControls();
      syncEmptyOverlays();
    }
    return;
  }

  syncSourceControls();
  if (mediaMode === "image") {
    void analyzeCurrentImage();
  } else if (mediaMode === "video" || mediaMode === "webcam") {
    void ensureActiveEngine(`Switching to ${currentGameLabel()}...`)
      .then((meta) => {
        if (!meta || token !== engineLoadToken || gameSelect.value !== choice) return;
        updateLiveStageChip(meta.ep);
        if (!analyzeVideo.paused && !analyzeVideo.ended) startVideoLoop();
      })
      .catch((err) => {
        if (token !== engineLoadToken || gameSelect.value !== choice) return;
        setStageChip("error", "Could not load game");
        showError(analyzeError, err instanceof Error ? err.message : String(err));
      });
  }
});

btnSrcSample.addEventListener("click", () => {
  if (gameSelect.value === OPEN_LOCAL_FOLDER_VALUE) return;
  const sample = sampleForCurrentGame();
  if (!sample) return;
  userInteracted = true;
  sourceMode = "sample";
  syncSourceControls();
  void openBestSampleForGame(sample.id);
});

btnSrcUpload.addEventListener("click", () => {
  if (gameSelect.value === OPEN_LOCAL_FOLDER_VALUE) return;
  userInteracted = true;
  sourceMode = "upload";
  stopMedia();
  syncSourceControls();
  syncEmptyOverlays();
});

btnSrcWebcam.addEventListener("click", () => {
  if (gameSelect.value === OPEN_LOCAL_FOLDER_VALUE) return;
  userInteracted = true;
  sourceMode = "webcam";
  stopMedia();
  syncSourceControls();
  syncEmptyOverlays();
});

btnWebcamFromDrop.addEventListener("click", () => {
  userInteracted = true;
  sourceMode = "webcam";
  syncSourceControls();
  void startWebcam();
});

btnTryRiftboundFallback.addEventListener("click", () => {
  if (!activeSampleGames.has("riftbound")) return;
  userInteracted = true;
  gameSelect.value = "riftbound";
  lastRealGameValue = "riftbound";
  sourceMode = "sample";
  syncSourceControls();
  void openBestSampleForGame("riftbound");
});

// Load a local Pack v1 folder into Analyze mode (validated inside the worker).
localPackInput.addEventListener("change", () => {
  void (async () => {
  const files = Array.from(localPackInput.files ?? []);
  localPackInput.value = "";
  if (files.length === 0) return;
  userInteracted = true;
  const startToken = engineLoadToken;
  showError(analyzeError, null);
  try {
    const byName = new Map<string, File>();
    for (const f of files) {
      if (!byName.has(f.name)) byName.set(f.name, f);
    }
    const manifestFile = byName.get("tabletopcv-pack.json");
    if (!manifestFile) throw new Error("Selected folder is missing tabletopcv-pack.json.");
    if (manifestFile.size > PACK_LIMITS.manifestBytes) {
      throw new Error(`tabletopcv-pack.json exceeds ${formatBytes(PACK_LIMITS.manifestBytes)} cap.`);
    }
    const manifestRaw = JSON.parse(await manifestFile.text()) as Record<string, unknown>;
    if (engineLoadToken !== startToken) return;
    if (!manifestRaw || typeof manifestRaw !== "object" || Array.isArray(manifestRaw)) {
      throw new Error("tabletopcv-pack.json must be a JSON object.");
    }
    const catPath = typeof (manifestRaw.catalog as { path?: unknown } | undefined)?.path === "string"
      ? (manifestRaw.catalog as { path: string }).path
      : "catalog.json";
    const banksRaw = Array.isArray(manifestRaw.banks) ? manifestRaw.banks : [];
    const bankCandidates = banksRaw
      .map((b) =>
        b && typeof b === "object"
          ? (b as { path?: unknown; modelProfile?: unknown; spatialPath?: unknown })
          : null,
      )
      .filter((b): b is { path?: unknown; modelProfile?: unknown; spatialPath?: unknown } => b !== null);
    const chosenBank =
      bankCandidates.find((b) => b.modelProfile === "universal-v0.24") ??
      bankCandidates.find((b) => b.modelProfile === "universal-v0.20") ??
      bankCandidates[0];
    const bankPath = typeof chosenBank?.path === "string" ? chosenBank.path : "bank.bin";
    const spatialPath = typeof chosenBank?.spatialPath === "string" ? chosenBank.spatialPath : "spatial.bin";
    const catFile = byName.get(catPath);
    const bankFile = byName.get(bankPath);
    if (!catFile || !bankFile) throw new Error(`Folder must contain ${catPath} and ${bankPath}.`);
    if (catFile.size > PACK_LIMITS.catalogBytes) {
      throw new Error(`${catPath} exceeds ${formatBytes(PACK_LIMITS.catalogBytes)} cap.`);
    }
    if (bankFile.size > PACK_LIMITS.bankBytes) {
      throw new Error(`${bankPath} exceeds ${formatBytes(PACK_LIMITS.bankBytes)} cap.`);
    }
    const spatialFile = byName.get(spatialPath);
    if (spatialFile && spatialFile.size > PACK_LIMITS.spatialBytes) {
      throw new Error(`${spatialPath} exceeds ${formatBytes(PACK_LIMITS.spatialBytes)} cap.`);
    }
    const loadSpatialBuf = spatialFile
      ? spatialFile.arrayBuffer()
      : Promise.resolve<ArrayBuffer | undefined>(undefined);

    const [catBytes, bankBytes, spatialBytes] = await Promise.all([
      catFile.arrayBuffer(),
      bankFile.arrayBuffer(),
      loadSpatialBuf,
    ]);
    if (engineLoadToken !== startToken) return;
    stopMedia();
    engineLoadToken += 1;
    const token = engineLoadToken;
    resetDecklistBoost();
    showStageLoading(
      "Verifying your pack folder",
      "Checking manifest, catalog, and embedding hashes locally.",
      "Verifying pack...",
      25,
    );
    const transfer: Transferable[] = [catBytes, bankBytes];
    if (spatialBytes) transfer.push(spatialBytes);
    const reply = await sendWorkerRequest<WorkerToMainMessage>(
      {
        type: "registerLocalPack",
        requestId: nextRequestId++,
        sessionToken: token,
        manifestRaw,
        catBytes,
        bankBytes,
        ...(spatialBytes ? { spatialBytes } : {}),
        boostLines: boostRawLines,
      },
      transfer,
      (message, loadedBytes, totalBytes) => {
        if (token === engineLoadToken) updateStageLoadingProgress(message, loadedBytes, totalBytes);
      },
    );
    if (token !== engineLoadToken || reply.type === "stale") return;
    if (reply.type !== "packRegistered") return;

    hideStageLoading();
    optLocalPack.hidden = false;
    optLocalPack.textContent = `${reply.label} (local folder)`;
    gameSelect.value = "local-pack";
    lastRealGameValue = "local-pack";
    sourceMode = "upload";
    applyEngineMetadata(reply.metadata);
    syncSourceControls();
    syncEmptyOverlays();
    announce(`${reply.label} loaded with ${reply.cardCount} cards.`);
  } catch (err) {
    hideStageLoading();
    showError(analyzeError, err instanceof Error ? err.message : String(err));
  }
  })();
});

// ---- Frame Capture, Drawing & Hover ------------------------------------------

function captureSourceFrame(
  source: HTMLImageElement | HTMLVideoElement,
  target: { width: number; height: number },
): { rgba: ArrayBuffer; width: number; height: number } | null {
  if (!offscreenCtx) return null;
  offscreenCanvas.width = target.width;
  offscreenCanvas.height = target.height;
  offscreenCtx.drawImage(source, 0, 0, target.width, target.height);
  const img = offscreenCtx.getImageData(0, 0, target.width, target.height);
  return { rgba: ownedArrayBuffer(img.data), width: img.width, height: img.height };
}

function clearCanvas(): void {
  const ctx = analyzeCanvas.getContext("2d");
  if (ctx) ctx.clearRect(0, 0, analyzeCanvas.width, analyzeCanvas.height);
  hoverPill.hidden = true;
}

function mirrorQuadX(rawQuad: Quad, frameW: number): Quad {
  if (mediaMode === "webcam" && webcamMirrored) {
    return [
      [frameW - rawQuad[0][0], rawQuad[0][1]],
      [frameW - rawQuad[1][0], rawQuad[1][1]],
      [frameW - rawQuad[2][0], rawQuad[2][1]],
      [frameW - rawQuad[3][0], rawQuad[3][1]],
    ] satisfies readonly [Point, Point, Point, Point];
  }
  return rawQuad;
}

function materializeStageBoxes(rawBoxes: readonly WorkerStageBox[], frameW: number): StageBox[] {
  return rawBoxes.map((b) => ({
    ...b,
    quad: mirrorQuadX(b.quad, frameW),
    sampleThumb: null,
    landscape: false,
    rawCardId: b.cardId,
    corrected: false,
  }));
}

function applyStageBoxesFromSource(sourceBoxes: StageBox[]): StageBox[] {
  lastSourceStageBoxes = sourceBoxes;
  lastStageBoxes = applyCorrectionsToBoxes(sourceBoxes, cardCorrections);
  return lastStageBoxes;
}

function canonicalStateLabel(state: "lock" | "rot" | "hold" | "hand"): string {
  if (state === "rot") return "Rotated";
  if (state === "hold") return "Covered";
  if (state === "hand") return "Hand";
  return "Locked";
}

function stageBoxesFromSample(sample: SampleGameEntry, w: number, h: number): {
  boxes: StageBox[];
  hands: Point[][];
} {
  const hands: Point[][] = [];
  for (const hand of sample.hands) {
    if (hand.length >= 3) {
      hands.push(hand.map(([nx, ny]) => [nx * w, ny * h] as Point));
    }
  }
  const boxes: StageBox[] = [];
  for (const card of sample.cards) {
    const state: "lock" | "rot" | "hold" =
      card.state === "held" ? "hold" : card.state === "rotated" ? "rot" : "lock";
    const scaledQuad: Quad = [
      [card.quad[0][0] * w, card.quad[0][1] * h],
      [card.quad[1][0] * w, card.quad[1][1] * h],
      [card.quad[2][0] * w, card.quad[2][1] * h],
      [card.quad[3][0] * w, card.quad[3][1] * h],
    ];
    boxes.push({
      quad: scaledQuad,
      state,
      cardId: card.cardId,
      name: card.name,
      confidenceLabel: canonicalStateLabel(state),
      confidencePct: null,
      metaLine: card.cardId,
      tiltDeg: Math.abs(card.angleDeg),
      sampleThumb: card.thumb,
      landscape: card.landscape,
    });
  }
  return { boxes, hands };
}

function stageBoxesFromRecordedFrame(
  replay: SampleReplayData,
  frameIdx: number,
  w: number,
  h: number,
): { boxes: StageBox[]; hands: Point[][] } {
  const frame = replay.frames[frameIdx];
  if (!frame) return { boxes: [], hands: [] };
  const hands: Point[][] = frame.hands.map((poly) => poly.map(([nx, ny]) => [nx * w, ny * h] as Point));
  const boxes: StageBox[] = frame.boxes.map((b) => {
    const scaledQuad: Quad = [
      [b.quad[0][0] * w, b.quad[0][1] * h],
      [b.quad[1][0] * w, b.quad[1][1] * h],
      [b.quad[2][0] * w, b.quad[2][1] * h],
      [b.quad[3][0] * w, b.quad[3][1] * h],
    ];
    return {
      quad: scaledQuad,
      state: b.state,
      cardId: b.cardId,
      name: b.name,
      confidenceLabel: canonicalStateLabel(b.state),
      confidencePct: b.confidencePct > 0 ? b.confidencePct : null,
      metaLine: b.cardId,
      tiltDeg: b.tiltDeg,
      sampleThumb: null,
      landscape: false,
    };
  });
  return { boxes, hands };
}

function drawStageBoxes(boxes: readonly StageBox[], w: number, h: number): void {
  if (analyzeCanvas.width !== w || analyzeCanvas.height !== h) {
    analyzeCanvas.width = w;
    analyzeCanvas.height = h;
  }
  const ctx = analyzeCanvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, w, h);

  const showAll = showOutlinesEnabled();
  const lineScale = Math.max(1.5, Math.min(4, w / 480));

  if (showAll && lastHandPolys.length > 0) {
    for (const poly of lastHandPolys) {
      if (poly.length < 3) continue;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(poly[0]![0], poly[0]![1]);
      for (let i = 1; i < poly.length; i += 1) ctx.lineTo(poly[i]![0], poly[i]![1]);
      ctx.closePath();
      ctx.fillStyle = "rgba(255, 107, 157, 0.16)";
      ctx.fill();
      ctx.strokeStyle = "rgba(8, 7, 12, 0.78)";
      ctx.lineWidth = lineScale * 2.0;
      ctx.stroke();
      ctx.setLineDash([lineScale * 3, lineScale * 2]);
      ctx.strokeStyle = "#FF6B9D";
      ctx.lineWidth = lineScale * 1.0;
      ctx.stroke();
      ctx.restore();
    }
  }

  boxes.forEach((item, idx) => {
    const isHovered = hoveredBoxIdx === idx;
    const isSelected = selectedBoxIdx === idx;
    if (!showAll && !isHovered && !isSelected) return;
    const pts = item.quad;
    if (pts.length < 3) return;

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(pts[0]![0]!, pts[0]![1]!);
    for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i]![0]!, pts[i]![1]!);
    ctx.closePath();

    const color =
      item.state === "lock" ? "#C4B5FD"
      : item.state === "rot" ? "#5CE1E6"
      : "#FF6B9D";

    ctx.strokeStyle = "rgba(8, 7, 12, 0.78)";
    ctx.lineWidth = lineScale * 2.4;
    ctx.lineJoin = "round";
    ctx.stroke();

    if (item.state === "hand") {
      ctx.fillStyle = "rgba(255, 107, 157, 0.16)";
      ctx.setLineDash([lineScale * 3, lineScale * 2]);
      ctx.fill();
    } else if (item.state === "hold") {
      ctx.fillStyle = "rgba(255, 107, 157, 0.08)";
      ctx.setLineDash([lineScale * 4, lineScale * 2.5]);
      ctx.fill();
    } else {
      ctx.fillStyle = item.state === "rot" ? "rgba(92, 225, 230, 0.10)" : "rgba(196, 181, 253, 0.10)";
      ctx.fill();
    }

    ctx.strokeStyle = color;
    ctx.lineWidth = lineScale * (isHovered || isSelected ? 1.45 : 1.0);
    ctx.stroke();

    if (isHovered || isSelected) {
      ctx.setLineDash([]);
      ctx.strokeStyle = "#FFFFFF";
      ctx.lineWidth = lineScale * 0.95;
      ctx.stroke();
    }

    if (item.state !== "hand" && pts.length >= 2) {
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(pts[0]![0]!, pts[0]![1]!);
      ctx.lineTo(pts[1]![0]!, pts[1]![1]!);
      ctx.strokeStyle = color;
      ctx.lineWidth = lineScale * 2.2;
      ctx.lineCap = "round";
      ctx.stroke();
    }

    ctx.restore();
  });

  if (seekHighlight) {
    const b = seekHighlight.box;
    if (b.width > 0 && b.height > 0) {
      const x = b.x * w;
      const y = b.y * h;
      const bw = b.width * w;
      const bh = b.height * h;
      ctx.save();
      ctx.strokeStyle = "rgba(8, 7, 12, 0.8)";
      ctx.lineWidth = lineScale * 3.0;
      ctx.strokeRect(x, y, bw, bh);
      ctx.strokeStyle = "#FFFFFF";
      ctx.lineWidth = lineScale * 1.4;
      ctx.strokeRect(x, y, bw, bh);
      ctx.restore();
    }
  }
}

function applyLandscapeAwareImage(
  imgEl: HTMLImageElement,
  frameEl: HTMLElement,
  art: ResolvedCardArt | null,
  alt: string,
  onVisibility: (visible: boolean) => void,
): void {
  if (!art) {
    delete frameEl.dataset.activeArt;
    frameEl.classList.remove("studio-art-frame--landscape");
    imgEl.onload = null;
    imgEl.onerror = null;
    imgEl.hidden = true;
    imgEl.removeAttribute("src");
    onVisibility(false);
    return;
  }

  const hintedLandscape = Boolean(art.landscape);
  frameEl.dataset.activeArt = art.url;
  frameEl.classList.toggle("studio-art-frame--landscape", hintedLandscape);
  imgEl.alt = alt;

  const syncAspect = () => {
    if (frameEl.dataset.activeArt !== art.url) return;
    const isNaturalLandscape =
      imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0 && imgEl.naturalWidth > imgEl.naturalHeight;
    frameEl.classList.toggle("studio-art-frame--landscape", hintedLandscape || isNaturalLandscape);
    imgEl.hidden = false;
    onVisibility(true);
  };
  imgEl.onload = syncAspect;
  imgEl.onerror = () => {
    if (frameEl.dataset.activeArt !== art.url) return;
    frameEl.classList.remove("studio-art-frame--landscape");
    imgEl.hidden = true;
    onVisibility(false);
  };

  if (imgEl.getAttribute("src") !== art.url) {
    imgEl.src = art.url;
  }
  if (imgEl.complete) {
    if (imgEl.naturalWidth > 0) syncAspect();
    else {
      imgEl.hidden = true;
      onVisibility(false);
    }
  } else {
    imgEl.hidden = false;
    onVisibility(true);
  }
}

function resetSelectedCard(): void {
  closeCardFixEditor({ restoreFocus: false });
  selectedCardId = null;
  selectedRawCardId = null;
  selectedOriginalName = "";
  selectedStateBadge.hidden = true;
  btnFixCard.hidden = true;
  btnRevertCard.hidden = true;
  selectedCardBody.hidden = true;
  selectedCardEmpty.hidden = false;
  applyLandscapeAwareImage(selectedArtImg, selectedArtFrame, null, "", () => {});
  selectedArtPlaceholder.hidden = false;
  selectedCardAttr.hidden = true;
}

function resolveOriginalNameForRawId(rawCardId: string, fallbackName: string): string {
  const existing = cardCorrections.get(rawCardId);
  if (existing) return existing.originalName;
  if (activeEngineMeta && activeEngineMeta.key === gameSelect.value) {
    const metaName = activeEngineMeta.names.get(rawCardId);
    if (metaName) return metaName;
  }
  const rawApp = lastRawAppearances.find((a) => a.cardId === rawCardId);
  if (rawApp?.name) return rawApp.name;
  const rawBox = lastSourceStageBoxes.find((b) => (b.rawCardId ?? b.cardId) === rawCardId);
  if (rawBox?.name) return rawBox.name;
  return fallbackName;
}

function showSelectedCardInfo(info: {
  name: string;
  cardId: string | null;
  rawCardId?: string | null;
  metaLine: string;
  state: "lock" | "rot" | "hold" | "hand";
  sampleThumb?: string | null;
  landscape?: boolean;
  corrected?: boolean;
}): void {
  const rawId = info.rawCardId ?? info.cardId;
  const activeCorr = rawId ? cardCorrections.get(rawId) : undefined;
  const isFixed = Boolean(info.corrected || activeCorr?.kind === "replace");

  if (!cardFixEditor.hidden && rawId !== fixTargetRawCardId) {
    closeCardFixEditor({ restoreFocus: false });
  }

  selectedCardId = info.cardId;
  selectedRawCardId = rawId;
  selectedCardState = info.state;
  selectedOriginalName = rawId ? resolveOriginalNameForRawId(rawId, info.name) : info.name;

  selectedCardEmpty.hidden = true;
  selectedCardBody.hidden = false;
  selectedCardName.textContent = info.name;
  const idDisplay = displayCardIdLabel(info.cardId);
  selectedCardMeta.textContent =
    activeCorr?.kind === "replace"
      ? `${idDisplay} · fixed from ${activeCorr.originalName}`
      : info.metaLine;
  selectedStateBadge.hidden = false;
  selectedStateBadge.dataset.state = isFixed ? "fixed" : info.state;
  selectedStateBadge.textContent = isFixed ? "Fixed" : canonicalStateLabel(info.state);

  const canFix = Boolean(rawId && info.state !== "hand");
  btnFixCard.hidden = !canFix;
  btnFixCard.textContent = isFixed ? "Change" : "Fix card";
  btnRevertCard.hidden = !(canFix && isFixed);

  selectedArtFallbackName.textContent = info.name;
  selectedArtFallbackId.textContent = info.cardId && !isCustomCardId(info.cardId) ? info.cardId : "";

  const art = resolveCardArt(info.cardId, {
    thumb: isFixed ? null : (info.sampleThumb ?? null),
    landscape: Boolean(info.landscape),
  });
  applyLandscapeAwareImage(
    selectedArtImg,
    selectedArtFrame,
    art,
    `${info.name}${info.cardId && !isCustomCardId(info.cardId) ? ` (${info.cardId})` : ""}`,
    (visible) => {
      selectedArtPlaceholder.hidden = visible;
    },
  );

  if (art?.attribution) {
    selectedCardAttr.textContent = art.attribution;
    const safeLink = safeHttpsUrl(art.attributionUrl, 512);
    if (safeLink) {
      selectedCardAttr.href = safeLink;
      selectedCardAttr.hidden = false;
    } else {
      selectedCardAttr.hidden = true;
    }
  } else {
    selectedCardAttr.hidden = true;
  }
}

// ---- 1-Click Card Correction & Undo/Reset ------------------------------------

function pushCorrectionUndoSnapshot(): void {
  cardCorrectionUndoStack.push(new Map(cardCorrections));
  if (cardCorrectionUndoStack.length > MAX_CORRECTION_UNDO) {
    cardCorrectionUndoStack.shift();
  }
}

function setUnsavedCardFixes(dirty: boolean): void {
  hasUnsavedCardFixes = dirty && cardCorrections.size > 0;
  cardFixSummaryBar.dataset.unsavedFixes = String(hasUnsavedCardFixes);
}

function updateCardFixSummaryBar(): void {
  const summary = summarizeCorrections(cardCorrections);
  const hasUndo = cardCorrectionUndoStack.length > 0;
  if (cardCorrections.size === 0) hasUnsavedCardFixes = false;
  cardFixSummaryBar.dataset.unsavedFixes = String(hasUnsavedCardFixes && cardCorrections.size > 0);
  cardFixSummaryBar.hidden = summary.total === 0 && !hasUndo;
  cardFixSummaryText.textContent = summary.total > 0 ? summary.label : hasUndo ? "All fixes cleared" : "";
  btnFixUndo.disabled = !hasUndo;
  btnFixReset.hidden = summary.total === 0;
}

function focusStableResultsControl(): void {
  if (!btnFixCard.hidden && !selectedCardBody.hidden) {
    btnFixCard.focus();
    return;
  }
  const activeTab = [tabTimeline, tabDecklist, tabOnscreen].find(
    (tab) => !tab.hidden && tab.getAttribute("aria-selected") === "true",
  );
  const fallback = activeTab ?? [tabTimeline, tabDecklist, tabOnscreen].find((tab) => !tab.hidden);
  fallback?.focus();
}

function resetCardCorrections(): void {
  cardCorrections.clear();
  cardCorrectionUndoStack.length = 0;
  setUnsavedCardFixes(false);
  closeCardFixEditor({ restoreFocus: false });
  updateCardFixSummaryBar();
}

function currentFixCatalogEntries(): readonly (readonly [string, string])[] {
  if (activeEngineMeta && activeEngineMeta.key === gameSelect.value && activeEngineMeta.namesEntries.length > 0) {
    return activeEngineMeta.namesEntries;
  }
  const seen = new Map<string, string>();
  if (activeRecordedReplay) {
    for (const app of activeRecordedReplay.appearances) {
      if (app.cardId && !seen.has(app.cardId)) seen.set(app.cardId, app.name ?? app.cardId);
    }
    for (const frame of activeRecordedReplay.frames) {
      for (const box of frame.boxes) {
        if (box.cardId && !seen.has(box.cardId)) seen.set(box.cardId, box.name);
      }
    }
  }
  const sample = sampleForCurrentGame();
  if (sample) {
    for (const card of sample.cards) {
      if (card.cardId && !seen.has(card.cardId)) seen.set(card.cardId, card.name);
    }
  }
  return [...seen.entries()];
}

function setFixActiveOption(nextIdx: number): void {
  const items = Array.from(cardFixResults.querySelectorAll<HTMLLIElement>('[role="option"]'));
  if (items.length === 0) {
    fixActiveOptionIdx = -1;
    cardFixInput.removeAttribute("aria-activedescendant");
    return;
  }
  const clamped = ((nextIdx % items.length) + items.length) % items.length;
  fixActiveOptionIdx = clamped;
  items.forEach((el, idx) => {
    const active = idx === clamped;
    el.setAttribute("aria-selected", String(active));
    if (active) {
      cardFixInput.setAttribute("aria-activedescendant", el.id);
      el.scrollIntoView({ block: "nearest" });
    }
  });
}

function renderCardFixResults(): void {
  const query = cardFixInput.value;
  const entries = currentFixCatalogEntries();
  const matches = searchCardCatalog(entries, query, 12);
  const customName = sanitizeCustomCardName(query);
  const hasExactNameMatch =
    customName.length > 0 &&
    matches.some((m) => m.name.trim().toLowerCase() === customName.toLowerCase());

  fixRenderedOptions = matches.map((choice) => ({ kind: "catalog", choice }));
  if (customName.length > 0 && !hasExactNameMatch) {
    fixRenderedOptions.push({ kind: "custom", name: customName });
  }

  cardFixResults.replaceChildren();
  fixActiveOptionIdx = -1;
  cardFixInput.removeAttribute("aria-activedescendant");

  if (fixRenderedOptions.length === 0) {
    if (query.trim().length > 0) {
      const emptyLi = document.createElement("li");
      emptyLi.className = "studio-fix-empty";
      emptyLi.textContent = "No matching cards found.";
      cardFixResults.append(emptyLi);
      cardFixResults.hidden = false;
      cardFixInput.setAttribute("aria-expanded", "true");
    } else {
      cardFixResults.hidden = true;
      cardFixInput.setAttribute("aria-expanded", "false");
    }
    return;
  }

  fixRenderedOptions.forEach((opt, idx) => {
    const li = document.createElement("li");
    li.id = `card-fix-opt-${idx}`;
    li.className = "studio-fix-option";
    li.setAttribute("role", "option");
    li.setAttribute("aria-selected", "false");

    const nameSpan = document.createElement("span");
    nameSpan.className = "studio-fix-option-name";
    const idSpan = document.createElement("span");
    idSpan.className = "studio-fix-option-id";

    if (opt.kind === "catalog") {
      nameSpan.textContent = opt.choice.name;
      idSpan.textContent = opt.choice.cardId;
    } else {
      nameSpan.textContent = `Use custom name "${opt.name}"`;
      idSpan.textContent = "Custom";
    }

    li.append(nameSpan, idSpan);
    li.addEventListener("pointerdown", (e) => {
      // Prevent input blur before selection completes.
      e.preventDefault();
    });
    li.addEventListener("click", () => {
      applyCardFixOption(opt);
    });
    cardFixResults.append(li);
  });

  cardFixResults.hidden = false;
  cardFixInput.setAttribute("aria-expanded", "true");
  setFixActiveOption(0);
}

function openCardFixEditor(): void {
  if (!selectedRawCardId || selectedCardState === "hand") return;
  fixTargetRawCardId = selectedRawCardId;
  fixTargetOriginalName = selectedOriginalName || selectedCardName.textContent || selectedRawCardId;
  cardFixLabel.textContent = `Replace "${fixTargetOriginalName}"`;
  const hasFullCatalog =
    Boolean(activeEngineMeta && activeEngineMeta.key === gameSelect.value && activeEngineMeta.namesEntries.length > 0);
  cardFixHint.textContent = hasFullCatalog
    ? `Search ${activeEngineMeta!.cardCount.toLocaleString()} cards. Updates timeline, decklist, and exports immediately.`
    : "Search sample cards or type any card name and press Enter. Run live to search the full catalog.";
  cardFixInput.value = "";
  cardFixEditor.hidden = false;
  btnFixCard.setAttribute("aria-expanded", "true");
  renderCardFixResults();
  cardFixInput.focus();
}

function closeCardFixEditor(opts?: { restoreFocus?: boolean }): void {
  const wasOpen = !cardFixEditor.hidden;
  cardFixEditor.hidden = true;
  cardFixResults.hidden = true;
  cardFixResults.replaceChildren();
  cardFixInput.value = "";
  cardFixInput.setAttribute("aria-expanded", "false");
  cardFixInput.removeAttribute("aria-activedescendant");
  btnFixCard.setAttribute("aria-expanded", "false");
  fixTargetRawCardId = null;
  fixTargetOriginalName = "";
  fixRenderedOptions = [];
  fixActiveOptionIdx = -1;
  if (wasOpen && opts?.restoreFocus && !btnFixCard.hidden) {
    btnFixCard.focus();
  }
}

function reapplyCardCorrections(opts?: {
  focusCardId?: string | null;
  focusRawCardId?: string | null;
  dismissed?: boolean;
}): void {
  updateCardFixSummaryBar();

  // Re-apply to current stage boxes.
  lastStageBoxes = applyCorrectionsToBoxes(lastSourceStageBoxes, cardCorrections);
  hoveredBoxIdx = null;
  hoverPill.hidden = true;

  if (opts?.dismissed) {
    seekHighlight = null;
    selectedBoxIdx = null;
    selectedCardId = null;
    selectedRawCardId = null;
  } else if (opts?.focusRawCardId) {
    selectedBoxIdx = reconcileSelectedBoxIndex(lastStageBoxes, opts.focusCardId ?? null, opts.focusRawCardId);
  } else {
    selectedBoxIdx = reconcileSelectedBoxIndex(lastStageBoxes, selectedCardId, selectedRawCardId);
  }

  if (lastStageFrameSize) {
    drawStageBoxes(lastStageBoxes, lastStageFrameSize.width, lastStageFrameSize.height);
  }
  renderDetectedStageList(lastStageBoxes);

  // Re-apply to timeline, play-by-play, decklist, scrubber ticks, and exports.
  lastTimelineSignature = "";
  lastPlayByPlaySignature = "";
  if (lastRawAppearances.length > 0) {
    renderTimeline(lastRawAppearances);
  }
  if (rawTableEvents.length > 0) {
    renderPlayByPlay();
  }
  updateExportButtonState();

  // Refresh selected card strip cleanly.
  if (opts?.dismissed) {
    const nextBoxIdx = lastStageBoxes.findIndex((b) => b.cardId !== null);
    if (nextBoxIdx >= 0) {
      selectedBoxIdx = nextBoxIdx;
      const nextBox = lastStageBoxes[nextBoxIdx]!;
      showSelectedCardInfo({
        name: nextBox.name ?? nextBox.cardId!,
        cardId: nextBox.cardId,
        rawCardId: nextBox.rawCardId ?? nextBox.cardId,
        metaLine: nextBox.metaLine,
        state: nextBox.state,
        sampleThumb: nextBox.sampleThumb,
        landscape: nextBox.landscape,
        corrected: nextBox.corrected,
      });
      if (lastStageFrameSize) drawStageBoxes(lastStageBoxes, lastStageFrameSize.width, lastStageFrameSize.height);
      renderDetectedStageList(lastStageBoxes);
    } else if (lastAppearances.length > 0) {
      const firstApp = lastAppearances[0]!;
      const { rawIdByDisplayedCardId } = correctedDisplayKeys(lastRawAppearances, cardCorrections);
      showSelectedCardInfo({
        name: firstApp.name ?? firstApp.cardId,
        cardId: firstApp.cardId,
        rawCardId: rawIdByDisplayedCardId.get(firstApp.cardId) ?? firstApp.cardId,
        metaLine: `${displayCardIdLabel(firstApp.cardId)} · ${formatShortTime(firstApp.tFirstSec)}`,
        state: lastStateByCardId.get(firstApp.cardId)?.state ?? "lock",
      });
    } else {
      resetSelectedCard();
    }
    return;
  }

  const targetRawId = opts?.focusRawCardId ?? selectedRawCardId;
  if (!targetRawId) {
    const firstIdx = lastStageBoxes.findIndex((b) => b.cardId !== null);
    if (firstIdx >= 0) {
      selectedBoxIdx = firstIdx;
      const firstBox = lastStageBoxes[firstIdx]!;
      showSelectedCardInfo({
        name: firstBox.name ?? firstBox.cardId!,
        cardId: firstBox.cardId,
        rawCardId: firstBox.rawCardId ?? firstBox.cardId,
        metaLine: firstBox.metaLine,
        state: firstBox.state,
        sampleThumb: firstBox.sampleThumb,
        landscape: firstBox.landscape,
        corrected: firstBox.corrected,
      });
      if (lastStageFrameSize) drawStageBoxes(lastStageBoxes, lastStageFrameSize.width, lastStageFrameSize.height);
      renderDetectedStageList(lastStageBoxes);
    }
    return;
  }
  const corr = cardCorrections.get(targetRawId);
  if (corr?.kind === "dismiss") {
    resetSelectedCard();
    return;
  }
  const matchedBox =
    selectedBoxIdx !== null && lastStageBoxes[selectedBoxIdx]?.cardId
      ? lastStageBoxes[selectedBoxIdx]!
      : lastStageBoxes.find((b) => (b.rawCardId ?? b.cardId) === targetRawId);
  if (matchedBox && matchedBox.cardId) {
    showSelectedCardInfo({
      name: matchedBox.name ?? matchedBox.cardId,
      cardId: matchedBox.cardId,
      rawCardId: matchedBox.rawCardId ?? targetRawId,
      metaLine: matchedBox.metaLine,
      state: matchedBox.state,
      sampleThumb: matchedBox.sampleThumb,
      landscape: matchedBox.landscape,
      corrected: matchedBox.corrected,
    });
    return;
  }
  if (corr?.kind === "replace") {
    showSelectedCardInfo({
      name: corr.targetName,
      cardId: corr.targetCardId,
      rawCardId: targetRawId,
      metaLine: `${displayCardIdLabel(corr.targetCardId)} · edited`,
      state: selectedCardState,
      corrected: true,
    });
    return;
  }
  const restoredName = resolveOriginalNameForRawId(targetRawId, selectedOriginalName || targetRawId);
  showSelectedCardInfo({
    name: restoredName,
    cardId: targetRawId,
    rawCardId: targetRawId,
    metaLine: targetRawId,
    state: selectedCardState,
    corrected: false,
  });
}

function applyCardFixOption(
  opt:
    | { readonly kind: "catalog"; readonly choice: CardCatalogChoice }
    | { readonly kind: "custom"; readonly name: string },
): void {
  if (!fixTargetRawCardId) return;
  const rawId = fixTargetRawCardId;
  const origName = fixTargetOriginalName;
  const targetCardId = opt.kind === "catalog" ? opt.choice.cardId : makeCustomCardId(rawId);
  const targetName = opt.kind === "catalog" ? opt.choice.name : opt.name;

  pushCorrectionUndoSnapshot();
  if (targetCardId === rawId && targetName.trim().toLowerCase() === origName.trim().toLowerCase()) {
    cardCorrections.delete(rawId);
  } else {
    cardCorrections.set(rawId, {
      kind: "replace",
      originalCardId: rawId,
      originalName: origName,
      targetCardId,
      targetName,
    });
  }
  setUnsavedCardFixes(cardCorrections.size > 0);
  closeCardFixEditor({ restoreFocus: false });
  reapplyCardCorrections({ focusCardId: targetCardId, focusRawCardId: rawId });
  announce(`Updated card to ${targetName}.`);
  if (!btnFixCard.hidden) btnFixCard.focus();
}

btnFixCard.addEventListener("click", () => {
  if (cardFixEditor.hidden) openCardFixEditor();
  else closeCardFixEditor({ restoreFocus: true });
});

btnFixCancel.addEventListener("click", () => {
  closeCardFixEditor({ restoreFocus: true });
});

cardFixInput.addEventListener("input", () => {
  renderCardFixResults();
});

cardFixInput.addEventListener("keydown", (event) => {
  if (event.isComposing) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closeCardFixEditor({ restoreFocus: true });
    return;
  }
  if (event.key === "ArrowDown") {
    if (fixRenderedOptions.length > 0) {
      event.preventDefault();
      setFixActiveOption(fixActiveOptionIdx + 1);
    }
    return;
  }
  if (event.key === "ArrowUp") {
    if (fixRenderedOptions.length > 0) {
      event.preventDefault();
      setFixActiveOption(fixActiveOptionIdx <= 0 ? fixRenderedOptions.length - 1 : fixActiveOptionIdx - 1);
    }
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    const chosen =
      fixActiveOptionIdx >= 0 && fixActiveOptionIdx < fixRenderedOptions.length
        ? fixRenderedOptions[fixActiveOptionIdx]!
        : fixRenderedOptions[0];
    if (chosen) {
      applyCardFixOption(chosen);
    }
  }
});

btnDismissCard.addEventListener("click", () => {
  if (!fixTargetRawCardId) return;
  const rawId = fixTargetRawCardId;
  const origName = fixTargetOriginalName;
  pushCorrectionUndoSnapshot();
  cardCorrections.set(rawId, {
    kind: "dismiss",
    originalCardId: rawId,
    originalName: origName,
  });
  setUnsavedCardFixes(cardCorrections.size > 0);
  closeCardFixEditor({ restoreFocus: false });
  reapplyCardCorrections({ dismissed: true });
  focusStableResultsControl();
  announce(`Hidden false hit ${origName} from results and exports.`);
});

btnRevertCard.addEventListener("click", () => {
  if (!selectedRawCardId || !cardCorrections.has(selectedRawCardId)) return;
  const rawId = selectedRawCardId;
  pushCorrectionUndoSnapshot();
  cardCorrections.delete(rawId);
  setUnsavedCardFixes(cardCorrections.size > 0);
  closeCardFixEditor({ restoreFocus: false });
  reapplyCardCorrections({ focusCardId: rawId, focusRawCardId: rawId });
  announce("Reverted card to original detection.");
  if (!btnFixCard.hidden) btnFixCard.focus();
});

btnFixUndo.addEventListener("click", () => {
  const prev = cardCorrectionUndoStack.pop();
  if (!prev) return;
  const keepRawId = selectedRawCardId;
  cardCorrections = prev;
  setUnsavedCardFixes(cardCorrections.size > 0);
  closeCardFixEditor({ restoreFocus: false });
  reapplyCardCorrections({ focusRawCardId: keepRawId });
  if (cardFixSummaryBar.hidden || btnFixUndo.disabled) {
    focusStableResultsControl();
  }
  announce("Undid last card fix.");
});

btnFixReset.addEventListener("click", () => {
  if (cardCorrections.size === 0) return;
  const keepRawId = selectedRawCardId;
  pushCorrectionUndoSnapshot();
  cardCorrections.clear();
  setUnsavedCardFixes(false);
  closeCardFixEditor({ restoreFocus: false });
  reapplyCardCorrections({ focusRawCardId: keepRawId });
  if (!cardFixSummaryBar.hidden && !btnFixUndo.disabled) {
    btnFixUndo.focus();
  } else {
    focusStableResultsControl();
  }
  announce("Reset all card fixes.");
});

function positionHoverPill(clientX: number, clientY: number, rect: DOMRect): void {
  const pillW = hoverPill.offsetWidth || 260;
  const pillH = hoverPill.offsetHeight || 110;
  const maxX = Math.max(8, rect.width - pillW - 8);
  const maxY = Math.max(8, rect.height - pillH - 8);
  const pillX = Math.max(8, Math.min(maxX, clientX - rect.left + 14));
  const pillY = Math.max(8, Math.min(maxY, clientY - rect.top + 14));
  hoverPill.style.left = `${pillX}px`;
  hoverPill.style.top = `${pillY}px`;
}

function updateHoverPillForBox(hit: StageBox, clientX: number, clientY: number, rect: DOMRect): void {
  hoverPill.dataset.state = hit.corrected ? "rot" : hit.state;
  hoverPillName.textContent = hit.name ?? hit.cardId ?? "Unrecognized card";
  hoverPillMeta.textContent = hit.cardId
    ? `${displayCardIdLabel(hit.cardId)} · ${hit.corrected ? "Fixed" : canonicalStateLabel(hit.state)}`
    : hit.metaLine;
  const art = resolveCardArt(hit.cardId, { thumb: hit.sampleThumb, landscape: hit.landscape });
  applyLandscapeAwareImage(hoverPillArt, hoverPillArtWrap, art, hit.name ?? hit.cardId ?? "", (visible) => {
    hoverPillArtWrap.hidden = !visible;
  });
  if (art?.attribution) {
    hoverPillAttr.textContent = art.attribution;
    hoverPillAttr.hidden = false;
  } else {
    hoverPillAttr.hidden = true;
  }
  hoverPill.hidden = false;
  positionHoverPill(clientX, clientY, rect);
}

// ---- Result Lists: On Screen, Timeline, Decklist & Scrubber Ticks ------------

function updateExportButtonState(): void {
  if (isPhotoMode()) {
    const hasCards = lastStageBoxes.some((b) => b.cardId !== null);
    btnCopyPrimary.disabled = !hasCards;
    btnExportCsv.disabled = !hasCards;
    btnExportJson.disabled = !hasCards;
    btnExportJsonl.disabled = true;
    return;
  }
  const hasItems = lastAppearances.length > 0;
  const hasOnscreen = lastStageBoxes.some((b) => b.cardId !== null);
  btnCopyPrimary.disabled = activeResultTab === "onscreen" ? !hasOnscreen : !hasItems;
  btnExportCsv.disabled = !hasItems;
  btnExportJson.disabled = !hasItems;
  btnExportJsonl.disabled = !isMovingMediaMode() || rawTableEvents.length === 0;
  syncImportFixesVisibility();
}

function renderDetectedStageList(boxes: readonly StageBox[]): void {
  const recognized = boxes
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => item.cardId !== null);
  detectedCountEl.textContent = String(recognized.length);
  detectedList.replaceChildren();
  if (recognized.length === 0) {
    detectedEmpty.hidden = false;
    detectedList.hidden = true;
    updateExportButtonState();
    return;
  }
  detectedEmpty.hidden = true;
  detectedList.hidden = false;
  recognized.forEach(({ item, idx }, order) => {
    const li = document.createElement("li");
    li.dataset.selected = String(selectedBoxIdx === idx || (selectedCardId !== null && selectedCardId === item.cardId));
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "studio-row-btn";
    btn.addEventListener("click", () => {
      selectedBoxIdx = idx;
      seekHighlight = null;
      showSelectedCardInfo({
        name: item.name ?? item.cardId!,
        cardId: item.cardId,
        rawCardId: item.rawCardId ?? item.cardId,
        metaLine: item.metaLine,
        state: item.state,
        sampleThumb: item.sampleThumb,
        landscape: item.landscape,
        corrected: item.corrected,
      });
      if (lastStageFrameSize) drawStageBoxes(lastStageBoxes, lastStageFrameSize.width, lastStageFrameSize.height);
      renderDetectedStageList(lastStageBoxes);
    });

    const lead = document.createElement("span");
    lead.className = "studio-row-lead";
    lead.textContent = `#${order + 1}`;

    const main = document.createElement("div");
    main.className = "studio-row-main";
    const nameEl = document.createElement("span");
    nameEl.className = "studio-row-name";
    nameEl.textContent = item.name ?? item.cardId!;
    const subEl = document.createElement("span");
    subEl.className = "studio-row-sub";
    subEl.textContent = displayCardIdLabel(item.cardId, "Custom name");
    main.append(nameEl, subEl);

    const tag = document.createElement("span");
    tag.className = "studio-state-tag";
    tag.dataset.state = item.corrected ? "fixed" : item.state;
    tag.textContent = item.corrected ? "Fixed" : canonicalStateLabel(item.state);

    btn.append(lead, main, tag);
    li.append(btn);
    detectedList.append(li);
  });
  updateExportButtonState();
}

function renderScrubberTicks(appearances: readonly CardAppearance[]): void {
  stageTicks.replaceChildren();
  const duration = effectiveVideoDuration();
  if (!(duration > 0) || appearances.length === 0) return;
  const rows = groupTimelineEntries(appearances);
  for (const row of rows) {
    if (row.tSec <= 0) continue;
    const pct = Math.max(0, Math.min(100, (row.tSec / duration) * 100));
    const tick = document.createElement("span");
    tick.className = "studio-scrubber-tick";
    tick.style.left = `${pct.toFixed(2)}%`;
    stageTicks.append(tick);
  }
}

function seekToAppearance(app: CardAppearance, rawCardId?: string): void {
  const effectiveRawId = rawCardId ?? app.cardId;
  const recorded = lastStateByCardId.get(app.cardId) ?? lastStateByCardId.get(effectiveRawId);
  const state = recorded?.state ?? "lock";
  showSelectedCardInfo({
    name: app.name ?? app.cardId,
    cardId: app.cardId,
    rawCardId: effectiveRawId,
    metaLine: `${displayCardIdLabel(app.cardId)} · ${formatShortTime(app.tFirstSec)}`,
    state,
    corrected: cardCorrections.get(effectiveRawId)?.kind === "replace",
  });

  if (mediaMode === "recorded-clip" && activeRecordedReplay) {
    seekHighlight = null;
    try {
      analyzeVideo.currentTime = Math.max(0, app.tFirstSec);
    } catch {
      // Video metadata not loaded yet.
    }
    syncRecordedFrameAtTime(app.tFirstSec, app.cardId, effectiveRawId);
    syncTransportUi();
    announce(`Jumped to ${app.name ?? app.cardId} at ${formatShortTime(app.tFirstSec)}.`);
    return;
  }

  if (mediaMode === "video") {
    if (fastScanning) cancelFastScan({ keepStatus: true });
    lastRawStageBoxes = [];
    lastSourceStageBoxes = [];
    lastStageBoxes = [];
    lastHandPolys = [];
    hoveredBoxIdx = null;
    selectedBoxIdx = null;
    resetStageCursor();
    hoverPill.hidden = true;
    seekHighlight = { box: app.box, cardId: app.cardId, name: app.name, tSec: app.tFirstSec };
    try {
      analyzeVideo.currentTime = Math.max(0, app.tFirstSec);
    } catch {
      // Ignore seek errors before video metadata is ready.
    }
    const w = analyzeVideo.videoWidth || lastStageFrameSize?.width || 1280;
    const h = analyzeVideo.videoHeight || lastStageFrameSize?.height || 720;
    drawStageBoxes([], w, h);
    syncTransportUi();
    announce(`Jumped to ${app.name ?? app.cardId} at ${formatShortTime(app.tFirstSec)}.`);
  }
}

function resetTimelineUi(): void {
  lastTimelineSignature = "";
  lastPlayByPlaySignature = "";
  lastRawAppearances = [];
  lastAppearances = [];
  activeTableSessionId = null;
  rawTableEvents = [];
  activeLayoutSuggestion = null;
  dismissedLayoutSuggestion = null;
  lastStateByCardId.clear();
  decklistCountEl.textContent = "0";
  playbyplayCountEl.textContent = "0";
  timelineList.replaceChildren();
  timelineList.hidden = true;
  timelineEmpty.hidden = false;
  decklistList.replaceChildren();
  decklistList.hidden = true;
  decklistEmpty.hidden = false;
  playbyplayList.replaceChildren();
  playbyplayList.hidden = true;
  playbyplayEmpty.hidden = true;
  layoutSuggestionBar.hidden = true;
  stageTicks.replaceChildren();
  exportNote.hidden = true;
  seekHighlight = null;
  syncTimelineModeUi();
  updateExportButtonState();
}

function appendTableEvents(tableSessionId: string, incoming: readonly TableEventV2[]): void {
  if (activeTableSessionId !== tableSessionId) {
    activeTableSessionId = tableSessionId;
    rawTableEvents = [];
    lastPlayByPlaySignature = "";
  }
  if (incoming.length === 0) return;
  rawTableEvents = appendBoundedTableEvents(rawTableEvents, incoming, MAX_STUDIO_TABLE_EVENTS);
  renderPlayByPlay();
  updateExportButtonState();
}

function seekToPlayByPlayRow(row: PlayByPlayRow): void {
  if (row.cardId) {
    const effectiveRawId = row.rawCardId ?? row.cardId;
    const state: "lock" | "rot" | "hold" =
      row.badgeState === "hold" ? "hold" : row.badgeState === "rot" ? "rot" : "lock";
    showSelectedCardInfo({
      name: row.title,
      cardId: row.cardId,
      rawCardId: effectiveRawId,
      metaLine: `${displayCardIdLabel(row.cardId)} · ${formatShortTime(row.tSec)}`,
      state,
      corrected: row.fixed,
    });
  }

  if (mediaMode === "recorded-clip" && activeRecordedReplay) {
    seekHighlight = null;
    try {
      analyzeVideo.currentTime = Math.max(0, row.tSec);
    } catch {
      // Video metadata not loaded yet.
    }
    syncRecordedFrameAtTime(row.tSec, row.cardId ?? undefined, row.rawCardId ?? row.cardId ?? undefined);
    syncTransportUi();
    announce(`Jumped to ${row.title} at ${formatShortTime(row.tSec)}.`);
    return;
  }

  if (mediaMode === "video") {
    if (fastScanning) cancelFastScan({ keepStatus: true });
    lastRawStageBoxes = [];
    lastSourceStageBoxes = [];
    lastStageBoxes = [];
    lastHandPolys = [];
    hoveredBoxIdx = null;
    selectedBoxIdx = null;
    resetStageCursor();
    hoverPill.hidden = true;
    seekHighlight = row.box && row.cardId
      ? { box: row.box, cardId: row.cardId, name: row.title, tSec: row.tSec }
      : null;
    try {
      analyzeVideo.currentTime = Math.max(0, row.tSec);
    } catch {
      // Ignore seek errors before video metadata is ready.
    }
    const w = analyzeVideo.videoWidth || lastStageFrameSize?.width || 1280;
    const h = analyzeVideo.videoHeight || lastStageFrameSize?.height || 720;
    drawStageBoxes([], w, h);
    syncTransportUi();
    announce(`Jumped to ${row.title} at ${formatShortTime(row.tSec)}.`);
  }
}

function renderPlayByPlay(): void {
  const corrSig = [...cardCorrections.entries()]
    .map(([k, v]) => (v.kind === "replace" ? `${k}>${v.targetCardId}:${v.targetName}` : `${k}!`))
    .sort()
    .join(",");
  const lastSeq = rawTableEvents.length > 0 ? rawTableEvents[rawTableEvents.length - 1]!.seq : 0;
  const sig = `${activeTableSessionId ?? ""}#${selectedTableLayout}#${rawTableEvents.length}#${lastSeq}#${corrSig}`;
  if (sig === lastPlayByPlaySignature) return;
  lastPlayByPlaySignature = sig;

  const rows = formatPlayByPlayRows(rawTableEvents, cardCorrections, selectedTableLayout);
  playbyplayCountEl.textContent = String(rows.length);
  playbyplayList.replaceChildren();

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const li = document.createElement("li");
    li.dataset.tSec = row.tSec.toFixed(2);
    li.dataset.eventKind = row.kind;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "studio-row-btn";
    btn.addEventListener("click", () => {
      seekToPlayByPlayRow(row);
    });

    const lead = document.createElement("span");
    lead.className = "studio-row-lead";
    lead.textContent = formatShortTime(row.tSec);

    const main = document.createElement("div");
    main.className = "studio-row-main";
    const nameEl = document.createElement("span");
    nameEl.className = "studio-row-name";
    nameEl.textContent = row.title;
    const subEl = document.createElement("span");
    subEl.className = "studio-row-sub";
    subEl.textContent = row.fixed ? `${row.subtitle} · fixed` : row.subtitle;
    main.append(nameEl, subEl);

    const tag = document.createElement("span");
    tag.className = "studio-state-tag";
    tag.dataset.state = row.fixed ? "fixed" : row.badgeState;
    tag.textContent = row.badge;

    btn.append(lead, main, tag);
    li.append(btn);
    playbyplayList.append(li);
  }

  syncTimelineModeUi();
  updateCurrentTimelineHighlight(analyzeVideo.currentTime || 0);
}

function applyTableLayoutSelection(nextLayout: StudioTableLayout): void {
  const prevLayout = selectedTableLayout;
  selectedTableLayout = nextLayout;
  tableLayoutSelect.value = nextLayout;
  if (nextLayout === "unset") {
    dismissedLayoutSuggestion = null;
  } else {
    activeLayoutSuggestion = null;
  }
  renderLayoutSuggestionBar();
  announce(`Table seat layout set to ${STUDIO_TABLE_LAYOUT_LABELS[nextLayout]}.`);

  if (mediaMode === "recorded-clip" && activeRecordedReplay) {
    const computed = computeRecordedPlayByPlay(activeRecordedReplay, nextLayout);
    activeTableSessionId = computed.sessionId;
    rawTableEvents = appendBoundedTableEvents([], computed.events, MAX_STUDIO_TABLE_EVENTS);
    activeLayoutSuggestion = nextLayout === "unset" ? computed.layoutSuggestion : null;
    lastPlayByPlaySignature = "";
    renderPlayByPlay();
    updateExportButtonState();
    return;
  }

  renderPlayByPlay();

  if (!isLiveMovingMode() || !studioWorker) return;
  const token = engineLoadToken;
  void sendWorkerRequest<WorkerToMainMessage>({
    type: "setTableLayout",
    requestId: nextRequestId++,
    sessionToken: token,
    layout: nextLayout,
  })
    .then((reply) => {
      if (token !== engineLoadToken || reply.type !== "tableLayoutResult") return;
      if (reply.tableSessionId && reply.newTableEvents.length > 0) {
        appendTableEvents(reply.tableSessionId, reply.newTableEvents);
      }
      if (selectedTableLayout === "unset") {
        activeLayoutSuggestion = reply.layoutSuggestion;
        renderLayoutSuggestionBar();
      }
    })
    .catch((err) => {
      if (token !== engineLoadToken || selectedTableLayout !== nextLayout) return;
      selectedTableLayout = prevLayout;
      tableLayoutSelect.value = prevLayout;
      renderLayoutSuggestionBar();
      renderPlayByPlay();
      const msg = err instanceof Error ? err.message : "Could not update table seat layout.";
      showError(analyzeError, msg);
      announce(msg);
    });
}

btnTimelineAppearances.addEventListener("click", () => {
  setTimelineViewMode("appearances");
});

btnTimelinePlaybyplay.addEventListener("click", () => {
  setTimelineViewMode("playbyplay");
});

tableLayoutSelect.addEventListener("change", () => {
  const val = tableLayoutSelect.value;
  if (!isStudioTableLayout(val)) return;
  applyTableLayoutSelection(val);
});

btnApplyLayoutSuggestion.addEventListener("click", () => {
  if (!activeLayoutSuggestion) return;
  applyTableLayoutSelection(activeLayoutSuggestion.layout);
});

btnDismissLayoutSuggestion.addEventListener("click", () => {
  if (!activeLayoutSuggestion) return;
  dismissedLayoutSuggestion = activeLayoutSuggestion.layout;
  renderLayoutSuggestionBar();
});

function renderTimeline(rawAppearances: readonly CardAppearance[]): void {
  lastRawAppearances = rawAppearances;
  const appearances = applyCorrectionsToAppearances(rawAppearances, cardCorrections);
  lastAppearances = appearances;
  const corrSig = [...cardCorrections.entries()]
    .map(([k, v]) => (v.kind === "replace" ? `${k}>${v.targetCardId}:${v.targetName}` : `${k}!`))
    .sort()
    .join(",");
  const sig = `${corrSig}##${appearances
    .map((a) => `${a.cardId}|${a.name ?? ""}|${a.tFirstSec.toFixed(2)}|${a.tLastSec.toFixed(2)}|${a.sightings}|${a.bestScore.toFixed(3)}`)
    .join(";")}`;
  if (sig === lastTimelineSignature) return;
  lastTimelineSignature = sig;

  const { byCardId: fixedCardIds, rawIdByDisplayedCardId } = correctedDisplayKeys(rawAppearances, cardCorrections);
  const timelineRows = groupTimelineEntries(appearances);
  const deckRows = groupDecklistEntries(appearances);
  decklistCountEl.textContent = String(deckRows.length);

  timelineList.replaceChildren();
  decklistList.replaceChildren();
  const hasItems = appearances.length > 0;
  decklistEmpty.hidden = hasItems;
  decklistList.hidden = !hasItems;
  syncTimelineModeUi();

  for (const row of timelineRows) {
    const li = document.createElement("li");
    li.dataset.tSec = row.tSec.toFixed(2);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "studio-row-btn";

    const lead = document.createElement("span");
    lead.className = "studio-row-lead";
    lead.textContent = formatShortTime(row.tSec);

    const main = document.createElement("div");
    main.className = "studio-row-main";
    const nameEl = document.createElement("span");
    nameEl.className = "studio-row-name";
    const subEl = document.createElement("span");
    subEl.className = "studio-row-sub";

    if (row.kind === "opening") {
      nameEl.textContent = "On the table at the start";
      subEl.textContent = row.summaryNames;
      btn.addEventListener("click", () => {
        seekToAppearance(row.primary, rawIdByDisplayedCardId.get(row.primary.cardId));
      });
      main.append(nameEl, subEl);
      btn.append(lead, main);
    } else {
      const isFixed = fixedCardIds.has(row.appearance.cardId);
      nameEl.textContent = row.appearance.name ?? row.appearance.cardId;
      subEl.textContent = displayCardIdLabel(row.appearance.cardId, "Custom name");
      btn.addEventListener("click", () => {
        seekToAppearance(row.appearance, rawIdByDisplayedCardId.get(row.appearance.cardId));
      });
      main.append(nameEl, subEl);
      btn.append(lead, main);
      if (isFixed) {
        const tag = document.createElement("span");
        tag.className = "studio-state-tag";
        tag.dataset.state = "fixed";
        tag.textContent = "Fixed";
        btn.append(tag);
      } else if (row.lowConfidence) {
        const tag = document.createElement("span");
        tag.className = "studio-state-tag";
        tag.dataset.state = "check";
        tag.textContent = "Verify";
        tag.title = "Low confidence match. Click to confirm or fix.";
        btn.append(tag);
      }
    }

    li.append(btn);
    timelineList.append(li);
  }

  for (const entry of deckRows) {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "studio-row-btn";
    const isFixed = fixedCardIds.has(entry.cardId);
    btn.addEventListener("click", () => {
      seekToAppearance(entry.appearance, rawIdByDisplayedCardId.get(entry.cardId));
    });

    const lead = document.createElement("span");
    lead.className = "studio-row-lead";
    lead.textContent = formatShortTime(entry.firstSec);

    const main = document.createElement("div");
    main.className = "studio-row-main";
    const nameEl = document.createElement("span");
    nameEl.className = "studio-row-name";
    nameEl.textContent = entry.name;
    const subEl = document.createElement("span");
    subEl.className = "studio-row-sub";
    const idLabel = displayCardIdLabel(entry.cardId);
    subEl.textContent = `${idLabel} · ${entry.sightings} ${entry.sightings === 1 ? "frame" : "frames"}`;
    main.append(nameEl, subEl);
    btn.append(lead, main);
    if (isFixed) {
      const tag = document.createElement("span");
      tag.className = "studio-state-tag";
      tag.dataset.state = "fixed";
      tag.textContent = "Fixed";
      btn.append(tag);
    } else if (entry.lowConfidence) {
      const tag = document.createElement("span");
      tag.className = "studio-state-tag";
      tag.dataset.state = "check";
      tag.textContent = "Verify";
      tag.title = "Low confidence match. Click to confirm or fix.";
      btn.append(tag);
    }

    li.append(btn);
    decklistList.append(li);
  }

  renderScrubberTicks(appearances);
  updateCurrentTimelineHighlight(analyzeVideo.currentTime || 0);
  updateExportButtonState();
}

function updateCurrentTimelineHighlight(tSec: number): void {
  const lists = [timelineList, playbyplayList];
  for (const listEl of lists) {
    const items = Array.from(listEl.children) as HTMLLIElement[];
    if (items.length === 0) continue;
    let activeIdx = 0;
    for (let i = 0; i < items.length; i += 1) {
      const itemT = Number(items[i]!.dataset.tSec ?? "0");
      if (itemT <= tSec + 0.15) activeIdx = i;
    }
    items.forEach((li, i) => {
      li.dataset.current = String(i === activeIdx);
    });
  }
}

// ---- Custom Video Transport & Native Range Scrubber --------------------------

function effectiveVideoDuration(): number {
  const vidDur = analyzeVideo.duration;
  if (Number.isFinite(vidDur) && vidDur > 0) return vidDur;
  if (activeRecordedReplay && activeRecordedReplay.durationSec > 0) return activeRecordedReplay.durationSec;
  return 0;
}

function syncPlayPauseButton(): void {
  const playing = !analyzeVideo.paused && !analyzeVideo.ended;
  btnPlayPause.setAttribute("aria-label", playing ? "Pause" : "Play");
  icoPlay.toggleAttribute("hidden", playing);
  icoPause.toggleAttribute("hidden", !playing);
}

function syncTransportUi(): void {
  if (mediaMode !== "recorded-clip" && mediaMode !== "video") return;
  const dur = effectiveVideoDuration();
  const cur = Number.isFinite(analyzeVideo.currentTime) ? analyzeVideo.currentTime : 0;
  const curText = formatShortTime(cur);
  const durText = dur > 0 ? formatShortTime(dur) : "0:00";

  stageTimecodeCur.textContent = curText;
  stageTimecodeDur.textContent = ` / ${durText}`;
  const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
  if (!scrubberDragging) {
    stageScrubber.value = String(Math.round(pct * 10));
  }
  stageScrubber.style.setProperty("--slider-progress", `${pct.toFixed(2)}%`);
  stageScrubber.setAttribute("aria-valuetext", `${curText} of ${durText}`);
  syncPlayPauseButton();
  updateCurrentTimelineHighlight(cur);
}

btnPlayPause.addEventListener("click", () => {
  if (mediaMode !== "recorded-clip" && mediaMode !== "video") return;
  if (fastScanning) cancelFastScan({ keepStatus: true });
  if (analyzeVideo.paused || analyzeVideo.ended) {
    if (analyzeVideo.ended) analyzeVideo.currentTime = 0;
    void analyzeVideo.play().catch(() => undefined);
  } else {
    analyzeVideo.pause();
  }
});

stageScrubber.addEventListener("pointerdown", () => {
  if (fastScanning) cancelFastScan({ keepStatus: true });
  scrubberDragging = true;
});
stageScrubber.addEventListener("pointerup", () => {
  scrubberDragging = false;
});
stageScrubber.addEventListener("pointercancel", () => {
  scrubberDragging = false;
});

stageScrubber.addEventListener("input", () => {
  if (fastScanning) cancelFastScan({ keepStatus: true });
  const dur = effectiveVideoDuration();
  const frac = Math.max(0, Math.min(1, Number(stageScrubber.value) / 1000));
  stageScrubber.style.setProperty("--slider-progress", `${(frac * 100).toFixed(2)}%`);
  if (dur > 0) {
    const targetSec = frac * dur;
    stageTimecodeCur.textContent = formatShortTime(targetSec);
    stageTimecodeDur.textContent = ` / ${formatShortTime(dur)}`;
    stageScrubber.setAttribute("aria-valuetext", `${formatShortTime(targetSec)} of ${formatShortTime(dur)}`);
    if (mediaMode === "video") {
      seekHighlight = null;
    }
    try {
      analyzeVideo.currentTime = targetSec;
    } catch {
      // Ignore seek before metadata.
    }
    if (mediaMode === "recorded-clip") {
      syncRecordedFrameAtTime(targetSec);
    }
  }
});

stageScrubber.addEventListener("change", () => {
  scrubberDragging = false;
  syncTransportUi();
});

// ---- Hover, Pointer & Click Interaction on Stage -----------------------------

function processPointerMove(
  clientX: number,
  clientY: number,
  opts?: { forceRefresh?: boolean; skipDraw?: boolean },
): void {
  if (mediaMode === "none" || !lastStageFrameSize || lastStageBoxes.length === 0) {
    hoveredBoxIdx = null;
    hoverPill.hidden = true;
    resetStageCursor();
    return;
  }

  const rect = analyzeCanvas.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) {
    const changed = hoveredBoxIdx !== null;
    hoveredBoxIdx = null;
    if (changed && !opts?.skipDraw) {
      drawStageBoxes(lastStageBoxes, lastStageFrameSize.width, lastStageFrameSize.height);
    }
    hoverPill.hidden = true;
    resetStageCursor();
    return;
  }

  if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) {
    const changed = hoveredBoxIdx !== null;
    hoveredBoxIdx = null;
    if (changed && !opts?.skipDraw) {
      drawStageBoxes(lastStageBoxes, lastStageFrameSize.width, lastStageFrameSize.height);
    }
    hoverPill.hidden = true;
    resetStageCursor();
    return;
  }

  const fx = ((clientX - rect.left) / rect.width) * lastStageFrameSize.width;
  const fy = ((clientY - rect.top) / rect.height) * lastStageFrameSize.height;
  const hitIdx = hitTestStageBoxes(lastStageBoxes, fx, fy);

  analyzeMediaWrap.style.cursor = cursorForStageHit(hitIdx, false);

  const hitChanged = hitIdx !== hoveredBoxIdx;
  hoveredBoxIdx = hitIdx;
  if (hitChanged && !opts?.skipDraw) {
    drawStageBoxes(lastStageBoxes, lastStageFrameSize.width, lastStageFrameSize.height);
  }

  if (hitIdx === null) {
    hoverPill.hidden = true;
    return;
  }

  const hit = lastStageBoxes[hitIdx]!;
  if (hitChanged || opts?.forceRefresh) {
    updateHoverPillForBox(hit, clientX, clientY, rect);
    if (hit.cardId && cardFixEditor.hidden) {
      showSelectedCardInfo({
        name: hit.name ?? hit.cardId,
        cardId: hit.cardId,
        rawCardId: hit.rawCardId ?? hit.cardId,
        metaLine: hit.metaLine,
        state: hit.state,
        sampleThumb: hit.sampleThumb,
        landscape: hit.landscape,
        corrected: hit.corrected,
      });
    }
  } else {
    hoverPill.hidden = false;
    positionHoverPill(clientX, clientY, rect);
  }
}

function stageHitAtPointerEvent(event: MouseEvent): number | null {
  if (!lastStageFrameSize || lastStageBoxes.length === 0) return null;
  const rect = analyzeCanvas.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) return null;
  if (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  ) {
    return null;
  }
  const fx = ((event.clientX - rect.left) / rect.width) * lastStageFrameSize.width;
  const fy = ((event.clientY - rect.top) / rect.height) * lastStageFrameSize.height;
  return hitTestStageBoxes(lastStageBoxes, fx, fy);
}

function syncHoverAtLastPointer(opts?: { skipDraw?: boolean }): void {
  if (lastPointerPos) {
    processPointerMove(lastPointerPos.clientX, lastPointerPos.clientY, {
      forceRefresh: true,
      skipDraw: opts?.skipDraw,
    });
    return;
  }
  hoveredBoxIdx = null;
  hoverPill.hidden = true;
  resetStageCursor();
}

analyzeMediaWrap.addEventListener("pointermove", (event) => {
  lastPointerPos = { clientX: event.clientX, clientY: event.clientY };
  pendingPointer = lastPointerPos;
  if (pointerRafId !== null) return;
  pointerRafId = window.requestAnimationFrame(() => {
    pointerRafId = null;
    const latest = pendingPointer;
    pendingPointer = null;
    if (latest) processPointerMove(latest.clientX, latest.clientY);
  });
});

analyzeMediaWrap.addEventListener("click", (event) => {
  const hitIdx = stageHitAtPointerEvent(event);
  if (hitIdx === null || !lastStageFrameSize) return;
  const hit = lastStageBoxes[hitIdx]!;
  event.preventDefault();
  event.stopPropagation();
  selectedBoxIdx = hitIdx;
  seekHighlight = null;
  showSelectedCardInfo({
    name: hit.name ?? hit.cardId ?? "Unrecognized card",
    cardId: hit.cardId,
    rawCardId: hit.rawCardId ?? hit.cardId,
    metaLine: hit.metaLine,
    state: hit.state,
    sampleThumb: hit.sampleThumb,
    landscape: hit.landscape,
    corrected: hit.corrected,
  });
  drawStageBoxes(lastStageBoxes, lastStageFrameSize.width, lastStageFrameSize.height);
  renderDetectedStageList(lastStageBoxes);
});

analyzeMediaWrap.addEventListener("pointerleave", () => {
  cancelPendingPointer();
  lastPointerPos = null;
  resetStageCursor();
  if (hoveredBoxIdx !== null && lastStageFrameSize) {
    hoveredBoxIdx = null;
    drawStageBoxes(lastStageBoxes, lastStageFrameSize.width, lastStageFrameSize.height);
  }
  hoverPill.hidden = true;
  if (!cardFixEditor.hidden) return;
  if (selectedBoxIdx !== null && lastStageBoxes[selectedBoxIdx]?.cardId) {
    const sel = lastStageBoxes[selectedBoxIdx]!;
    showSelectedCardInfo({
      name: sel.name ?? sel.cardId!,
      cardId: sel.cardId,
      rawCardId: sel.rawCardId ?? sel.cardId,
      metaLine: sel.metaLine,
      state: sel.state,
      sampleThumb: sel.sampleThumb,
      landscape: sel.landscape,
      corrected: sel.corrected,
    });
  } else if (!seekHighlight && lastStageBoxes.length === 0) {
    resetSelectedCard();
  }
});

toggleAllBoxes.addEventListener("change", () => {
  syncOutlineToggles(toggleAllBoxes.checked);
  if (lastStageFrameSize) drawStageBoxes(lastStageBoxes, lastStageFrameSize.width, lastStageFrameSize.height);
});

toggleAllBoxesAlt.addEventListener("change", () => {
  syncOutlineToggles(toggleAllBoxesAlt.checked);
  if (lastStageFrameSize) drawStageBoxes(lastStageBoxes, lastStageFrameSize.width, lastStageFrameSize.height);
});

// ---- Video Loop & Recorded Sample Sync ---------------------------------------

function stopLoop(): void {
  loopGeneration += 1;
  if (loopTimer !== null) {
    window.clearTimeout(loopTimer);
    loopTimer = null;
  }
}

function scheduleNextFrame(delayMs: number, expectedGen: number): void {
  if (loopTimer !== null) {
    window.clearTimeout(loopTimer);
    loopTimer = null;
  }
  if (expectedGen !== loopGeneration) return;
  if (mediaMode !== "video" && mediaMode !== "webcam") return;
  if (mediaMode === "webcam" && webcamPaused) return;
  if (mediaMode === "video" && (analyzeVideo.paused || analyzeVideo.ended)) return;
  loopTimer = window.setTimeout(() => {
    loopTimer = null;
    void runVideoLoopTick(expectedGen);
  }, delayMs);
}

function startVideoLoop(): void {
  stopLoop();
  if (mediaMode !== "video" && mediaMode !== "webcam") return;
  if (mediaMode === "webcam" && (webcamPaused || !webcamEngineReady)) return;
  if (mediaMode === "video" && (analyzeVideo.paused || analyzeVideo.ended)) return;
  scheduleNextFrame(0, loopGeneration);
}

async function runVideoLoopTick(expectedGen: number): Promise<void> {
  if (expectedGen !== loopGeneration) return;
  if (mediaMode !== "video" && mediaMode !== "webcam") return;
  if (mediaMode === "webcam" && (webcamPaused || !webcamEngineReady)) return;
  if (mediaMode === "video" && (analyzeVideo.paused || analyzeVideo.ended)) return;
  if (analyzeInFlight) {
    scheduleNextFrame(adaptiveLoopDelayMs(0), expectedGen);
    return;
  }
  const startedAt = performance.now();
  const ok = await analyzeVideoStep(expectedGen);
  if (expectedGen !== loopGeneration) return;
  if (!ok) {
    consecutiveLoopFailures += 1;
    if (consecutiveLoopFailures >= MAX_CONSECUTIVE_LOOP_FAILURES) {
      stopLoop();
      if (mediaMode === "video") analyzeVideo.pause();
      setStageChip("error", "Recognition paused");
      showError(
        analyzeError,
        `Stopped live recognition after ${MAX_CONSECUTIVE_LOOP_FAILURES} consecutive failed frames. Press Play or switch source to retry.`,
      );
      return;
    }
  } else {
    consecutiveLoopFailures = 0;
  }
  const elapsedMs = performance.now() - startedAt;
  scheduleNextFrame(adaptiveLoopDelayMs(elapsedMs), expectedGen);
}

function syncRecordedFrameAtTime(tSec: number, preferCardId?: string, preferRawCardId?: string): void {
  if (mediaMode !== "recorded-clip" || !activeRecordedReplay) return;
  const frame = findReplayFrameAtTime(activeRecordedReplay.frames, tSec);
  if (!frame) return;
  const frameIdx = activeRecordedReplay.frames.indexOf(frame);
  if (frameIdx === lastRecordedFrameIdx && !preferCardId) return;
  lastRecordedFrameIdx = frameIdx;

  const w = analyzeVideo.videoWidth || activeRecordedReplay.frameWidth || 1280;
  const h = analyzeVideo.videoHeight || activeRecordedReplay.frameHeight || 720;
  lastStageFrameSize = { width: w, height: h };
  const built = stageBoxesFromRecordedFrame(activeRecordedReplay, frameIdx, w, h);
  lastRawStageBoxes = [];
  applyStageBoxesFromSource(built.boxes);
  lastHandPolys = built.hands;
  for (const item of lastStageBoxes) {
    if (item.cardId && item.state !== "hand") {
      lastStateByCardId.set(item.cardId, { state: item.state, tiltDeg: item.tiltDeg });
    }
  }
  if (preferCardId) {
    selectedCardId = preferCardId;
  }
  if (preferRawCardId) {
    selectedRawCardId = preferRawCardId;
  }
  selectedBoxIdx = reconcileSelectedBoxIndex(lastStageBoxes, selectedCardId, selectedRawCardId);
  if (selectedBoxIdx !== null && cardFixEditor.hidden) {
    const sel = lastStageBoxes[selectedBoxIdx]!;
    showSelectedCardInfo({
      name: sel.name ?? sel.cardId!,
      cardId: sel.cardId,
      rawCardId: sel.rawCardId ?? sel.cardId,
      metaLine: sel.metaLine,
      state: sel.state,
      corrected: sel.corrected,
    });
  } else if (!preferCardId && selectedCardId === null && cardFixEditor.hidden) {
    const first = lastStageBoxes.findIndex((b) => b.cardId !== null);
    if (first >= 0) {
      selectedBoxIdx = first;
      const sel = lastStageBoxes[first]!;
      showSelectedCardInfo({
        name: sel.name ?? sel.cardId!,
        cardId: sel.cardId,
        rawCardId: sel.rawCardId ?? sel.cardId,
        metaLine: sel.metaLine,
        state: sel.state,
        corrected: sel.corrected,
      });
    }
  }
  syncHoverAtLastPointer({ skipDraw: true });
  drawStageBoxes(lastStageBoxes, w, h);
  renderDetectedStageList(lastStageBoxes);
}

analyzeVideo.addEventListener("timeupdate", () => {
  if (mediaMode === "recorded-clip") {
    syncRecordedFrameAtTime(analyzeVideo.currentTime || 0);
    syncTransportUi();
  } else if (mediaMode === "video") {
    syncTransportUi();
  }
});

analyzeVideo.addEventListener("loadedmetadata", () => {
  if (mediaMode === "recorded-clip") {
    syncRecordedFrameAtTime(analyzeVideo.currentTime || 0);
    renderScrubberTicks(lastAppearances);
    syncTransportUi();
  } else if (mediaMode === "video") {
    syncTransportUi();
  }
});

analyzeVideo.addEventListener("seeked", () => {
  if (mediaMode === "recorded-clip") {
    syncRecordedFrameAtTime(analyzeVideo.currentTime || 0);
    syncTransportUi();
    return;
  }
  if (mediaMode !== "video") return;
  if (fastScanning) return;
  syncTransportUi();
  if (seekHighlight) {
    const w = analyzeVideo.videoWidth || lastStageFrameSize?.width || 1280;
    const h = analyzeVideo.videoHeight || lastStageFrameSize?.height || 720;
    drawStageBoxes(lastStageBoxes, w, h);
    return;
  }
  if (analyzeVideo.paused && !analyzeVideo.ended && !analyzeInFlight) {
    void analyzeVideoStep(loopGeneration, { allowPaused: true });
  }
});

analyzeVideo.addEventListener("durationchange", () => {
  if (mediaMode === "video" && !fastScanning) {
    syncTransportUi();
    syncFastScanBar();
  }
});

analyzeVideo.addEventListener("play", () => {
  if (fastScanning) cancelFastScan({ keepStatus: true });
  syncPlayPauseButton();
  if (mediaMode !== "video" && mediaMode !== "webcam") return;
  if (mediaMode === "webcam" && !webcamEngineReady) return;
  consecutiveLoopFailures = 0;
  if (seekHighlight) {
    seekHighlight = null;
    if (lastStageFrameSize) drawStageBoxes(lastStageBoxes, lastStageFrameSize.width, lastStageFrameSize.height);
  }
  startVideoLoop();
});

analyzeVideo.addEventListener("pause", () => {
  syncPlayPauseButton();
  if (mediaMode === "video" || mediaMode === "webcam") stopLoop();
});

analyzeVideo.addEventListener("ended", () => {
  syncPlayPauseButton();
  if (mediaMode === "video" || mediaMode === "webcam") stopLoop();
});

function stopMedia(): void {
  cancelFastScan();
  engineLoadToken += 1;
  webcamStartToken += 1;
  webcamEngineReady = false;
  webcamEngineFailed = false;
  consecutiveLoopFailures = 0;
  stopLoop();
  hideStageLoading();
  cancelPendingPointer();
  lastPointerPos = null;
  resetStageCursor();
  if (studioWorker) {
    studioWorker.postMessage({ type: "resetScanner", sessionToken: engineLoadToken } satisfies MainToWorkerMessage);
  }
  if (webcamStream) {
    for (const track of webcamStream.getTracks()) track.stop();
    webcamStream = null;
  }
  analyzeVideo.onerror = null;
  analyzeVideo.pause();
  analyzeVideo.srcObject = null;
  analyzeVideo.removeAttribute("src");
  analyzeVideo.load();
  analyzeVideo.hidden = true;
  analyzeImg.onload = null;
  analyzeImg.onerror = null;
  analyzeImg.removeAttribute("src");
  analyzeImg.hidden = true;
  if (mediaObjectUrl) {
    URL.revokeObjectURL(mediaObjectUrl);
    mediaObjectUrl = null;
  }
  mediaMode = "none";
  analyzeStage.dataset.media = "none";
  activeSampleKey = null;
  activeRecordedReplay = null;
  lastRecordedFrameIdx = -1;
  activeMediaFilename = "";
  webcamPaused = false;
  hoveredBoxIdx = null;
  selectedBoxIdx = null;
  selectedCardId = null;
  selectedRawCardId = null;
  selectedOriginalName = "";
  seekHighlight = null;
  lastRawStageBoxes = [];
  lastSourceStageBoxes = [];
  lastStageBoxes = [];
  lastHandPolys = [];
  lastStageFrameSize = null;
  analyzeStage.dataset.liveFrames = "0";
  analyzeStage.dataset.liveBoxes = "0";
  clearCanvas();
  resetCardCorrections();
  renderDetectedStageList([]);
  resetSelectedCard();
  resetTimelineUi();
  btnWebcamPause.hidden = true;
  btnWebcamMirror.hidden = true;
  btnWebcamStop.hidden = true;
  stageTransport.hidden = true;
  stageMediaBar.hidden = true;
  stageFastScan.hidden = true;
  fastScanProgress.hidden = true;
  fastScanProgress.value = 0;
  fastScanStatus.textContent = "";
  btnFastScan.dataset.scanning = "false";
  btnFastScanLabel.textContent = "Scan full clip";
  stageCaption.hidden = true;
  stageChip.hidden = true;
  btnRunLive.hidden = true;
  btnAnalyzeClear.hidden = true;
}

// ---- Sample Loading (0 MB Recorded Replay First, Still Fallback, Live Re-run) -

async function fetchSampleReplay(key: RemoteGameKey, url: string): Promise<SampleReplayData | null> {
  const cached = sampleReplayCache.get(key);
  if (cached) return cached;
  try {
    const resp = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer" });
    if (!resp.ok) return null;
    const parsed = parseSampleReplay(await resp.json(), ALLOWED_ART_HOSTS);
    if (parsed) sampleReplayCache.set(key, parsed);
    return parsed;
  } catch {
    return null;
  }
}

async function openBestSampleForGame(key: RemoteGameKey): Promise<void> {
  const sample = activeSampleGames.get(key);
  if (!sample) {
    syncSourceControls();
    syncEmptyOverlays();
    return;
  }
  if (sample.sampleClip && sample.sampleReplay) {
    const status = await openRecordedSampleClip(key);
    if (status === "opened" || status === "stale") return;
    if (panelAnalyze.hidden || gameSelect.value !== key || sourceMode !== "sample") {
      return;
    }
  }
  if (sample.still) {
    openSamplePhoto(key);
    return;
  }
  syncSourceControls();
  syncEmptyOverlays();
}

async function openRecordedSampleClip(key: RemoteGameKey): Promise<"opened" | "stale" | "missing"> {
  const sample = activeSampleGames.get(key);
  const clipUrl = sample?.sampleClip ? safeMediaUrl(sample.sampleClip) : null;
  const replayUrl = sample?.sampleReplay ? safeMediaUrl(sample.sampleReplay) : null;
  if (!sample || !clipUrl || !replayUrl) return "missing";

  showError(analyzeError, null);
  stopMedia();
  const token = engineLoadToken;
  const replay = await fetchSampleReplay(key, replayUrl);
  if (
    token !== engineLoadToken ||
    panelAnalyze.hidden ||
    gameSelect.value !== key ||
    sourceMode !== "sample"
  ) {
    return "stale";
  }
  if (!replay) return "missing";

  mediaMode = "recorded-clip";
  activeSampleKey = key;
  activeRecordedReplay = replay;
  lastRecordedFrameIdx = -1;
  gameSelect.value = key;
  lastRealGameValue = key;

  syncSourceControls();
  syncEmptyOverlays();
  setResultTab("timeline");
  syncResultChromeForMedia();

  setStageChip("ready", "Recorded sample · plays instantly");
  stageTransport.hidden = false;
  stageMediaBar.hidden = true;
  stageCaption.hidden = false;
  const durLabel = formatShortTime(replay.durationSec);
  const captionDetail = document.createElement("span");
  captionDetail.className = "studio-lg-only";
  captionDetail.textContent = " · each mark on the bar is a card's first appearance";
  stageCaptionText.replaceChildren(`Sample match · ${durLabel}`, captionDetail);
  btnRunLive.hidden = false;
  btnAnalyzeClear.hidden = true;

  renderTimeline(replay.appearances);
  const recordedPbp = computeRecordedPlayByPlay(replay, selectedTableLayout);
  activeTableSessionId = recordedPbp.sessionId;
  rawTableEvents = appendBoundedTableEvents([], recordedPbp.events, MAX_STUDIO_TABLE_EVENTS);
  activeLayoutSuggestion = selectedTableLayout === "unset" ? recordedPbp.layoutSuggestion : null;
  lastPlayByPlaySignature = "";
  renderPlayByPlay();
  updateExportButtonState();
  syncRecordedFrameAtTime(0);

  analyzeVideo.onerror = () => {
    if (token !== engineLoadToken || mediaMode !== "recorded-clip" || activeSampleKey !== key) return;
    showError(analyzeError, "Could not load the sample video clip.");
  };
  analyzeVideo.preload = "auto";
  analyzeVideo.src = clipUrl;
  analyzeVideo.controls = false;
  analyzeVideo.muted = true;
  analyzeVideo.playsInline = true;
  analyzeVideo.loop = false;
  analyzeVideo.dataset.mirror = "false";
  analyzeVideo.hidden = false;
  syncTransportUi();

  if (!reducedMotionMql.matches) {
    void analyzeVideo.play().catch(() => {
      syncPlayPauseButton();
    });
  }
  return "opened";
}

function openSamplePhoto(key: RemoteGameKey): void {
  const sample = activeSampleGames.get(key);
  if (!sample) return;
  showError(analyzeError, null);
  stopMedia();
  mediaMode = "sample-photo";
  activeSampleKey = key;
  gameSelect.value = key;
  lastRealGameValue = key;

  syncSourceControls();
  syncEmptyOverlays();
  setResultTab("onscreen");
  syncResultChromeForMedia();

  setStageChip("ready", "Recorded sample · no download");
  stageTransport.hidden = true;
  stageMediaBar.hidden = false;
  stageCaption.hidden = false;
  stageCaptionText.textContent = `Sample photo · ${sample.label} · hover or tap any card`;
  btnRunLive.hidden = false;
  btnAnalyzeClear.hidden = true;

  const renderSample = () => {
    if (mediaMode !== "sample-photo" || activeSampleKey !== key) return;
    const w = analyzeImg.naturalWidth || sample.width || 1600;
    const h = analyzeImg.naturalHeight || sample.height || 900;
    lastStageFrameSize = { width: w, height: h };
    const converted = stageBoxesFromSample(sample, w, h);
    lastRawStageBoxes = [];
    applyStageBoxesFromSource(converted.boxes);
    lastHandPolys = converted.hands;
    const firstRecognizedIdx = lastStageBoxes.findIndex((b) => b.cardId !== null);
    const defaultTargetIdx =
      sample.defaultCard >= 0 && lastStageBoxes.length > 0
        ? lastStageBoxes.findIndex((b) => b.cardId === sample.cards[sample.defaultCard]?.cardId)
        : firstRecognizedIdx;
    selectedBoxIdx = defaultTargetIdx >= 0 ? defaultTargetIdx : firstRecognizedIdx >= 0 ? firstRecognizedIdx : null;
    drawStageBoxes(lastStageBoxes, w, h);
    renderDetectedStageList(lastStageBoxes);
    if (selectedBoxIdx !== null) {
      const sel = lastStageBoxes[selectedBoxIdx]!;
      showSelectedCardInfo({
        name: sel.name ?? sel.cardId!,
        cardId: sel.cardId,
        rawCardId: sel.rawCardId ?? sel.cardId,
        metaLine: sel.metaLine,
        state: sel.state,
        sampleThumb: sel.sampleThumb,
        landscape: sel.landscape,
        corrected: sel.corrected,
      });
    }
  };

  analyzeImg.onload = renderSample;
  analyzeImg.onerror = () => {
    if (mediaMode !== "sample-photo" || activeSampleKey !== key) return;
    showError(analyzeError, "Could not load the sample frame.");
    setStageChip("error", "Sample unavailable");
  };
  analyzeImg.src = sample.still;
  analyzeImg.hidden = false;
  if (analyzeImg.complete && analyzeImg.naturalWidth > 0) renderSample();
}

function updateLiveStageChip(ep: string): void {
  const isGpu = ep.toLowerCase() === "webgpu";
  if (mediaMode === "webcam") {
    setStageChip("ready", isGpu ? "Live webcam · WebGPU" : "Live webcam · CPU");
  } else if (mediaMode === "video") {
    setStageChip("ready", isGpu ? "Live · WebGPU" : "Live · CPU (slower on this device)");
  } else if (mediaMode === "image") {
    setStageChip("ready", isGpu ? "Live · WebGPU" : "Live · CPU");
  }
}

function openLiveSampleClip(key: RemoteGameKey): void {
  const sample = activeSampleGames.get(key);
  const clipUrl = sample?.sampleClip ? safeMediaUrl(sample.sampleClip) : null;
  if (!sample || !clipUrl) return;
  showError(analyzeError, null);
  stopMedia();
  const token = engineLoadToken;
  let clipFailed = false;
  mediaMode = "video";
  activeSampleKey = key;
  activeMediaFilename = `${sample.label} sample clip`;
  gameSelect.value = key;
  lastRealGameValue = key;

  syncSourceControls();
  syncEmptyOverlays();
  setResultTab("timeline");
  syncResultChromeForMedia();

  stageTransport.hidden = false;
  stageMediaBar.hidden = true;
  stageCaption.hidden = false;
  stageCaptionText.textContent = `Live run · ${sample.label} sample clip`;
  btnRunLive.hidden = true;
  btnAnalyzeClear.hidden = false;
  btnAnalyzeClear.textContent = "Back to recorded sample";

  const isClipActive = () =>
    !clipFailed &&
    token === engineLoadToken &&
    mediaMode === "video" &&
    activeSampleKey === key &&
    gameSelect.value === key;

  analyzeVideo.onerror = () => {
    if (token !== engineLoadToken || mediaMode !== "video" || activeSampleKey !== key) return;
    clipFailed = true;
    cancelFastScan();
    engineLoadToken += 1;
    stopLoop();
    hideStageLoading();
    btnFastScan.disabled = true;
    fastScanStatus.textContent = "Video unreadable.";
    setStageChip("error", "Sample clip unavailable");
    showError(analyzeError, "Could not load or decode the sample video clip.");
  };

  analyzeVideo.addEventListener(
    "loadedmetadata",
    () => {
      if (!isClipActive()) return;
      syncTransportUi();
      syncFastScanBar();
      void ensureActiveEngine(
        `${sample.label} sample clip starts playing with live recognition as soon as this finishes.`,
        key,
      )
        .then((meta) => {
          if (!meta || !isClipActive()) return;
          updateLiveStageChip(meta.ep);
          void analyzeVideo.play().catch(() => {
            syncPlayPauseButton();
          });
        })
        .catch((err) => {
          if (!isClipActive()) return;
          setStageChip("error", "Could not load models");
          showError(analyzeError, err instanceof Error ? err.message : String(err));
        });
    },
    { once: true },
  );

  analyzeVideo.preload = "auto";
  analyzeVideo.src = clipUrl;
  analyzeVideo.controls = false;
  analyzeVideo.muted = true;
  analyzeVideo.playsInline = true;
  analyzeVideo.loop = false;
  analyzeVideo.dataset.mirror = "false";
  analyzeVideo.hidden = false;
}

btnRunLive.addEventListener("click", () => {
  const key = activeSampleKey;
  if (!key) return;
  if (mediaMode === "recorded-clip") {
    openLiveSampleClip(key);
    return;
  }
  if (mediaMode === "sample-photo" && analyzeImg.naturalWidth > 0) {
    mediaMode = "image";
    activeMediaFilename = `${REMOTE_GAMES[key].label} sample photo`;
    stageCaptionText.textContent = `Live check · ${activeMediaFilename}`;
    btnRunLive.hidden = true;
    btnAnalyzeClear.hidden = false;
    btnAnalyzeClear.textContent = "Back to recorded sample";
    syncResultChromeForMedia();
    void analyzeCurrentImage(key);
  }
});

// ---- Optional Decklist Boost (Inside Decklist Tab) ---------------------------

function resetDecklistBoost(): void {
  boostRawLines = [];
  decklistBoostInput.value = "";
  decklistBoostBadge.hidden = true;
  decklistBoostStatus.hidden = true;
  decklistBoostStatus.textContent = "";
  if (studioWorker) {
    const token = engineLoadToken;
    void sendWorkerRequest<WorkerToMainMessage>({
      type: "setBoost",
      requestId: nextRequestId++,
      sessionToken: token,
      boostLines: [],
    }).catch(() => undefined);
  }
}

btnBoostApply.addEventListener("click", () => {
  boostRawLines = parseDecklistBoostLines(decklistBoostInput.value);
  previewLocalBoost();
  if (studioWorker && activeEngineMeta && activeEngineMeta.key === gameSelect.value) {
    const token = engineLoadToken;
    void sendWorkerRequest<WorkerToMainMessage>({
      type: "setBoost",
      requestId: nextRequestId++,
      sessionToken: token,
      boostLines: boostRawLines,
    })
      .then((reply) => {
        if (token === engineLoadToken && reply.type === "boostResult") {
          renderBoostSummary(reply.boost);
        }
      })
      .catch(() => undefined);
  }
  if (mediaMode === "image") void analyzeCurrentImage();
});

btnBoostClear.addEventListener("click", () => {
  resetDecklistBoost();
  if (mediaMode === "image") void analyzeCurrentImage();
});

// ---- Worker Inference Calls --------------------------------------------------

async function analyzeCurrentImage(restoreSampleOnCancel: RemoteGameKey | null = null): Promise<void> {
  if (mediaMode !== "image" || !analyzeImg.naturalWidth) return;
  const token = engineLoadToken;
  const choice = gameSelect.value;
  const target = currentEngineTarget();
  hoveredBoxIdx = null;
  selectedBoxIdx = null;
  selectedCardId = null;
  seekHighlight = null;
  resetStageCursor();
  try {
    const capturedTarget = analysisSize(analyzeImg.naturalWidth, analyzeImg.naturalHeight, STILL_ANALYSIS_WIDTH);
    const frame = captureSourceFrame(analyzeImg, capturedTarget);
    if (!frame) return;

    const needsLoad = !activeEngineMeta || activeEngineMeta.key !== choice;
    if (needsLoad) {
      loadingCancelRestoreSample = restoreSampleOnCancel;
      showStageLoading(
        modelsLoadedOnce ? `Loading ${currentGameLabel()}` : "Getting the card recognizer",
        `${activeMediaFilename || "Your photo"} will be analyzed as soon as this finishes.`,
        modelsLoadedOnce ? `Loading ${currentGameLabel()} card index...` : "Starting download (~31 MB one time)...",
        modelsLoadedOnce ? 35 : 8,
      );
      setStageChip("busy", "Loading recognizer...");
    } else {
      setStageChip("busy", "Recognizing cards...");
    }

    const reply = await sendWorkerRequest<WorkerToMainMessage>(
      {
        type: "analyzeImage",
        requestId: nextRequestId++,
        sessionToken: token,
        target,
        width: frame.width,
        height: frame.height,
        rgba: frame.rgba,
        boostLines: boostRawLines,
      },
      [frame.rgba],
      (message, loadedBytes, totalBytes) => {
        if (token === engineLoadToken && gameSelect.value === choice && mediaMode === "image") {
          updateStageLoadingProgress(message, loadedBytes, totalBytes);
        }
      },
    );
    if (token !== engineLoadToken || gameSelect.value !== choice || mediaMode !== "image") return;
    hideStageLoading();
    if (reply.type === "stale" || reply.type !== "imageResult") return;

    if (reply.metadata) applyEngineMetadata(reply.metadata);
    else updateEngineSummary(reply.summary);
    renderBoostSummary(reply.boost);

    lastHandPolys = [];
    lastRawStageBoxes = reply.stageBoxes;
    applyStageBoxesFromSource(materializeStageBoxes(reply.stageBoxes, reply.frameWidth));
    lastStageFrameSize = { width: reply.frameWidth, height: reply.frameHeight };
    const firstAcceptedIdx = lastStageBoxes.findIndex((b) => b.cardId !== null);
    if (firstAcceptedIdx >= 0) {
      selectedBoxIdx = firstAcceptedIdx;
      const firstAccepted = lastStageBoxes[firstAcceptedIdx]!;
      showSelectedCardInfo({
        name: firstAccepted.name ?? firstAccepted.cardId!,
        cardId: firstAccepted.cardId,
        rawCardId: firstAccepted.rawCardId ?? firstAccepted.cardId,
        metaLine: firstAccepted.metaLine,
        state: firstAccepted.state,
        corrected: firstAccepted.corrected,
      });
    } else {
      resetSelectedCard();
    }
    drawStageBoxes(lastStageBoxes, reply.frameWidth, reply.frameHeight);
    renderDetectedStageList(lastStageBoxes);
    updateLiveStageChip(reply.summary.ep);
    announce(`${reply.hits} card${reply.hits === 1 ? "" : "s"} recognized.`);
  } catch (err) {
    if (token !== engineLoadToken || gameSelect.value !== choice || mediaMode !== "image") return;
    hideStageLoading();
    setStageChip("error", "Analysis failed");
    showError(analyzeError, err instanceof Error ? err.message : String(err));
  }
}

async function analyzeVideoStep(
  expectedGen: number,
  opts?: { allowPaused?: boolean },
): Promise<boolean> {
  if (analyzeInFlight || (mediaMode !== "video" && mediaMode !== "webcam")) return true;
  if (mediaMode === "webcam" && (webcamPaused || !webcamEngineReady)) return true;
  if (mediaMode === "video" && !opts?.allowPaused && (analyzeVideo.paused || analyzeVideo.ended)) return true;
  if (!(analyzeVideo.videoWidth > 0 && analyzeVideo.videoHeight > 0)) return true;

  const token = engineLoadToken;
  const choice = gameSelect.value;
  const modeAtStart = mediaMode;
  const target = currentEngineTarget();
  analyzeInFlight = true;
  try {
    const size = analysisSize(analyzeVideo.videoWidth, analyzeVideo.videoHeight, LIVE_ANALYSIS_WIDTH);
    const frame = captureSourceFrame(analyzeVideo, size);
    if (!frame) return true;
    const tSec =
      mediaMode === "webcam"
        ? (performance.now() - lastWebcamStartMs) / 1000
        : analyzeVideo.currentTime;
    const reply = await sendWorkerRequest<WorkerToMainMessage>(
      {
        type: "pushFrame",
        requestId: nextRequestId++,
        sessionToken: token,
        target,
        width: frame.width,
        height: frame.height,
        rgba: frame.rgba,
        tSec,
        boostLines: boostRawLines,
        tableLayout: selectedTableLayout,
      },
      [frame.rgba],
      (message, loadedBytes, totalBytes) => {
        if (token === engineLoadToken && gameSelect.value === choice && mediaMode === modeAtStart) {
          updateStageLoadingProgress(message, loadedBytes, totalBytes);
        }
      },
    );
    if (
      token !== engineLoadToken ||
      expectedGen !== loopGeneration ||
      gameSelect.value !== choice ||
      mediaMode !== modeAtStart
    ) {
      return true;
    }
    if (reply.type === "stale" || reply.type !== "frameResult") return true;

    if (reply.metadata) applyEngineMetadata(reply.metadata);
    else updateEngineSummary(reply.summary);
    renderBoostSummary(reply.boost);
    updateLiveStageChip(reply.summary.ep);

    if (reply.analysisUpdated && reply.stageBoxes) {
      analyzeStage.dataset.liveFrames = String(Number(analyzeStage.dataset.liveFrames || "0") + 1);
      analyzeStage.dataset.liveBoxes = String(reply.stageBoxes.length);
      seekHighlight = null;
      lastHandPolys = [];
      lastRawStageBoxes = reply.stageBoxes;
      applyStageBoxesFromSource(materializeStageBoxes(reply.stageBoxes, reply.frameWidth));
      lastStageFrameSize = { width: reply.frameWidth, height: reply.frameHeight };
      selectedBoxIdx = reconcileSelectedBoxIndex(lastStageBoxes, selectedCardId, selectedRawCardId);
      syncHoverAtLastPointer({ skipDraw: true });
      drawStageBoxes(lastStageBoxes, reply.frameWidth, reply.frameHeight);
      for (const item of lastStageBoxes) {
        if (item.cardId && item.state !== "hand") {
          lastStateByCardId.set(item.cardId, { state: item.state, tiltDeg: item.tiltDeg });
        }
      }
      renderDetectedStageList(lastStageBoxes);
      if (selectedBoxIdx === null && hoveredBoxIdx === null && selectedCardId === null && cardFixEditor.hidden) {
        const firstRecognized = lastStageBoxes.find((b) => b.cardId !== null);
        if (firstRecognized) {
          showSelectedCardInfo({
            name: firstRecognized.name ?? firstRecognized.cardId!,
            cardId: firstRecognized.cardId,
            rawCardId: firstRecognized.rawCardId ?? firstRecognized.cardId,
            metaLine: firstRecognized.metaLine,
            state: firstRecognized.state,
            corrected: firstRecognized.corrected,
          });
        }
      }
    }
    renderTimeline(reply.appearances);
    if (typeof reply.tableSessionId === "string" && Array.isArray(reply.newTableEvents)) {
      appendTableEvents(reply.tableSessionId, reply.newTableEvents);
    }
    if (selectedTableLayout === "unset") {
      activeLayoutSuggestion = reply.layoutSuggestion ?? null;
      renderLayoutSuggestionBar();
    }
    return true;
  } catch (err) {
    if (token !== engineLoadToken || gameSelect.value !== choice || mediaMode !== modeAtStart) return true;
    setStageChip("error", "Frame analysis interrupted");
    showError(analyzeError, err instanceof Error ? err.message : String(err));
    return false;
  } finally {
    analyzeInFlight = false;
  }
}

// ---- Fast Offline Full-Clip Scanner ------------------------------------------

function syncFastScanBar(statusOverride?: string): void {
  if (mediaMode !== "video") {
    stageFastScan.hidden = true;
    fastScanProgress.hidden = true;
    return;
  }
  const plan = computeFastScanPlan(analyzeVideo.duration);
  stageFastScan.hidden = false;
  if (fastScanning) {
    btnFastScan.disabled = false;
    btnFastScan.dataset.scanning = "true";
    btnFastScanLabel.textContent = "Stop scan";
    fastScanProgress.hidden = false;
    if (statusOverride !== undefined) fastScanStatus.textContent = statusOverride;
    return;
  }
  btnFastScan.dataset.scanning = "false";
  btnFastScanLabel.textContent = "Scan full clip";
  fastScanProgress.hidden = true;
  if (!plan) {
    btnFastScan.disabled = true;
    fastScanStatus.textContent = "Clip duration unavailable; press Play to analyze live.";
    return;
  }
  btnFastScan.disabled = false;
  if (statusOverride !== undefined) {
    fastScanStatus.textContent = statusOverride;
    return;
  }
  if (plan.durationSec > LONG_CLIP_PROMPT_SEC) {
    fastScanStatus.textContent = `${formatShortTime(plan.durationSec)} clip · scan ${plan.totalFrames} frames faster than real time (${plan.stepSec}s step), or press Play.`;
  } else {
    fastScanStatus.textContent = `Scan all ${plan.totalFrames} frames faster than real time (${plan.stepSec}s step).`;
  }
}

function cancelFastScan(opts?: { keepStatus?: boolean }): void {
  fastScanToken += 1;
  if (fastScanAbort) {
    fastScanAbort.abort();
    fastScanAbort = null;
  }
  if (!fastScanning) return;
  fastScanning = false;
  if (mediaMode === "video" && activeEngineMeta) {
    updateLiveStageChip(activeEngineMeta.ep);
  }
  if (opts?.keepStatus && mediaMode === "video") {
    const cardsFound = groupDecklistEntries(lastAppearances).length;
    const cur = formatShortTime(analyzeVideo.currentTime || 0);
    const dur = formatShortTime(effectiveVideoDuration());
    const msg = `Stopped at ${cur} / ${dur} · ${cardsFound} card${cardsFound === 1 ? "" : "s"} kept.`;
    syncFastScanBar(msg);
    announce(msg);
  } else {
    syncFastScanBar();
  }
}

function seekVideoTo(video: HTMLVideoElement, tSec: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  const safeTarget = Number.isFinite(video.duration) && video.duration > 0
    ? Math.max(0, Math.min(tSec, Math.max(0, video.duration - 0.05)))
    : Math.max(0, tSec);
  if (Math.abs(video.currentTime - safeTarget) < 0.02 && video.readyState >= 2) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error(`Video seek failed at ${formatShortTime(safeTarget)}.`));
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out seeking to ${formatShortTime(safeTarget)}.`));
    }, 15000);
    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    video.addEventListener("seeked", onSeeked, { once: true });
    video.addEventListener("error", onError, { once: true });
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      video.currentTime = safeTarget;
    } catch (err) {
      cleanup();
      reject(err instanceof Error ? err : new Error("Video seek failed."));
    }
  });
}

async function startFastClipScan(): Promise<void> {
  if (mediaMode !== "video") return;
  if (fastScanning) {
    cancelFastScan({ keepStatus: true });
    return;
  }
  const plan = computeFastScanPlan(analyzeVideo.duration);
  if (!plan) {
    syncFastScanBar();
    return;
  }

  userInteracted = true;
  showError(analyzeError, null);
  stopLoop();
  analyzeVideo.pause();
  syncPlayPauseButton();

  fastScanning = true;
  const scanToken = ++fastScanToken;
  const abort = new AbortController();
  fastScanAbort = abort;
  const token = engineLoadToken;
  const choice = gameSelect.value;
  const target = currentEngineTarget();

  const isScanActive = () =>
    fastScanning &&
    scanToken === fastScanToken &&
    !abort.signal.aborted &&
    token === engineLoadToken &&
    mediaMode === "video" &&
    gameSelect.value === choice;

  fastScanProgress.value = 0;
  syncFastScanBar(`Preparing fast scan (${plan.totalFrames} frames)...`);

  try {
    const meta = await ensureActiveEngine(
      `Fast scan of ${activeMediaFilename} starts automatically as soon as this finishes.`,
    );
    if (!meta || !isScanActive()) return;

    // Wait briefly if a single paused seek analysis is still finishing before resetting scanner.
    // Use setTimeout (never scheduler.yield) so waiting on async worker I/O never starves timers/UI.
    while (analyzeInFlight && isScanActive()) {
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, 30);
      });
    }
    if (!isScanActive()) return;

    if (studioWorker) {
      studioWorker.postMessage({ type: "resetScanner", sessionToken: token } satisfies MainToWorkerMessage);
    }
    seekHighlight = null;
    lastRawStageBoxes = [];
    lastSourceStageBoxes = [];
    lastStageBoxes = [];
    lastHandPolys = [];
    lastStateByCardId.clear();
    selectedBoxIdx = null;
    hoveredBoxIdx = null;
    clearCanvas();
    renderDetectedStageList([]);
    lastRawAppearances = [];
    lastAppearances = [];
    lastTimelineSignature = "";
    lastPlayByPlaySignature = "";
    activeTableSessionId = null;
    rawTableEvents = [];
    activeLayoutSuggestion = null;
    dismissedLayoutSuggestion = null;
    renderTimeline([]);
    renderPlayByPlay();
    renderLayoutSuggestionBar();

    const epTag = meta.ep === "webgpu" ? "WebGPU" : "CPU";
    setStageChip("busy", `Scanning · ${epTag}`);

    const startedAt = performance.now();
    let consecutiveErrors = 0;
    let framesScanned = 0;
    let lastScannedSec = 0;

    for (let i = 0; i < plan.timestamps.length; i += 1) {
      if (!isScanActive()) return;
      const tSec = plan.timestamps[i]!;
      await seekVideoTo(analyzeVideo, tSec, abort.signal);
      if (!isScanActive()) return;

      if (!(analyzeVideo.videoWidth > 0 && analyzeVideo.videoHeight > 0)) continue;
      const size = analysisSize(analyzeVideo.videoWidth, analyzeVideo.videoHeight, LIVE_ANALYSIS_WIDTH);
      const frame = captureSourceFrame(analyzeVideo, size);
      if (!frame) continue;

      let reply: WorkerToMainMessage;
      try {
        reply = await sendWorkerRequest<WorkerToMainMessage>(
          {
            type: "pushFrame",
            requestId: nextRequestId++,
            sessionToken: token,
            target,
            width: frame.width,
            height: frame.height,
            rgba: frame.rgba,
            tSec,
            boostLines: boostRawLines,
            tableLayout: selectedTableLayout,
          },
          [frame.rgba],
        );
      } catch (frameErr) {
        if (!isScanActive()) return;
        consecutiveErrors += 1;
        if (consecutiveErrors >= MAX_CONSECUTIVE_LOOP_FAILURES) {
          throw frameErr;
        }
        continue;
      }

      if (!isScanActive()) return;
      if (reply.type === "stale" || reply.type !== "frameResult") return;

      consecutiveErrors = 0;
      framesScanned += 1;
      lastScannedSec = tSec;
      if (reply.metadata) applyEngineMetadata(reply.metadata);
      else updateEngineSummary(reply.summary);
      renderBoostSummary(reply.boost);
      const liveEp = reply.summary.ep === "webgpu" ? "WebGPU" : "CPU";
      setStageChip("busy", `Scanning · ${liveEp}`);

      if (reply.analysisUpdated && reply.stageBoxes) {
        analyzeStage.dataset.liveFrames = String(framesScanned);
        analyzeStage.dataset.liveBoxes = String(reply.stageBoxes.length);
        lastHandPolys = [];
        lastRawStageBoxes = reply.stageBoxes;
        applyStageBoxesFromSource(materializeStageBoxes(reply.stageBoxes, reply.frameWidth));
        lastStageFrameSize = { width: reply.frameWidth, height: reply.frameHeight };
        selectedBoxIdx = reconcileSelectedBoxIndex(lastStageBoxes, selectedCardId, selectedRawCardId);
        drawStageBoxes(lastStageBoxes, reply.frameWidth, reply.frameHeight);
        for (const item of lastStageBoxes) {
          if (item.cardId && item.state !== "hand") {
            lastStateByCardId.set(item.cardId, { state: item.state, tiltDeg: item.tiltDeg });
          }
        }
        renderDetectedStageList(lastStageBoxes);
        if (selectedBoxIdx === null && hoveredBoxIdx === null && selectedCardId === null && cardFixEditor.hidden) {
          const firstRecognized = lastStageBoxes.find((b) => b.cardId !== null);
          if (firstRecognized) {
            showSelectedCardInfo({
              name: firstRecognized.name ?? firstRecognized.cardId!,
              cardId: firstRecognized.cardId,
              rawCardId: firstRecognized.rawCardId ?? firstRecognized.cardId,
              metaLine: firstRecognized.metaLine,
              state: firstRecognized.state,
              corrected: firstRecognized.corrected,
            });
          }
        }
      }

      renderTimeline(reply.appearances);
      if (typeof reply.tableSessionId === "string" && Array.isArray(reply.newTableEvents)) {
        appendTableEvents(reply.tableSessionId, reply.newTableEvents);
      }
      if (selectedTableLayout === "unset" && reply.layoutSuggestion) {
        activeLayoutSuggestion = reply.layoutSuggestion;
        renderLayoutSuggestionBar();
      }

      const uniqueCards = groupDecklistEntries(lastAppearances).length;
      const prog = formatFastScanProgress({
        doneFrames: i + 1,
        totalFrames: plan.totalFrames,
        currentSec: tSec,
        durationSec: plan.durationSec,
        uniqueCards,
        elapsedMs: performance.now() - startedAt,
      });
      fastScanProgress.value = prog.pct;
      fastScanStatus.textContent = prog.statusLine;
      syncTransportUi();
      await yieldToMainThread();
    }

    if (!isScanActive()) return;
    const elapsedSec = Math.max(0.1, (performance.now() - startedAt) / 1000);
    const scannedSpanSec = plan.truncated ? Math.max(plan.stepSec, lastScannedSec) : plan.durationSec;
    const speed = scannedSpanSec / elapsedSec;
    const uniqueCards = groupDecklistEntries(lastAppearances).length;
    const elapsedLabel =
      elapsedSec >= 60
        ? `${Math.floor(elapsedSec / 60)}m ${Math.round(elapsedSec % 60)}s`
        : `${elapsedSec.toFixed(1)}s`;
    const speedPart = Number.isFinite(speed) && speed >= 0.1 ? ` (${speed.toFixed(1)}×)` : "";
    const truncPart = plan.truncated ? " · 4h cap reached" : "";
    const doneMsg = `Scanned ${formatShortTime(scannedSpanSec)} in ${elapsedLabel}${speedPart} · ${uniqueCards} unique card${uniqueCards === 1 ? "" : "s"}${truncPart}.`;

    fastScanning = false;
    fastScanAbort = null;
    if (activeEngineMeta) updateLiveStageChip(activeEngineMeta.ep);
    syncFastScanBar(doneMsg);
    announce(doneMsg);
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") return;
    if (!isScanActive()) return;
    fastScanning = false;
    fastScanAbort = null;
    setStageChip("error", "Scan interrupted");
    const msg = err instanceof Error ? err.message : String(err);
    showError(analyzeError, msg);
    const cardsFound = groupDecklistEntries(lastAppearances).length;
    syncFastScanBar(`Scan stopped · ${cardsFound} card${cardsFound === 1 ? "" : "s"} kept.`);
  } finally {
    if (scanToken === fastScanToken) {
      const wasScanning = fastScanning;
      fastScanning = false;
      fastScanAbort = null;
      if (wasScanning) {
        if (mediaMode === "video" && activeEngineMeta) updateLiveStageChip(activeEngineMeta.ep);
        syncFastScanBar();
      }
    }
  }
}

btnFastScan.addEventListener("click", () => {
  if (fastScanning) {
    cancelFastScan({ keepStatus: true });
  } else {
    void startFastClipScan();
  }
});

// ---- User Media Upload, Paste & Webcam ---------------------------------------

const ALLOWED_VIDEO_MIMES: ReadonlyMap<string, string> = new Map([
  ["video/mp4", "video/mp4"],
  ["video/webm", "video/webm"],
  ["video/quicktime", "video/quicktime"],
]);

const ALLOWED_IMAGE_MIMES: ReadonlyMap<string, string> = new Map([
  ["image/png", "image/png"],
  ["image/jpeg", "image/jpeg"],
  ["image/webp", "image/webp"],
  ["image/gif", "image/gif"],
  ["image/avif", "image/avif"],
  ["image/bmp", "image/bmp"],
]);

function safeMediaMime(file: File): { kind: "video" | "image"; mime: string } | null {
  const rawType = file.type.toLowerCase().trim();
  const videoMime = ALLOWED_VIDEO_MIMES.get(rawType);
  if (videoMime) return { kind: "video", mime: videoMime };
  const imageMime = ALLOWED_IMAGE_MIMES.get(rawType);
  if (imageMime) return { kind: "image", mime: imageMime };
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".mp4")) return { kind: "video", mime: "video/mp4" };
  if (lower.endsWith(".webm")) return { kind: "video", mime: "video/webm" };
  if (lower.endsWith(".mov")) return { kind: "video", mime: "video/quicktime" };
  if (lower.endsWith(".png")) return { kind: "image", mime: "image/png" };
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return { kind: "image", mime: "image/jpeg" };
  if (lower.endsWith(".webp")) return { kind: "image", mime: "image/webp" };
  if (lower.endsWith(".gif")) return { kind: "image", mime: "image/gif" };
  if (lower.endsWith(".avif")) return { kind: "image", mime: "image/avif" };
  if (lower.endsWith(".bmp")) return { kind: "image", mime: "image/bmp" };
  return null;
}

function openMediaFile(file: File): void {
  userInteracted = true;
  showError(analyzeError, null);
  if (gameSelect.value === OPEN_LOCAL_FOLDER_VALUE) {
    gameSelect.value = lastRealGameValue;
  }
  stopMedia();
  const resolved = safeMediaMime(file);
  if (!resolved) {
    showError(analyzeError, "Unsupported file format. Choose a PNG, JPEG, WebP, MP4, WebM, or MOV file.");
    syncSourceControls();
    syncEmptyOverlays();
    return;
  }
  const safeBlob = file.slice(0, file.size, resolved.mime);
  const rawUrl = URL.createObjectURL(safeBlob);
  const blobPrefix = `blob:${window.location.origin}/`;
  const blobId = rawUrl.startsWith(blobPrefix) ? rawUrl.slice(blobPrefix.length) : "";
  if (!/^[a-zA-Z0-9-]+$/.test(blobId)) {
    URL.revokeObjectURL(rawUrl);
    return;
  }
  mediaObjectUrl = `${blobPrefix}${encodeURIComponent(blobId)}`;
  activeMediaFilename = file.name || "Pasted screenshot";
  sourceMode = "upload";

  if (resolved.kind === "video") {
    const token = engineLoadToken;
    mediaMode = "video";
    syncSourceControls();
    syncEmptyOverlays();
    setResultTab("timeline");
    syncResultChromeForMedia();

    stageTransport.hidden = false;
    stageMediaBar.hidden = true;
    stageCaption.hidden = false;
    stageCaptionText.textContent = `${activeMediaFilename} · click any timestamp to jump`;
    btnRunLive.hidden = true;
    btnAnalyzeClear.hidden = false;
    btnAnalyzeClear.textContent = "Remove file";

    analyzeVideo.onerror = () => {
      if (token !== engineLoadToken || mediaMode !== "video") return;
      cancelFastScan();
      engineLoadToken += 1;
      stopLoop();
      hideStageLoading();
      btnFastScan.disabled = true;
      fastScanStatus.textContent = "Video unreadable.";
      setStageChip("error", "Video unreadable");
      showError(analyzeError, "Could not decode that video file. Try an MP4 (H.264) or WebM clip.");
    };
    analyzeVideo.src = mediaObjectUrl;
    analyzeVideo.controls = false;
    analyzeVideo.muted = true;
    analyzeVideo.playsInline = true;
    analyzeVideo.loop = false;
    analyzeVideo.hidden = false;
    analyzeVideo.dataset.mirror = "false";
    analyzeVideo.addEventListener(
      "loadedmetadata",
      () => {
        if (token !== engineLoadToken || mediaMode !== "video") return;
        syncTransportUi();
        syncFastScanBar();
        const isLongClip = Number.isFinite(analyzeVideo.duration) && analyzeVideo.duration > LONG_CLIP_PROMPT_SEC;
        void ensureActiveEngine(
          isLongClip
            ? `${activeMediaFilename} is ready to scan as soon as this finishes.`
            : `${activeMediaFilename} starts playing with live recognition as soon as this finishes.`,
        )
          .then((meta) => {
            if (!meta || token !== engineLoadToken || mediaMode !== "video") return;
            updateLiveStageChip(meta.ep);
            syncFastScanBar();
            if (isLongClip) {
              // Analyze frame 0 immediately so outlines appear without forcing 1x playback on long matches.
              void analyzeVideoStep(loopGeneration, { allowPaused: true });
              syncPlayPauseButton();
            } else {
              void analyzeVideo.play().catch(() => {
                syncPlayPauseButton();
              });
            }
          })
          .catch((err) => {
            if (token !== engineLoadToken || mediaMode !== "video") return;
            setStageChip("error", "Could not load models");
            showError(analyzeError, err instanceof Error ? err.message : String(err));
          });
      },
      { once: true },
    );
  } else {
    mediaMode = "image";
    syncSourceControls();
    syncEmptyOverlays();
    setResultTab("onscreen");
    syncResultChromeForMedia();

    stageTransport.hidden = true;
    stageMediaBar.hidden = false;
    stageCaption.hidden = false;
    stageCaptionText.textContent = `${activeMediaFilename} · hover or tap any card`;
    btnRunLive.hidden = true;
    btnAnalyzeClear.hidden = false;
    btnAnalyzeClear.textContent = "Remove file";

    analyzeImg.onload = () => void analyzeCurrentImage();
    analyzeImg.onerror = () => {
      showError(analyzeError, "Could not decode that image file.");
      setStageChip("error", "Image unreadable");
    };
    analyzeImg.src = mediaObjectUrl;
    analyzeImg.hidden = false;
  }
}

async function loadWebcamEngine(startToken: number): Promise<void> {
  webcamEngineFailed = false;
  try {
    const meta = await ensureActiveEngine("Live webcam recognition starts as soon as this finishes.");
    if (!meta || startToken !== webcamStartToken || panelAnalyze.hidden || mediaMode !== "webcam") return;
    webcamEngineReady = true;
    webcamEngineFailed = false;
    consecutiveLoopFailures = 0;
    if (!webcamPaused) {
      updateLiveStageChip(meta.ep);
      startVideoLoop();
    }
  } catch (err) {
    if (startToken !== webcamStartToken || panelAnalyze.hidden || mediaMode !== "webcam") return;
    webcamEngineReady = false;
    webcamEngineFailed = true;
    setStageChip("error", "Could not load models");
    showError(analyzeError, err instanceof Error ? err.message : String(err));
  }
}

async function startWebcam(): Promise<void> {
  userInteracted = true;
  showError(analyzeError, null);
  if (gameSelect.value === OPEN_LOCAL_FOLDER_VALUE) {
    gameSelect.value = lastRealGameValue;
  }
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
    showError(analyzeError, "Webcam access is unavailable in this browser or context. Drop a photo or clip instead.");
    return;
  }
  stopMedia();
  sourceMode = "webcam";
  syncSourceControls();
  const startToken = ++webcamStartToken;
  setStageChip("busy", "Requesting camera...");
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    if (startToken !== webcamStartToken || panelAnalyze.hidden) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    webcamStream = stream;
    mediaMode = "webcam";
    webcamEngineReady = false;
    webcamEngineFailed = false;
    webcamPaused = false;
    webcamMirrored = false;
    lastWebcamStartMs = performance.now();
    analyzeVideo.srcObject = stream;
    analyzeVideo.controls = false;
    analyzeVideo.muted = true;
    analyzeVideo.dataset.mirror = "false";
    analyzeVideo.hidden = false;
    await analyzeVideo.play();
    if (startToken !== webcamStartToken || panelAnalyze.hidden) {
      stopMedia();
      return;
    }
    syncEmptyOverlays();
    setResultTab("timeline");
    syncResultChromeForMedia();

    stageTransport.hidden = true;
    stageMediaBar.hidden = false;
    btnWebcamPause.hidden = false;
    btnWebcamPause.textContent = "Pause";
    btnWebcamMirror.hidden = false;
    btnWebcamMirror.setAttribute("aria-pressed", "false");
    btnWebcamStop.hidden = false;
    stageCaption.hidden = false;
    stageCaptionText.textContent = "Live webcam · cards appear in Timeline and Decklist as you play";
    btnRunLive.hidden = true;
    btnAnalyzeClear.hidden = true;
  } catch (err) {
    if (startToken !== webcamStartToken) return;
    stopMedia();
    syncEmptyOverlays();
    const isDenied = err instanceof DOMException && (err.name === "NotAllowedError" || err.name === "PermissionDeniedError");
    showError(
      analyzeError,
      isDenied
        ? "Camera permission was denied. Allow camera access in your browser settings or drop an image or video clip instead."
        : "Could not start the webcam. Check that a camera is connected and not in use by another app.",
    );
    return;
  }

  // Model loading runs outside the camera try/catch so network or runtime errors keep the
  // active camera preview controllable and surface the real error message.
  await loadWebcamEngine(startToken);
}

btnWebcamStart.addEventListener("click", () => void startWebcam());

btnWebcamPause.addEventListener("click", () => {
  webcamPaused = !webcamPaused;
  btnWebcamPause.textContent = webcamPaused ? "Resume" : "Pause";
  if (webcamPaused) {
    stopLoop();
    analyzeVideo.pause();
    setStageChip("ready", "Webcam paused");
  } else {
    consecutiveLoopFailures = 0;
    void analyzeVideo.play().catch(() => {});
    if (webcamEngineReady && activeEngineMeta) {
      updateLiveStageChip(activeEngineMeta.ep);
      startVideoLoop();
    } else if (webcamEngineFailed) {
      void loadWebcamEngine(webcamStartToken);
    } else {
      setStageChip("busy", "Loading recognizer...");
    }
  }
});

btnWebcamMirror.addEventListener("click", () => {
  webcamMirrored = !webcamMirrored;
  analyzeVideo.dataset.mirror = String(webcamMirrored);
  btnWebcamMirror.setAttribute("aria-pressed", String(webcamMirrored));
  if (lastRawStageBoxes.length > 0 && lastStageFrameSize) {
    applyStageBoxesFromSource(materializeStageBoxes(lastRawStageBoxes, lastStageFrameSize.width));
    drawStageBoxes(lastStageBoxes, lastStageFrameSize.width, lastStageFrameSize.height);
  }
});

btnWebcamStop.addEventListener("click", () => {
  webcamStartToken += 1;
  stopMedia();
  syncSourceControls();
  syncEmptyOverlays();
  announce("Webcam stopped.");
});

btnAnalyzeClear.addEventListener("click", () => {
  const sampleKey = activeSampleKey;
  webcamStartToken += 1;
  stopMedia();
  if (sampleKey && activeSampleGames.has(sampleKey) && sourceMode === "sample") {
    void openBestSampleForGame(sampleKey);
    return;
  }
  syncSourceControls();
  syncEmptyOverlays();
});

mediaInput.addEventListener("change", () => {
  const file = mediaInput.files?.[0];
  mediaInput.value = "";
  if (file) openMediaFile(file);
});

// Drag & drop + Cmd+V paste for Analyze.
analyzeStage.addEventListener("dragover", (e) => {
  e.preventDefault();
  analyzeStage.dataset.drag = "true";
});
analyzeStage.addEventListener("dragleave", () => {
  delete analyzeStage.dataset.drag;
});
analyzeStage.addEventListener("drop", (e) => {
  e.preventDefault();
  delete analyzeStage.dataset.drag;
  const file = e.dataTransfer?.files?.[0];
  if (file) openMediaFile(file);
});

document.addEventListener("paste", (e) => {
  if (panelAnalyze.hidden) return;
  const items = Array.from(e.clipboardData?.items ?? []);
  const imageItem = items.find((it) => ALLOWED_IMAGE_MIMES.has(it.type.toLowerCase().trim()));
  if (!imageItem) return;
  const file = imageItem.getAsFile();
  const safeMime = ALLOWED_IMAGE_MIMES.get(imageItem.type.toLowerCase().trim());
  if (file && safeMime) {
    e.preventDefault();
    void file.arrayBuffer().then((buf) => {
      openMediaFile(new File([new Uint8Array(buf)], "pasted-screenshot.png", { type: safeMime }));
    });
  }
});

// ---- Exports: YouTube Timestamps / Card List, CSV, Replay JSON ---------------

let exportNoteTimer: number | null = null;
function showExportNote(text: string, durationMs = 2600): void {
  exportNote.textContent = text;
  exportNote.hidden = false;
  if (exportNoteTimer !== null) window.clearTimeout(exportNoteTimer);
  exportNoteTimer = window.setTimeout(() => {
    exportNote.hidden = true;
    exportNoteTimer = null;
  }, durationMs);
}

btnTsChapters.addEventListener("click", () => {
  timestampExportMode = "chapters";
  syncExportPrimaryUi();
});

btnTsIndex.addEventListener("click", () => {
  timestampExportMode = "index";
  syncExportPrimaryUi();
});

btnCopyPrimary.addEventListener("click", () => {
  void (async () => {
    if (isPhotoMode() || activeResultTab === "onscreen") {
      const text = formatCardListText(lastStageBoxes);
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        setUnsavedCardFixes(false);
        const count = text.split("\n").length;
        showExportNote(`Copied ${count} card${count === 1 ? "" : "s"} to clipboard.`);
      } catch {
        showExportNote("Could not access clipboard.");
      }
      return;
    }

    if (activeResultTab === "decklist") {
      const text = formatPlainDecklistText(lastAppearances);
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        setUnsavedCardFixes(false);
        const count = text.split("\n").length;
        showExportNote(`Copied ${count} decklist line${count === 1 ? "" : "s"} (plain text).`);
      } catch {
        showExportNote("Could not access clipboard.");
      }
      return;
    }

    if (timestampExportMode === "chapters") {
      const clipDur = effectiveVideoDuration();
      const result = formatYoutubeChapters(lastAppearances, clipDur > 0 ? { durationSec: clipDur } : undefined);
      if (!result.text) return;
      try {
        await navigator.clipboard.writeText(result.text);
        setUnsavedCardFixes(false);
        if (result.validYoutubeChapters) {
          showExportNote(`Copied ${result.chapterCount} YouTube chapters (10s+ spacing).`, 3600);
        } else {
          showExportNote(
            `Fewer than 3 chapters (10s+ apart): copied ${result.lineCount} clickable timestamp${result.lineCount === 1 ? "" : "s"}.`,
            4800,
          );
        }
      } catch {
        showExportNote("Could not access clipboard.");
      }
      return;
    }

    const text = formatYoutubeTimestamps(lastAppearances);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setUnsavedCardFixes(false);
      const count = text.split("\n").length;
      showExportNote(`Copied ${count} card timestamp line${count === 1 ? "" : "s"}.`);
    } catch {
      showExportNote("Could not access clipboard.");
    }
  })();
});

btnExportCsv.addEventListener("click", () => {
  if (isPhotoMode()) {
    const recognized = lastStageBoxes.filter((b) => b.cardId !== null);
    if (recognized.length === 0) return;
    const rows = [
      ["card_id", "card_name", "state"].join(","),
      ...recognized.map((b) => [csvCell(displayCardIdLabel(b.cardId!, "CUSTOM")), csvCell(b.name ?? b.cardId!), canonicalStateLabel(b.state)].join(",")),
    ];
    downloadBlob(new Blob([`${rows.join("\n")}\n`], { type: "text/csv;charset=utf-8" }), "tabletopcv-cards.csv");
    setUnsavedCardFixes(false);
    showExportNote("Downloaded card list CSV.");
    return;
  }

  const entries = groupDecklistEntries(lastAppearances);
  if (entries.length === 0) return;
  const rows = [
    ["card_id", "card_name", "appearances", "first_seen", "best_score"].join(","),
    ...entries.map((entry) =>
      [
        csvCell(displayCardIdLabel(entry.cardId, "CUSTOM")),
        csvCell(entry.name),
        String(entry.sightings),
        formatTimestamp(entry.firstSec),
        entry.bestScore.toFixed(4),
      ].join(","),
    ),
  ];
  downloadBlob(new Blob([`${rows.join("\n")}\n`], { type: "text/csv;charset=utf-8" }), "tabletopcv-decklist.csv");
  setUnsavedCardFixes(false);
  showExportNote("Downloaded decklist CSV.");
});

btnExportJson.addEventListener("click", () => {
  if (isPhotoMode()) {
    const recognized = lastStageBoxes.filter((b) => b.cardId !== null);
    if (recognized.length === 0) return;
    const correctionsList = serializeCorrectionsForExport(cardCorrections);
    const payload = {
      game: currentGameLabel(),
      generatedAt: new Date().toISOString(),
      cards: recognized.map((b) => ({
        cardId: displayCardIdLabel(b.cardId!, "CUSTOM"),
        name: b.name,
        state: canonicalStateLabel(b.state),
        ...(typeof b.confidencePct === "number" ? { matchPct: b.confidencePct } : {}),
        ...(b.corrected ? { edited: true } : {}),
      })),
      ...(correctionsList.length > 0 ? { corrections: correctionsList } : {}),
    };
    downloadBlob(new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: "application/json" }), "tabletopcv-frame.json");
    setUnsavedCardFixes(false);
    showExportNote("Downloaded frame JSON.");
    return;
  }

  if (lastAppearances.length === 0) return;
  const correctionsList = serializeCorrectionsForExport(cardCorrections);
  const payload = {
    game: activeEngineMeta?.label ?? currentGameLabel(),
    generatedAt: new Date().toISOString(),
    appearances: lastAppearances.map((a) => ({
      cardId: displayCardIdLabel(a.cardId, "CUSTOM"),
      name: a.name,
      tFirstSec: Number(a.tFirstSec.toFixed(2)),
      tLastSec: Number(a.tLastSec.toFixed(2)),
      sightings: a.sightings,
      bestScore: Number(a.bestScore.toFixed(4)),
    })),
    ...(correctionsList.length > 0 ? { corrections: correctionsList } : {}),
  };
  downloadBlob(new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: "application/json" }), "tabletopcv-replay.json");
  setUnsavedCardFixes(false);
  showExportNote("Downloaded replay JSON.");
});

btnExportJsonl.addEventListener("click", () => {
  if (!isMovingMediaMode() || rawTableEvents.length === 0) return;
  const jsonl = formatTableEventsJsonl(rawTableEvents, cardCorrections);
  if (!jsonl) return;
  downloadBlob(new Blob([jsonl], { type: "application/x-ndjson;charset=utf-8" }), "tabletopcv-events.jsonl");
  setUnsavedCardFixes(false);
  const lineCount = jsonl.trimEnd().split("\n").length;
  showExportNote(`Downloaded ${lineCount} play-by-play event${lineCount === 1 ? "" : "s"} (JSONL).`);
});

btnImportFixes.addEventListener("click", () => {
  fixesJsonInput.click();
});

fixesJsonInput.addEventListener("change", () => {
  void (async () => {
    const file = fixesJsonInput.files?.[0];
    fixesJsonInput.value = "";
    if (!file) return;
    if (file.size > MAX_IMPORTED_CORRECTIONS_BYTES) {
      const msg = "Fixes JSON file is too large (maximum 2 MB).";
      showExportNote(msg, 4000);
      announce(msg);
      return;
    }
    const token = engineLoadToken;
    const modeAtStart = mediaMode;
    try {
      const rawText = await file.text();
      if (token !== engineLoadToken) return;
      if (mediaMode === "none") {
        const msg = "Open a video or photo before importing card fixes.";
        showExportNote(msg, 4000);
        announce(msg);
        return;
      }
      if (modeAtStart !== mediaMode) return;
      const parsed = parseImportedCorrectionsJson(rawText);
      const hadExisting = cardCorrections.size > 0;
      pushCorrectionUndoSnapshot();
      cardCorrections = parsed.corrections;
      setUnsavedCardFixes(cardCorrections.size > 0);
      closeCardFixEditor({ restoreFocus: false });
      reapplyCardCorrections();
      const skippedNote = parsed.skippedCount > 0 ? ` (${parsed.skippedCount} skipped)` : "";
      const verb = hadExisting ? "Replaced previous fixes with" : "Imported";
      const msg = `${verb} ${parsed.appliedCount} card fix${parsed.appliedCount === 1 ? "" : "es"}${skippedNote}.`;
      showExportNote(msg, 3600);
      announce(msg);
    } catch (err) {
      if (token !== engineLoadToken || modeAtStart !== mediaMode) return;
      const msg = err instanceof Error ? err.message : "Could not import card fixes.";
      showExportNote(msg, 4000);
      announce(msg);
    }
  })();
});

// ---- Build a Game Pack Mode (#build) -----------------------------------------

function syncBuildButtonLabel(): void {
  btnBuildPack.disabled = queuedCards.length === 0 || buildingPack;
  if (buildingPack) {
    btnBuildPack.textContent = "Building pack...";
  } else if (queuedCards.length === 0) {
    btnBuildPack.textContent = "Add card images to build";
  } else {
    btnBuildPack.textContent = `Build Pack (${queuedCards.length} card${queuedCards.length === 1 ? "" : "s"})`;
  }
}

function renderQueuedCards(): void {
  queuedCount.textContent = String(queuedCards.length);
  syncBuildButtonLabel();
  queuedList.replaceChildren();
  if (queuedCards.length === 0) {
    queuedEmpty.hidden = false;
    queuedList.hidden = true;
    return;
  }
  queuedEmpty.hidden = true;
  queuedList.hidden = false;
  const preview = queuedCards.slice(0, 120);
  for (let i = 0; i < preview.length; i += 1) {
    const item = preview[i]!;
    const li = document.createElement("li");
    const idEl = document.createElement("span");
    idEl.className = "studio-queue-id";
    idEl.title = item.id;
    idEl.textContent = item.id;
    const nameInput = document.createElement("input");
    nameInput.className = "studio-queue-name";
    nameInput.type = "text";
    nameInput.value = item.name;
    nameInput.setAttribute("aria-label", `Card name for ${item.id}`);
    nameInput.addEventListener("input", () => {
      item.name = nameInput.value;
    });
    li.append(idEl, nameInput);
    queuedList.append(li);
  }
  if (queuedCards.length > preview.length) {
    const more = document.createElement("li");
    const msg = document.createElement("span");
    msg.className = "studio-item-meta";
    msg.textContent = `+ ${queuedCards.length - preview.length} more cards queued`;
    more.append(msg);
    queuedList.append(more);
  }
}

function addImageFiles(files: readonly File[]): void {
  showError(buildError, null);
  const imgs = files
    .filter((f) => f.type.startsWith("image/") || /\.(png|jpe?g|webp|avif)$/i.test(f.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (imgs.length === 0) {
    showError(buildError, "No supported image files found (use PNG, JPEG, or WebP).");
    return;
  }
  const usedIds = new Set<string>();
  queuedCards = imgs.map((file, idx) => {
    const derived = deriveCardFromFilename(file.name, idx);
    let id = derived.id;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${derived.id}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(id);
    return { file, filename: file.name.toLowerCase(), id, name: derived.name };
  });

  if (!packDisplayName.value.trim()) {
    const folderGuess = (imgs[0]?.webkitRelativePath ?? "").split("/")[0]?.trim() ?? "";
    if (folderGuess) {
      packDisplayName.value = folderGuess;
      packShortName.value = folderGuess.slice(0, 24);
    }
  }
  buildReceipt.hidden = true;
  receiptSpatialRow.hidden = true;
  lastBuiltHasSpatial = false;
  lastBuiltSampleCards = [];
  artPreviewSampleIndex = 0;
  updateHostedPackFileCopy(false);
  resetHostedPackUi(true, true);
  renderArtTemplateChips();
  updateArtTemplatePreview();
  renderQueuedCards();
}

cardFolderInput.addEventListener("change", () => {
  addImageFiles(Array.from(cardFolderInput.files ?? []));
  cardFolderInput.value = "";
});
cardFilesInput.addEventListener("change", () => {
  addImageFiles(Array.from(cardFilesInput.files ?? []));
  cardFilesInput.value = "";
});
buildDrop.addEventListener("dragover", (e) => {
  e.preventDefault();
  buildDrop.dataset.drag = "true";
});
buildDrop.addEventListener("dragleave", () => {
  delete buildDrop.dataset.drag;
});
buildDrop.addEventListener("drop", (e) => {
  e.preventDefault();
  delete buildDrop.dataset.drag;
  addImageFiles(Array.from(e.dataTransfer?.files ?? []));
});

csvMapInput.addEventListener("change", () => {
  void (async () => {
  const file = csvMapInput.files?.[0];
  csvMapInput.value = "";
  if (!file) return;
  try {
    const rows = parseCsvRows(await file.text());
    const matched = applyCsvCatalogToCards(queuedCards, rows);
    renderQueuedCards();
    mappingStatus.textContent = `CSV loaded: matched ${matched} of ${queuedCards.length} queued image${queuedCards.length === 1 ? "" : "s"}.`;
    mappingStatus.hidden = false;
  } catch (err) {
    showError(buildError, err instanceof Error ? err.message : String(err));
  }
  })();
});

jsonMapInput.addEventListener("change", () => {
  void (async () => {
  const file = jsonMapInput.files?.[0];
  jsonMapInput.value = "";
  if (!file) return;
  try {
    const raw = JSON.parse(await file.text()) as
      | GenericCatalogCard[]
      | { cards?: GenericCatalogCard[]; data?: GenericCatalogCard[] };
    const list = Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.cards)
        ? raw.cards
        : Array.isArray(raw?.data)
          ? raw.data
          : null;
    if (!list) throw new Error("Expected a JSON array [{ id, name }], { cards: [...] }, or { data: [...] }.");
    const matched = applyJsonCatalogToCards(queuedCards, list);
    renderQueuedCards();
    mappingStatus.textContent = `JSON catalog loaded: matched ${matched} of ${queuedCards.length} queued image${queuedCards.length === 1 ? "" : "s"}.`;
    mappingStatus.hidden = false;
  } catch (err) {
    showError(buildError, err instanceof Error ? err.message : String(err));
  }
  })();
});

async function decodeFileToImageData(file: File): Promise<{ data: Uint8ClampedArray; width: number; height: number }> {
  const bitmap = await createImageBitmap(file);
  try {
    const w = bitmap.width;
    const h = bitmap.height;
    if (!offscreenCtx) throw new Error("Canvas 2D context unavailable.");
    offscreenCanvas.width = w;
    offscreenCanvas.height = h;
    offscreenCtx.clearRect(0, 0, w, h);
    offscreenCtx.drawImage(bitmap, 0, 0, w, h);
    const img = offscreenCtx.getImageData(0, 0, w, h);
    return { data: img.data, width: img.width, height: img.height };
  } finally {
    bitmap.close();
  }
}

btnBuildPack.addEventListener("click", () => {
  if (queuedCards.length === 0 || buildingPack) return;
  const displayName = packDisplayName.value.trim() || "Custom Game Pack";
  const shortName = (packShortName.value.trim() || displayName).slice(0, 24);
  const packId = slugifyPackId(displayName);
  const cardFormat = packFormat.value === "japanese" ? "japanese" : "standard";
  const twitchCat = packTwitchCat.value.trim();
  const twitchCategories = twitchCat.length >= 4 && twitchCat.length <= 80 ? [twitchCat] : [];

  showError(buildError, null);
  buildReceipt.hidden = true;
  receiptSpatialRow.hidden = true;
  lastBuiltHasSpatial = false;
  lastBuiltSampleCards = [];
  artPreviewSampleIndex = 0;
  updateHostedPackFileCopy(false);
  resetHostedPackUi(true, Boolean(lastBuiltPackId && packId !== lastBuiltPackId));
  renderArtTemplateChips();
  updateArtTemplatePreview();
  buildProgressWrap.hidden = false;
  buildProgressFill.style.width = "0%";
  buildProgressBar.setAttribute("aria-valuenow", "0");
  buildProgressText.textContent = "Preparing local recognizer in background worker...";

  buildingPack = true;
  activeBuildToken += 1;
  const buildToken = activeBuildToken;
  buildFiles = queuedCards.map((q) => q.file);
  buildDecodeDeadline = performance.now() + 50;
  syncBuildButtonLabel();
  btnBuildCancel.hidden = false;

  const itemsMeta: BuildPackItemMeta[] = queuedCards.map((q) => ({
    id: q.id,
    name: q.name.trim() || q.id,
    ...(q.externalIds ? { externalIds: q.externalIds } : {}),
  }));
  const requestId = nextRequestId++;
  pendingRequests.set(requestId, {
    sessionToken: engineLoadToken,
    resolve: () => undefined,
    reject: () => undefined,
  });
  postToWorker({
    type: "buildPackStart",
    requestId,
    buildToken,
    spec: {
      packId,
      displayName,
      shortName,
      cardFormat,
      twitchCategories,
    },
    itemsMeta,
  });
});

btnBuildCancel.addEventListener("click", () => {
  if (!buildingPack || !studioWorker) return;
  studioWorker.postMessage({ type: "buildPackCancel", buildToken: activeBuildToken } satisfies MainToWorkerMessage);
});

btnDownloadZip.addEventListener("click", () => {
  if (!lastBuiltZipBytes) return;
  const copy = new Uint8Array(lastBuiltZipBytes);
  downloadBlob(
    new Blob([copy], { type: "application/zip" }),
    `${lastBuiltPackId || "tabletopcv"}-pack.zip`,
  );
});

const HOST_URL_HINT_ID = "pack-host-hint";
const HOST_URL_ERROR_ID = "pack-host-error";
const HOST_ART_HINT_ID = "pack-host-art-hint";
const HOST_ART_STATUS_ID = "pack-host-art-status";

function setArtTemplateAriaState(invalid: boolean): void {
  const baseIds = (packHostArtTemplate.getAttribute("aria-describedby") ?? HOST_ART_HINT_ID)
    .split(/\s+/)
    .filter((id) => id && id !== HOST_ART_STATUS_ID);
  if (invalid) {
    baseIds.push(HOST_ART_STATUS_ID);
    packHostArtTemplate.setAttribute("aria-describedby", baseIds.join(" "));
    packHostArtTemplate.setAttribute("aria-invalid", "true");
  } else {
    packHostArtTemplate.setAttribute("aria-describedby", baseIds.length > 0 ? baseIds.join(" ") : HOST_ART_HINT_ID);
    packHostArtTemplate.setAttribute("aria-invalid", "false");
  }
}

function insertArtPlaceholder(token: string): void {
  const current = packHostArtTemplate.value;
  const start = packHostArtTemplate.selectionStart ?? current.length;
  const end = packHostArtTemplate.selectionEnd ?? current.length;
  const next = `${current.slice(0, start)}${token}${current.slice(end)}`;
  const caret = start + token.length;
  packHostArtTemplate.value = next;
  packHostArtTemplate.focus();
  try {
    packHostArtTemplate.setSelectionRange(caret, caret);
  } catch {
    // Selection range not supported on some input types.
  }
  cancelPendingHostedExport();
  hideHostedResultBox();
  if (!packHostError.hidden) setHostUrlError(null);
  updateArtTemplatePreview();
}

function renderArtTemplateChips(): void {
  const extKeys = collectPackExternalIdKeys(lastBuiltSampleCards);
  const tokens = ["{cardId}", ...extKeys.map((k) => `{ext.${k}}`)];
  packHostArtChips.replaceChildren();
  for (const token of tokens) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "studio-art-chip";
    btn.textContent = token;
    btn.setAttribute("aria-label", `Insert ${token} placeholder`);
    btn.addEventListener("click", () => insertArtPlaceholder(token));
    packHostArtChips.append(btn);
  }
}

function updateArtTemplatePreview(): void {
  const res = previewArtTemplateForPack(packHostArtTemplate.value, lastBuiltSampleCards, artPreviewSampleIndex);
  if (res.state === "empty") {
    packHostArtPreview.hidden = true;
    packHostArtPreview.dataset.tone = "ready";
    packHostArtStatus.textContent = "";
    packHostArtCard.textContent = "";
    packHostArtCard.hidden = true;
    packHostArtUrl.textContent = "";
    packHostArtUrl.hidden = true;
    packHostArtTestLink.removeAttribute("href");
    packHostArtTestLink.hidden = true;
    btnArtPreviewNext.hidden = true;
    setArtTemplateAriaState(false);
    return;
  }

  packHostArtPreview.hidden = false;
  if (res.state === "invalid") {
    packHostArtPreview.dataset.tone = "error";
    packHostArtStatus.textContent = res.message;
    packHostArtCard.textContent = "";
    packHostArtCard.hidden = true;
    packHostArtUrl.textContent = "";
    packHostArtUrl.hidden = true;
    packHostArtTestLink.removeAttribute("href");
    packHostArtTestLink.hidden = true;
    btnArtPreviewNext.hidden = true;
    setArtTemplateAriaState(true);
    return;
  }

  packHostArtPreview.dataset.tone = res.state === "warning" ? "warn" : "ready";
  packHostArtStatus.textContent = res.message;
  setArtTemplateAriaState(false);
  btnArtPreviewNext.hidden = res.sampleCount <= 1;

  if (res.sampleCardLabel) {
    packHostArtCard.textContent = `Sample card: ${res.sampleCardLabel}`;
    packHostArtCard.hidden = false;
  } else {
    packHostArtCard.textContent = "";
    packHostArtCard.hidden = true;
  }

  const verifiedHref = res.resolvedUrl ? safeHttpsUrl(res.resolvedUrl, 2048) : null;
  if (verifiedHref) {
    packHostArtUrl.textContent = verifiedHref;
    packHostArtUrl.hidden = false;
    packHostArtTestLink.href = verifiedHref;
    packHostArtTestLink.hidden = false;
  } else {
    packHostArtUrl.textContent = "";
    packHostArtUrl.hidden = true;
    packHostArtTestLink.removeAttribute("href");
    packHostArtTestLink.hidden = true;
  }
}

function clearCopyButtonTip(button: HTMLElement): void {
  delete button.dataset.copied;
  delete button.dataset.failed;
  const tip = button.parentElement?.querySelector(".copy-tip");
  if (tip) tip.textContent = "";
}

function hideHostedResultBox(): void {
  packHostResult.hidden = true;
  packHostManifestUrl.textContent = "";
  packHostCmdBox.hidden = true;
  packHostCmd.textContent = "";
  packHostCmdHint.textContent = "";
  packHostCmdHint.hidden = true;
  clearCopyButtonTip(btnCopyHostedUrl);
  clearCopyButtonTip(btnCopyHostCmd);
}

function updateHostedPackFileCopy(hasSpatial: boolean): void {
  const count = hasSpatial ? 4 : 3;
  packHostHint.textContent = `Paste the public HTTPS folder URL where you will upload the ${count} files (for example, https://you.github.io/my-game-pack/).`;
  const code = (text: string): HTMLElement => {
    const el = document.createElement("code");
    el.textContent = text;
    return el;
  };
  if (hasSpatial) {
    packHostStepUpload.replaceChildren(
      "Unzip the download and upload ",
      code("tabletopcv-pack.json"),
      ", ",
      code("catalog.json"),
      ", ",
      code("bank.bin"),
      ", and ",
      code("spatial.bin"),
      " together into that public HTTPS folder (GitHub Pages or Hugging Face Datasets).",
    );
  } else {
    packHostStepUpload.replaceChildren(
      "Unzip the download and upload ",
      code("tabletopcv-pack.json"),
      ", ",
      code("catalog.json"),
      ", and ",
      code("bank.bin"),
      " together into that public HTTPS folder (GitHub Pages or Hugging Face Datasets).",
    );
  }
}

function updateHostedCommandSnippet(packId: string, manifestUrl: string, hasSpatial: boolean): void {
  const snippet = buildHostingCommandSnippets(packId, manifestUrl, { hasSpatial });
  clearCopyButtonTip(btnCopyHostCmd);
  if (!snippet) {
    packHostCmdBox.hidden = true;
    packHostCmd.textContent = "";
    packHostCmdHint.textContent = "";
    packHostCmdHint.hidden = true;
    return;
  }
  packHostCmdLabel.textContent = snippet.label;
  packHostCmd.textContent = snippet.command;
  packHostCmdHint.textContent = snippet.hint;
  packHostCmdHint.hidden = !snippet.hint;
  packHostCmdBox.hidden = false;
}

function setHostUrlError(message: string | null): void {
  const baseIds = (packHostUrl.getAttribute("aria-describedby") ?? HOST_URL_HINT_ID)
    .split(/\s+/)
    .filter((id) => id && id !== HOST_URL_ERROR_ID);
  if (message) {
    baseIds.push(HOST_URL_ERROR_ID);
    packHostUrl.setAttribute("aria-describedby", baseIds.join(" "));
    packHostUrl.setAttribute("aria-invalid", "true");
    showError(packHostError, message);
  } else {
    packHostUrl.setAttribute("aria-describedby", baseIds.length > 0 ? baseIds.join(" ") : HOST_URL_HINT_ID);
    packHostUrl.setAttribute("aria-invalid", "false");
    showError(packHostError, null);
  }
}

let hostedExportToken = 0;
let activeHostedRequestId: number | null = null;

function cancelPendingHostedExport(): void {
  hostedExportToken += 1;
  if (activeHostedRequestId !== null) {
    pendingRequests.delete(activeHostedRequestId);
    activeHostedRequestId = null;
  }
  btnDownloadHostedZip.disabled = false;
}

function updateHostedShareLinkPreview(rawBaseUrl: string): void {
  const res = shareLinkForHostedBaseUrl(rawBaseUrl);
  if (res.ok) {
    packHostShareUrl.textContent = res.shareUrl;
    packHostShareBox.hidden = false;
  } else {
    packHostShareUrl.textContent = "";
    packHostShareBox.hidden = true;
    clearCopyButtonTip(btnCopyShareUrl);
  }
}

function resetHostedPackUi(closeDisclosure: boolean, clearUrl = false): void {
  cancelPendingHostedExport();
  setHostUrlError(null);
  if (clearUrl) {
    packHostUrl.value = "";
    packHostArtTemplate.value = "";
    packHostArtAttribution.value = "";
    artPreviewSampleIndex = 0;
  }
  updateArtTemplatePreview();
  updateHostedShareLinkPreview(clearUrl ? "" : packHostUrl.value);
  hideHostedResultBox();
  if (closeDisclosure) hostPackDisclosure.open = false;
}

function isHostUrlBrowserInvalid(): boolean {
  if (typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("selector(:user-invalid)")) {
    return packHostUrl.matches(":user-invalid");
  }
  return packHostUrl.value.trim().length > 0 && !packHostUrl.validity.valid;
}

packHostUrl.addEventListener("blur", () => {
  if (isHostUrlBrowserInvalid()) {
    const msg = "Enter a valid public HTTPS folder URL (for example, https://you.github.io/my-game-pack/).";
    setHostUrlError(msg);
    announce(msg);
  }
});

packHostUrl.addEventListener("input", () => {
  cancelPendingHostedExport();
  updateHostedShareLinkPreview(packHostUrl.value);
  if (!packHostResult.hidden) {
    hideHostedResultBox();
  }
  if (!packHostError.hidden && !isHostUrlBrowserInvalid()) {
    setHostUrlError(null);
  }
});

packHostArtTemplate.addEventListener("input", () => {
  cancelPendingHostedExport();
  if (!packHostResult.hidden) {
    hideHostedResultBox();
  }
  if (!packHostError.hidden) {
    setHostUrlError(null);
  }
  updateArtTemplatePreview();
});

packHostArtAttribution.addEventListener("input", () => {
  cancelPendingHostedExport();
  if (!packHostResult.hidden) {
    hideHostedResultBox();
  }
  if (!packHostError.hidden) {
    setHostUrlError(null);
  }
});

btnArtPreviewNext.addEventListener("click", () => {
  if (lastBuiltSampleCards.length <= 1) return;
  artPreviewSampleIndex = (artPreviewSampleIndex + 1) % lastBuiltSampleCards.length;
  updateArtTemplatePreview();
});

btnDownloadHostedZip.addEventListener("click", () => {
  void (async () => {
    if (!hasBuiltPack) {
      setHostUrlError("Build a pack first before exporting a hosted zip.");
      return;
    }
    const token = ++hostedExportToken;
    const requestId = nextRequestId++;
    activeHostedRequestId = requestId;
    btnDownloadHostedZip.disabled = true;
    try {
      const reply = await new Promise<WorkerToMainMessage>((resolve, reject) => {
        pendingRequests.set(requestId, {
          sessionToken: engineLoadToken,
          resolve,
          reject,
        });
        postToWorker({
          type: "buildHostedZip",
          requestId,
          baseUrl: packHostUrl.value,
          artUrlTemplate: packHostArtTemplate.value,
          artAttribution: packHostArtAttribution.value,
        });
      });
      if (token !== hostedExportToken || reply.type !== "hostedZipDone") return;
      setHostUrlError(null);
      const copy = new Uint8Array(reply.zipBytes);
      downloadBlob(
        new Blob([copy], { type: "application/zip" }),
        `${reply.packId || "tabletopcv"}-hosted-pack.zip`,
      );
      const hasSpatial = reply.fileCount === 4;
      updateHostedPackFileCopy(hasSpatial);
      updateHostedShareLinkPreview(reply.manifestUrl);
      packHostManifestUrl.textContent = reply.manifestUrl;
      updateHostedCommandSnippet(reply.packId || lastBuiltPackId || "tabletopcv", reply.manifestUrl, hasSpatial);
      packHostResult.hidden = false;
      announce(`Hosted pack downloaded. Upload the ${reply.fileCount} files, then share the pack URL.`);
    } catch (err) {
      if (token !== hostedExportToken) return;
      hideHostedResultBox();
      const msg = err instanceof Error ? err.message : String(err);
      setHostUrlError(msg);
      announce(msg);
      packHostUrl.focus();
    } finally {
      if (token === hostedExportToken) btnDownloadHostedZip.disabled = false;
    }
  })();
});

function initStudioCopyButtons(): void {
  const timers = new WeakMap<HTMLElement, number>();
  let flip = false;

  const runCopy = async (source: HTMLElement, button: HTMLElement): Promise<void> => {
    const tip = button.parentElement?.querySelector(".copy-tip");
    const prevTimer = timers.get(button);
    if (prevTimer !== undefined) window.clearTimeout(prevTimer);
    delete button.dataset.copied;
    delete button.dataset.failed;
    try {
      await navigator.clipboard.writeText(source.textContent ?? "");
      button.dataset.copied = "";
      flip = !flip;
      if (tip) tip.textContent = flip ? "Copied" : "Copied\u00A0";
      timers.set(
        button,
        window.setTimeout(() => {
          delete button.dataset.copied;
          if (tip) tip.textContent = "";
        }, 2000),
      );
    } catch {
      button.dataset.failed = "";
      if (tip) tip.textContent = "Couldn't copy";
      timers.set(
        button,
        window.setTimeout(() => {
          delete button.dataset.failed;
          if (tip) tip.textContent = "";
        }, 2500),
      );
    }
  };

  if ("CommandEvent" in window) {
    // Native `command` events do not bubble: listen in the capture phase on document.
    document.addEventListener(
      "command",
      (rawEvent) => {
        const event = rawEvent as Event & { command?: string; source?: EventTarget | null };
        if (event.command !== "--copy") return;
        if (event.target instanceof HTMLElement && event.source instanceof HTMLElement) {
          void runCopy(event.target, event.source);
        }
      },
      true,
    );
  } else {
    document.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const button = target.closest('button[command="--copy"]');
      if (!(button instanceof HTMLElement)) return;
      const targetId = button.getAttribute("commandfor");
      const source = targetId ? document.getElementById(targetId) : null;
      if (source instanceof HTMLElement) {
        void runCopy(source, button);
      }
    });
  }
}

initStudioCopyButtons();
renderArtTemplateChips();
updateArtTemplatePreview();

btnTestAnalyze.addEventListener("click", () => {
  void (async () => {
  if (!hasBuiltPack) return;
  userInteracted = true;
  engineLoadToken += 1;
  const token = engineLoadToken;
  gameSelect.value = "built";
  lastRealGameValue = "built";
  sourceMode = "upload";
  activeEngineMeta = null;
  resetCardCorrections();
  resetDecklistBoost();
  setStudioView("analyze", true, { suppressAutoSample: true });
  try {
    const meta = await ensureActiveEngine("Preparing your custom pack for local recognition...");
    if (!meta || token !== engineLoadToken || gameSelect.value !== "built") return;
    if (mediaMode === "image") await analyzeCurrentImage();
  } catch (err) {
    if (token !== engineLoadToken || gameSelect.value !== "built") return;
    showError(analyzeError, err instanceof Error ? err.message : String(err));
  }
  })();
});

// ---- Sample Manifest Boot ----------------------------------------------------

async function loadSampleManifest(): Promise<void> {
  try {
    const resp = await fetch("/media/manifest.json", { credentials: "omit", referrerPolicy: "no-referrer" });
    if (!resp.ok) {
      syncSourceControls();
      syncEmptyOverlays();
      return;
    }
    const raw = (await resp.json()) as { games?: Array<Record<string, unknown>> };
    if (!Array.isArray(raw?.games)) {
      syncSourceControls();
      syncEmptyOverlays();
      return;
    }

    const parsed = new Map<RemoteGameKey, SampleGameEntry>();
    for (const g of raw.games) {
      const id = typeof g.id === "string" ? g.id : "";
      if (!isRemoteGame(id)) continue;
      const still = safeMediaUrl(g.still);
      if (!still) continue;
      const cards: SampleCardEntry[] = [];
      const thumbsById = new Map<string, { url: string; landscape: boolean }>();
      for (const c of Array.isArray(g.cards) ? (g.cards as Array<Record<string, unknown>>) : []) {
        if (!Array.isArray(c.quad) || c.quad.length !== 4) continue;
        const pts: Point[] = [];
        let ok = true;
        for (const pt of c.quad) {
          if (
            !Array.isArray(pt) ||
            pt.length !== 2 ||
            typeof pt[0] !== "number" ||
            typeof pt[1] !== "number" ||
            !Number.isFinite(pt[0]) ||
            !Number.isFinite(pt[1]) ||
            pt[0] < -0.25 ||
            pt[0] > 1.25 ||
            pt[1] < -0.25 ||
            pt[1] > 1.25
          ) {
            ok = false;
            break;
          }
          pts.push([pt[0], pt[1]]);
        }
        if (!ok || pts.length !== 4) continue;
        const cardId = typeof c.cardId === "string" ? c.cardId : "";
        const thumb = safeMediaUrl(c.thumb);
        const landscape = Boolean(c.landscape);
        if (cardId && thumb) thumbsById.set(cardId, { url: thumb, landscape });
        const rawState = c.state === "held" ? "held" : c.state === "rotated" ? "rotated" : "locked";
        cards.push({
          index: typeof c.index === "number" ? c.index : cards.length + 1,
          name: typeof c.name === "string" && c.name.trim() ? c.name.trim() : cardId || "Recognized card",
          cardId,
          state: rawState,
          angleDeg: typeof c.angleDeg === "number" && Number.isFinite(c.angleDeg) ? c.angleDeg : 0,
          stateLabel: typeof c.stateLabel === "string" ? c.stateLabel : rawState,
          thumb,
          landscape,
          quad: [pts[0]!, pts[1]!, pts[2]!, pts[3]!],
        });
      }
      const hands: Point[][] = [];
      for (const h of Array.isArray(g.hands) ? (g.hands as Array<Record<string, unknown>>) : []) {
        if (!Array.isArray(h.quad) || h.quad.length < 3) continue;
        const hPts: Point[] = [];
        let ok = true;
        for (const pt of h.quad) {
          if (
            !Array.isArray(pt) ||
            pt.length !== 2 ||
            typeof pt[0] !== "number" ||
            typeof pt[1] !== "number" ||
            !Number.isFinite(pt[0]) ||
            !Number.isFinite(pt[1]) ||
            pt[0] < -0.25 ||
            pt[0] > 1.25 ||
            pt[1] < -0.25 ||
            pt[1] > 1.25
          ) {
            ok = false;
            break;
          }
          hPts.push([pt[0], pt[1]]);
        }
        if (ok && hPts.length >= 3) hands.push(hPts);
      }
      parsed.set(id, {
        id,
        label: typeof g.label === "string" && g.label.trim() ? g.label.trim() : REMOTE_GAMES[id].label,
        still,
        sampleClip: safeMediaUrl(g.sampleClip),
        sampleReplay: safeMediaUrl(g.sampleReplay),
        width: typeof g.width === "number" && g.width > 0 ? g.width : 1600,
        height: typeof g.height === "number" && g.height > 0 ? g.height : 900,
        defaultCard: typeof g.defaultCard === "number" ? g.defaultCard : 0,
        hands,
        cards,
        thumbsById,
      });
    }
    activeSampleGames = parsed;
    syncSourceControls();
    if (!panelAnalyze.hidden && mediaMode === "none" && !userInteracted) {
      const requested = isRemoteGame(gameSelect.value) ? gameSelect.value : null;
      if (requested && activeSampleGames.has(requested)) {
        sourceMode = "sample";
        syncSourceControls();
        await openBestSampleForGame(requested);
      } else {
        // Preserve explicit ?game= (e.g., MTG / Lorcana from /packs/) cleanly without overriding to Riftbound.
        if (!resolvedGameParam && activeSampleGames.has("riftbound")) {
          gameSelect.value = "riftbound";
          lastRealGameValue = "riftbound";
          sourceMode = "sample";
          syncSourceControls();
          await openBestSampleForGame("riftbound");
        } else {
          sourceMode = "upload";
          syncSourceControls();
          syncEmptyOverlays();
        }
      }
    }
  } catch {
    syncSourceControls();
    syncEmptyOverlays();
  }
}

// Apply initial ?game= query parameter aliases and #build deep-link.
const initialGameParam = new URLSearchParams(window.location.search).get("game")?.trim().toLowerCase() ?? "";
const resolvedGameParam = Object.hasOwn(GAME_ALIASES, initialGameParam) ? GAME_ALIASES[initialGameParam] : undefined;
if (resolvedGameParam) {
  gameSelect.value = resolvedGameParam;
  lastRealGameValue = resolvedGameParam;
}
syncBuildButtonLabel();
if (location.hash === "#build") {
  setStudioView("build", false);
} else {
  syncSourceControls();
  syncEmptyOverlays();
}
void loadSampleManifest();
