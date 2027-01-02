// SPDX-License-Identifier: Apache-2.0
// Pure helper utilities for TabletopCV Studio (/studio/), extracted for unit testing.

import {
  buildZipBytes,
  type CardAppearance,
  externalIdsError,
  type PackArtTemplate,
  type PackManifestV1,
  type Point,
  type Quad,
  resolvePackCardArtUrl,
  UNIVERSAL_MODEL_PROFILE,
  validatePackArtTemplate,
  validatePackManifest,
} from "@tabletopcv/core";
import {
  BoardGraph,
  type BoardObservation,
  eventsToJsonl,
  type LayoutSuggestion,
  pointInQuad,
  quadTiltDeg,
  type TableEventV2,
  TableLayout,
  type TableNormalizedRect,
  TableStateV2,
} from "@tabletopcv/core/experimental";
import { validatePackHttpsUrl } from "@tabletopcv/core/internal";
import type { StudioTableLayout } from "./studio-protocol.js";

export const VIDEO_CONTROLS_BAND_PX = 72;
export const MIN_LOOP_DELAY_MS = 250;
export const TARGET_LOOP_INTERVAL_MS = 500;
export const LIVE_ANALYSIS_WIDTH = { min: 720, max: 1280 } as const;
export const STILL_ANALYSIS_WIDTH = { min: 720, max: 1920 } as const;
export const OPENING_BOARD_WINDOW_SEC = 0.8;
export const LOW_CONFIDENCE_THRESHOLD = 0.65;
export const MAX_FAST_SCAN_FRAMES = 4800;
export const YOUTUBE_MIN_CHAPTER_GAP_SEC = 10;
export const YOUTUBE_MIN_CHAPTER_COUNT = 3;
const MAX_REPLAY_APPEARANCES = 500;
const MAX_REPLAY_FRAMES = 2000;
const MAX_REPLAY_BOXES_PER_FRAME = 128;
const FORBIDDEN_RECORD_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export const SAFE_MEDIA_PATH_RE = /^\/media\/[A-Za-z0-9._/-]+$/;
export const SAFE_CARD_ID_RE = /^[A-Z0-9][A-Z0-9._-]{0,47}$/i;

export const RESERVED_PACK_IDS: ReadonlySet<string> = new Set([
  "tabletopcv",
  "cardvision",
  "default",
  "system",
  "builtin",
  "__proto__",
  "constructor",
  "prototype",
]);

export interface StageBoxHitTarget {
  readonly quad: Quad;
  readonly state: "lock" | "rot" | "hold" | "hand";
}

export interface RectVerticalBounds {
  readonly top: number;
  readonly height: number;
  readonly bottom?: number;
}

/**
 * Return true when `clientY` falls inside the native `<video controls>` strip at the bottom
 * of the video element so Studio never intercepts play, pause, scrub, volume, or fullscreen clicks.
 */
export function isInVideoControlsBand(
  clientY: number,
  rect: RectVerticalBounds,
  mediaMode: string,
  hasControls: boolean = true,
  bandPx: number = VIDEO_CONTROLS_BAND_PX,
): boolean {
  if (mediaMode !== "video" || !hasControls) return false;
  if (!(rect.height > 0) || !Number.isFinite(clientY) || !Number.isFinite(rect.top)) return false;
  const bottom = typeof rect.bottom === "number" && Number.isFinite(rect.bottom)
    ? rect.bottom
    : rect.top + rect.height;
  if (clientY > bottom || clientY < rect.top) return false;
  const effectiveBand = Math.min(bandPx, rect.height);
  return clientY >= bottom - effectiveBand;
}

/**
 * Re-match `selectedBoxIdx` to the current frame's boxes, preferring `selectedRawCardId`
 * (the unmodified model-detected ID) so edited cards do not jump to another card sharing the
 * same replacement ID, then falling back to `selectedCardId`.
 */
export function reconcileSelectedBoxIndex(
  boxes: readonly { readonly cardId: string | null; readonly rawCardId?: string | null }[],
  selectedCardId: string | null,
  selectedRawCardId: string | null = null,
): number | null {
  if (selectedRawCardId) {
    const rawIdx = boxes.findIndex((b) => (b.rawCardId ?? b.cardId) === selectedRawCardId);
    if (rawIdx >= 0) return rawIdx;
  }
  if (!selectedCardId) return null;
  const idx = boxes.findIndex((b) => b.cardId === selectedCardId);
  return idx >= 0 ? idx : null;
}

/**
 * Compute adaptive cooldown delay (ms) between video/webcam frame captures.
 * Always leaves at least `minDelayMs` (default 250 ms) of idle breathing room.
 */
export function adaptiveLoopDelayMs(
  elapsedMs: number,
  minDelayMs: number = MIN_LOOP_DELAY_MS,
  targetIntervalMs: number = TARGET_LOOP_INTERVAL_MS,
): number {
  const safeElapsed = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  return Math.max(minDelayMs, Math.round(targetIntervalMs - safeElapsed));
}

/** Return the top-most non-hand stage box index containing `(fx, fy)`, or `null`. */
export function hitTestStageBoxes(
  boxes: readonly StageBoxHitTarget[],
  fx: number,
  fy: number,
): number | null {
  if (!Number.isFinite(fx) || !Number.isFinite(fy)) return null;
  for (let i = boxes.length - 1; i >= 0; i -= 1) {
    const b = boxes[i]!;
    if (b.state === "hand") continue;
    if (pointInQuad(fx, fy, b.quad)) return i;
  }
  return null;
}

/** Return the stage container CSS cursor for the current hover target. Never returns `crosshair`. */
export function cursorForStageHit(hitIdx: number | null, inControlsBand = false): "" | "pointer" {
  if (inControlsBand || hitIdx === null) return "";
  return "pointer";
}

/** Format bytes for concise UI receipts. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Format seconds as `m:ss` or `h:mm:ss`. */
export function formatTimestamp(sec: number): string {
  const whole = Math.max(0, Math.floor(sec));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** Neutralize spreadsheet formula prefixes and quote CSV cells safely. */
export function csvCell(value: string): string {
  const neutralized = /^[ \t\r\n]*[=+\-@\t\r\n]/.test(value) ? `'${value}` : value;
  if (/[",\n\r]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

/** Normalize a display name into a valid Game Pack v1 slug. */
export function slugifyPackId(raw: string): string {
  const slug = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  if (!slug || slug.length < 2) return "custom-tcg-pack";
  if (RESERVED_PACK_IDS.has(slug)) return `${slug}-pack`;
  return slug;
}

/** Derive a default card ID and human-readable display name from an image filename. */
export function deriveCardFromFilename(filename: string, index: number): { id: string; name: string } {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const stem = base.replace(/\.[^.]+$/, "").trim();
  const cleanId = stem
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || `CARD-${String(index + 1).padStart(3, "0")}`;

  const withoutTrailingNum = stem
    .replace(/[_.\-\s]+(?:v?\d+[a-z]?)$/i, "")
    .replace(/[_.\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const title = (withoutTrailingNum || stem || `Card ${index + 1}`)
    .split(" ")
    .map((w) => (w.length > 0 ? w[0]!.toUpperCase() + w.slice(1) : ""))
    .join(" ");
  return { id: cleanId, name: title };
}

/** Allow only safe same-origin `/media/*` asset paths without traversal. */
export function safeMediaUrl(rel: unknown): string | null {
  if (typeof rel !== "string") return null;
  const normalized = rel.startsWith("/media/") ? rel : `/media/${rel.replace(/^\/+/, "")}`;
  if (!SAFE_MEDIA_PATH_RE.test(normalized) || normalized.includes("..")) return null;
  return normalized;
}

/** Allow only clean HTTPS URLs with no credentials, control chars, or localhost targets. */
export function safeHttpsUrl(raw: unknown, maxLen = 512): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  if (/[\x00-\x1f\x7f<>\\]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    if (!parsed.hostname.includes(".") || parsed.hostname === "localhost") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function isAllAsciiDigits(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

/** Strip leading quantity prefixes such as `4 `, `2x `, or `3 x ` from a decklist line. */
export function stripQtyPrefix(rawLine: string): string {
  const trimmed = rawLine.trim();
  if (!trimmed) return "";
  const parts = trimmed.split(/\s+/);
  if (parts.length >= 2) {
    const head = parts[0]!;
    const hasX = head.endsWith("x") || head.endsWith("X");
    const digits = hasX ? head.slice(0, -1) : head;
    if (digits.length >= 1 && digits.length <= 3 && isAllAsciiDigits(digits)) {
      if (!hasX && (parts[1] === "x" || parts[1] === "X")) {
        if (parts.length >= 3) {
          const tail = parts.slice(2).join(" ").trim();
          if (tail) return tail;
        }
        return trimmed;
      }
      const rest = parts.slice(1).join(" ").trim();
      if (rest) return rest;
    }
  }
  return trimmed;
}

/** Parse pasted decklist boost text into normalized card ID/name tokens. */
export function parseDecklistBoostLines(rawText: string): string[] {
  const lines: string[] = [];
  for (const raw of rawText.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
    const token = stripQtyPrefix(trimmed);
    if (token) lines.push(token);
  }
  return lines;
}

/** Format seconds compactly as `0:09` or `1:05:02` for scrubber/timeline UI. */
export function formatShortTime(sec: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export type TimelineDisplayRow =
  | {
      readonly kind: "opening";
      readonly tSec: number;
      readonly uniqueCount: number;
      readonly summaryNames: string;
      readonly appearances: readonly CardAppearance[];
      readonly primary: CardAppearance;
    }
  | {
      readonly kind: "card";
      readonly tSec: number;
      readonly appearance: CardAppearance;
      readonly lowConfidence: boolean;
    };

export interface DecklistSummaryEntry {
  readonly key: string;
  readonly cardId: string;
  readonly name: string;
  readonly sightings: number;
  readonly firstSec: number;
  readonly bestScore: number;
  readonly lowConfidence: boolean;
  readonly appearance: CardAppearance;
}

function cardIdentityKey(cardId: string, name: string | null): string {
  const trimmed = (name ?? "").trim().toLowerCase();
  return trimmed || cardId.trim().toLowerCase();
}

/**
 * Group match appearances into a clean timeline:
 * - Multiple cards already present during the opening window (`< openingWindowSec`) fold into
 *   one `0:00 On the table at the start` row so opening detections never flood the list.
 * - Subsequent cards appear once per unique card name in chronological order.
 */
export function groupTimelineEntries(
  appearances: readonly CardAppearance[],
  openingWindowSec: number = OPENING_BOARD_WINDOW_SEC,
): TimelineDisplayRow[] {
  if (appearances.length === 0) return [];
  const sorted = [...appearances].sort((a, b) => a.tFirstSec - b.tFirstSec);

  const openingByKey = new Map<string, CardAppearance>();
  const laterRows: TimelineDisplayRow[] = [];
  const seenKeys = new Set<string>();

  for (const app of sorted) {
    const key = cardIdentityKey(app.cardId, app.name);
    if (app.tFirstSec < openingWindowSec) {
      const prev = openingByKey.get(key);
      if (!prev || app.bestScore > prev.bestScore) {
        openingByKey.set(key, app);
      }
      seenKeys.add(key);
    } else if (!seenKeys.has(key)) {
      seenKeys.add(key);
      laterRows.push({
        kind: "card",
        tSec: app.tFirstSec,
        appearance: app,
        lowConfidence: app.bestScore > 0 && app.bestScore < LOW_CONFIDENCE_THRESHOLD,
      });
    }
  }

  const rows: TimelineDisplayRow[] = [];
  const openingUnique = [...openingByKey.values()].sort((a, b) => b.bestScore - a.bestScore);
  if (openingUnique.length === 1) {
    const single = openingUnique[0]!;
    rows.push({
      kind: "card",
      tSec: 0,
      appearance: single,
      lowConfidence: single.bestScore > 0 && single.bestScore < LOW_CONFIDENCE_THRESHOLD,
    });
  } else if (openingUnique.length > 1) {
    const previewNames = openingUnique
      .slice(0, 3)
      .map((a) => (a.name ?? a.cardId).split(",")[0]!.trim())
      .join(", ");
    const suffix = openingUnique.length > 3 ? ` +${openingUnique.length - 3} more` : "";
    rows.push({
      kind: "opening",
      tSec: 0,
      uniqueCount: openingUnique.length,
      summaryNames: `${openingUnique.length} cards · ${previewNames}${suffix}`,
      appearances: openingUnique,
      primary: openingUnique[0]!,
    });
  }
  rows.push(...laterRows);
  return rows;
}

/**
 * Group match appearances into a unique card list merged by card name so alternate printings
 * of the same card combine sightings while keeping the highest-confidence printing ID.
 */
export function groupDecklistEntries(appearances: readonly CardAppearance[]): DecklistSummaryEntry[] {
  const byKey = new Map<
    string,
    {
      key: string;
      cardId: string;
      name: string;
      sightings: number;
      firstSec: number;
      bestScore: number;
      appearance: CardAppearance;
    }
  >();

  for (const app of appearances) {
    const key = cardIdentityKey(app.cardId, app.name);
    const displayName = (app.name ?? "").trim() || app.cardId;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, {
        key,
        cardId: app.cardId,
        name: displayName,
        sightings: app.sightings,
        firstSec: app.tFirstSec,
        bestScore: app.bestScore,
        appearance: app,
      });
    } else {
      prev.sightings += app.sightings;
      if (app.tFirstSec < prev.firstSec) {
        prev.firstSec = app.tFirstSec;
      }
      if (app.bestScore > prev.bestScore) {
        prev.bestScore = app.bestScore;
        prev.cardId = app.cardId;
        prev.name = displayName;
        prev.appearance = app;
      }
    }
  }

  return [...byKey.values()]
    .sort((a, b) => a.firstSec - b.firstSec || b.sightings - a.sightings)
    .map((entry) => ({
      ...entry,
      lowConfidence: entry.bestScore > 0 && entry.bestScore < LOW_CONFIDENCE_THRESHOLD,
    }));
}

function sanitizeExportName(name: string | null | undefined, cardId: string): string {
  const clean = (raw: string | null | undefined): string =>
    (raw ?? "")
      .replace(/[\r\n\t]+/g, " ")
      .replace(CONTROL_OR_BIDI_STRIP_RE, "")
      .replace(/\s+/g, " ")
      .trim();
  return clean(name) || clean(cardId);
}

/** Format deduplicated, strictly ascending YouTube description chapters starting at `0:00`. */
export function formatYoutubeTimestamps(
  appearances: readonly CardAppearance[],
  openingWindowSec: number = OPENING_BOARD_WINDOW_SEC,
): string {
  const rows = groupTimelineEntries(appearances, openingWindowSec);
  if (rows.length === 0) return "";
  const lines: string[] = [];
  const first = rows[0]!;
  if (first.kind === "card" && first.tSec >= 1) {
    lines.push("0:00 Match start");
  }
  let lastStamp = "";
  let lastWasOpening = false;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind === "opening") {
      const names = row.appearances
        .slice(0, 4)
        .map((a) => sanitizeExportName(a.name, a.cardId))
        .filter(Boolean)
        .join(", ");
      const extra = row.appearances.length > 4 ? ` (+${row.appearances.length - 4} more)` : "";
      lines.push(`0:00 On the table at start: ${names}${extra}`);
      lastStamp = "0:00";
      lastWasOpening = true;
    } else {
      let stamp = i === 0 && row.tSec < 1 ? "0:00" : formatShortTime(row.tSec);
      const label = sanitizeExportName(row.appearance.name, row.appearance.cardId);
      if (!label) continue;
      if (lastWasOpening && stamp === "0:00") {
        stamp = "0:01";
      }
      if (stamp === lastStamp && lines.length > 0 && !lastWasOpening) {
        lines[lines.length - 1] = `${lines[lines.length - 1]}, ${label}`;
      } else {
        lines.push(`${stamp} ${label}`);
        lastStamp = stamp;
        lastWasOpening = false;
      }
    }
  }
  return lines.join("\n");
}

export interface YoutubeChaptersResult {
  readonly text: string;
  readonly lineCount: number;
  readonly chapterCount: number;
  readonly validYoutubeChapters: boolean;
  readonly fallbackUsed: boolean;
}

/**
 * Format YouTube-compliant Video Chapters:
 * - Always starts at `0:00`.
 * - Enforces at least `minGapSec` (default 10 s) between chapter timestamps (and for the final
 *   chapter when `durationSec` is supplied) so YouTube renders progress-bar chapters instead of
 *   silently dropping them.
 * - Merges cards that appear inside a `< minGapSec` window into the active chapter title
 *   (up to 3 card names + `(+N more)`).
 * - When a clip cannot produce at least `minChapters` (default 3) valid chapters, falls back
 *   to exact clickable description timestamps (`formatYoutubeTimestamps`) and marks
 *   `validYoutubeChapters: false, fallbackUsed: true` so the UI can explain why.
 */
export function formatYoutubeChapters(
  appearances: readonly CardAppearance[],
  opts?: {
    readonly minGapSec?: number;
    readonly minChapters?: number;
    readonly openingWindowSec?: number;
    readonly maxNamesPerChapter?: number;
    readonly durationSec?: number;
  },
): YoutubeChaptersResult {
  if (appearances.length === 0) {
    return { text: "", lineCount: 0, chapterCount: 0, validYoutubeChapters: false, fallbackUsed: false };
  }
  const minGapSec = Math.max(1, Math.floor(opts?.minGapSec ?? YOUTUBE_MIN_CHAPTER_GAP_SEC));
  const minChapters = Math.max(1, Math.floor(opts?.minChapters ?? YOUTUBE_MIN_CHAPTER_COUNT));
  const openingWindowSec = opts?.openingWindowSec ?? OPENING_BOARD_WINDOW_SEC;
  const maxNames = Math.max(1, Math.floor(opts?.maxNamesPerChapter ?? 3));

  const finiteAppearances = appearances.filter((a) => Number.isFinite(a.tFirstSec));
  const rows = groupTimelineEntries(finiteAppearances, openingWindowSec);
  if (rows.length === 0) {
    return { text: "", lineCount: 0, chapterCount: 0, validYoutubeChapters: false, fallbackUsed: false };
  }

  interface ChapterBucket {
    readonly startSec: number;
    readonly isOpening: boolean;
    readonly names: string[];
    readonly seenLower: Set<string>;
  }

  const pushUniqueName = (bucket: ChapterBucket, rawName: string): void => {
    const clean = sanitizeExportName(rawName, "");
    if (!clean) return;
    const key = clean.toLowerCase();
    if (bucket.seenLower.has(key)) return;
    bucket.seenLower.add(key);
    bucket.names.push(clean);
  };

  const buckets: ChapterBucket[] = [];
  for (const row of rows) {
    if (row.kind === "opening") {
      const openingBucket: ChapterBucket = {
        startSec: 0,
        isOpening: true,
        names: [],
        seenLower: new Set<string>(),
      };
      for (const app of row.appearances) {
        pushUniqueName(openingBucket, sanitizeExportName(app.name, app.cardId));
      }
      if (openingBucket.names.length > 0) {
        buckets.push(openingBucket);
      }
      continue;
    }

    if (!Number.isFinite(row.tSec)) continue;
    const sec = Math.max(0, Math.floor(row.tSec));
    const label = sanitizeExportName(row.appearance.name, row.appearance.cardId);
    if (!label) continue;

    if (buckets.length === 0) {
      if (sec >= minGapSec) {
        buckets.push({
          startSec: 0,
          isOpening: false,
          names: ["Match start"],
          seenLower: new Set<string>(["match start"]),
        });
        const nextBucket: ChapterBucket = {
          startSec: sec,
          isOpening: false,
          names: [],
          seenLower: new Set<string>(),
        };
        pushUniqueName(nextBucket, label);
        buckets.push(nextBucket);
      } else {
        const startBucket: ChapterBucket = {
          startSec: 0,
          isOpening: false,
          names: [],
          seenLower: new Set<string>(),
        };
        pushUniqueName(startBucket, label);
        buckets.push(startBucket);
      }
      continue;
    }

    const last = buckets[buckets.length - 1]!;
    if (sec - last.startSec < minGapSec) {
      pushUniqueName(last, label);
    } else {
      const nextBucket: ChapterBucket = {
        startSec: sec,
        isOpening: false,
        names: [],
        seenLower: new Set<string>(),
      };
      pushUniqueName(nextBucket, label);
      buckets.push(nextBucket);
    }
  }

  // Fold any trailing chapter shorter than minGapSec before video end into the previous chapter
  // so YouTube does not reject the entire chapter list for a short final segment.
  const durationSec = opts?.durationSec;
  if (typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0) {
    while (buckets.length >= 2) {
      const tail = buckets[buckets.length - 1]!;
      if (durationSec - tail.startSec >= minGapSec) break;
      buckets.pop();
      const prev = buckets[buckets.length - 1]!;
      for (const name of tail.names) {
        pushUniqueName(prev, name);
      }
    }
  }

  const chapterLines = buckets
    .filter((bucket) => bucket.names.length > 0)
    .map((bucket) => {
      const stamp = formatShortTime(bucket.startSec);
      const shown = bucket.names.slice(0, maxNames).join(", ");
      const extra = bucket.names.length > maxNames ? ` (+${bucket.names.length - maxNames} more)` : "";
      const prefix = bucket.isOpening ? "Opening board: " : "";
      return `${stamp} ${prefix}${shown}${extra}`.trimEnd();
    });

  if (chapterLines.length >= minChapters) {
    return {
      text: chapterLines.join("\n"),
      lineCount: chapterLines.length,
      chapterCount: chapterLines.length,
      validYoutubeChapters: true,
      fallbackUsed: false,
    };
  }

  const fallbackText = formatYoutubeTimestamps(finiteAppearances, openingWindowSec);
  const fallbackCount = fallbackText ? fallbackText.split("\n").length : 0;
  return {
    text: fallbackText,
    lineCount: fallbackCount,
    chapterCount: chapterLines.length,
    validYoutubeChapters: false,
    fallbackUsed: true,
  };
}

/**
 * Format recognized unique cards as a clean plain-text decklist (`1 <Card Name>`) sorted
 * alphabetically so creators and players can paste straight into Discord, YouTube, or deckbuilders.
 */
export function formatPlainDecklistText(appearances: readonly CardAppearance[]): string {
  const entries = groupDecklistEntries(appearances);
  if (entries.length === 0) return "";
  const seen = new Set<string>();
  const names: string[] = [];
  for (const entry of entries) {
    const clean = sanitizeExportName(entry.name, entry.cardId);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(clean);
  }
  names.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  return names.map((name) => `1 ${name}`).join("\n");
}

export interface FastScanPlan {
  readonly durationSec: number;
  readonly stepSec: number;
  readonly timestamps: readonly number[];
  readonly totalFrames: number;
  readonly truncated: boolean;
}

/**
 * Plan deterministic offline seek timestamps for scanning a local video faster than real time.
 * Keeps step spacing <= 3 s so every frame stays inside BoardGraph's discontinuity & disappear
 * windows while scanning a 10-minute match in ~300 frames (~1 min on WebGPU).
 */
export function computeFastScanPlan(
  durationSec: number,
  opts?: { readonly maxFrames?: number },
): FastScanPlan | null {
  if (!Number.isFinite(durationSec) || durationSec < 0.5) return null;
  const maxFrames = Math.max(1, Math.floor(opts?.maxFrames ?? MAX_FAST_SCAN_FRAMES));
  const stepSec = durationSec <= 120 ? 1.0 : durationSec <= 1200 ? 2.0 : 3.0;
  const stopSec = Math.max(0, durationSec - 0.1);

  const timestamps: number[] = [];
  let truncated = false;
  for (let i = 0; ; i += 1) {
    const t = Number((i * stepSec).toFixed(3));
    if (i > 0 && t > stopSec) break;
    if (timestamps.length >= maxFrames) {
      truncated = true;
      break;
    }
    timestamps.push(Math.min(t, stopSec));
  }
  return {
    durationSec,
    stepSec,
    timestamps,
    totalFrames: timestamps.length,
    truncated,
  };
}

export interface FastScanProgressView {
  readonly pct: number;
  readonly speedLabel: string | null;
  readonly etaLabel: string | null;
  readonly statusLine: string;
}

/** Format human-readable progress, speed multiplier, and ETA while fast-scanning a video. */
export function formatFastScanProgress(input: {
  readonly doneFrames: number;
  readonly totalFrames: number;
  readonly currentSec: number;
  readonly durationSec: number;
  readonly uniqueCards: number;
  readonly elapsedMs: number;
}): FastScanProgressView {
  const total = Math.max(1, Math.floor(input.totalFrames));
  const done = Math.max(0, Math.min(total, Math.floor(input.doneFrames)));
  const pct = Math.max(0, Math.min(100, Math.round((done / total) * 100)));
  const curText = formatShortTime(input.currentSec);
  const durText = formatShortTime(input.durationSec);
  const cardsText = `${input.uniqueCards} card${input.uniqueCards === 1 ? "" : "s"}`;

  let speedLabel: string | null = null;
  let etaLabel: string | null = null;
  if (done >= 2 && Number.isFinite(input.elapsedMs) && input.elapsedMs >= 250) {
    const elapsedSec = input.elapsedMs / 1000;
    const speed = input.currentSec > 0 ? input.currentSec / elapsedSec : 0;
    if (speed >= 0.1 && Number.isFinite(speed)) {
      speedLabel = `${speed.toFixed(1)}×`;
    }
    const remainingFrames = Math.max(0, total - done);
    if (remainingFrames > 0) {
      const secLeft = Math.max(1, Math.round((elapsedSec / done) * remainingFrames));
      etaLabel = secLeft >= 60 ? `~${Math.floor(secLeft / 60)}m ${secLeft % 60}s left` : `~${secLeft}s left`;
    }
  }

  const parts = [`Scanning ${curText} / ${durText}`, cardsText];
  if (speedLabel) parts.push(speedLabel);
  if (etaLabel) parts.push(etaLabel);
  return {
    pct,
    speedLabel,
    etaLabel,
    statusLine: parts.join(" · "),
  };
}

export type CardCorrection =
  | {
      readonly kind: "replace";
      readonly originalCardId: string;
      readonly originalName: string;
      readonly targetCardId: string;
      readonly targetName: string;
    }
  | {
      readonly kind: "dismiss";
      readonly originalCardId: string;
      readonly originalName: string;
    };

export type CardCorrectionMap = ReadonlyMap<string, CardCorrection>;

export interface CardCatalogChoice {
  readonly cardId: string;
  readonly name: string;
}

const CONTROL_OR_BIDI_TEST_RE = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/;
const CONTROL_OR_BIDI_STRIP_RE = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g;
const MAX_CUSTOM_CARD_NAME_LENGTH = 80;
const SMALL_CATALOG_BROWSE_THRESHOLD = 50;
const CUSTOM_CARD_ID_PREFIX = "CUSTOM:";

/** Build a unique synthetic card ID for a custom-named replacement so two custom fixes never collide. */
export function makeCustomCardId(originalCardId: string): string {
  return `${CUSTOM_CARD_ID_PREFIX}${originalCardId}`;
}

/** Return true when `cardId` represents a user-entered custom card name rather than a catalog ID. */
export function isCustomCardId(cardId: string | null | undefined): boolean {
  return typeof cardId === "string" && (cardId === "CUSTOM" || cardId.startsWith(CUSTOM_CARD_ID_PREFIX));
}

/** Format a card ID for compact UI or export display, hiding internal `CUSTOM:` disambiguation suffixes. */
export function displayCardIdLabel(cardId: string | null | undefined, customLabel = "Custom"): string {
  if (!cardId) return "";
  return isCustomCardId(cardId) ? customLabel : cardId;
}

/** Sanitize a free-text custom card name entered during 1-click card correction. */
export function sanitizeCustomCardName(raw: string): string {
  return raw
    .replace(CONTROL_OR_BIDI_STRIP_RE, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_CUSTOM_CARD_NAME_LENGTH)
    .trim();
}

/**
 * Fast ranked search over a game's `[cardId, name]` catalog entries (handles 50K+ cards).
 * Caps duplicate printings of the exact same card name unless the query matches the card ID.
 */
export function searchCardCatalog(
  entries: readonly (readonly [string, string])[],
  query: string,
  limit = 12,
): CardCatalogChoice[] {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  const q = query.trim().toLowerCase();
  if (!q) {
    if (entries.length === 0 || entries.length > SMALL_CATALOG_BROWSE_THRESHOLD) return [];
    const seen = new Set<string>();
    const out: CardCatalogChoice[] = [];
    for (const [cardId, name] of entries) {
      if (seen.has(cardId)) continue;
      seen.add(cardId);
      out.push({ cardId, name });
      if (out.length >= safeLimit) break;
    }
    return out;
  }

  const tokens = q.split(/\s+/).filter(Boolean);
  const buckets: [CardCatalogChoice[], CardCatalogChoice[], CardCatalogChoice[], CardCatalogChoice[]] = [
    [],
    [],
    [],
    [],
  ];
  const bucketSeenIds = [new Set<string>(), new Set<string>(), new Set<string>(), new Set<string>()] as const;
  const bucketNameCounts = [
    new Map<string, number>(),
    new Map<string, number>(),
    new Map<string, number>(),
    new Map<string, number>(),
  ] as const;

  const pushBucket = (bucketIdx: 0 | 1 | 2 | 3, cardId: string, name: string, idMatchesQuery: boolean): void => {
    const bucket = buckets[bucketIdx];
    if (bucket.length >= safeLimit) return;
    const seen = bucketSeenIds[bucketIdx];
    if (seen.has(cardId)) return;
    const nameKey = name.trim().toLowerCase();
    const counts = bucketNameCounts[bucketIdx];
    const prevCount = counts.get(nameKey) ?? 0;
    if (!idMatchesQuery && prevCount >= 2) return;
    seen.add(cardId);
    counts.set(nameKey, prevCount + 1);
    bucket.push({ cardId, name });
  };

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const cardId = entry[0];
    const name = entry[1];
    const idLower = cardId.toLowerCase();
    const nameLower = name.toLowerCase();
    const idMatchesQuery = idLower.includes(q);

    if (idLower === q || nameLower === q) {
      pushBucket(0, cardId, name, idMatchesQuery);
      continue;
    }
    if (nameLower.startsWith(q) || idLower.startsWith(q)) {
      pushBucket(1, cardId, name, idMatchesQuery);
      continue;
    }
    if (tokens.length === 1) {
      const idx = nameLower.indexOf(q);
      if (idx > 0 && /[\s,:'"/-]/.test(nameLower[idx - 1]!)) {
        pushBucket(2, cardId, name, idMatchesQuery);
        continue;
      }
      if (idx >= 0 || idMatchesQuery) {
        pushBucket(3, cardId, name, idMatchesQuery);
      }
    } else {
      let allMatch = true;
      for (let t = 0; t < tokens.length; t += 1) {
        const tok = tokens[t]!;
        if (!nameLower.includes(tok) && !idLower.includes(tok)) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        pushBucket(3, cardId, name, idMatchesQuery);
      }
    }
  }

  const out: CardCatalogChoice[] = [];
  const seenIds = new Set<string>();
  const nameCounts = new Map<string, number>();

  for (const bucket of buckets) {
    for (const item of bucket) {
      if (seenIds.has(item.cardId)) continue;
      const idMatchesQuery = item.cardId.toLowerCase().includes(q);
      const nameKey = item.name.trim().toLowerCase();
      const prevCount = nameCounts.get(nameKey) ?? 0;
      if (!idMatchesQuery && prevCount >= 2) continue;
      seenIds.add(item.cardId);
      nameCounts.set(nameKey, prevCount + 1);
      out.push(item);
      if (out.length >= safeLimit) return out;
    }
  }
  return out;
}

/** Apply user card replacements and false-hit dismissals to raw match appearances. */
export function applyCorrectionsToAppearances(
  appearances: readonly CardAppearance[],
  corrections: CardCorrectionMap,
): CardAppearance[] {
  if (corrections.size === 0) return [...appearances];
  const out: CardAppearance[] = [];
  for (const app of appearances) {
    const corr = corrections.get(app.cardId);
    if (!corr) {
      out.push(app);
      continue;
    }
    if (corr.kind === "dismiss") continue;
    out.push({
      ...app,
      cardId: corr.targetCardId,
      name: corr.targetName,
    });
  }
  return out;
}

export interface CorrectableStageBox {
  readonly cardId: string | null;
  readonly name: string | null;
  readonly metaLine: string;
  readonly rawCardId?: string | null;
  readonly corrected?: boolean;
  readonly sampleThumb?: string | null;
}

/** Apply user card replacements and false-hit dismissals to stage overlay boxes. */
export function applyCorrectionsToBoxes<T extends CorrectableStageBox>(
  boxes: readonly T[],
  corrections: CardCorrectionMap,
): T[] {
  const out: T[] = [];
  for (const box of boxes) {
    const sourceId = box.rawCardId ?? box.cardId;
    if (!sourceId) {
      out.push(box);
      continue;
    }
    const corr = corrections.get(sourceId);
    if (!corr) {
      out.push({
        ...box,
        rawCardId: sourceId,
        corrected: false,
      });
      continue;
    }
    if (corr.kind === "dismiss") continue;
    out.push({
      ...box,
      rawCardId: sourceId,
      cardId: corr.targetCardId,
      name: corr.targetName,
      metaLine: `${displayCardIdLabel(corr.targetCardId)} · edited`,
      sampleThumb: null,
      corrected: true,
    });
  }
  return out;
}

/** Build a set of displayed card identity keys that reflect at least one active user correction. */
export function correctedDisplayKeys(
  rawAppearances: readonly CardAppearance[],
  corrections: CardCorrectionMap,
): { readonly byCardId: Set<string>; readonly rawIdByDisplayedCardId: Map<string, string> } {
  const byCardId = new Set<string>();
  const rawIdByDisplayedCardId = new Map<string, string>();
  if (corrections.size === 0) return { byCardId, rawIdByDisplayedCardId };
  for (const app of rawAppearances) {
    const corr = corrections.get(app.cardId);
    if (!corr || corr.kind !== "replace") continue;
    byCardId.add(corr.targetCardId);
    if (!rawIdByDisplayedCardId.has(corr.targetCardId)) {
      rawIdByDisplayedCardId.set(corr.targetCardId, corr.originalCardId);
    }
  }
  return { byCardId, rawIdByDisplayedCardId };
}

/** Summarize active card corrections for the compact toolbar receipt. */
export function summarizeCorrections(corrections: CardCorrectionMap): {
  readonly replaced: number;
  readonly dismissed: number;
  readonly total: number;
  readonly label: string;
} {
  let replaced = 0;
  let dismissed = 0;
  for (const corr of corrections.values()) {
    if (corr.kind === "replace") replaced += 1;
    else dismissed += 1;
  }
  const parts: string[] = [];
  if (replaced > 0) parts.push(`${replaced} card${replaced === 1 ? "" : "s"} fixed`);
  if (dismissed > 0) parts.push(`${dismissed} false hit${dismissed === 1 ? "" : "s"} hidden`);
  return {
    replaced,
    dismissed,
    total: replaced + dismissed,
    label: parts.join(" · "),
  };
}

/** Serialize active corrections for additive inclusion in Replay / Frame JSON exports. */
export function serializeCorrectionsForExport(corrections: CardCorrectionMap): Array<Record<string, string>> {
  const rows: Array<Record<string, string>> = [];
  for (const corr of corrections.values()) {
    if (corr.kind === "replace") {
      rows.push({
        kind: "replace",
        originalCardId: corr.originalCardId,
        originalName: corr.originalName,
        targetCardId: isCustomCardId(corr.targetCardId) ? "CUSTOM" : corr.targetCardId,
        targetName: corr.targetName,
      });
    } else {
      rows.push({
        kind: "dismiss",
        originalCardId: corr.originalCardId,
        originalName: corr.originalName,
      });
    }
  }
  return rows;
}

export const MAX_IMPORTED_CORRECTIONS_BYTES = 2 * 1024 * 1024;
export const MAX_IMPORTED_CORRECTIONS_COUNT = 2000;
const MAX_CORRECTION_CARD_ID_LENGTH = 128;

export interface ImportedCorrectionsResult {
  readonly corrections: Map<string, CardCorrection>;
  readonly appliedCount: number;
  readonly skippedCount: number;
}

function validateCorrectionCardId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_CORRECTION_CARD_ID_LENGTH) return null;
  if (CONTROL_OR_BIDI_TEST_RE.test(trimmed)) return null;
  if (FORBIDDEN_RECORD_KEYS.has(trimmed)) return null;
  return trimmed;
}

/**
 * Parse and defensively validate a saved Replay or Frame JSON payload's `corrections` array
 * so user card fixes and false-hit dismissals round-trip cleanly into Studio.
 */
export function parseImportedCorrectionsJson(rawText: string): ImportedCorrectionsResult {
  if (rawText.length > MAX_IMPORTED_CORRECTIONS_BYTES) {
    throw new Error("Fixes JSON file is too large (maximum 2 MB).");
  }
  if (new TextEncoder().encode(rawText).byteLength > MAX_IMPORTED_CORRECTIONS_BYTES) {
    throw new Error("Fixes JSON file is too large (maximum 2 MB).");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("Could not parse this JSON file.");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Fixes JSON must be an object containing a corrections array.");
  }
  const root = parsed as Record<string, unknown>;
  if (!Object.hasOwn(root, "corrections") || !Array.isArray(root.corrections)) {
    throw new Error("No corrections array found in this JSON file.");
  }
  const rows = root.corrections;
  if (rows.length === 0) {
    throw new Error("No card fixes found in this JSON file.");
  }
  if (rows.length > MAX_IMPORTED_CORRECTIONS_COUNT) {
    throw new Error(`Fixes JSON contains too many entries (maximum ${MAX_IMPORTED_CORRECTIONS_COUNT.toLocaleString()}).`);
  }

  const corrections = new Map<string, CardCorrection>();
  let skippedCount = 0;

  for (const item of rows) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      skippedCount += 1;
      continue;
    }
    const row = item as Record<string, unknown>;
    const originalCardId = validateCorrectionCardId(row.originalCardId);
    if (!originalCardId || isCustomCardId(originalCardId)) {
      skippedCount += 1;
      continue;
    }
    const kind = row.kind;
    if (kind !== "replace" && kind !== "dismiss") {
      skippedCount += 1;
      continue;
    }
    const cleanedOriginalName =
      typeof row.originalName === "string" ? sanitizeCustomCardName(row.originalName) : "";
    const originalName = cleanedOriginalName || originalCardId;

    if (kind === "dismiss") {
      if (corrections.has(originalCardId)) skippedCount += 1;
      corrections.set(originalCardId, {
        kind: "dismiss",
        originalCardId,
        originalName,
      });
      continue;
    }

    const targetName =
      typeof row.targetName === "string" ? sanitizeCustomCardName(row.targetName) : "";
    if (!targetName || typeof row.targetCardId !== "string") {
      skippedCount += 1;
      continue;
    }
    const rawTargetId = row.targetCardId.trim();
    const targetCardId =
      rawTargetId === "CUSTOM" || isCustomCardId(rawTargetId)
        ? makeCustomCardId(originalCardId)
        : validateCorrectionCardId(rawTargetId);
    if (!targetCardId) {
      skippedCount += 1;
      continue;
    }
    if (targetCardId === originalCardId && targetName.toLowerCase() === originalName.toLowerCase()) {
      skippedCount += 1;
      continue;
    }

    if (corrections.has(originalCardId)) skippedCount += 1;
    corrections.set(originalCardId, {
      kind: "replace",
      originalCardId,
      originalName,
      targetCardId,
      targetName,
    });
  }

  if (corrections.size === 0) {
    throw new Error("No valid card fixes found in this JSON file.");
  }
  return {
    corrections,
    appliedCount: corrections.size,
    skippedCount,
  };
}

/** Format a clean plain-text card list for still-photo copy export. */
export function formatCardListText(
  boxes: readonly { readonly cardId: string | null; readonly name: string | null }[],
): string {
  const counts = new Map<string, { name: string; cardId: string; count: number }>();
  for (const b of boxes) {
    if (!b.cardId) continue;
    const key = cardIdentityKey(b.cardId, b.name);
    const prev = counts.get(key);
    if (prev) {
      prev.count += 1;
    } else {
      counts.set(key, { name: (b.name ?? "").trim() || b.cardId, cardId: b.cardId, count: 1 });
    }
  }
  return [...counts.values()]
    .map((item) => `${item.count}x ${item.name} (${displayCardIdLabel(item.cardId, "CUSTOM")})`)
    .join("\n");
}

export interface SampleReplayBox {
  readonly quad: Quad;
  readonly state: "lock" | "rot" | "hold";
  readonly cardId: string;
  readonly name: string;
  readonly confidencePct: number;
  readonly tiltDeg: number;
}

export interface SampleReplayFrame {
  readonly t: number;
  readonly boxes: readonly SampleReplayBox[];
  readonly hands: ReadonlyArray<readonly Point[]>;
}

export interface SampleReplayData {
  readonly game: string;
  readonly durationSec: number;
  readonly frameWidth: number;
  readonly frameHeight: number;
  readonly artTemplate: PackArtTemplate | null;
  readonly externalIds: ReadonlyMap<string, Record<string, string>>;
  readonly thumbs: ReadonlyMap<string, string>;
  readonly appearances: readonly CardAppearance[];
  readonly frames: readonly SampleReplayFrame[];
}

function parseNormalizedPoly(raw: unknown, minPts: number): Point[] | null {
  if (!Array.isArray(raw) || raw.length < minPts) return null;
  const pts: Point[] = [];
  for (const pt of raw) {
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
      return null;
    }
    pts.push([pt[0], pt[1]]);
  }
  return pts;
}

/** Validate a pre-recorded sample-replay.json payload defensively. */
export function parseSampleReplay(
  raw: unknown,
  allowedArtHosts: ReadonlySet<string>,
): SampleReplayData | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;
  const game = typeof obj.game === "string" && obj.game.trim() ? obj.game.trim() : "";
  const durationSec = typeof obj.durationSec === "number" && Number.isFinite(obj.durationSec) && obj.durationSec > 0
    ? obj.durationSec
    : 0;
  const frameWidth = typeof obj.frameWidth === "number" && obj.frameWidth > 0 ? Math.round(obj.frameWidth) : 1280;
  const frameHeight = typeof obj.frameHeight === "number" && obj.frameHeight > 0 ? Math.round(obj.frameHeight) : 720;
  if (!game || !(durationSec > 0) || !Array.isArray(obj.frames) || obj.frames.length === 0) return null;

  let artTemplate: PackArtTemplate | null = null;
  const rawArt = obj.artTemplate;
  if (rawArt && typeof rawArt === "object" && !Array.isArray(rawArt)) {
    const artObj = rawArt as Record<string, unknown>;
    if (
      artObj.mode === "template" &&
      typeof artObj.urlTemplate === "string" &&
      typeof artObj.attribution === "string"
    ) {
      try {
        const probe = new URL(artObj.urlTemplate.replace(/\{[^}]+\}/g, "probe"));
        if (
          probe.protocol === "https:" &&
          !probe.username &&
          !probe.password &&
          allowedArtHosts.has(probe.hostname.toLowerCase())
        ) {
          const safeAttrUrl = safeHttpsUrl(artObj.attributionUrl);
          artTemplate = {
            mode: "template",
            urlTemplate: artObj.urlTemplate,
            attribution: artObj.attribution,
            ...(safeAttrUrl ? { attributionUrl: safeAttrUrl } : {}),
          };
        }
      } catch {
        // Ignore unparseable template.
      }
    }
  }

  const externalIds = new Map<string, Record<string, string>>();
  if (obj.externalIds && typeof obj.externalIds === "object" && !Array.isArray(obj.externalIds)) {
    for (const [cardId, rawExt] of Object.entries(obj.externalIds as Record<string, unknown>)) {
      if (!SAFE_CARD_ID_RE.test(cardId) || !rawExt || typeof rawExt !== "object" || Array.isArray(rawExt)) continue;
      const clean = Object.create(null) as Record<string, string>;
      let count = 0;
      for (const [k, v] of Object.entries(rawExt as Record<string, unknown>)) {
        if (FORBIDDEN_RECORD_KEYS.has(k)) continue;
        if (typeof v === "string" && v.length > 0 && v.length <= 200) {
          clean[k] = v;
          count += 1;
        }
      }
      if (count > 0) externalIds.set(cardId, clean);
    }
  }

  const thumbs = new Map<string, string>();
  if (obj.thumbs && typeof obj.thumbs === "object" && !Array.isArray(obj.thumbs)) {
    for (const [cardId, rawThumb] of Object.entries(obj.thumbs as Record<string, unknown>)) {
      if (!SAFE_CARD_ID_RE.test(cardId)) continue;
      const safe = safeMediaUrl(rawThumb);
      if (safe) thumbs.set(cardId, safe);
    }
  }

  const appearances: CardAppearance[] = [];
  if (Array.isArray(obj.appearances)) {
    for (const item of obj.appearances) {
      if (appearances.length >= MAX_REPLAY_APPEARANCES) break;
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const a = item as Record<string, unknown>;
      if (typeof a.cardId !== "string" || !SAFE_CARD_ID_RE.test(a.cardId)) continue;
      const tFirst = typeof a.tFirstSec === "number" && Number.isFinite(a.tFirstSec) ? Math.max(0, a.tFirstSec) : 0;
      const tLast = typeof a.tLastSec === "number" && Number.isFinite(a.tLastSec) ? Math.max(tFirst, a.tLastSec) : tFirst;
      const sightings = typeof a.sightings === "number" && Number.isFinite(a.sightings) ? Math.max(1, Math.round(a.sightings)) : 1;
      const bestScore = typeof a.bestScore === "number" && Number.isFinite(a.bestScore) ? Math.max(0, Math.min(1, a.bestScore)) : 0;
      const rawBox = a.box && typeof a.box === "object" && !Array.isArray(a.box) ? (a.box as Record<string, unknown>) : null;
      const box = {
        x: typeof rawBox?.x === "number" && Number.isFinite(rawBox.x) ? rawBox.x : 0,
        y: typeof rawBox?.y === "number" && Number.isFinite(rawBox.y) ? rawBox.y : 0,
        width: typeof rawBox?.width === "number" && Number.isFinite(rawBox.width) ? rawBox.width : 0,
        height: typeof rawBox?.height === "number" && Number.isFinite(rawBox.height) ? rawBox.height : 0,
      };
      appearances.push({
        cardId: a.cardId,
        name: typeof a.name === "string" && a.name.trim() ? a.name.trim() : null,
        tFirstSec: tFirst,
        tLastSec: tLast,
        sightings,
        bestScore,
        box,
        boxes: [{ tSec: tFirst, score: bestScore, box }],
        active: false,
      });
    }
  }

  const frames: SampleReplayFrame[] = [];
  for (const rawFrame of obj.frames) {
    if (frames.length >= MAX_REPLAY_FRAMES) break;
    if (!rawFrame || typeof rawFrame !== "object" || Array.isArray(rawFrame)) continue;
    const f = rawFrame as Record<string, unknown>;
    if (typeof f.t !== "number" || !Number.isFinite(f.t) || f.t < 0) continue;
    const boxes: SampleReplayBox[] = [];
    if (Array.isArray(f.boxes)) {
      for (const rawBox of f.boxes) {
        if (boxes.length >= MAX_REPLAY_BOXES_PER_FRAME) break;
        if (!rawBox || typeof rawBox !== "object" || Array.isArray(rawBox)) continue;
        const b = rawBox as Record<string, unknown>;
        const poly = parseNormalizedPoly(b.q, 4);
        if (!poly || poly.length !== 4 || typeof b.id !== "string" || !SAFE_CARD_ID_RE.test(b.id)) continue;
        const st: "lock" | "rot" | "hold" = b.s === "hold" ? "hold" : b.s === "rot" ? "rot" : "lock";
        boxes.push({
          quad: [poly[0]!, poly[1]!, poly[2]!, poly[3]!],
          state: st,
          cardId: b.id,
          name: typeof b.n === "string" && b.n.trim() ? b.n.trim() : b.id,
          confidencePct: typeof b.p === "number" && Number.isFinite(b.p) ? Math.max(0, Math.min(100, Math.round(b.p))) : 0,
          tiltDeg: typeof b.a === "number" && Number.isFinite(b.a) ? Math.abs(Math.round(b.a)) : 0,
        });
      }
    }
    const hands: Point[][] = [];
    if (Array.isArray(f.hands)) {
      for (const rawHand of f.hands) {
        if (hands.length >= MAX_REPLAY_BOXES_PER_FRAME) break;
        const poly = parseNormalizedPoly(rawHand, 3);
        if (poly) hands.push(poly);
      }
    }
    frames.push({ t: f.t, boxes, hands });
  }
  if (frames.length === 0) return null;
  frames.sort((a, b) => a.t - b.t);

  return {
    game,
    durationSec,
    frameWidth,
    frameHeight,
    artTemplate,
    externalIds,
    thumbs,
    appearances,
    frames,
  };
}

/** Find the latest recorded replay frame at or before `tSec` (or the first frame if `tSec < frames[0].t`). */
export function findReplayFrameAtTime(
  frames: readonly SampleReplayFrame[],
  tSec: number,
): SampleReplayFrame | null {
  if (frames.length === 0) return null;
  const safeT = Number.isFinite(tSec) && tSec >= 0 ? tSec : 0;
  let lo = 0;
  let hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (frames[mid]!.t <= safeT + 0.08) lo = mid;
    else hi = mid - 1;
  }
  return frames[lo]!;
}

export interface BuildHostedPackZipInput {
  readonly manifest: PackManifestV1;
  readonly catalogBytes: Uint8Array;
  readonly bankBytes: Uint8Array;
  readonly spatialBytes?: Uint8Array | null;
  readonly baseUrl: string;
  readonly artUrlTemplate?: string;
  readonly artAttribution?: string;
}

export type BuildHostedPackZipResult =
  | { readonly ok: true; readonly manifestUrl: string; readonly zipBytes: Uint8Array; readonly fileCount: 3 | 4 }
  | { readonly ok: false; readonly error: string };

function rawBaseUrlHasTraversal(rawUrl: string): boolean {
  const afterScheme = rawUrl.slice(8); // after "https://"
  const slash = afterScheme.indexOf("/");
  if (slash < 0) return false;
  const rawPath = afterScheme.slice(slash);
  if (rawPath.includes("\\") || rawPath.toLowerCase().includes("%5c")) return true;
  for (const seg of rawPath.split("/")) {
    if (!seg) continue;
    const decodedDots = seg.replace(/%2e/gi, ".");
    if (decodedDots === "." || decodedDots === ".." || seg.toLowerCase().includes("%2f")) return true;
  }
  return false;
}

export const PACKS_INSTALL_PAGE_URL = "https://tabletop.cv/packs/";

export type NormalizedHostedPackBase =
  | { readonly ok: true; readonly normalizedBase: string; readonly manifestUrl: string }
  | { readonly ok: false; readonly error: string };

export type HostedPackShareLinkResult =
  | { readonly ok: true; readonly manifestUrl: string; readonly shareUrl: string }
  | { readonly ok: false; readonly error: string };

/** Build the shareable https://tabletop.cv/packs/?install=... handoff URL for a hosted manifest. */
export function buildHostedPackShareUrl(manifestUrl: string): string {
  return `${PACKS_INSTALL_PAGE_URL}?install=${encodeURIComponent(manifestUrl)}`;
}

/** Validate and normalize a static HTTPS hosting folder URL for a hosted Pack v1 bundle. */
export function normalizeHostedPackBaseUrl(rawUrl: string): NormalizedHostedPackBase {
  const raw = rawUrl.trim();
  if (!raw) {
    return {
      ok: false,
      error: "Enter the public HTTPS folder URL where you will upload the pack files (for example, https://you.github.io/my-game-pack/).",
    };
  }
  if (/[\s\x00-\x1f\x7f<>\\]/.test(raw)) {
    return {
      ok: false,
      error: "Hosting URL cannot contain spaces, backslashes, or control characters.",
    };
  }
  if (raw.includes("?") || raw.includes("#")) {
    return {
      ok: false,
      error: "Use a folder URL without query parameters or hash fragments.",
    };
  }
  if (!/^https:\/\/[^/]/i.test(raw)) {
    return {
      ok: false,
      error: "Enter a full public https:// folder URL (for example, https://you.github.io/my-game-pack/).",
    };
  }
  if (rawBaseUrlHasTraversal(raw)) {
    return {
      ok: false,
      error: "Hosting URL path cannot contain relative or encoded traversal segments.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      ok: false,
      error: "Enter a valid public https:// folder URL (for example, https://you.github.io/my-game-pack/).",
    };
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
    return {
      ok: false,
      error: "Hosting URL must use https:// without embedded credentials.",
    };
  }
  const rawAuthority = raw.slice(8).split(/[/?#]/, 1)[0] ?? "";
  if (rawAuthority.includes("@")) {
    return {
      ok: false,
      error: "Hosting URL must not embed credentials.",
    };
  }

  // Strip an accidentally pasted `/tabletopcv-pack.json` from the path ONLY (never touching origin).
  const collapsedPath = parsed.pathname.replace(/\/{2,}/g, "/");
  const trimmedPath = collapsedPath.replace(/\/+$/, "");
  const withoutManifest = trimmedPath.toLowerCase().endsWith("/tabletopcv-pack.json")
    ? trimmedPath.slice(0, -"/tabletopcv-pack.json".length).replace(/\/+$/, "")
    : trimmedPath;
  const normalizedBase = `${parsed.origin}${withoutManifest}/`;
  const manifestUrl = `${normalizedBase}tabletopcv-pack.json`;

  const packUrlErr = validatePackHttpsUrl(manifestUrl, "baseUrl", { forbidOnnx: true });
  if (packUrlErr) {
    return { ok: false, error: `Could not create hosted pack: ${packUrlErr.message}` };
  }
  return { ok: true, normalizedBase, manifestUrl };
}

/** Compute the normalized manifest URL and ready-to-share viewer install link for a base URL. */
export function shareLinkForHostedBaseUrl(rawBaseUrl: string): HostedPackShareLinkResult {
  const norm = normalizeHostedPackBaseUrl(rawBaseUrl);
  if (!norm.ok) return norm;
  return {
    ok: true,
    manifestUrl: norm.manifestUrl,
    shareUrl: buildHostedPackShareUrl(norm.manifestUrl),
  };
}

export interface PackSampleCard {
  readonly id: string;
  readonly name: string;
  readonly externalIds?: Readonly<Record<string, string>>;
}

export type ArtTemplatePreviewResult =
  | { readonly state: "empty" }
  | { readonly state: "invalid"; readonly message: string }
  | {
      readonly state: "valid" | "warning";
      readonly resolvedUrl: string | null;
      readonly sampleCardLabel: string | null;
      readonly sampleIndex: number;
      readonly sampleCount: number;
      readonly missingExtKeys: readonly string[];
      readonly message: string;
    };

export interface HostingCommandSnippet {
  readonly label: string;
  readonly command: string;
  readonly hint: string;
}

const SAFE_ART_EXT_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;
const ART_EXT_REF_RE = /\{ext\.([a-zA-Z][a-zA-Z0-9_]{0,39})(?::\d+:\d+)?\}/g;
const SAFE_HF_SEG_RE = /^[A-Za-z0-9._-]+$/;

/** Collect sorted unique `externalIds` keys valid for `{ext.<key>}` art URL templates. */
export function collectPackExternalIdKeys(cards: readonly PackSampleCard[]): string[] {
  const keys = new Set<string>();
  for (const card of cards) {
    const ext = card.externalIds;
    if (!ext || typeof ext !== "object") continue;
    for (const key of Object.keys(ext)) {
      if (FORBIDDEN_RECORD_KEYS.has(key) || !SAFE_ART_EXT_KEY_RE.test(key)) continue;
      if (typeof ext[key] === "string" && ext[key].length > 0) {
        keys.add(key);
      }
    }
  }
  return [...keys].sort();
}

/**
 * Validate a card art URL template against `@tabletopcv/core` and preview the resolved HTTPS
 * URL for a built pack card without performing any network requests.
 */
export function previewArtTemplateForPack(
  rawTemplate: string,
  sampleCards: readonly PackSampleCard[],
  sampleIndex = 0,
): ArtTemplatePreviewResult {
  const template = rawTemplate.trim();
  if (!template) return { state: "empty" };

  const issue = validatePackArtTemplate(template, "art.urlTemplate");
  if (issue !== null) {
    return { state: "invalid", message: issue.message };
  }

  const referencedKeys: string[] = [];
  const seenKeys = new Set<string>();
  for (const match of template.matchAll(ART_EXT_REF_RE)) {
    const key = match[1]!;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      referencedKeys.push(key);
    }
  }

  if (sampleCards.length === 0) {
    return {
      state: "valid",
      resolvedUrl: null,
      sampleCardLabel: null,
      sampleIndex: 0,
      sampleCount: 0,
      missingExtKeys: [],
      message: "Template syntax is valid. Build a pack to preview a resolved sample URL.",
    };
  }

  const safeIdx = Number.isFinite(sampleIndex) ? Math.trunc(sampleIndex) : 0;
  const idx = ((safeIdx % sampleCards.length) + sampleCards.length) % sampleCards.length;
  const card = sampleCards[idx]!;
  const sampleCardLabel = card.name && card.name !== card.id ? `${card.name} (${card.id})` : card.id;

  const missingExtKeys: string[] = [];
  const coverageNotes: string[] = [];
  for (const key of referencedKeys) {
    let haveCount = 0;
    for (const c of sampleCards) {
      const ext = c.externalIds;
      if (ext && Object.hasOwn(ext, key) && typeof ext[key] === "string" && ext[key].length > 0) {
        haveCount += 1;
      }
    }
    const sampleHasKey = Boolean(
      card.externalIds &&
        Object.hasOwn(card.externalIds, key) &&
        typeof card.externalIds[key] === "string" &&
        card.externalIds[key].length > 0,
    );
    if (!sampleHasKey) missingExtKeys.push(key);
    if (haveCount < sampleCards.length) {
      coverageNotes.push(`${haveCount} of ${sampleCards.length} cards have ${key}`);
    }
  }

  const candidateUrl = resolvePackCardArtUrl(
    { mode: "template", urlTemplate: template, attribution: "Preview" },
    { id: card.id, ...(card.externalIds ? { externalIds: { ...card.externalIds } } : {}) },
  );
  let resolvedUrl: string | null = null;
  if (candidateUrl) {
    const safeUrl = safeHttpsUrl(candidateUrl, 2048);
    if (safeUrl && validatePackHttpsUrl(safeUrl, "art.urlTemplate", { maxLength: 2048, forbidOnnx: true }) === null) {
      resolvedUrl = safeUrl;
    }
  }

  if (!resolvedUrl) {
    const detail = coverageNotes.length > 0
      ? coverageNotes.join("; ")
      : `could not resolve placeholders for ${sampleCardLabel}`;
    return {
      state: "warning",
      resolvedUrl: null,
      sampleCardLabel,
      sampleIndex: idx,
      sampleCount: sampleCards.length,
      missingExtKeys,
      message: `Template syntax is valid, but ${detail}.`,
    };
  }

  if (coverageNotes.length > 0) {
    return {
      state: "warning",
      resolvedUrl,
      sampleCardLabel,
      sampleIndex: idx,
      sampleCount: sampleCards.length,
      missingExtKeys,
      message: `Valid template, but ${coverageNotes.join("; ")}.`,
    };
  }

  return {
    state: "valid",
    resolvedUrl,
    sampleCardLabel,
    sampleIndex: idx,
    sampleCount: sampleCards.length,
    missingExtKeys: [],
    message: "Valid template. Open the sample link to verify it loads in your browser.",
  };
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function isSafeHfSegment(seg: string): boolean {
  return SAFE_HF_SEG_RE.test(seg) && seg !== "." && seg !== ".." && !seg.startsWith("-");
}

/**
 * Build a copyable shell upload command snippet for a validated hosted Pack v1 URL.
 * Rejects control characters and strictly single-quotes all dynamic arguments.
 */
export function buildHostingCommandSnippets(
  packId: string,
  rawBaseUrl: string,
  opts?: { readonly hasSpatial?: boolean },
): HostingCommandSnippet | null {
  if (CONTROL_OR_BIDI_TEST_RE.test(packId) || CONTROL_OR_BIDI_TEST_RE.test(rawBaseUrl)) return null;
  const norm = normalizeHostedPackBaseUrl(rawBaseUrl);
  if (!norm.ok) return null;

  const safePackId = slugifyPackId(packId);
  const zipName = `${safePackId}-hosted-pack.zip`;
  const dirName = `${safePackId}-hosted-pack`;
  const unzipLine = `unzip -o ${shellSingleQuote(zipName)} -d ${shellSingleQuote(dirName)}`;

  let parsed: URL;
  try {
    parsed = new URL(norm.normalizedBase);
  } catch {
    return null;
  }

  if (parsed.hostname.toLowerCase() === "huggingface.co") {
    const match = /^\/datasets\/([^/]+)\/([^/]+)\/resolve\/([^/]+)(?:\/(.*))?\/?$/.exec(parsed.pathname);
    if (match) {
      const owner = match[1]!;
      const repo = match[2]!;
      const revision = match[3]!;
      const rawSubpath = (match[4] ?? "").replace(/^\/+|\/+$/g, "");
      const subSegs = rawSubpath ? rawSubpath.split("/") : [];
      if (
        isSafeHfSegment(owner) &&
        isSafeHfSegment(repo) &&
        isSafeHfSegment(revision) &&
        subSegs.every(isSafeHfSegment)
      ) {
        const repoId = `${owner}/${repo}`;
        const revFlag = revision !== "main" ? ` --revision ${shellSingleQuote(revision)}` : "";
        const pathArg = rawSubpath ? ` ${shellSingleQuote(rawSubpath)}` : "";
        return {
          label: "Upload with Hugging Face CLI:",
          command: `${unzipLine}\nhf upload --repo-type dataset${revFlag} ${shellSingleQuote(repoId)} ${shellSingleQuote(dirName)}${pathArg}`,
          hint: "Run in your Downloads folder after signing in with hf auth login.",
        };
      }
    }
  }

  const hasSpatial = opts?.hasSpatial === true;
  const fileList = hasSpatial
    ? "tabletopcv-pack.json, catalog.json, bank.bin, and spatial.bin"
    : "tabletopcv-pack.json, catalog.json, and bank.bin";
  const fileCount = hasSpatial ? 4 : 3;
  return {
    label: "Unzip and upload:",
    command: `${unzipLine}\n# Upload ${fileList} from ${dirName}/ to ${norm.normalizedBase}`,
    hint: `Keep all ${fileCount} files side by side in that public HTTPS folder.`,
  };
}

/**
 * Rewrite an in-memory local Pack v1 manifest for static HTTPS hosting, validate the remote
 * manifest with `@tabletopcv/core` (`universal-v0.24`), and re-zip the pack files (including
 * optional `spatial.bin`) with zero re-embedding.
 */
export function buildHostedPackZipFromLocal(input: BuildHostedPackZipInput): BuildHostedPackZipResult {
  const norm = normalizeHostedPackBaseUrl(input.baseUrl);
  if (!norm.ok) return norm;
  const { normalizedBase, manifestUrl } = norm;

  const bank = input.manifest.banks[0];
  if (!bank) {
    return { ok: false, error: "The built pack is missing its embedding bank entry." };
  }

  const catalogUrl = `${normalizedBase}catalog.json`;
  const bankUrl = `${normalizedBase}bank.bin`;
  const spatialBytes = input.spatialBytes ?? null;
  const hasSpatial =
    spatialBytes !== null &&
    typeof bank.spatialSha256 === "string" &&
    bank.spatialSha256.length > 0 &&
    typeof bank.spatialBytes === "number" &&
    bank.spatialBytes > 0;
  if (hasSpatial && spatialBytes.byteLength !== bank.spatialBytes) {
    return { ok: false, error: "Could not create hosted pack: spatial.bin byte length does not match manifest." };
  }
  const spatialUrl = hasSpatial ? `${normalizedBase}spatial.bin` : null;

  const rawArtTpl = (input.artUrlTemplate ?? "").trim();
  let artSection:
    | { readonly mode: "namesOnly" }
    | { readonly mode: "template"; readonly urlTemplate: string; readonly attribution: string; readonly attributionUrl: null } = {
    mode: "namesOnly",
  };
  if (rawArtTpl.length > 0) {
    let defaultCredit = "Card art";
    try {
      const parsedArt = new URL(rawArtTpl.replace(/\{[^}]*\}/g, "placeholder"));
      if (parsedArt.hostname) {
        defaultCredit = `Card art via ${parsedArt.hostname}`;
      }
    } catch {
      // Let validatePackManifest produce the canonical error below.
    }
    const credit = (input.artAttribution ?? "").trim() || defaultCredit;
    artSection = {
      mode: "template",
      urlTemplate: rawArtTpl,
      attribution: credit,
      attributionUrl: null,
    };
  }

  const hostedManifest = {
    schemaVersion: input.manifest.schemaVersion,
    packId: input.manifest.packId,
    displayName: input.manifest.displayName,
    shortName: input.manifest.shortName,
    version: input.manifest.version,
    cardFormat: input.manifest.cardFormat,
    languages: [...input.manifest.languages],
    catalog: {
      url: catalogUrl,
      sha256: input.manifest.catalog.sha256,
      bytes: input.manifest.catalog.bytes,
      ...(input.manifest.catalog.cardCount !== undefined ? { cardCount: input.manifest.catalog.cardCount } : {}),
    },
    banks: [
      {
        modelProfile: bank.modelProfile,
        recognizerId: bank.recognizerId,
        dim: bank.dim,
        url: bankUrl,
        sha256: bank.sha256,
        bytes: bank.bytes,
        ...(hasSpatial && spatialUrl
          ? {
              spatialUrl,
              spatialSha256: bank.spatialSha256,
              spatialBytes: bank.spatialBytes,
            }
          : {}),
        acceptTau: bank.acceptTau,
        acceptDelta: bank.acceptDelta,
        ...(bank.rotationRetry !== undefined ? { rotationRetry: bank.rotationRetry } : {}),
      },
    ],
    art: artSection,
    streamMatchers: {
      twitchCategories: [...input.manifest.streamMatchers.twitchCategories],
      youtubeTitlePatterns: [...input.manifest.streamMatchers.youtubeTitlePatterns],
    },
    homepage: input.manifest.homepage,
    license: input.manifest.license,
  };

  const validation = validatePackManifest(hostedManifest, {
    expectedMode: "remote",
    modelProfile: UNIVERSAL_MODEL_PROFILE,
  });
  if (!validation.ok || !validation.manifest) {
    const messages: string[] = [];
    for (const issue of validation.issues) {
      if (!messages.includes(issue.message)) messages.push(issue.message);
    }
    const detail = messages.join("; ") || "Invalid HTTPS hosting URL.";
    return { ok: false, error: `Could not create hosted pack: ${detail}` };
  }

  const manifestBytes = new TextEncoder().encode(`${JSON.stringify(validation.manifest, null, 2)}\n`);
  const zipEntries = [
    { name: "tabletopcv-pack.json", bytes: manifestBytes },
    { name: "catalog.json", bytes: input.catalogBytes },
    { name: "bank.bin", bytes: input.bankBytes },
  ];
  if (hasSpatial && spatialBytes) {
    zipEntries.push({ name: "spatial.bin", bytes: spatialBytes });
  }
  const zipBytes = buildZipBytes(zipEntries);

  return { ok: true, manifestUrl, zipBytes, fileCount: hasSpatial ? 4 : 3 };
}

export const STUDIO_TABLE_LAYOUTS: readonly StudioTableLayout[] = [
  "unset",
  "2p_lr",
  "2p_tb",
  "2p_lr_upright",
  "solo",
];

export const STUDIO_TABLE_LAYOUT_LABELS: Readonly<Record<StudioTableLayout, string>> = {
  unset: "No seats",
  "2p_lr": "2p Left / Right",
  "2p_tb": "2p Top / Bottom",
  "2p_lr_upright": "2p Left / Right (upright)",
  solo: "Solo",
};

/** Return true when `value` is a supported Studio seat layout preset. */
export function isStudioTableLayout(value: unknown): value is StudioTableLayout {
  return (
    value === "unset" ||
    value === "2p_lr" ||
    value === "2p_tb" ||
    value === "2p_lr_upright" ||
    value === "solo"
  );
}

/** Convert pixel hand bounding boxes from `FrameAnalysis` into clamped normalized rects for `TableStateV2`. */
export function extractNormalizedHands(
  boxes: readonly { readonly cls: number; readonly box: readonly [number, number, number, number] }[],
  handClass: number,
  frameWidth: number,
  frameHeight: number,
): TableNormalizedRect[] {
  if (!(frameWidth > 0 && frameHeight > 0)) return [];
  const hands: TableNormalizedRect[] = [];
  for (let i = 0; i < boxes.length; i += 1) {
    const b = boxes[i]!;
    if (b.cls !== handClass) continue;
    const [bx, by, bw, bh] = b.box;
    if (!Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bw) || !Number.isFinite(bh)) continue;
    const x0 = Math.max(0, Math.min(1, bx / frameWidth));
    const y0 = Math.max(0, Math.min(1, by / frameHeight));
    const x1 = Math.max(0, Math.min(1, (bx + bw) / frameWidth));
    const y1 = Math.max(0, Math.min(1, (by + bh) / frameHeight));
    const nw = x1 - x0;
    const nh = y1 - y0;
    if (x0 < 1 && y0 < 1 && nw > 0 && nh > 0) {
      hands.push([x0, y0, nw, nh]);
    }
  }
  return hands;
}

/** Apply user card replacements and false-hit dismissals to `TableEventV2` records for UI and JSONL export. */
export function applyCorrectionsToTableEvents(
  events: readonly TableEventV2[],
  corrections: CardCorrectionMap,
): TableEventV2[] {
  if (corrections.size === 0) return [...events];
  const out: TableEventV2[] = [];
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    if (!ev.kind.startsWith("card.")) {
      out.push(ev);
      continue;
    }
    const rawCardId = typeof ev.payload.cardId === "string" ? ev.payload.cardId : null;
    if (!rawCardId) {
      out.push(ev);
      continue;
    }
    const corr = corrections.get(rawCardId);
    if (corr?.kind === "dismiss") continue;

    let nextPayload: Record<string, unknown> | null = null;
    if (corr?.kind === "replace") {
      const targetId = displayCardIdLabel(corr.targetCardId, "CUSTOM");
      nextPayload = {
        ...ev.payload,
        cardId: targetId,
        name: corr.targetName,
      };
      if (typeof ev.payload.identity === "string") {
        nextPayload.identity = corr.targetName;
      }
      if (ev.kind === "card.identified") {
        if (typeof ev.payload.toCardId === "string") nextPayload.toCardId = targetId;
        if (typeof ev.payload.toName === "string") nextPayload.toName = corr.targetName;
        if (typeof ev.payload.toIdentity === "string") nextPayload.toIdentity = corr.targetName;
      }
    }

    if (ev.kind === "card.identified" && typeof ev.payload.fromCardId === "string") {
      const fromCorr = corrections.get(ev.payload.fromCardId);
      if (fromCorr?.kind === "replace") {
        const fromId = displayCardIdLabel(fromCorr.targetCardId, "CUSTOM");
        nextPayload = {
          ...(nextPayload ?? ev.payload),
          fromCardId: fromId,
          fromName: fromCorr.targetName,
          ...(typeof ev.payload.fromIdentity === "string" ? { fromIdentity: fromCorr.targetName } : {}),
        };
      }
    }

    out.push(nextPayload ? { ...ev, payload: nextPayload } : ev);
  }
  return out;
}

/** Serialize `TableEventV2` records (with active card fixes applied) to canonical sorted-key JSONL. */
export function formatTableEventsJsonl(
  events: readonly TableEventV2[],
  corrections: CardCorrectionMap,
): string {
  const adjusted = applyCorrectionsToTableEvents(events, corrections);
  return eventsToJsonl(adjusted);
}

export interface PlayByPlayRow {
  readonly seq: number;
  readonly kind: TableEventV2["kind"];
  readonly tSec: number;
  readonly title: string;
  readonly subtitle: string;
  readonly badge: string;
  readonly badgeState: "lock" | "rot" | "hold" | "fixed";
  readonly cardId: string | null;
  readonly rawCardId: string | null;
  readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  readonly fixed: boolean;
}

function formatSeatLabel(seat: unknown): string | null {
  return typeof seat === "string" && seat.trim() ? `Seat ${seat.trim()}` : null;
}

function formatTransitionLabel(transition: unknown): string | null {
  if (transition === "hand_to_board") return "from hand";
  if (transition === "hand_pickup") return "picked up";
  if (transition === "board_to_discard") return "to discard";
  if (transition === "board_to_board") return "across table";
  return null;
}

function formatLeftReasonLabel(reason: unknown): string | null {
  if (reason === "replaced") return "covered by another card";
  if (reason === "face_hidden") return "turned face down";
  if (reason === "roi_excluded") return "outside table";
  if (reason === "discontinuity") return "after video jump";
  if (reason === "timeout" || reason === "clear") return "cleared from table";
  return null;
}

function extractNormalizedBoxFromPayload(
  payload: Readonly<Record<string, unknown>>,
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null {
  const raw = payload.box;
  if (
    Array.isArray(raw) &&
    raw.length === 4 &&
    raw.every((v) => typeof v === "number" && Number.isFinite(v))
  ) {
    const [x, y, width, height] = raw as [number, number, number, number];
    if (width > 0 && height > 0) return { x, y, width, height };
  }
  return null;
}

/**
 * Append incoming `TableEventV2` records while keeping the buffer bounded to `maxEvents`.
 * When evicting older events, preserves the most recent `table.layout` event from the evicted
 * prefix unless the retained tail already begins with a `table.layout` event.
 */
export function appendBoundedTableEvents(
  existing: readonly TableEventV2[],
  incoming: readonly TableEventV2[],
  maxEvents: number,
): TableEventV2[] {
  const cap = Math.max(1, Math.floor(maxEvents));
  const combined = incoming.length === 0 ? [...existing] : [...existing, ...incoming];
  if (combined.length <= cap) return combined;
  if (cap === 1) return combined.slice(-1);

  const tentativeTail = combined.slice(-cap);
  if (tentativeTail[0]?.kind === "table.layout") {
    return tentativeTail;
  }
  const splitIdx = combined.length - (cap - 1);
  let latestEvictedLayout: TableEventV2 | null = null;
  for (let i = splitIdx - 1; i >= 0; i -= 1) {
    if (combined[i]!.kind === "table.layout") {
      latestEvictedLayout = combined[i]!;
      break;
    }
  }
  const tail = combined.slice(splitIdx);
  if (!latestEvictedLayout || tail[0]?.kind === "table.layout") {
    return combined.slice(-cap);
  }
  return [latestEvictedLayout, ...tail];
}

/**
 * Replay a pre-recorded `SampleReplayData` clip through `@tabletopcv/core/experimental`'s real
 * `BoardGraph` and `TableStateV2` in memory (zero model download) so Studio exposes live
 * Play-by-Play rows, interactive seat switching, and canonical `TableEventV2` JSONL at t=0.
 */
export function computeRecordedPlayByPlay(
  replay: SampleReplayData,
  layout: StudioTableLayout,
): {
  readonly sessionId: string;
  readonly events: TableEventV2[];
  readonly layoutSuggestion: LayoutSuggestion | null;
} {
  const fw = replay.frameWidth > 0 ? replay.frameWidth : 1280;
  const fh = replay.frameHeight > 0 ? replay.frameHeight : 720;
  const sessionId = `sample-${replay.game}-${layout}`;
  const boardGraph = new BoardGraph();
  const tableState = new TableStateV2(TableLayout.preset(layout), {
    sessionId,
    emitSnapshots: false,
  });

  const events: TableEventV2[] = [];
  let layoutSuggestion: LayoutSuggestion | null = null;

  for (let fi = 0; fi < replay.frames.length; fi += 1) {
    const frame = replay.frames[fi]!;
    const observations: BoardObservation[] = frame.boxes.map((b, detIndex) => {
      const quad: Quad = [
        [b.quad[0][0] * fw, b.quad[0][1] * fh],
        [b.quad[1][0] * fw, b.quad[1][1] * fh],
        [b.quad[2][0] * fw, b.quad[2][1] * fh],
        [b.quad[3][0] * fw, b.quad[3][1] * fh],
      ];
      let minX = quad[0][0];
      let maxX = quad[0][0];
      let minY = quad[0][1];
      let maxY = quad[0][1];
      for (let p = 1; p < 4; p += 1) {
        const pt = quad[p]!;
        if (pt[0] < minX) minX = pt[0];
        if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] < minY) minY = pt[1];
        if (pt[1] > maxY) maxY = pt[1];
      }
      const sim = b.confidencePct > 0 ? Math.min(1, b.confidencePct / 100) : 0.8;
      return {
        detIndex,
        box: [minX, minY, Math.max(1, maxX - minX), Math.max(1, maxY - minY)],
        detScore: 0.9,
        cls: 0,
        quad,
        tiltDeg: quadTiltDeg(quad),
        orientation: 0,
        topCandidates: [
          {
            identity: b.name || b.cardId,
            cardId: b.cardId,
            name: b.name || b.cardId,
            similarity: sim,
          },
        ],
        top1Sim: sim,
        margin: 0.15,
        rawAccepted: true,
        qualityScore: 0.9,
      };
    });

    const handPixelBoxes: Array<readonly [number, number, number, number]> = [];
    const handNormRects: TableNormalizedRect[] = [];
    for (let hi = 0; hi < frame.hands.length; hi += 1) {
      const poly = frame.hands[hi]!;
      if (poly.length < 3) continue;
      let minX = poly[0]![0];
      let maxX = poly[0]![0];
      let minY = poly[0]![1];
      let maxY = poly[0]![1];
      for (let p = 1; p < poly.length; p += 1) {
        const pt = poly[p]!;
        if (pt[0] < minX) minX = pt[0];
        if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] < minY) minY = pt[1];
        if (pt[1] > maxY) maxY = pt[1];
      }
      const x0 = Math.max(0, Math.min(1, minX));
      const y0 = Math.max(0, Math.min(1, minY));
      const x1 = Math.max(0, Math.min(1, maxX));
      const y1 = Math.max(0, Math.min(1, maxY));
      const nw = x1 - x0;
      const nh = y1 - y0;
      if (x0 < 1 && y0 < 1 && nw > 0 && nh > 0) {
        handPixelBoxes.push([x0 * fw, y0 * fh, nw * fw, nh * fh]);
        handNormRects.push([x0, y0, nw, nh]);
      }
    }

    const boardStep = boardGraph.step(frame.t, observations, null, {
      handBoxes: handPixelBoxes,
      frameSize: [fw, fh],
      checkDiscontinuity: false,
    });
    const tableStep = tableState.step(boardStep, {
      frameSize: [fw, fh],
      hands: handNormRects,
      emitSnapshot: false,
    });
    for (let ei = 0; ei < tableStep.events.length; ei += 1) {
      events.push(tableStep.events[ei]!);
    }
    if (layout === "unset") {
      const suggestion = tableState.suggestLayout({ hands: tableStep.hands });
      if (suggestion) layoutSuggestion = suggestion;
    }
  }

  return { sessionId, events, layoutSuggestion };
}

/**
 * Project raw `TableEventV2` records (with active user corrections) into clean play-by-play rows
 * for Studio's Timeline panel. Keeps Palette #1 state categories (`lock`, `rot`, `hold`, `fixed`).
 */
export function formatPlayByPlayRows(
  rawEvents: readonly TableEventV2[],
  corrections: CardCorrectionMap,
  activeLayout: StudioTableLayout = "unset",
): PlayByPlayRow[] {
  const layoutGeometry = activeLayout !== "unset" ? TableLayout.preset(activeLayout) : null;
  const rows: PlayByPlayRow[] = [];
  for (let i = 0; i < rawEvents.length; i += 1) {
    const ev = rawEvents[i]!;
    if (ev.kind === "table.layout" || ev.kind === "table.snapshot") continue;
    const tSec = Math.max(0, ev.tMs / 1000);

    if (ev.kind === "table.reset") {
      const reason = ev.payload.reason === "discontinuity" ? "Video jump detected" : "Table tracking reset";
      rows.push({
        seq: ev.seq,
        kind: ev.kind,
        tSec,
        title: "Board reset",
        subtitle: reason,
        badge: "Reset",
        badgeState: "hold",
        cardId: null,
        rawCardId: null,
        box: null,
        fixed: false,
      });
      continue;
    }

    const rawCardId = typeof ev.payload.cardId === "string" ? ev.payload.cardId : null;
    const corr = rawCardId ? corrections.get(rawCardId) : undefined;
    if (corr?.kind === "dismiss") continue;

    const fixed = corr?.kind === "replace";
    const cardId = fixed ? corr.targetCardId : rawCardId;
    const rawName = typeof ev.payload.name === "string" && ev.payload.name.trim() ? ev.payload.name.trim() : (rawCardId ?? "Card");
    const title = fixed ? corr.targetName : rawName;
    const box = extractNormalizedBoxFromPayload(ev.payload);

    if (ev.kind === "card.entered") {
      const relinked = ev.payload.relinked === true;
      const parts: string[] = [];
      let seat = formatSeatLabel(ev.payload.seat);
      if (!seat && layoutGeometry && ev.payload.suspectOverlay !== true) {
        const rawCenter = ev.payload.center;
        if (
          Array.isArray(rawCenter) &&
          rawCenter.length === 2 &&
          typeof rawCenter[0] === "number" &&
          typeof rawCenter[1] === "number" &&
          Number.isFinite(rawCenter[0]) &&
          Number.isFinite(rawCenter[1])
        ) {
          const inferred = layoutGeometry.seatFor(rawCenter[0], rawCenter[1]);
          if (inferred) seat = formatSeatLabel(inferred.seatId);
        }
      }
      if (seat) parts.push(seat);
      const trans = formatTransitionLabel(ev.payload.transition);
      if (trans) parts.push(trans);
      if (relinked && typeof ev.payload.gapMs === "number" && Number.isFinite(ev.payload.gapMs)) {
        parts.push(`re-linked after ${(ev.payload.gapMs / 1000).toFixed(1)}s`);
      } else if (relinked) {
        parts.push("re-linked track");
      }
      if (parts.length === 0) parts.push("Entered table");
      rows.push({
        seq: ev.seq,
        kind: ev.kind,
        tSec,
        title,
        subtitle: parts.join(" · "),
        badge: relinked ? "Re-linked" : "Entered",
        badgeState: relinked ? "rot" : "lock",
        cardId,
        rawCardId,
        box,
        fixed,
      });
      continue;
    }

    if (ev.kind === "card.turned") {
      const tapped = ev.payload.toTapped === true || ev.payload.toPose === "sideways";
      const parts: string[] = [];
      const seat = formatSeatLabel(ev.payload.seat);
      if (seat) parts.push(seat);
      parts.push(tapped ? "turned sideways" : "returned upright");
      rows.push({
        seq: ev.seq,
        kind: ev.kind,
        tSec,
        title,
        subtitle: parts.join(" · "),
        badge: tapped ? "Tapped" : "Untapped",
        badgeState: "rot",
        cardId,
        rawCardId,
        box,
        fixed,
      });
      continue;
    }

    if (ev.kind === "card.moved") {
      const toDiscard = ev.payload.transition === "board_to_discard";
      const relinked = ev.payload.relinked === true;
      const fromSeat = formatSeatLabel(ev.payload.fromSeat);
      const toSeat = formatSeatLabel(ev.payload.toSeat);
      const parts: string[] = [];
      if (fromSeat && toSeat && fromSeat !== toSeat) parts.push(`${fromSeat} -> ${toSeat}`);
      else if (toSeat) parts.push(toSeat);
      else if (fromSeat) parts.push(fromSeat);
      const trans = formatTransitionLabel(ev.payload.transition);
      if (trans) parts.push(trans);
      if (relinked && typeof ev.payload.gapMs === "number" && Number.isFinite(ev.payload.gapMs)) {
        parts.push(`re-linked (${(ev.payload.gapMs / 1000).toFixed(1)}s)`);
      }
      if (parts.length === 0) parts.push("Moved on table");
      rows.push({
        seq: ev.seq,
        kind: ev.kind,
        tSec,
        title,
        subtitle: parts.join(" · "),
        badge: toDiscard ? "Discard" : relinked ? "Re-linked" : "Moved",
        badgeState: toDiscard ? "hold" : relinked ? "rot" : "lock",
        cardId,
        rawCardId,
        box,
        fixed,
      });
      continue;
    }

    if (ev.kind === "card.left") {
      const toDiscard = ev.payload.transition === "board_to_discard";
      const pickedUp = ev.payload.transition === "hand_pickup";
      const parts: string[] = [];
      const trans = formatTransitionLabel(ev.payload.transition);
      if (trans) parts.push(trans);
      else {
        const reason = formatLeftReasonLabel(ev.payload.reason);
        if (reason) parts.push(reason);
      }
      if (parts.length === 0) parts.push("Left table");
      rows.push({
        seq: ev.seq,
        kind: ev.kind,
        tSec,
        title,
        subtitle: parts.join(" · "),
        badge: toDiscard ? "Discard" : pickedUp ? "Picked up" : "Left",
        badgeState: "hold",
        cardId,
        rawCardId,
        box,
        fixed,
      });
      continue;
    }

    if (ev.kind === "card.identified") {
      const fromCardId = typeof ev.payload.fromCardId === "string" ? ev.payload.fromCardId : null;
      const fromCorr = fromCardId ? corrections.get(fromCardId) : undefined;
      let fromName: string | null = null;
      if (fromCorr?.kind === "replace") {
        fromName = fromCorr.targetName;
      } else if (fromCorr?.kind !== "dismiss") {
        fromName =
          typeof ev.payload.fromName === "string" && ev.payload.fromName.trim()
            ? ev.payload.fromName.trim()
            : fromCardId;
      }
      rows.push({
        seq: ev.seq,
        kind: ev.kind,
        tSec,
        title,
        subtitle: fromName ? `Updated from ${fromName}` : "Updated card match",
        badge: "Updated",
        badgeState: "rot",
        cardId,
        rawCardId,
        box,
        fixed,
      });
    }
  }
  return rows;
}

export type ByteProgressCb = (loadedBytes: number, totalBytes: number) => void;

export interface SharedInFlightCallbacks {
  readonly onProgress?: (text: string) => void;
  readonly onBytes?: ByteProgressCb;
  readonly signal?: AbortSignal;
}

interface SharedWaiter<V> {
  readonly onProgress?: (text: string) => void;
  readonly onBytes?: ByteProgressCb;
  readonly resolve: (value: V) => void;
  readonly reject: (err: unknown) => void;
  cleanup: () => void;
}

interface SharedEntry<V> {
  readonly controller: AbortController;
  readonly waiters: Set<SharedWaiter<V>>;
  lastProgress: string | null;
  lastBytes: readonly [number, number] | null;
  settled: boolean;
}

function makeAbortError(message = "Aborted"): DOMException {
  return new DOMException(message, "AbortError");
}

/**
 * Deduplicate concurrent async tasks by key while isolating each caller's AbortSignal and
 * fanning out progress and byte callbacks to every active waiter. The underlying task is
 * aborted only when the last active waiter aborts or `abortAll()` is called.
 */
export class SharedInFlight<K, V> {
  private readonly entries = new Map<K, SharedEntry<V>>();

  get size(): number {
    return this.entries.size;
  }

  acquire(
    key: K,
    start: (
      signal: AbortSignal,
      onProgress: (text: string) => void,
      onBytes: ByteProgressCb,
    ) => Promise<V>,
    opts: SharedInFlightCallbacks = {},
  ): Promise<V> {
    if (opts.signal?.aborted) {
      return Promise.reject(makeAbortError());
    }

    let entry = this.entries.get(key);
    if (!entry) {
      const created: SharedEntry<V> = {
        controller: new AbortController(),
        waiters: new Set(),
        lastProgress: null,
        lastBytes: null,
        settled: false,
      };
      this.entries.set(key, created);
      entry = created;

      const emitProgress = (text: string) => {
        if (created.settled) return;
        created.lastProgress = text;
        for (const w of [...created.waiters]) {
          try {
            w.onProgress?.(text);
          } catch {
            // Isolate waiter callback errors from sibling waiters and task settlement.
          }
        }
      };
      const emitBytes: ByteProgressCb = (loadedBytes, totalBytes) => {
        if (created.settled) return;
        created.lastBytes = [loadedBytes, totalBytes];
        for (const w of [...created.waiters]) {
          try {
            w.onBytes?.(loadedBytes, totalBytes);
          } catch {
            // Isolate waiter callback errors from sibling waiters and task settlement.
          }
        }
      };

      let p: Promise<V>;
      try {
        p = start(created.controller.signal, emitProgress, emitBytes);
      } catch (syncErr) {
        p = Promise.reject(syncErr);
      }
      void p.then(
        (value) => {
          created.settled = true;
          if (this.entries.get(key) === created) this.entries.delete(key);
          const active = [...created.waiters];
          created.waiters.clear();
          for (const w of active) {
            w.cleanup();
            w.resolve(value);
          }
        },
        (err) => {
          created.settled = true;
          if (this.entries.get(key) === created) this.entries.delete(key);
          const active = [...created.waiters];
          created.waiters.clear();
          for (const w of active) {
            w.cleanup();
            w.reject(err);
          }
        },
      );
    }

    const activeEntry = entry;
    return new Promise<V>((resolve, reject) => {
      const waiter: SharedWaiter<V> = {
        onProgress: opts.onProgress,
        onBytes: opts.onBytes,
        resolve,
        reject,
        cleanup: () => undefined,
      };
      const signal = opts.signal;
      if (signal) {
        const onAbort = () => {
          if (!activeEntry.waiters.delete(waiter)) return;
          waiter.cleanup();
          reject(makeAbortError());
          if (activeEntry.waiters.size === 0 && !activeEntry.settled) {
            activeEntry.settled = true;
            if (this.entries.get(key) === activeEntry) {
              this.entries.delete(key);
            }
            activeEntry.controller.abort();
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      activeEntry.waiters.add(waiter);
      if (activeEntry.lastProgress !== null) {
        try {
          waiter.onProgress?.(activeEntry.lastProgress);
        } catch {
          // Do not let a throwing replay callback leak a waiter or its abort listener.
        }
      }
      if (activeEntry.lastBytes !== null) {
        try {
          waiter.onBytes?.(activeEntry.lastBytes[0], activeEntry.lastBytes[1]);
        } catch {
          // Do not let a throwing replay callback leak a waiter or its abort listener.
        }
      }
    });
  }

  abortAll(): void {
    const snapshot = [...this.entries.values()];
    this.entries.clear();
    for (const entry of snapshot) {
      if (entry.settled) continue;
      entry.settled = true;
      const waiters = [...entry.waiters];
      entry.waiters.clear();
      entry.controller.abort();
      for (const w of waiters) {
        w.cleanup();
        w.reject(makeAbortError());
      }
    }
  }
}

export interface CappedAbortableFetchHandle {
  readonly fetchFn: typeof fetch;
  finishOpen(): void;
}

/**
 * Wrap `baseFetch` for `LazyRangeSpatialIndex.open`:
 * - Links `openSignal` to every request performed while `open()` is active (so cancelling
 *   or switching games aborts immediately instead of waiting for the library's 15 s timeout).
 * - Rejects declared or streamed bodies exceeding `maxBytes` before buffering a 200 OK fallback.
 */
export function createCappedAbortableFetch(
  baseFetch: typeof fetch,
  maxBytes: number,
  openSignal: AbortSignal,
): CappedAbortableFetchHandle {
  let openActive = true;

  const fetchFn: typeof fetch = async (input, init) => {
    const activeOpenSignal = openActive ? openSignal : undefined;
    if (activeOpenSignal?.aborted) {
      throw makeAbortError("Spatial index request aborted");
    }

    const reqController = new AbortController();
    const linkSignal = (sig: AbortSignal | null | undefined): (() => void) => {
      if (!sig) return () => undefined;
      if (sig.aborted) {
        reqController.abort(sig.reason);
        return () => undefined;
      }
      const onAbort = () => reqController.abort(sig.reason);
      sig.addEventListener("abort", onAbort, { once: true });
      return () => sig.removeEventListener("abort", onAbort);
    };
    const unlinkOpen = linkSignal(activeOpenSignal);
    const unlinkInit = linkSignal(init?.signal);

    let resp: Response;
    try {
      resp = await baseFetch(input, { ...init, signal: reqController.signal });
    } catch (err) {
      unlinkOpen();
      unlinkInit();
      throw err;
    }

    const rawCl = resp.headers.get("content-length");
    if (rawCl !== null) {
      const parsedCl = Number.parseInt(rawCl.trim(), 10);
      if (Number.isFinite(parsedCl) && parsedCl > maxBytes) {
        unlinkOpen();
        unlinkInit();
        await resp.body?.cancel().catch(() => undefined);
        throw new Error(`Spatial index response declared ${parsedCl} bytes, exceeds limit ${maxBytes}`);
      }
    }

    if (!resp.body || typeof resp.body.getReader !== "function") {
      unlinkOpen();
      unlinkInit();
      return resp;
    }

    const reader = resp.body.getReader();
    let total = 0;
    let closed = false;
    const onStreamAbort = () => {
      void stopReader(reqController.signal.reason ?? makeAbortError("Spatial index request aborted"));
    };
    const cleanupLinks = () => {
      reqController.signal.removeEventListener("abort", onStreamAbort);
      unlinkOpen();
      unlinkInit();
    };
    const stopReader = async (reason?: unknown) => {
      if (closed) return;
      closed = true;
      cleanupLinks();
      try {
        await reader.cancel(reason);
      } catch {
        // Upstream stream already closed.
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // Lock already released.
        }
      }
    };
    if (reqController.signal.aborted) {
      const abortErr = makeAbortError("Spatial index request aborted");
      await stopReader(abortErr);
      throw abortErr;
    }
    reqController.signal.addEventListener("abort", onStreamAbort, { once: true });

    const cappedStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (reqController.signal.aborted) {
            const abortErr = makeAbortError("Spatial index request aborted");
            await stopReader(abortErr);
            controller.error(abortErr);
            return;
          }
          const { done, value } = await reader.read();
          if (reqController.signal.aborted) {
            const abortErr = makeAbortError("Spatial index request aborted");
            await stopReader(abortErr);
            controller.error(abortErr);
            return;
          }
          if (done) {
            closed = true;
            cleanupLinks();
            try {
              reader.releaseLock();
            } catch {
              // Ignore release errors.
            }
            controller.close();
            return;
          }
          if (!value) return;
          total += value.byteLength;
          if (total > maxBytes) {
            const limitErr = new Error(`Spatial index response exceeded limit ${maxBytes} bytes`);
            await stopReader(limitErr);
            controller.error(limitErr);
            return;
          }
          controller.enqueue(value);
        } catch (err) {
          await stopReader(err);
          controller.error(err);
        }
      },
      async cancel(reason) {
        await stopReader(reason);
      },
    });

    return new Response(cappedStream, {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    });
  };

  return {
    fetchFn,
    finishOpen() {
      openActive = false;
    },
  };
}

export interface QueuedCardInput {
  readonly filename: string;
  id: string;
  name: string;
  externalIds?: Record<string, string>;
}

export interface GenericCatalogCard {
  id?: string;
  name?: string;
  filename?: string;
  image?: string;
  file?: string;
  set?: string;
  number?: string;
  collector_number?: string;
  externalIds?: Record<string, unknown>;
}

export const CANONICAL_EXT_HEADERS: Readonly<Record<string, string>> = {
  scryfall_id: "scryfallId",
  scryfallid: "scryfallId",
  oracle_id: "oracleId",
  oracleid: "oracleId",
  tcgplayer_id: "tcgplayerId",
  tcgplayerid: "tcgplayerId",
  ygoprodeck_id: "ygoprodeckId",
  ygoprodeckid: "ygoprodeckId",
  decklog_id: "decklogId",
  decklogid: "decklogId",
  tcgdex_id: "tcgdexId",
  tcgdexid: "tcgdexId",
  tcgdex_path: "tcgdexPath",
  tcgdexpath: "tcgdexPath",
  lorcast_id: "lorcastId",
  lorcastid: "lorcastId",
  riftsight_id: "riftsightId",
  riftsightid: "riftsightId",
  multiverse_id: "multiverseId",
  multiverseid: "multiverseId",
  limitless_id: "limitlessId",
  limitlessid: "limitlessId",
  cardmarket_id: "cardmarketId",
  cardmarketid: "cardmarketId",
};

function deduplicateId(baseId: string, usedIds: Set<string>): string {
  let candidate = baseId;
  let suffix = 2;
  while (usedIds.has(candidate.toLowerCase())) {
    candidate = `${baseId}-${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate.toLowerCase());
  return candidate;
}

export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field.trim());
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field.trim());
      field = "";
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell.length > 0)) rows.push(row);
  }
  return rows;
}

export function applyCsvCatalogToCards(queuedCards: QueuedCardInput[], rows: string[][]): number {
  if (rows.length < 2) throw new Error("CSV needs a header row and at least one card row.");
  const rawHeaders = rows[0]!.map((h) => h.trim());
  const lowerHeaders = rawHeaders.map((h) => h.toLowerCase());
  const idCol = lowerHeaders.indexOf("id");
  const nameCol = lowerHeaders.indexOf("name");
  const imgCol = lowerHeaders.findIndex((h) => h === "image" || h === "filename" || h === "file");
  if (idCol < 0 || nameCol < 0) throw new Error('CSV header must include "id" and "name" columns.');

  const byFilename = new Map<string, { id: string; name: string; externalIds: Record<string, string> }>();
  const byId = new Map<string, { id: string; name: string; externalIds: Record<string, string> }>();
  for (let r = 1; r < rows.length; r += 1) {
    const cells = rows[r]!;
    const id = (cells[idCol] ?? "").trim();
    const name = (cells[nameCol] ?? "").trim();
    if (!id || !name) continue;
    const ext: Record<string, string> = {};
    for (let c = 0; c < rawHeaders.length; c += 1) {
      if (c === idCol || c === nameCol || c === imgCol) continue;
      const val = (cells[c] ?? "").trim();
      if (!val) continue;
      const rawHeader = rawHeaders[c] ?? "";
      const lowerHeader = lowerHeaders[c] ?? "";
      let key: string | null = null;
      if (Object.hasOwn(CANONICAL_EXT_HEADERS, lowerHeader)) {
        key = CANONICAL_EXT_HEADERS[lowerHeader]!;
      } else if (lowerHeader.startsWith("ext:")) {
        const customRaw = rawHeader.slice(4).trim().replace(/[^a-zA-Z0-9_.-]+/g, "");
        if (customRaw) key = customRaw;
      }
      if (!key) continue;
      const candidate = { ...ext, [key]: val };
      if (externalIdsError(candidate, `CSV row ${r + 1}`) === null) {
        ext[key] = val;
      }
    }
    const entry = { id, name, externalIds: ext };
    byId.set(id.toLowerCase(), entry);
    if (imgCol >= 0 && cells[imgCol]) {
      const base = (cells[imgCol]!.split(/[\\/]/).pop() ?? cells[imgCol]!).trim().toLowerCase();
      byFilename.set(base, entry);
      byFilename.set(base.replace(/\.[^.]+$/, ""), entry);
    }
  }

  // First pass: prefer explicit filename/image matches over fallback derived-ID matches so an
  // unrelated card whose derived filename ID matches another row cannot steal that row.
  const assignments = new Map<number, { id: string; name: string; externalIds: Record<string, string> }>();
  const claimedEntries = new Set<{ id: string; name: string; externalIds: Record<string, string> }>();
  for (let i = 0; i < queuedCards.length; i += 1) {
    const q = queuedCards[i]!;
    const stem = q.filename.replace(/\.[^.]+$/, "").toLowerCase();
    const byFileHit = byFilename.get(q.filename.toLowerCase()) ?? byFilename.get(stem);
    if (byFileHit) {
      assignments.set(i, byFileHit);
      claimedEntries.add(byFileHit);
    }
  }
  for (let i = 0; i < queuedCards.length; i += 1) {
    if (assignments.has(i)) continue;
    const q = queuedCards[i]!;
    const stem = q.filename.replace(/\.[^.]+$/, "").toLowerCase();
    const byIdHit = byId.get(q.filename.toLowerCase()) ?? byId.get(q.id.toLowerCase()) ?? byId.get(stem);
    if (byIdHit && !claimedEntries.has(byIdHit)) {
      assignments.set(i, byIdHit);
      claimedEntries.add(byIdHit);
    }
  }

  // Second pass: assign matched IDs globally first, then disambiguate unmatched cards around them.
  const usedIds = new Set<string>();
  for (let i = 0; i < queuedCards.length; i += 1) {
    const found = assignments.get(i);
    if (!found) continue;
    const q = queuedCards[i]!;
    q.id = deduplicateId(found.id, usedIds);
    q.name = found.name;
    if (Object.keys(found.externalIds).length > 0) q.externalIds = { ...found.externalIds };
  }
  for (let i = 0; i < queuedCards.length; i += 1) {
    if (assignments.has(i)) continue;
    const q = queuedCards[i]!;
    q.id = deduplicateId(q.id, usedIds);
  }
  return assignments.size;
}

export function applyJsonCatalogToCards(
  queuedCards: QueuedCardInput[],
  cards: readonly GenericCatalogCard[],
): number {
  const byExact = new Map<string, GenericCatalogCard>();
  const byBareNum = new Map<string, { card: GenericCatalogCard; count: number }>();
  const byName = new Map<string, GenericCatalogCard>();

  for (const c of cards) {
    if (!c || typeof c.name !== "string" || !c.name.trim()) continue;
    if (typeof c.id === "string" && c.id.trim()) {
      byExact.set(c.id.trim().toLowerCase(), c);
    }
    const fileRef = c.filename ?? c.image ?? c.file;
    if (typeof fileRef === "string" && fileRef.trim()) {
      const base = (fileRef.split(/[\\/]/).pop() ?? fileRef).trim().toLowerCase();
      byExact.set(base, c);
      byExact.set(base.replace(/\.[^.]+$/, ""), c);
    }
    const cardNum = c.number ?? c.collector_number;
    if (typeof c.set === "string" && c.set.trim() && typeof cardNum === "string" && cardNum.trim()) {
      const setLower = c.set.trim().toLowerCase();
      const numLower = cardNum.trim().toLowerCase();
      byExact.set(`${setLower}-${numLower}`, c);
      const prev = byBareNum.get(numLower);
      if (prev) prev.count += 1;
      else byBareNum.set(numLower, { card: c, count: 1 });
    }
    byName.set(c.name.toLowerCase().replace(/[^a-z0-9]+/g, ""), c);
  }

  // Only allow bare collector-number lookup when the number is unique across the imported catalog.
  const uniqueByNum = new Map<string, GenericCatalogCard>();
  for (const [num, entry] of byBareNum) {
    if (entry.count === 1) uniqueByNum.set(num, entry.card);
  }

  const assignments = new Map<number, { hit: GenericCatalogCard; targetId: string; name: string }>();
  for (let i = 0; i < queuedCards.length; i += 1) {
    const q = queuedCards[i]!;
    const stem = q.filename.replace(/\.[^.]+$/, "");
    const stemNorm = stem.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const numMatch = /(?:^|[_-])(\d+[a-z]?)$/i.exec(stem);
    const hit =
      byExact.get(q.filename.toLowerCase()) ??
      byExact.get(q.id.toLowerCase()) ??
      byExact.get(stem.toLowerCase()) ??
      (numMatch ? uniqueByNum.get(numMatch[1]!.toLowerCase()) : undefined) ??
      byName.get(stemNorm);
    if (!hit || typeof hit.name !== "string" || !hit.name.trim()) continue;
    const cardNum = hit.number ?? hit.collector_number;
    let targetId = q.id;
    if (typeof hit.set === "string" && hit.set.trim() && typeof cardNum === "string" && cardNum.trim()) {
      targetId = `${hit.set.trim().toUpperCase()}-${cardNum.trim().toUpperCase()}`;
    } else if (typeof hit.id === "string" && hit.id.trim()) {
      targetId = hit.id.trim();
    }
    assignments.set(i, { hit, targetId, name: hit.name.trim() });
  }

  // Assign matched IDs globally first, then disambiguate unmatched cards around them.
  const usedIds = new Set<string>();
  for (let i = 0; i < queuedCards.length; i += 1) {
    const assignment = assignments.get(i);
    if (!assignment) continue;
    const q = queuedCards[i]!;
    q.id = deduplicateId(assignment.targetId, usedIds);
    q.name = assignment.name;
    const rawExt = assignment.hit.externalIds;
    if (rawExt && typeof rawExt === "object" && !Array.isArray(rawExt)) {
      const ext: Record<string, string> = { ...(q.externalIds ?? {}) };
      for (const [k, v] of Object.entries(rawExt)) {
        if (typeof v === "string" && v.trim()) ext[k] = v.trim();
      }
      if (Object.keys(ext).length > 0 && externalIdsError(ext, `card ${q.id}`) === null) {
        q.externalIds = ext;
      }
    }
  }
  for (let i = 0; i < queuedCards.length; i += 1) {
    if (assignments.has(i)) continue;
    const q = queuedCards[i]!;
    q.id = deduplicateId(q.id, usedIds);
  }
  return assignments.size;
}
