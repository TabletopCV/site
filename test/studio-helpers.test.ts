// SPDX-License-Identifier: Apache-2.0
// Unit tests for pure Studio helpers (`studio/studio-helpers.ts`): native video controls
// guard, adaptive loop floor, rotated quad hit-testing, cursor states, decklist boost parsing,
// URL validation, CSV neutralization, and pack/card slugification.
import { createHash } from "node:crypto";
import { UNIVERSAL_MODEL_PROFILE, validatePackManifest, type PackManifestV1 } from "@tabletopcv/core";
import type { TableEventV2 } from "@tabletopcv/core/experimental";
import { describe, expect, it } from "vitest";

import {
  adaptiveLoopDelayMs,
  appendBoundedTableEvents,
  applyCorrectionsToAppearances,
  applyCorrectionsToBoxes,
  applyCorrectionsToTableEvents,
  applyCsvCatalogToCards,
  applyJsonCatalogToCards,
  buildHostedPackShareUrl,
  buildHostedPackZipFromLocal,
  buildHostingCommandSnippets,
  type CardCorrection,
  collectPackExternalIdKeys,
  computeFastScanPlan,
  computeRecordedPlayByPlay,
  correctedDisplayKeys,
  createCappedAbortableFetch,
  csvCell,
  cursorForStageHit,
  deriveCardFromFilename,
  displayCardIdLabel,
  extractNormalizedHands,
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
  groupDecklistEntries,
  groupTimelineEntries,
  hitTestStageBoxes,
  isCustomCardId,
  isInVideoControlsBand,
  isStudioTableLayout,
  makeCustomCardId,
  MAX_IMPORTED_CORRECTIONS_BYTES,
  MAX_IMPORTED_CORRECTIONS_COUNT,
  MIN_LOOP_DELAY_MS,
  normalizeHostedPackBaseUrl,
  parseCsvRows,
  parseDecklistBoostLines,
  parseImportedCorrectionsJson,
  previewArtTemplateForPack,
  shareLinkForHostedBaseUrl,
  parseSampleReplay,
  reconcileSelectedBoxIndex,
  safeHttpsUrl,
  safeMediaUrl,
  sanitizeCustomCardName,
  searchCardCatalog,
  serializeCorrectionsForExport,
  SharedInFlight,
  slugifyPackId,
  stripQtyPrefix,
  summarizeCorrections,
  VIDEO_CONTROLS_BAND_PX,
} from "../studio/studio-helpers.js";

describe("studio-helpers", () => {
  describe("isInVideoControlsBand", () => {
    const rect = { top: 100, height: 400, bottom: 500 };

    it("returns true only inside the bottom native controls strip in video mode", () => {
      expect(isInVideoControlsBand(500, rect, "video")).toBe(true);
      expect(isInVideoControlsBand(500 - VIDEO_CONTROLS_BAND_PX, rect, "video")).toBe(true);
      expect(isInVideoControlsBand(500 - VIDEO_CONTROLS_BAND_PX - 1, rect, "video")).toBe(false);
      expect(isInVideoControlsBand(150, rect, "video")).toBe(false);
      expect(isInVideoControlsBand(501, rect, "video")).toBe(false);
      expect(isInVideoControlsBand(99, rect, "video")).toBe(false);
    });

    it("returns false for non-video modes, hidden controls, and empty/non-finite rects", () => {
      expect(isInVideoControlsBand(490, rect, "video", false)).toBe(false);
      expect(isInVideoControlsBand(490, rect, "sample")).toBe(false);
      expect(isInVideoControlsBand(490, rect, "image")).toBe(false);
      expect(isInVideoControlsBand(490, rect, "webcam")).toBe(false);
      expect(isInVideoControlsBand(490, rect, "none")).toBe(false);
      expect(isInVideoControlsBand(490, { top: 100, height: 0, bottom: 100 }, "video")).toBe(false);
      expect(isInVideoControlsBand(Number.NaN, rect, "video")).toBe(false);
    });

    it("computes bottom from top + height when bottom is omitted and caps short videos", () => {
      expect(isInVideoControlsBand(490, { top: 100, height: 400 }, "video")).toBe(true);
      expect(isInVideoControlsBand(420, { top: 100, height: 400 }, "video")).toBe(false);
      expect(isInVideoControlsBand(120, { top: 100, height: 30 }, "video")).toBe(true);
    });
  });

  describe("reconcileSelectedBoxIndex", () => {
    it("follows selectedCardId across index shifts and clears when missing", () => {
      const boxes = [{ cardId: "CARD-B" }, { cardId: "CARD-A" }, { cardId: null }];
      expect(reconcileSelectedBoxIndex(boxes, "CARD-A")).toBe(1);
      expect(reconcileSelectedBoxIndex(boxes, "CARD-C")).toBeNull();
      expect(reconcileSelectedBoxIndex(boxes, null)).toBeNull();
    });

    it("prefers rawCardId over displayed cardId so replaced cards do not jump to duplicate boxes", () => {
      const boxes = [
        { rawCardId: "OGN-099", cardId: "OGN-099" },
        { rawCardId: "OGN-001", cardId: "OGN-099" },
      ];
      expect(reconcileSelectedBoxIndex(boxes, "OGN-099", "OGN-001")).toBe(1);
      const restored = [
        { rawCardId: "OGN-099", cardId: "OGN-099" },
        { rawCardId: "OGN-001", cardId: "OGN-001" },
      ];
      expect(reconcileSelectedBoxIndex(restored, "OGN-099", "OGN-001")).toBe(1);
    });
  });

  describe("adaptiveLoopDelayMs", () => {
    it("enforces at least a 250ms idle floor even on slow frames", () => {
      expect(adaptiveLoopDelayMs(2000)).toBe(MIN_LOOP_DELAY_MS);
      expect(adaptiveLoopDelayMs(500)).toBe(MIN_LOOP_DELAY_MS);
      expect(adaptiveLoopDelayMs(300)).toBe(MIN_LOOP_DELAY_MS);
      expect(adaptiveLoopDelayMs(100)).toBe(400);
      expect(adaptiveLoopDelayMs(0)).toBe(500);
      expect(adaptiveLoopDelayMs(-40)).toBe(500);
      expect(adaptiveLoopDelayMs(Number.NaN)).toBe(500);
    });
  });

  describe("hitTestStageBoxes and cursorForStageHit", () => {
    const boxes = [
      {
        state: "lock" as const,
        quad: [
          [10, 10],
          [110, 10],
          [110, 160],
          [10, 160],
        ] as const,
      },
      {
        state: "rot" as const,
        quad: [
          [60, 40],
          [160, 40],
          [160, 190],
          [60, 190],
        ] as const,
      },
      {
        state: "hand" as const,
        quad: [
          [0, 0],
          [200, 0],
          [200, 200],
          [0, 200],
        ] as const,
      },
    ];

    it("returns the top-most non-hand quad and ignores hand boxes", () => {
      expect(hitTestStageBoxes(boxes, 25, 25)).toBe(0);
      expect(hitTestStageBoxes(boxes, 80, 80)).toBe(1);
      expect(hitTestStageBoxes(boxes, 190, 190)).toBeNull();
      expect(hitTestStageBoxes(boxes, Number.NaN, 80)).toBeNull();
    });

    it("returns pointer only for active card hits outside the controls band", () => {
      expect(cursorForStageHit(0, false)).toBe("pointer");
      expect(cursorForStageHit(0, true)).toBe("");
      expect(cursorForStageHit(null, false)).toBe("");
      expect(cursorForStageHit(null, true)).toBe("");
    });
  });

  describe("decklist boost parsing", () => {
    it("strips quantity prefixes and ignores blank/comment lines", () => {
      expect(stripQtyPrefix("4 Lightning Bolt")).toBe("Lightning Bolt");
      expect(stripQtyPrefix("2x Sol Ring")).toBe("Sol Ring");
      expect(stripQtyPrefix("3 x OGN-042")).toBe("OGN-042");
      expect(stripQtyPrefix("1000x Card")).toBe("1000x Card");
      expect(stripQtyPrefix("2 x")).toBe("2 x");
      expect(stripQtyPrefix("Plain Name")).toBe("Plain Name");

      expect(
        parseDecklistBoostLines("# maindeck\n\n// sideboard\n4 Lightning Bolt\n2x Sol Ring\n3 x OGN-042\n"),
      ).toEqual(["Lightning Bolt", "Sol Ring", "OGN-042"]);
    });
  });

  describe("URL safety checks", () => {
    it("accepts only traversal-free /media/* paths", () => {
      expect(safeMediaUrl("games/riftbound/still.webp")).toBe("/media/games/riftbound/still.webp");
      expect(safeMediaUrl("/media/games/riftbound/sample-clip.mp4")).toBe("/media/games/riftbound/sample-clip.mp4");
      expect(safeMediaUrl("/media/../secret.txt")).toBeNull();
      expect(safeMediaUrl("https://evil.example/a.webp")).toBeNull();
      expect(safeMediaUrl(null)).toBeNull();
    });

    it("accepts only clean HTTPS URLs without credentials or localhost", () => {
      expect(safeHttpsUrl("https://riftsight.gg/cards")).toBe("https://riftsight.gg/cards");
      expect(safeHttpsUrl("http://riftsight.gg")).toBeNull();
      const withCreds = new URL("https://example.test/card.webp");
      withCreds.username = "alice";
      expect(safeHttpsUrl(withCreds.href)).toBeNull();
      expect(safeHttpsUrl("https://localhost/x")).toBeNull();
      expect(safeHttpsUrl("javascript:alert(1)")).toBeNull();
      expect(safeHttpsUrl("https://riftsight.gg/<script>")).toBeNull();
    });
  });

  describe("formatting, CSV escaping, and slug helpers", () => {
    it("formats bytes, timestamps, CSV cells, slugs, and filenames cleanly", () => {
      expect(formatBytes(512)).toBe("512 B");
      expect(formatBytes(2048)).toBe("2.0 KB");
      expect(formatBytes(2 * 1024 * 1024)).toBe("2.00 MB");
      expect(formatTimestamp(65)).toBe("01:05");
      expect(formatTimestamp(3661)).toBe("1:01:01");
      expect(csvCell("=SUM(A1)")).toBe("'=SUM(A1)");
      expect(csvCell('Blue, "Eyes"')).toBe('"Blue, ""Eyes"""');
      expect(slugifyPackId("My Awesome TCG!")).toBe("my-awesome-tcg");
      expect(slugifyPackId("tabletopcv")).toBe("tabletopcv-pack");
      expect(slugifyPackId("?")).toBe("custom-tcg-pack");
      expect(deriveCardFromFilename("pikachu_001.png", 0)).toEqual({ id: "PIKACHU-001", name: "Pikachu" });
      expect(formatShortTime(9)).toBe("0:09");
      expect(formatShortTime(125)).toBe("2:05");
      expect(formatShortTime(3661)).toBe("1:01:01");
      expect(formatShortTime(Number.NaN)).toBe("0:00");
    });
  });

  describe("timeline grouping, decklist merging, and YouTube timestamps", () => {
    const mkApp = (cardId: string, name: string, tFirstSec: number, sightings: number, bestScore: number) => ({
      cardId,
      name,
      tFirstSec,
      tLastSec: tFirstSec + 2,
      sightings,
      bestScore,
      box: { x: 0.1, y: 0.1, width: 0.2, height: 0.3 },
      boxes: [{ tSec: tFirstSec, score: bestScore, box: { x: 0.1, y: 0.1, width: 0.2, height: 0.3 } }],
      active: false,
    });

    const sampleApps = [
      mkApp("VEN-068", "Jayce, Brilliant Inventor", 0.02, 20, 0.95),
      mkApp("VEN-068A", "Jayce, Brilliant Inventor", 0.02, 10, 0.84),
      mkApp("OGN-089", "Mind Rune", 0.02, 25, 0.92),
      mkApp("OGS-021", "Lux, Lady of Luminosity", 0.5, 24, 0.91),
      mkApp("SFD-189", "Ornn, Fire Below the Mountain", 3.5, 18, 0.62),
      mkApp("OGN-114", "Progress Day", 6.0, 13, 0.82),
      mkApp("OGN-089", "Mind Rune", 8.0, 5, 0.88),
    ];

    it("folds multiple opening cards into one 0:00 row and deduplicates printings", () => {
      const rows = groupTimelineEntries(sampleApps);
      expect(rows).toHaveLength(3);
      expect(rows[0]?.kind).toBe("opening");
      if (rows[0]?.kind === "opening") {
        expect(rows[0].uniqueCount).toBe(3);
        expect(rows[0].tSec).toBe(0);
        expect(rows[0].summaryNames).toContain("3 cards");
      }
      expect(rows[1]?.kind).toBe("card");
      if (rows[1]?.kind === "card") {
        expect(rows[1].appearance.cardId).toBe("SFD-189");
        expect(rows[1].lowConfidence).toBe(true);
      }
      expect(rows[2]?.kind).toBe("card");
      if (rows[2]?.kind === "card") {
        expect(rows[2].appearance.cardId).toBe("OGN-114");
        expect(rows[2].lowConfidence).toBe(false);
      }
    });

    it("merges duplicate printings in Decklist with combined sightings and highest-score ID", () => {
      const deck = groupDecklistEntries(sampleApps);
      expect(deck).toHaveLength(5);
      const jayce = deck.find((d) => d.name === "Jayce, Brilliant Inventor");
      expect(jayce?.cardId).toBe("VEN-068");
      expect(jayce?.sightings).toBe(30);
      expect(jayce?.bestScore).toBe(0.95);
    });

    it("formats clean YouTube timestamps and still-photo card lists", () => {
      const yt = formatYoutubeTimestamps(sampleApps);
      expect(yt).toContain("0:00 On the table at start:");
      expect(yt).toContain("0:03 Ornn, Fire Below the Mountain");
      expect(yt).toContain("0:06 Progress Day");
      expect(yt.split("\n")).toHaveLength(3);

      // When no card appears in the opening window, prepend 0:00 Match start without altering card time.
      const delayedYt = formatYoutubeTimestamps([
        mkApp("SFD-189", "Ornn, Fire Below the Mountain", 5.2, 4, 0.88),
        mkApp("OGN-114", "Progress Day", 12.1, 3, 0.85),
      ]);
      expect(delayedYt).toBe("0:00 Match start\n0:05 Ornn, Fire Below the Mountain\n0:12 Progress Day");

      // Single card inside the opening window stays a single card row at 0:00.
      const singleOpen = groupTimelineEntries([mkApp("VEN-068", "Jayce, Brilliant Inventor", 0.2, 5, 0.91)]);
      expect(singleOpen).toHaveLength(1);
      expect(singleOpen[0]?.kind).toBe("card");
      expect(formatYoutubeTimestamps([mkApp("VEN-068", "Jayce, Brilliant Inventor", 0.2, 5, 0.91)])).toBe(
        "0:00 Jayce, Brilliant Inventor",
      );

      const list = formatCardListText([
        { cardId: "OGN-089", name: "Mind Rune" },
        { cardId: "OGN-089", name: "Mind Rune" },
        { cardId: "VEN-068", name: "Jayce, Brilliant Inventor" },
        { cardId: makeCustomCardId("OGN-001"), name: "My Custom Card" },
        { cardId: null, name: null },
      ]);
      expect(list).toBe("2x Mind Rune (OGN-089)\n1x Jayce, Brilliant Inventor (VEN-068)\n1x My Custom Card (CUSTOM)");

      // Cards appearing within the same integer second merge onto one strictly ascending YouTube chapter line.
      const sameSecYt = formatYoutubeTimestamps([
        mkApp("A-1", "Alpha", 4.1, 2, 0.9),
        mkApp("B-2", "Beta", 4.8, 2, 0.9),
        mkApp("C-3", "Gamma", 9.2, 2, 0.9),
      ]);
      expect(sameSecYt).toBe("0:00 Match start\n0:04 Alpha, Beta\n0:09 Gamma");
    });
  });

  describe("1-click card correction, catalog search, and export propagation", () => {
    const mkApp = (cardId: string, name: string, tFirstSec: number, sightings = 3, bestScore = 0.85) => ({
      cardId,
      name,
      tFirstSec,
      tLastSec: tFirstSec + 1,
      sightings,
      bestScore,
      box: { x: 0.1, y: 0.1, width: 0.2, height: 0.3 },
      boxes: [{ tSec: tFirstSec, score: bestScore, box: { x: 0.1, y: 0.1, width: 0.2, height: 0.3 } }],
      active: false,
    });

    it("sanitizes custom names and formats custom card ID labels safely", () => {
      expect(sanitizeCustomCardName("  Fire\u202e\x00   Dragon  ")).toBe("Fire Dragon");
      expect(sanitizeCustomCardName("   \t\n  ")).toBe("");
      expect(sanitizeCustomCardName("A".repeat(120))).toHaveLength(80);

      const c1 = makeCustomCardId("OGN-001");
      const c2 = makeCustomCardId("OGN-002");
      expect(c1).not.toBe(c2);
      expect(isCustomCardId(c1)).toBe(true);
      expect(isCustomCardId("OGN-001")).toBe(false);
      expect(displayCardIdLabel(c1)).toBe("Custom");
      expect(displayCardIdLabel(c1, "CUSTOM")).toBe("CUSTOM");
      expect(displayCardIdLabel("OGN-001")).toBe("OGN-001");
    });

    it("ranks catalog matches by exact, prefix, word boundary, and multi-token while capping duplicate printings", () => {
      const catalog: Array<readonly [string, string]> = [
        ["MTG-001", "Sol Ring"],
        ["MTG-002", "Sol Ring"],
        ["MTG-003", "Sol Ring"],
        ["MTG-004", "Sol Ring"],
        ["MTG-005", "Solar Blaze"],
        ["MTG-006", "Dark Solitude"],
        ["MTG-007", "Lightning Bolt"],
        ["MTG-008", "Rift Bolt"],
        ["MTG-009", "Bolt Bend"],
      ];

      // Name search caps identical Sol Ring printings at 2 so other matches stay visible.
      const solHits = searchCardCatalog(catalog, "sol", 6);
      expect(solHits.filter((h) => h.name === "Sol Ring")).toHaveLength(2);
      expect(solHits.map((h) => h.name)).toContain("Solar Blaze");
      expect(solHits.map((h) => h.name)).toContain("Dark Solitude");

      // Exact ID search returns the exact printing first.
      const idHits = searchCardCatalog(catalog, "MTG-004", 5);
      expect(idHits[0]).toEqual({ cardId: "MTG-004", name: "Sol Ring" });

      // Word-boundary match ranks "Bolt Bend" (prefix) and "Lightning Bolt" / "Rift Bolt" (word boundary).
      const boltHits = searchCardCatalog(catalog, "bolt", 5);
      expect(boltHits[0]?.name).toBe("Bolt Bend");
      expect(boltHits.map((h) => h.name)).toContain("Lightning Bolt");

      // Multi-token search matches across separated words.
      expect(searchCardCatalog(catalog, "light bolt", 5)).toEqual([{ cardId: "MTG-007", name: "Lightning Bolt" }]);

      // 60 identical printings of "Forest" must not crowd out "Force of Will" appearing later in a large catalog.
      const manyForests: Array<readonly [string, string]> = [
        ...Array.from({ length: 60 }, (_, i) => [`MTG-F${String(i).padStart(3, "0")}`, "Forest"] as const),
        ["MTG-FOW", "Force of Will"],
      ];
      const forHits = searchCardCatalog(manyForests, "for", 12);
      expect(forHits.filter((h) => h.name === "Forest")).toHaveLength(2);
      expect(forHits.map((h) => h.name)).toContain("Force of Will");

      // Small catalogs allow empty-query browsing; large (>50) catalogs return empty until user types.
      expect(searchCardCatalog(catalog, "", 4)).toHaveLength(4);
      const bigCatalog: Array<readonly [string, string]> = Array.from({ length: 5000 }, (_, i) => [
        `SET-${String(i).padStart(4, "0")}`,
        `Card Number ${i}`,
      ]);
      expect(searchCardCatalog(bigCatalog, "", 10)).toEqual([]);
      expect(searchCardCatalog(bigCatalog, "SET-4999", 5)).toEqual([
        { cardId: "SET-4999", name: "Card Number 4999" },
      ]);
    });

    it("applies replacements and false-hit dismissals cleanly to appearances, boxes, decklists, and exports", () => {
      const rawApps = [
        mkApp("OGN-001", "Wrong Card", 2.0, 5, 0.58),
        mkApp("OGN-002", "False Hit", 5.0, 2, 0.51),
        mkApp("OGN-099", "Right Card", 8.0, 4, 0.92),
      ];
      const corrections = new Map<string, CardCorrection>([
        [
          "OGN-001",
          {
            kind: "replace",
            originalCardId: "OGN-001",
            originalName: "Wrong Card",
            targetCardId: "OGN-099",
            targetName: "Right Card",
          },
        ],
        [
          "OGN-002",
          {
            kind: "dismiss",
            originalCardId: "OGN-002",
            originalName: "False Hit",
          },
        ],
      ]);

      const fixedApps = applyCorrectionsToAppearances(rawApps, corrections);
      expect(fixedApps).toHaveLength(2);
      expect(fixedApps.map((a) => a.cardId)).toEqual(["OGN-099", "OGN-099"]);

      // Decklist merges the corrected OGN-001 and existing OGN-099 into one entry with combined sightings.
      const deck = groupDecklistEntries(fixedApps);
      expect(deck).toHaveLength(1);
      expect(deck[0]?.name).toBe("Right Card");
      expect(deck[0]?.sightings).toBe(9);
      expect(deck[0]?.firstSec).toBe(2.0);

      // YouTube timestamps reflect only the corrected card at 0:02 and omit the dismissed false hit.
      expect(formatYoutubeTimestamps(fixedApps)).toBe("0:00 Match start\n0:02 Right Card");

      // Stage boxes clear old sampleThumb, mark corrected=true, preserve rawCardId, and drop dismissed boxes.
      const fixedBoxes = applyCorrectionsToBoxes(
        [
          { cardId: "OGN-001", name: "Wrong Card", metaLine: "OGN-001", sampleThumb: "/media/wrong.webp" },
          { cardId: "OGN-002", name: "False Hit", metaLine: "OGN-002", sampleThumb: "/media/false.webp" },
          { cardId: null, name: "Hand", metaLine: "90% detect", sampleThumb: null },
        ],
        corrections,
      );
      expect(fixedBoxes).toHaveLength(2);
      expect(fixedBoxes[0]).toMatchObject({
        rawCardId: "OGN-001",
        cardId: "OGN-099",
        name: "Right Card",
        metaLine: "OGN-099 · edited",
        sampleThumb: null,
        corrected: true,
      });
      expect(fixedBoxes[1]?.cardId).toBeNull();

      // Re-applying an updated correction onto an already-corrected box uses rawCardId, not the previous targetCardId.
      const editedAgain = new Map<string, CardCorrection>([
        [
          "OGN-001",
          {
            kind: "replace",
            originalCardId: "OGN-001",
            originalName: "Wrong Card",
            targetCardId: makeCustomCardId("OGN-001"),
            targetName: "Custom Dragon",
          },
        ],
      ]);
      const reapplied = applyCorrectionsToBoxes(fixedBoxes, editedAgain);
      expect(reapplied[0]).toMatchObject({
        rawCardId: "OGN-001",
        cardId: makeCustomCardId("OGN-001"),
        name: "Custom Dragon",
        metaLine: "Custom · edited",
        corrected: true,
      });

      const keys = correctedDisplayKeys(rawApps, corrections);
      expect(keys.byCardId.has("OGN-099")).toBe(true);
      expect(keys.rawIdByDisplayedCardId.get("OGN-099")).toBe("OGN-001");

      expect(summarizeCorrections(corrections)).toEqual({
        replaced: 1,
        dismissed: 1,
        total: 2,
        label: "1 card fixed · 1 false hit hidden",
      });
      expect(serializeCorrectionsForExport(corrections)).toEqual([
        {
          kind: "replace",
          originalCardId: "OGN-001",
          originalName: "Wrong Card",
          targetCardId: "OGN-099",
          targetName: "Right Card",
        },
        {
          kind: "dismiss",
          originalCardId: "OGN-002",
          originalName: "False Hit",
        },
      ]);
      expect(serializeCorrectionsForExport(editedAgain)).toEqual([
        {
          kind: "replace",
          originalCardId: "OGN-001",
          originalName: "Wrong Card",
          targetCardId: "CUSTOM",
          targetName: "Custom Dragon",
        },
      ]);
    });
  });

  describe("sample replay parser and frame lookup", () => {
    const allowedHosts = new Set(["assets.riftsight.gg", "assets.tcgdex.net"]);

    it("validates a well-formed sample replay and strips untrusted art hosts", () => {
      const parsed = parseSampleReplay(
        {
          schemaVersion: 1,
          game: "riftbound",
          durationSec: 12.08,
          frameWidth: 1280,
          frameHeight: 720,
          artTemplate: {
            mode: "template",
            urlTemplate: "https://evil.example/{cardId}.webp",
            attribution: "Untrusted",
          },
          externalIds: { "VEN-068": { tcgdexPath: "en/sv1" } },
          appearances: [
            {
              cardId: "VEN-068",
              name: "Jayce, Brilliant Inventor",
              tFirstSec: 0,
              tLastSec: 12,
              sightings: 25,
              bestScore: 0.95,
              box: { x: 0.1, y: 0.1, width: 0.2, height: 0.3 },
            },
          ],
          frames: [
            {
              t: 0,
              boxes: [{ q: [[0.1, 0.1], [0.2, 0.1], [0.2, 0.3], [0.1, 0.3]], s: "lock", id: "VEN-068", n: "Jayce", p: 95, a: 3 }],
              hands: [[[0.0, 0.5], [0.2, 0.5], [0.2, 0.9], [0.0, 0.9]]],
            },
            {
              t: 3.5,
              boxes: [{ q: [[0.3, 0.2], [0.4, 0.2], [0.4, 0.4], [0.3, 0.4]], s: "hold", id: "SFD-189", n: "Ornn", p: 65, a: 2 }],
              hands: [],
            },
          ],
        },
        allowedHosts,
      );
      expect(parsed).not.toBeNull();
      expect(parsed?.artTemplate).toBeNull();
      expect(parsed?.frames).toHaveLength(2);
      expect(findReplayFrameAtTime(parsed!.frames, 0)?.t).toBe(0);
      expect(findReplayFrameAtTime(parsed!.frames, 2.0)?.t).toBe(0);
      expect(findReplayFrameAtTime(parsed!.frames, 3.5)?.t).toBe(3.5);
      expect(findReplayFrameAtTime(parsed!.frames, 12.0)?.t).toBe(3.5);
    });

    it("rejects malformed, credentialed, or unsafe payloads", () => {
      expect(parseSampleReplay({ schemaVersion: 2 }, allowedHosts)).toBeNull();
      expect(parseSampleReplay({ schemaVersion: 1, game: "x", durationSec: 10, frames: [] }, allowedHosts)).toBeNull();
      expect(findReplayFrameAtTime([], 5)).toBeNull();

      const credUrl = new URL("https://assets.riftsight.gg/cards/{cardId}.webp");
      credUrl.username = "user";
      const hardened = parseSampleReplay(
        {
          schemaVersion: 1,
          game: "riftbound",
          durationSec: 10,
          artTemplate: { mode: "template", urlTemplate: credUrl.href, attribution: "Bad" },
          externalIds: { "VEN-068": { __proto__: "polluted", constructor: "bad", tcgdexPath: "en/sv1" } },
          thumbs: {
            "VEN-068": "/media/games/riftbound/thumbs/VEN-068.webp",
            "BAD-URL": "https://evil.example/x.webp",
            "TRAV": "/media/../secret.webp",
          },
          appearances: [
            { cardId: "../evil", name: "Bad", tFirstSec: 0, tLastSec: 1, sightings: 1, bestScore: 0.9 },
            { cardId: "VEN-068", name: "Jayce", tFirstSec: 0, tLastSec: 1, sightings: 1, bestScore: 0.9 },
          ],
          frames: [
            {
              t: 0,
              boxes: [
                { q: [[0.1, 0.1], [0.2, 0.1], [0.2, 0.3], [0.1, 0.3]], s: "lock", id: "../evil", n: "Bad", p: 90, a: 0 },
                { q: [[0.1, 0.1], [0.2, 0.1], [0.2, 0.3], [0.1, 0.3]], s: "lock", id: "VEN-068", n: "Jayce", p: 90, a: 0 },
              ],
              hands: [],
            },
          ],
        },
        allowedHosts,
      );
      expect(hardened).not.toBeNull();
      expect(hardened?.artTemplate).toBeNull();
      expect(hardened?.appearances.map((a) => a.cardId)).toEqual(["VEN-068"]);
      expect(hardened?.frames[0]?.boxes.map((b) => b.cardId)).toEqual(["VEN-068"]);
      const ext = hardened?.externalIds.get("VEN-068");
      expect(ext).toBeDefined();
      expect(Object.getPrototypeOf(ext)).toBeNull();
      expect(ext?.tcgdexPath).toBe("en/sv1");
      expect("constructor" in ext!).toBe(false);
      expect(hardened?.thumbs.get("VEN-068")).toBe("/media/games/riftbound/thumbs/VEN-068.webp");
      expect(hardened?.thumbs.has("BAD-URL")).toBe(false);
      expect(hardened?.thumbs.has("TRAV")).toBe(false);
    });
  });

  describe("buildHostedPackZipFromLocal", () => {
    const readStoreZipEntries = (zipBytes: Uint8Array): Map<string, Uint8Array> => {
      const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
      const dec = new TextDecoder("utf-8");
      const entries = new Map<string, Uint8Array>();
      let offset = 0;
      while (offset + 30 <= zipBytes.byteLength) {
        const sig = view.getUint32(offset, true);
        if (sig !== 0x04034b50) break;
        const nameLen = view.getUint16(offset + 26, true);
        const extraLen = view.getUint16(offset + 28, true);
        const compSize = view.getUint32(offset + 18, true);
        const nameStart = offset + 30;
        const dataStart = nameStart + nameLen + extraLen;
        const name = dec.decode(zipBytes.subarray(nameStart, nameStart + nameLen));
        entries.set(name, zipBytes.subarray(dataStart, dataStart + compSize));
        offset = dataStart + compSize;
      }
      return entries;
    };

    const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

    const catalogBytes = new TextEncoder().encode(
      JSON.stringify({ game: "my-tcg", locale: "en", cards: [{ id: "C1", name: "Card One", art: null }] }),
    );
    const bankBytes = new Uint8Array([0x43, 0x56, 0x42, 0x41, 0x4e, 0x4b, 0x00, 0x01, 0x02, 0x00, 0x00, 0x00]);
    const localManifest: PackManifestV1 = {
      schemaVersion: 1,
      packId: "my-tcg",
      displayName: "My TCG",
      shortName: "My TCG",
      version: "1.0.0+deadbeef",
      cardFormat: "standard",
      languages: ["en"],
      catalog: {
        path: "catalog.json",
        sha256: sha256(catalogBytes),
        bytes: catalogBytes.byteLength,
        cardCount: 1,
      },
      banks: [
        {
          modelProfile: UNIVERSAL_MODEL_PROFILE,
          recognizerId: "univ-occ-v4b-soup50-dinov2-s",
          dim: 256,
          path: "bank.bin",
          sha256: sha256(bankBytes),
          bytes: bankBytes.byteLength,
          acceptTau: 0.56,
          acceptDelta: 0.05,
          rotationRetry: true,
        },
      ],
      art: { mode: "namesOnly" },
      streamMatchers: { twitchCategories: ["My TCG"], youtubeTitlePatterns: [] },
      homepage: "https://example.org/my-tcg",
      license: "Apache-2.0",
    };

    it("rewrites a local pack for GitHub Pages and emits a verified 3-file ZIP", () => {
      const res = buildHostedPackZipFromLocal({
        manifest: localManifest,
        catalogBytes,
        bankBytes,
        baseUrl: "  https://you.github.io/my-game-pack  ",
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.manifestUrl).toBe("https://you.github.io/my-game-pack/tabletopcv-pack.json");

      const entries = readStoreZipEntries(res.zipBytes);
      expect([...entries.keys()].sort()).toEqual(["bank.bin", "catalog.json", "tabletopcv-pack.json"]);
      expect(entries.get("catalog.json")).toEqual(catalogBytes);
      expect(entries.get("bank.bin")).toEqual(bankBytes);

      const remoteRaw = JSON.parse(new TextDecoder().decode(entries.get("tabletopcv-pack.json")!)) as Record<string, unknown>;
      const check = validatePackManifest(remoteRaw, {
        expectedMode: "remote",
        modelProfile: UNIVERSAL_MODEL_PROFILE,
      });
      expect(check.ok).toBe(true);
      expect(check.manifest?.catalog).toEqual({
        url: "https://you.github.io/my-game-pack/catalog.json",
        sha256: localManifest.catalog.sha256,
        bytes: localManifest.catalog.bytes,
        cardCount: 1,
      });
      expect(check.manifest?.banks[0]).toEqual({
        modelProfile: UNIVERSAL_MODEL_PROFILE,
        recognizerId: "univ-occ-v4b-soup50-dinov2-s",
        dim: 256,
        url: "https://you.github.io/my-game-pack/bank.bin",
        sha256: localManifest.banks[0]!.sha256,
        bytes: localManifest.banks[0]!.bytes,
        acceptTau: 0.56,
        acceptDelta: 0.05,
        rotationRetry: true,
      });
      expect(check.manifest?.art).toEqual({ mode: "namesOnly" });
      expect(check.manifest?.streamMatchers).toEqual(localManifest.streamMatchers);
      expect(check.manifest?.homepage).toBe(localManifest.homepage);
      expect(check.manifest?.license).toBe(localManifest.license);
      expect("path" in (remoteRaw.catalog as Record<string, unknown>)).toBe(false);
      expect("path" in ((remoteRaw.banks as Array<Record<string, unknown>>)[0]!)).toBe(false);
    });

    it("accepts Hugging Face Datasets URLs, normalizes paths, and strips tabletopcv-pack.json case-insensitively", () => {
      const hfRes = buildHostedPackZipFromLocal({
        manifest: localManifest,
        catalogBytes,
        bankBytes,
        baseUrl: "https://huggingface.co/datasets/you/my-game/resolve/main/",
      });
      expect(hfRes.ok).toBe(true);
      if (hfRes.ok) {
        expect(hfRes.manifestUrl).toBe(
          "https://huggingface.co/datasets/you/my-game/resolve/main/tabletopcv-pack.json",
        );
      }

      const pastedRes = buildHostedPackZipFromLocal({
        manifest: localManifest,
        catalogBytes,
        bankBytes,
        baseUrl: "https://you.github.io/my-game-pack/tabletopcv-pack.json",
      });
      expect(pastedRes.ok).toBe(true);
      if (pastedRes.ok) {
        expect(pastedRes.manifestUrl).toBe("https://you.github.io/my-game-pack/tabletopcv-pack.json");
        const entries = readStoreZipEntries(pastedRes.zipBytes);
        const remote = JSON.parse(new TextDecoder().decode(entries.get("tabletopcv-pack.json")!)) as {
          catalog: { url: string };
          banks: Array<{ url: string }>;
        };
        expect(remote.catalog.url).toBe("https://you.github.io/my-game-pack/catalog.json");
        expect(remote.banks[0]!.url).toBe("https://you.github.io/my-game-pack/bank.bin");
      }

      const upperManifestRes = buildHostedPackZipFromLocal({
        manifest: localManifest,
        catalogBytes,
        bankBytes,
        baseUrl: "https://YOU.GITHUB.IO:443//my-game-pack/TABLETOPCV-PACK.JSON",
      });
      expect(upperManifestRes.ok).toBe(true);
      if (upperManifestRes.ok) {
        expect(upperManifestRes.manifestUrl).toBe("https://you.github.io/my-game-pack/tabletopcv-pack.json");
      }

      const trailingSlashAfterManifest = buildHostedPackZipFromLocal({
        manifest: localManifest,
        catalogBytes,
        bankBytes,
        baseUrl: "https://huggingface.co/datasets/you/my-game/resolve/main/tabletopcv-pack.json/",
      });
      expect(trailingSlashAfterManifest.ok).toBe(true);
      if (trailingSlashAfterManifest.ok) {
        expect(trailingSlashAfterManifest.manifestUrl).toBe(
          "https://huggingface.co/datasets/you/my-game/resolve/main/tabletopcv-pack.json",
        );
      }

      // Hostname matching tabletopcv-pack.json stays intact on origin root (never mangled into https:/catalog.json).
      const hostNamedManifest = buildHostedPackZipFromLocal({
        manifest: localManifest,
        catalogBytes,
        bankBytes,
        baseUrl: "https://tabletopcv-pack.json",
      });
      expect(hostNamedManifest.ok).toBe(true);
      if (hostNamedManifest.ok) {
        expect(hostNamedManifest.manifestUrl).toBe("https://tabletopcv-pack.json/tabletopcv-pack.json");
      }
    });

    it("rejects empty, HTTP, malformed scheme, localhost, raw IP, credentialed, traversal, query, and unsafe URLs", () => {
      const credsUrl = new URL("https://you.github.io/my-game-pack/");
      credsUrl.username = "alice";
      credsUrl.password = "secret";
      const badUrls = [
        "",
        "   ",
        "/",
        "tabletopcv-pack.json",
        "http://you.github.io/my-game-pack/",
        "https:/you.github.io/my-game-pack/",
        "https:you.github.io/my-game-pack/",
        "https:///you.github.io/my-game-pack/",
        "https://localhost/my-game-pack/",
        "https://box.local/my-game-pack/",
        "https://127.0.0.1/my-game-pack/",
        "https://0x7f000001/my-game-pack/",
        "https://[::1]/my-game-pack/",
        credsUrl.href,
        "https://you.github.io/a/../b/",
        "https://you.github.io/a/%2e%2e/b/",
        "https://you.github.io/a/%2f/b/",
        "https://you.github.io/a/%5c/b/",
        "https://you.github.io/my-game-pack/?dl=1",
        "https://you.github.io/my-game-pack/#top",
        "https://you.github.io/my game pack/",
        "not-a-url",
      ];
      for (const bad of badUrls) {
        const res = buildHostedPackZipFromLocal({
          manifest: localManifest,
          catalogBytes,
          bankBytes,
          baseUrl: bad,
        });
        expect(res.ok, `expected rejection for ${JSON.stringify(bad)}`).toBe(false);
        if (!res.ok) expect(res.error.length).toBeGreaterThan(5);
      }
    });

    it("rejects a manifest missing its embedding bank entry", () => {
      const res = buildHostedPackZipFromLocal({
        manifest: { ...localManifest, banks: [] },
        catalogBytes,
        bankBytes,
        baseUrl: "https://you.github.io/my-game-pack/",
      });
      expect(res.ok).toBe(false);
    });

    it("supports optional HTTPS card art URL template + attribution and rejects unsafe templates", () => {
      const withArt = buildHostedPackZipFromLocal({
        manifest: localManifest,
        catalogBytes,
        bankBytes,
        baseUrl: "https://you.github.io/my-game-pack/",
        artUrlTemplate: "https://assets.riftsight.gg/cards/{cardId}.webp",
        artAttribution: "Card art via RiftSight",
      });
      expect(withArt.ok).toBe(true);
      if (withArt.ok) {
        const files = readStoreZipEntries(withArt.zipBytes);
        const manifest = JSON.parse(new TextDecoder("utf-8").decode(files.get("tabletopcv-pack.json")!)) as {
          art: { mode: string; urlTemplate?: string; attribution?: string };
        };
        expect(manifest.art).toEqual({
          mode: "template",
          urlTemplate: "https://assets.riftsight.gg/cards/{cardId}.webp",
          attribution: "Card art via RiftSight",
          attributionUrl: null,
        });
      }

      const defaultCredit = buildHostedPackZipFromLocal({
        manifest: localManifest,
        catalogBytes,
        bankBytes,
        baseUrl: "https://you.github.io/my-game-pack/",
        artUrlTemplate: "https://cdn.example.com/cards/{cardId}.jpg",
      });
      expect(defaultCredit.ok).toBe(true);
      if (defaultCredit.ok) {
        const files = readStoreZipEntries(defaultCredit.zipBytes);
        const manifest = JSON.parse(new TextDecoder("utf-8").decode(files.get("tabletopcv-pack.json")!)) as {
          art: { attribution?: string };
        };
        expect(manifest.art.attribution).toBe("Card art via cdn.example.com");
      }

      for (const badTpl of [
        "http://cdn.example.com/cards/{cardId}.jpg",
        "https://cdn.example.com/cards/static.jpg",
        "https://{cardId}.example.com/card.jpg",
        "https://cdn.example.com/cards/{cardId}.jpg?sig=1",
      ]) {
        const bad = buildHostedPackZipFromLocal({
          manifest: localManifest,
          catalogBytes,
          bankBytes,
          baseUrl: "https://you.github.io/my-game-pack/",
          artUrlTemplate: badTpl,
        });
        expect(bad.ok, `expected art template rejection for ${badTpl}`).toBe(false);
      }
    });
  });

  describe("hosted pack viewer share links", () => {
    it("encodes normalized manifest URLs as https://tabletop.cv/packs/?install=... links", () => {
      const manifestUrl = "https://you.github.io/my-game-pack/tabletopcv-pack.json";
      expect(buildHostedPackShareUrl(manifestUrl)).toBe(
        `https://tabletop.cv/packs/?install=${encodeURIComponent(manifestUrl)}`,
      );

      const norm = normalizeHostedPackBaseUrl("https://YOU.GITHUB.IO:443//hololive/TABLETOPCV-PACK.JSON");
      expect(norm).toEqual({
        ok: true,
        normalizedBase: "https://you.github.io/hololive/",
        manifestUrl: "https://you.github.io/hololive/tabletopcv-pack.json",
      });

      const share = shareLinkForHostedBaseUrl("https://example.com/hololive");
      expect(share).toEqual({
        ok: true,
        manifestUrl: "https://example.com/hololive/tabletopcv-pack.json",
        shareUrl: `https://tabletop.cv/packs/?install=${encodeURIComponent("https://example.com/hololive/tabletopcv-pack.json")}`,
      });
    });

    it("rejects non-public, local, IP, HTTP, credentialed, and traversal hosting URLs", () => {
      for (const bad of [
        "",
        "http://example.com/hololive/",
        "https://localhost/hololive/",
        "https://127.0.0.1/hololive/",
        "https://[::1]/hololive/",
        "https://box.local/hololive/",
        "https://singlelabel/hololive/",
        "https://user:pass@example.com/hololive/",
        "https://@example.com/hololive/",
        "https://example.com/hololive/../secret/",
        "https://example.com/hololive/?foo=bar",
        "https://example.com/hololive/#frag",
        "javascript:alert(1)",
      ]) {
        const res = shareLinkForHostedBaseUrl(bad);
        expect(res.ok, `expected share link rejection for ${JSON.stringify(bad)}`).toBe(false);
      }
    });
  });

  describe("catalog CSV and JSON import deduplication and externalIds hygiene", () => {
    it("matches multi-set JSON catalogs without collapsing duplicate card IDs", () => {
      const queued = [
        { filename: "sv1_001.png", id: "SV1-001", name: "Sv1" },
        { filename: "sv2_001.png", id: "SV2-001", name: "Sv2" },
      ];
      const matched = applyJsonCatalogToCards(queued, [
        { set: "SV1", number: "001", name: "One" },
        { set: "SV2", number: "001", name: "Two" },
      ]);
      expect(matched).toBe(2);
      expect(new Set(queued.map((q) => q.id)).size).toBe(2);
      expect(queued[0]).toMatchObject({ id: "SV1-001", name: "One" });
      expect(queued[1]).toMatchObject({ id: "SV2-001", name: "Two" });
    });

    it("does not match ambiguous bare collector numbers across multiple sets in JSON catalogs", () => {
      const queued = [{ filename: "unknown_001.png", id: "UNKNOWN-001", name: "Unknown" }];
      const matched = applyJsonCatalogToCards(queued, [
        { set: "SV1", number: "001", name: "One" },
        { set: "SV2", number: "001", name: "Two" },
      ]);
      expect(matched).toBe(0);
    });

    it("deduplicates CSV IDs globally regardless of queue order with unmatched cards", () => {
      const forward = [
        { filename: "a.png", id: "CARD-1", name: "A" },
        { filename: "b.png", id: "CARD-2", name: "B" },
      ];
      applyCsvCatalogToCards(
        forward,
        parseCsvRows("id,name,image\nCARD-2,Matched Card,a.png\n"),
      );
      expect(new Set(forward.map((q) => q.id)).size).toBe(2);
      expect(forward[0]?.id).toBe("CARD-2");
      expect(forward[0]?.name).toBe("Matched Card");
      expect(forward[1]?.id).not.toBe("CARD-2");

      const reverse = [
        { filename: "a.png", id: "CARD-1", name: "A" },
        { filename: "other.png", id: "OTHER-1", name: "Other" },
      ];
      applyCsvCatalogToCards(
        reverse,
        parseCsvRows("id,name,image\nCARD-1,CSV Card,other.png\n"),
      );
      expect(new Set(reverse.map((q) => q.id)).size).toBe(2);
      expect(reverse[1]?.id).toBe("CARD-1");
      expect(reverse[1]?.name).toBe("CSV Card");
      expect(reverse[0]?.id).not.toBe("CARD-1");
    });

    it("deduplicates duplicate explicit IDs across JSON catalog rows", () => {
      const queued = [
        { filename: "x.png", id: "X", name: "X" },
        { filename: "y.png", id: "Y", name: "Y" },
      ];
      const matched = applyJsonCatalogToCards(queued, [
        { id: "DUP-1", filename: "x.png", name: "First" },
        { id: "DUP-1", filename: "y.png", name: "Second" },
      ]);
      expect(matched).toBe(2);
      expect(new Set(queued.map((q) => q.id)).size).toBe(2);
    });

    it("preserves custom header casing and excludes non-ID metadata columns from CSV externalIds", () => {
      const fillerCols = Array.from({ length: 16 }, (_, i) => `meta_${i}`);
      const header = ["id", "name", "image", "set", "rarity", "notes", ...fillerCols, "ext:tcgdexPath", "scryfall_id"];
      const row = ["C-1", "Card One", "c1.png", "SV1", "Rare", "promo", ...fillerCols.map((c) => `v-${c}`), "en/sv1/1", "scry-123"];
      const queued: Array<{ filename: string; id: string; name: string; externalIds?: Record<string, string> }> = [
        { filename: "c1.png", id: "C-1", name: "C1" },
      ];
      const matched = applyCsvCatalogToCards(queued, [header, row]);
      expect(matched).toBe(1);
      expect(queued[0]?.externalIds).toEqual({
        tcgdexPath: "en/sv1/1",
        scryfallId: "scry-123",
      });
    });
  });

  describe("SharedInFlight", () => {
    it("aborts underlying task only when all waiters abort and fans progress to joining waiters", async () => {
      const shared = new SharedInFlight<string, string>();
      const c1 = new AbortController();
      const c2 = new AbortController();
      const p1Logs: string[] = [];
      const p2Logs: string[] = [];
      let underlyingAborted = false;
      let starts = 0;
      let emitP: ((t: string) => void) | null = null;
      let finish: ((v: string) => void) | null = null;

      const task1 = shared.acquire(
        "k",
        (signal, onProgress) => {
          starts += 1;
          emitP = onProgress;
          signal.addEventListener("abort", () => {
            underlyingAborted = true;
          }, { once: true });
          onProgress("step-1");
          return new Promise<string>((resolve) => {
            finish = resolve;
          });
        },
        { signal: c1.signal, onProgress: (t) => p1Logs.push(t) },
      );

      await Promise.resolve();
      const task2 = shared.acquire(
        "k",
        () => Promise.reject(new Error("should not start second task")),
        { signal: c2.signal, onProgress: (t) => p2Logs.push(t) },
      );
      c1.abort();
      await expect(task1).rejects.toMatchObject({ name: "AbortError" });
      expect(underlyingAborted).toBe(false);
      emitP!("step-2");
      finish!("ok");
      await expect(task2).resolves.toBe("ok");
      expect(starts).toBe(1);
      expect(p1Logs).toContain("step-1");
      expect(p2Logs).toEqual(["step-1", "step-2"]);

      // Single waiter abort removes entry synchronously and aborts underlying task.
      const c3 = new AbortController();
      let secondAborted = false;
      const task3 = shared.acquire(
        "k",
        (signal) => new Promise<string>(() => {
          signal.addEventListener("abort", () => {
            secondAborted = true;
          }, { once: true });
        }),
        { signal: c3.signal },
      );
      c3.abort();
      await expect(task3).rejects.toMatchObject({ name: "AbortError" });
      expect(secondAborted).toBe(true);
      expect(shared.size).toBe(0);

      // Next waiter after abort starts fresh and succeeds cleanly.
      const task4 = shared.acquire("k", async () => "fresh");
      await expect(task4).resolves.toBe("fresh");

      // A throwing replay callback must not leave a leaked waiter or block settlement/abort.
      let resolveThrowingTask!: (v: string) => void;
      let emitReplay!: (t: string) => void;
      const tThrow1 = shared.acquire(
        "throw-key",
        (_signal, onProgress) => {
          emitReplay = onProgress;
          return new Promise<string>((resolve) => {
            resolveThrowingTask = resolve;
          });
        },
      );
      emitReplay("cached-step");
      const throwAc = new AbortController();
      const tThrow2 = shared.acquire("throw-key", async () => "never", {
        signal: throwAc.signal,
        onProgress: () => {
          throw new Error("listener exploded");
        },
      });
      resolveThrowingTask("settled-cleanly");
      await expect(tThrow1).resolves.toBe("settled-cleanly");
      await expect(tThrow2).resolves.toBe("settled-cleanly");
      expect(shared.size).toBe(0);
    });
  });

  describe("createCappedAbortableFetch", () => {
    it("aborts during open, stops linking after finishOpen, and cancels oversized responses", async () => {
      const openAc = new AbortController();
      let bodyCancelled = false;
      const wrapped = createCappedAbortableFetch(
        async (input, init) => {
          const url = String(input);
          if (url.endsWith("/hang")) {
            return new Promise<Response>((_res, rej) => {
              init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), { once: true });
            });
          }
          if (url.endsWith("/cl-over")) {
            const body = new ReadableStream<Uint8Array>({
              cancel() {
                bodyCancelled = true;
              },
            });
            return new Response(body, { status: 200, headers: { "Content-Length": "500" } });
          }
          if (url.endsWith("/stream-over")) {
            const body = new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(new Uint8Array(64));
              },
              cancel() {
                bodyCancelled = true;
              },
            });
            return new Response(body, { status: 200 });
          }
          return new Response("ok", { status: 200 });
        },
        100,
        openAc.signal,
      );

      await expect(wrapped.fetchFn("https://example.test/cl-over")).rejects.toThrow(/exceeds limit/);
      expect(bodyCancelled).toBe(true);

      bodyCancelled = false;
      const streamRes = await wrapped.fetchFn("https://example.test/stream-over");
      await expect(streamRes.arrayBuffer()).rejects.toThrow(/exceeded limit/);
      expect(bodyCancelled).toBe(true);

      const pendingHang = wrapped.fetchFn("https://example.test/hang");
      openAc.abort();
      await expect(pendingHang).rejects.toMatchObject({ name: "AbortError" });

      wrapped.finishOpen();
      const postOpen = await wrapped.fetchFn("https://example.test/ok");
      expect(await postOpen.text()).toBe("ok");
    });

    it("cancels an active response stream immediately on abort even when it ignores init.signal after headers", async () => {
      const openAc = new AbortController();
      let streamCancelled = false;
      const wrapped = createCappedAbortableFetch(
        async () => {
          const body = new ReadableStream<Uint8Array>({
            pull() {
              // Deliberately stay pending and ignore init.signal after headers arrive.
              return new Promise<void>(() => undefined);
            },
            cancel() {
              streamCancelled = true;
            },
          });
          return new Response(body, { status: 200 });
        },
        1024,
        openAc.signal,
      );

      const res = await wrapped.fetchFn("https://example.test/stalled-body");
      const readPromise = res.arrayBuffer().catch(() => "aborted");
      await Promise.resolve();
      openAc.abort();
      await readPromise;
      expect(streamCancelled).toBe(true);
    });
  });

  describe("art template helpers and hosting command snippets", () => {
    it("collects sorted unique valid externalIds keys and excludes forbidden/invalid keys", () => {
      const extWithProto = Object.assign(Object.create(null) as Record<string, string>, {
        __proto__: "polluted",
        constructor: "bad",
        prototype: "bad",
        "bad-key": "nope",
        emptyVal: "",
        tcgdexPath: "en/sv1/1",
        scryfallId: "abc-123",
      });
      const keys = collectPackExternalIdKeys([
        { id: "C-1", name: "Card One", externalIds: extWithProto },
        { id: "C-2", name: "Card Two", externalIds: { scryfallId: "def-456", lorcastId: "lor-1" } },
        { id: "C-3", name: "Card Three" },
      ]);
      expect(keys).toEqual(["lorcastId", "scryfallId", "tcgdexPath"]);
    });

    it("previews empty, valid, missing-externalId warning, invalid, and cycled card art templates", () => {
      const sampleCards = [
        { id: "CARD-1", name: "First Card", externalIds: { scryfallId: "abc-111" } },
        { id: "CARD-2", name: "Second Card" },
      ];

      expect(previewArtTemplateForPack("   ", sampleCards, 0)).toEqual({ state: "empty" });

      const validCardId = previewArtTemplateForPack(
        "https://cdn.example.com/cards/{cardId}.webp",
        sampleCards,
        0,
      );
      expect(validCardId).toMatchObject({
        state: "valid",
        resolvedUrl: "https://cdn.example.com/cards/CARD-1.webp",
        sampleCardLabel: "First Card (CARD-1)",
        sampleIndex: 0,
        sampleCount: 2,
        missingExtKeys: [],
      });

      const cycledCardId = previewArtTemplateForPack(
        "https://cdn.example.com/cards/{cardId}.webp",
        sampleCards,
        -1,
      );
      expect(cycledCardId).toMatchObject({
        state: "valid",
        resolvedUrl: "https://cdn.example.com/cards/CARD-2.webp",
        sampleIndex: 1,
      });

      const partialExt = previewArtTemplateForPack(
        "https://cards.scryfall.io/normal/front/{ext.scryfallId:0:1}/{ext.scryfallId}.jpg",
        sampleCards,
        0,
      );
      expect(partialExt).toMatchObject({
        state: "warning",
        resolvedUrl: "https://cards.scryfall.io/normal/front/a/abc-111.jpg",
        sampleCardLabel: "First Card (CARD-1)",
        missingExtKeys: [],
      });
      if (partialExt.state === "warning") {
        expect(partialExt.message).toContain("1 of 2 cards have scryfallId");
      }

      const missingExt = previewArtTemplateForPack(
        "https://cards.scryfall.io/normal/front/{ext.scryfallId}.jpg",
        sampleCards,
        1,
      );
      expect(missingExt).toMatchObject({
        state: "warning",
        resolvedUrl: null,
        missingExtKeys: ["scryfallId"],
      });
      if (missingExt.state === "warning") {
        expect(missingExt.message).toContain("1 of 2 cards have scryfallId");
      }

      for (const badTemplate of [
        "http://cdn.example.com/{cardId}.webp",
        "https://localhost/cards/{cardId}.webp",
        "https://127.0.0.1/cards/{cardId}.webp",
        "https://cdn.example.com/cards/{ext:scryfallId}.webp",
        "https://cdn.example.com/cards/static.webp",
        "https://cdn.example.com/cards/{cardId}.webp?v=1",
      ]) {
        const res = previewArtTemplateForPack(badTemplate, sampleCards, 0);
        expect(res.state, `expected invalid for ${badTemplate}`).toBe("invalid");
      }

      const noCards = previewArtTemplateForPack("https://cdn.example.com/cards/{cardId}.webp", [], 0);
      expect(noCards).toMatchObject({
        state: "valid",
        resolvedUrl: null,
        sampleCount: 0,
      });
    });

    it("builds shell-safe upload command snippets for Hugging Face and generic HTTPS hosts", () => {
      const hf = buildHostingCommandSnippets(
        "my-game",
        "https://huggingface.co/datasets/you/my-game-pack/resolve/main/tabletopcv-pack.json",
      );
      expect(hf).not.toBeNull();
      expect(hf?.label).toContain("Hugging Face");
      expect(hf?.command).toBe(
        "unzip -o 'my-game-hosted-pack.zip' -d 'my-game-hosted-pack'\n" +
        "hf upload --repo-type dataset 'you/my-game-pack' 'my-game-hosted-pack'",
      );

      const hfBranchSub = buildHostingCommandSnippets(
        "my-game",
        "https://huggingface.co/datasets/you/my-game-pack/resolve/v2/cards/",
      );
      expect(hfBranchSub?.command).toContain("--revision 'v2'");
      expect(hfBranchSub?.command).toContain("'you/my-game-pack' 'my-game-hosted-pack' 'cards'");

      const gh = buildHostingCommandSnippets("My Game!", "https://you.github.io/my-game-pack/");
      expect(gh).not.toBeNull();
      expect(gh?.command).toBe(
        "unzip -o 'my-game-hosted-pack.zip' -d 'my-game-hosted-pack'\n" +
        "# Upload tabletopcv-pack.json, catalog.json, and bank.bin from my-game-hosted-pack/ to https://you.github.io/my-game-pack/",
      );

      // Control characters and newlines are rejected outright.
      expect(buildHostingCommandSnippets("my-game\nrm -rf /", "https://you.github.io/pack/")).toBeNull();
      expect(buildHostingCommandSnippets("my-game", "https://you.github.io/pack/\r\nid")).toBeNull();
      expect(buildHostingCommandSnippets("my-game", "http://you.github.io/pack/")).toBeNull();

      // Shell metacharacters or leading-hyphen flags in HF path fall back safely (never emitted as raw hf upload args).
      const injected = buildHostingCommandSnippets(
        "game$(id)",
        "https://huggingface.co/datasets/you/$(whoami)/resolve/main/",
      );
      expect(injected).not.toBeNull();
      expect(injected?.command).not.toContain("hf upload");
      expect(injected?.command).toContain("unzip -o 'game-id-hosted-pack.zip'");

      const leadingDash = buildHostingCommandSnippets(
        "my-game",
        "https://huggingface.co/datasets/-evil/pack/resolve/main/--delete/",
      );
      expect(leadingDash).not.toBeNull();
      expect(leadingDash?.command).not.toContain("hf upload");

      // Consecutive calls with control/bidi characters must remain stateless across checks.
      expect(buildHostingCommandSnippets("ok", "https://you.github.io/pack/\r\nid")).toBeNull();
      expect(buildHostingCommandSnippets("a\nb", "https://you.github.io/pack/")).toBeNull();
      expect(() =>
        parseImportedCorrectionsJson(
          JSON.stringify({
            corrections: [{ kind: "dismiss", originalCardId: "C-1\u202e", originalName: "Bad" }],
          }),
        ),
      ).toThrow(/No valid card fixes/i);
    });
  });

  describe("parseImportedCorrectionsJson", () => {
    it("round-trips catalog, custom, and dismissed fixes from serializeCorrectionsForExport", () => {
      const original = new Map<string, CardCorrection>([
        [
          "OGN-001",
          {
            kind: "replace",
            originalCardId: "OGN-001",
            originalName: "Wrong Card",
            targetCardId: "OGN-099",
            targetName: "Right Card",
          },
        ],
        [
          "OGN-002",
          {
            kind: "replace",
            originalCardId: "OGN-002",
            originalName: "Blur Card",
            targetCardId: makeCustomCardId("OGN-002"),
            targetName: "Custom Promo",
          },
        ],
        [
          "OGN-003",
          {
            kind: "dismiss",
            originalCardId: "OGN-003",
            originalName: "Glare Hit",
          },
        ],
      ]);

      const exportedPayload = JSON.stringify({
        game: "Riftbound",
        generatedAt: "2027-01-01T00:00:00.000Z",
        appearances: [],
        corrections: serializeCorrectionsForExport(original),
      });

      const imported = parseImportedCorrectionsJson(exportedPayload);
      expect(imported.appliedCount).toBe(3);
      expect(imported.skippedCount).toBe(0);
      expect(imported.corrections.get("OGN-001")).toEqual(original.get("OGN-001"));
      expect(imported.corrections.get("OGN-002")).toEqual({
        kind: "replace",
        originalCardId: "OGN-002",
        originalName: "Blur Card",
        targetCardId: makeCustomCardId("OGN-002"),
        targetName: "Custom Promo",
      });
      expect(imported.corrections.get("OGN-003")).toEqual(original.get("OGN-003"));
    });

    it("sanitizes bidi/control chars and skips prototype keys or malformed rows while rejecting invalid files", () => {
      const mixed = JSON.stringify({
        corrections: [
          { kind: "replace", originalCardId: "__proto__", originalName: "Bad", targetCardId: "C-1", targetName: "X" },
          { kind: "replace", originalCardId: "C-1", originalName: "Bad", targetCardId: "constructor", targetName: "X" },
          { kind: "replace", originalCardId: "AAAAAAAAAA\u202e", originalName: "Bad", targetCardId: "C-2", targetName: "X" },
          { kind: "dismiss", originalCardId: "B\u202eC", originalName: "Bad Short After Long" },
          { kind: "dismiss", originalCardId: "CUSTOM:OGN-001", originalName: "Synthetic ID not valid as raw key" },
          { kind: "replace", originalCardId: "C-1", originalName: "Bad", targetCardId: "CUSTOM", targetName: "   \n  " },
          {
            kind: "replace",
            originalCardId: "C-9",
            originalName: "Old\u202eName\x00",
            targetCardId: "CUSTOM:stale",
            targetName: "Clean\u2066 Name",
          },
          { kind: "unknown", originalCardId: "C-5", originalName: "Nope" },
        ],
      });
      const res = parseImportedCorrectionsJson(mixed);
      expect(res.appliedCount).toBe(1);
      expect(res.skippedCount).toBe(7);
      expect(res.corrections.get("C-9")).toEqual({
        kind: "replace",
        originalCardId: "C-9",
        originalName: "OldName",
        targetCardId: makeCustomCardId("C-9"),
        targetName: "Clean Name",
      });

      expect(() => parseImportedCorrectionsJson("not json")).toThrow(/parse/i);
      expect(() => parseImportedCorrectionsJson("[]")).toThrow(/object/i);
      expect(() => parseImportedCorrectionsJson("{}")).toThrow(/corrections/i);
      expect(() => parseImportedCorrectionsJson('{"corrections":[]}')).toThrow(/No card fixes/i);
      expect(() => parseImportedCorrectionsJson('{"corrections":[{"kind":"bad"}]}')).toThrow(/No valid card fixes/i);
      expect(() => parseImportedCorrectionsJson("a".repeat(MAX_IMPORTED_CORRECTIONS_BYTES + 1))).toThrow(/too large/i);
      // Multi-byte UTF-8 input whose JS string length fits under the limit while UTF-8 byteLength exceeds 2 MiB.
      const multiByteOverLimit = "\u3042".repeat(Math.floor(MAX_IMPORTED_CORRECTIONS_BYTES / 2));
      expect(multiByteOverLimit.length).toBeLessThanOrEqual(MAX_IMPORTED_CORRECTIONS_BYTES);
      expect(() => parseImportedCorrectionsJson(multiByteOverLimit)).toThrow(/too large/i);

      const tooMany = {
        corrections: Array.from({ length: MAX_IMPORTED_CORRECTIONS_COUNT + 1 }, (_, i) => ({
          kind: "dismiss",
          originalCardId: `C-${i}`,
          originalName: `Card ${i}`,
        })),
      };
      expect(() => parseImportedCorrectionsJson(JSON.stringify(tooMany))).toThrow(/too many/i);
    });
  });

  describe("spatial.bin hosted pack packaging and snippets", () => {
    it("includes spatial.bin in hosted remote manifests and ZIP archives when provided", () => {
      const catBytes = new TextEncoder().encode('{"game":"demo","locale":"en","cards":[{"id":"C1","name":"One","art":null}]}\n');
      const bankBytes = new Uint8Array([0x43, 0x56, 0x42, 0x41, 0x4e, 0x4b, 0x00, 0x01, 1, 2, 3, 4]);
      const spatialBytes = new Uint8Array([0x43, 0x56, 0x53, 0x50, 0x41, 0x54, 0x00, 0x02, 5, 6, 7, 8]);
      const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
      const localManifest: PackManifestV1 = {
        schemaVersion: 1,
        packId: "demo-spatial",
        displayName: "Demo Spatial",
        shortName: "Demo",
        version: "1.0.0",
        cardFormat: "standard",
        languages: ["en"],
        catalog: { path: "catalog.json", sha256: sha(catBytes), bytes: catBytes.byteLength, cardCount: 1 },
        banks: [
          {
            modelProfile: UNIVERSAL_MODEL_PROFILE,
            recognizerId: "univ-occ-v4b-soup50-dinov2-s",
            dim: 256,
            path: "bank.bin",
            sha256: sha(bankBytes),
            bytes: bankBytes.byteLength,
            spatialPath: "spatial.bin",
            spatialSha256: sha(spatialBytes),
            spatialBytes: spatialBytes.byteLength,
            acceptTau: 0.56,
            acceptDelta: 0.05,
            rotationRetry: true,
          },
        ],
        art: { mode: "namesOnly" },
        streamMatchers: { twitchCategories: [], youtubeTitlePatterns: [] },
        homepage: null,
        license: "Apache-2.0",
      };

      const fourFile = buildHostedPackZipFromLocal({
        manifest: localManifest,
        catalogBytes: catBytes,
        bankBytes,
        spatialBytes,
        baseUrl: "https://you.github.io/demo-spatial/",
      });
      expect(fourFile.ok).toBe(true);
      if (fourFile.ok) {
        expect(fourFile.fileCount).toBe(4);
        // Verify spatial.bin is actually stored as a ZIP local file header + payload (not merely referenced in manifest JSON).
        const zipBuf = Buffer.from(fourFile.zipBytes);
        const spatialLocalHdr = Buffer.concat([Buffer.from("spatial.bin"), Buffer.from(spatialBytes)]);
        expect(zipBuf.includes(spatialLocalHdr)).toBe(true);
        const zipText = new TextDecoder().decode(fourFile.zipBytes);
        expect(zipText).toContain("https://you.github.io/demo-spatial/spatial.bin");
        const manifestStart = zipText.indexOf("{");
        const manifestEnd = zipText.indexOf("\n}\n", manifestStart) + 2;
        const parsed = JSON.parse(zipText.slice(manifestStart, manifestEnd)) as Record<string, unknown>;
        const check = validatePackManifest(parsed, { expectedMode: "remote", modelProfile: UNIVERSAL_MODEL_PROFILE });
        expect(check.ok).toBe(true);
      }

      // Reject mismatched spatial byte lengths instead of emitting a broken manifest.
      const mismatched = buildHostedPackZipFromLocal({
        manifest: localManifest,
        catalogBytes: catBytes,
        bankBytes,
        spatialBytes: new Uint8Array([1, 2, 3]),
        baseUrl: "https://you.github.io/demo-spatial/",
      });
      expect(mismatched.ok).toBe(false);
      if (!mismatched.ok) expect(mismatched.error).toMatch(/byte length/i);

      // Omitting spatialBytes produces a valid 3-file hosted manifest without dangling spatialUrl.
      const threeFile = buildHostedPackZipFromLocal({
        manifest: localManifest,
        catalogBytes: catBytes,
        bankBytes,
        baseUrl: "https://you.github.io/demo-spatial/",
      });
      expect(threeFile.ok).toBe(true);
      if (threeFile.ok) {
        expect(threeFile.fileCount).toBe(3);
        const zipText = new TextDecoder().decode(threeFile.zipBytes);
        expect(zipText).not.toContain("spatial.bin");
      }

      const snippet4 = buildHostingCommandSnippets("Demo Spatial", "https://you.github.io/demo-spatial/", {
        hasSpatial: true,
      });
      expect(snippet4?.command).toContain("tabletopcv-pack.json, catalog.json, bank.bin, and spatial.bin");
      expect(snippet4?.hint).toContain("4 files");
    });
  });

  describe("Level 2 play-by-play helpers", () => {
    const sampleEvents: TableEventV2[] = [
      {
        schemaVersion: 2,
        sessionId: "studio-1",
        epoch: 1,
        seq: 1,
        frame: 0,
        tMs: 0,
        kind: "table.layout",
        payload: { layout: { layout: "2p_lr" } },
      },
      {
        schemaVersion: 2,
        sessionId: "studio-1",
        epoch: 1,
        seq: 2,
        frame: 1,
        tMs: 1200,
        kind: "card.entered",
        payload: {
          instanceId: "1:1",
          cardId: "OGN-001",
          name: "First Card",
          identity: "First Card",
          seat: "A",
          transition: "hand_to_board",
          box: [0.1, 0.2, 0.15, 0.25],
        },
      },
      {
        schemaVersion: 2,
        sessionId: "studio-1",
        epoch: 1,
        seq: 3,
        frame: 4,
        tMs: 3400,
        kind: "card.turned",
        payload: {
          instanceId: "1:1",
          cardId: "OGN-001",
          name: "First Card",
          seat: "A",
          fromPose: "parallel",
          toPose: "sideways",
          toTapped: true,
        },
      },
      {
        schemaVersion: 2,
        sessionId: "studio-1",
        epoch: 1,
        seq: 4,
        frame: 7,
        tMs: 5600,
        kind: "card.moved",
        payload: {
          instanceId: "1:1",
          cardId: "OGN-001",
          name: "First Card",
          fromSeat: "A",
          toSeat: "B",
          transition: "board_to_board",
          relinked: true,
          gapMs: 1400,
        },
      },
      {
        schemaVersion: 2,
        sessionId: "studio-1",
        epoch: 1,
        seq: 5,
        frame: 9,
        tMs: 7800,
        kind: "card.left",
        payload: {
          instanceId: "1:2",
          cardId: "OGN-002",
          name: "False Glare",
          reason: "replaced",
          transition: "board_to_discard",
        },
      },
      {
        schemaVersion: 2,
        sessionId: "studio-1",
        epoch: 2,
        seq: 6,
        frame: 10,
        tMs: 9000,
        kind: "table.reset",
        payload: { reason: "discontinuity", newEpoch: 2 },
      },
    ];

    it("validates Studio table layouts and clamps normalized hand boxes", () => {
      expect(isStudioTableLayout("unset")).toBe(true);
      expect(isStudioTableLayout("2p_lr")).toBe(true);
      expect(isStudioTableLayout("2p_tb")).toBe(true);
      expect(isStudioTableLayout("2p_lr_upright")).toBe(true);
      expect(isStudioTableLayout("solo")).toBe(true);
      expect(isStudioTableLayout("4p_quadrants")).toBe(false);
      expect(isStudioTableLayout("__proto__")).toBe(false);

      const hands = extractNormalizedHands(
        [
          { cls: 0, box: [10, 10, 50, 50] },
          { cls: 2, box: [-20, 50, 120, 100] },
          { cls: 2, box: [900, 400, 200, 200] },
          { cls: 2, box: [1000, 500, 0, 50] },
          { cls: 2, box: [Number.NaN, 10, 20, 20] },
        ],
        2,
        1000,
        500,
      );
      expect(hands).toHaveLength(2);
      expect(hands[0]![0]).toBeCloseTo(0, 6);
      expect(hands[0]![1]).toBeCloseTo(0.1, 6);
      expect(hands[0]![2]).toBeCloseTo(0.1, 6);
      expect(hands[0]![3]).toBeCloseTo(0.2, 6);
      expect(hands[1]![0]).toBeCloseTo(0.9, 6);
      expect(hands[1]![1]).toBeCloseTo(0.8, 6);
      expect(hands[1]![2]).toBeCloseTo(0.1, 6);
      expect(hands[1]![3]).toBeCloseTo(0.2, 6);
      expect(extractNormalizedHands([{ cls: 2, box: [0, 0, 10, 10] }], 2, 0, 500)).toEqual([]);
    });

    it("applies user corrections to TableEventV2 records and emits canonical sorted-key JSONL", () => {
      const corrections = new Map<string, CardCorrection>([
        [
          "OGN-001",
          {
            kind: "replace",
            originalCardId: "OGN-001",
            originalName: "First Card",
            targetCardId: "OGN-099",
            targetName: "Corrected Hero",
          },
        ],
        [
          "OGN-002",
          {
            kind: "dismiss",
            originalCardId: "OGN-002",
            originalName: "False Glare",
          },
        ],
      ]);

      const adjusted = applyCorrectionsToTableEvents(sampleEvents, corrections);
      expect(adjusted.map((e) => e.seq)).toEqual([1, 2, 3, 4, 6]);
      expect(adjusted[1]!.payload.cardId).toBe("OGN-099");
      expect(adjusted[1]!.payload.name).toBe("Corrected Hero");
      expect(adjusted[1]!.payload.identity).toBe("Corrected Hero");

      const jsonl = formatTableEventsJsonl(sampleEvents, corrections);
      const lines = jsonl.trimEnd().split("\n");
      expect(lines).toHaveLength(5);
      // Canonical sorted-key JSONL puts epoch before frame before kind before payload before schemaVersion.
      expect(lines[0]!.startsWith('{"epoch":1,"frame":0,"kind":"table.layout"')).toBe(true);
      expect(lines[1]).toContain('"cardId":"OGN-099"');
      expect(lines[1]).toContain('"name":"Corrected Hero"');
      expect(jsonl).not.toContain("OGN-002");
    });

    it("formats play-by-play UI rows with Palette #1 badges, seats, transitions, and fixes", () => {
      const corrections = new Map<string, CardCorrection>([
        [
          "OGN-001",
          {
            kind: "replace",
            originalCardId: "OGN-001",
            originalName: "First Card",
            targetCardId: makeCustomCardId("OGN-001"),
            targetName: "Custom Promo",
          },
        ],
      ]);
      const rows = formatPlayByPlayRows(sampleEvents, corrections);
      // Filters table.layout while preserving card.* and table.reset.
      expect(rows.map((r) => r.seq)).toEqual([2, 3, 4, 5, 6]);
      expect(rows[0]).toMatchObject({
        title: "Custom Promo",
        badge: "Entered",
        badgeState: "lock",
        fixed: true,
      });
      expect(rows[0]!.subtitle).toContain("Seat A");
      expect(rows[0]!.subtitle).toContain("from hand");
      expect(rows[1]).toMatchObject({ badge: "Tapped", badgeState: "rot" });
      expect(rows[2]).toMatchObject({ badge: "Re-linked", badgeState: "rot" });
      expect(rows[2]!.subtitle).toContain("Seat A -> Seat B");
      expect(rows[3]).toMatchObject({ badge: "Discard", badgeState: "hold" });
      expect(rows[4]).toMatchObject({ title: "Board reset", badge: "Reset", badgeState: "hold" });

      // Rewrites fromCardId/fromName on card.identified in both JSONL and UI rows.
      const identEvents: TableEventV2[] = [
        {
          schemaVersion: 2,
          sessionId: "studio-1",
          epoch: 1,
          seq: 10,
          frame: 12,
          tMs: 4200,
          kind: "card.identified",
          payload: {
            instanceId: "1:1",
            cardId: "OGN-050",
            name: "Updated Ace",
            identity: "Updated Ace",
            fromCardId: "OGN-001",
            fromName: "First Card",
            fromIdentity: "First Card",
            toCardId: "OGN-050",
            toName: "Updated Ace",
            toIdentity: "Updated Ace",
          },
        },
      ];
      const identAdjusted = applyCorrectionsToTableEvents(identEvents, corrections);
      expect(identAdjusted[0]!.payload.fromCardId).toBe("CUSTOM");
      expect(identAdjusted[0]!.payload.fromName).toBe("Custom Promo");
      expect(identAdjusted[0]!.payload.fromIdentity).toBe("Custom Promo");
      const identRows = formatPlayByPlayRows(identEvents, corrections);
      expect(identRows[0]!.subtitle).toBe("Updated from Custom Promo");

      // Bounded event ring preserves the latest evicted table.layout without duplicating or retaining stale initial layouts.
      const mkEv = (seq: number, kind: TableEventV2["kind"], payload: Record<string, unknown> = {}): TableEventV2 => ({
        schemaVersion: 2,
        sessionId: "studio-abc-1",
        epoch: 1,
        seq,
        frame: seq,
        tMs: seq * 100,
        kind,
        payload,
      });
      const base = [
        mkEv(1, "table.layout", { layout: { layout: "unset" } }),
        mkEv(2, "card.entered", { cardId: "C1", name: "One" }),
        mkEv(3, "table.layout", { layout: { layout: "2p_lr" } }),
        mkEv(4, "card.entered", { cardId: "C2", name: "Two" }),
      ];
      const capped = appendBoundedTableEvents(
        base,
        [mkEv(5, "card.turned", { cardId: "C2", name: "Two" }), mkEv(6, "card.left", { cardId: "C2", name: "Two" })],
        3,
      );
      // seq 3 (2p_lr) is evicted past tail [5, 6] and must be re-prepended instead of seq 1 (unset).
      expect(capped.map((e) => e.seq)).toEqual([3, 5, 6]);
      expect(capped[0]!.payload).toEqual({ layout: { layout: "2p_lr" } });
      expect(capped.filter((e) => e.kind === "table.layout")).toHaveLength(1);

      // When the retained tail already starts with a table.layout, no duplicate layout is prepended.
      const noDup = appendBoundedTableEvents(
        [mkEv(1, "table.layout", { layout: { layout: "unset" } }), mkEv(2, "table.reset", {})],
        [mkEv(3, "table.layout", { layout: { layout: "2p_tb" } }), mkEv(4, "card.entered", {}), mkEv(5, "card.left", {})],
        3,
      );
      expect(noDup.map((e) => e.seq)).toEqual([3, 4, 5]);
    });

    it("computes real Play-by-Play events and seat labels from recorded sample replays", () => {
      const replay = {
        game: "riftbound",
        durationSec: 6.0,
        frameWidth: 1280,
        frameHeight: 720,
        artTemplate: null,
        externalIds: new Map<string, Record<string, string>>(),
        thumbs: new Map<string, string>(),
        appearances: [],
        frames: [
          {
            t: 0.02,
            boxes: [
              {
                quad: [
                  [0.18, 0.22],
                  [0.26, 0.22],
                  [0.26, 0.36],
                  [0.18, 0.36],
                ] as const,
                state: "lock" as const,
                cardId: "OGN-089",
                name: "Mind Rune",
                confidencePct: 92,
                tiltDeg: 2,
              },
              {
                quad: [
                  [0.64, 0.22],
                  [0.72, 0.22],
                  [0.72, 0.36],
                  [0.64, 0.36],
                ] as const,
                state: "lock" as const,
                cardId: "UNL-053",
                name: "Scuttle Crab",
                confidencePct: 84,
                tiltDeg: 1,
              },
            ],
            hands: [],
          },
          {
            t: 1.02,
            boxes: [
              {
                quad: [
                  [0.18, 0.22],
                  [0.26, 0.22],
                  [0.26, 0.36],
                  [0.18, 0.36],
                ] as const,
                state: "lock" as const,
                cardId: "OGN-089",
                name: "Mind Rune",
                confidencePct: 92,
                tiltDeg: 2,
              },
              {
                quad: [
                  [0.64, 0.22],
                  [0.72, 0.22],
                  [0.72, 0.36],
                  [0.64, 0.36],
                ] as const,
                state: "lock" as const,
                cardId: "UNL-053",
                name: "Scuttle Crab",
                confidencePct: 84,
                tiltDeg: 1,
              },
              {
                quad: [
                  [0.18, 0.72],
                  [0.26, 0.72],
                  [0.26, 0.86],
                  [0.18, 0.86],
                ] as const,
                state: "lock" as const,
                cardId: "OGN-114",
                name: "Progress Day",
                confidencePct: 86,
                tiltDeg: 2,
              },
            ],
            hands: [
              [
                [0.16, 0.54],
                [0.28, 0.54],
                [0.28, 0.71],
                [0.16, 0.71],
              ] as const,
            ],
          },
        ],
      };

      const unsetOut = computeRecordedPlayByPlay(replay, "unset");
      expect(unsetOut.sessionId).toBe("sample-riftbound-unset");
      expect(unsetOut.events.some((e) => e.kind === "table.layout")).toBe(true);
      expect(unsetOut.events.filter((e) => e.kind === "card.entered")).toHaveLength(3);
      const unsetRows = formatPlayByPlayRows(unsetOut.events, new Map(), "unset");
      expect(unsetRows).toHaveLength(3);
      expect(unsetRows[2]!.title).toBe("Progress Day");
      expect(unsetRows[2]!.subtitle).toContain("from hand");
      expect(unsetRows[0]!.subtitle).not.toContain("Seat ");

      const lrOut = computeRecordedPlayByPlay(replay, "2p_lr");
      expect(lrOut.sessionId).toBe("sample-riftbound-2p_lr");
      const lrRows = formatPlayByPlayRows(lrOut.events, new Map(), "2p_lr");
      expect(lrRows).toHaveLength(3);
      expect(lrRows[0]!.subtitle).toContain("Seat A");
      expect(lrRows[1]!.subtitle).toContain("Seat B");
      expect(lrRows[2]!.subtitle).toContain("Seat A");
      expect(lrRows[2]!.subtitle).toContain("from hand");

      // Suspect HUD overlays must never be assigned a seat, and explicit payload.seat overrides inferred seat.
      const hudAndExplicitRows = formatPlayByPlayRows(
        [
          {
            schemaVersion: 2,
            sessionId: "sample-hud",
            epoch: 1,
            seq: 2,
            frame: 0,
            tMs: 20,
            kind: "card.entered",
            payload: {
              cardId: "VEN-068",
              name: "Jayce",
              center: [0.91, 0.8],
              seat: null,
              suspectOverlay: true,
            },
          },
          {
            schemaVersion: 2,
            sessionId: "sample-hud",
            epoch: 1,
            seq: 3,
            frame: 0,
            tMs: 40,
            kind: "card.entered",
            payload: {
              cardId: "OGN-089",
              name: "Mind Rune",
              center: [0.2, 0.5],
              seat: "B",
            },
          },
        ],
        new Map(),
        "2p_lr",
      );
      expect(hudAndExplicitRows[0]!.subtitle).toBe("Entered table");
      expect(hudAndExplicitRows[1]!.subtitle).toBe("Seat B");

      // Hand pixel boxes forwarded into BoardGraph defer confirming a newly covered card until uncovered,
      // and clear left/right card orientations produce a real 2p_lr layoutSuggestion when layout is unset.
      const lrCard = (cx: number, cy: number, side: "left" | "right", id: string, name: string) => {
        // 90 deg (top edge along right, facing right -> Seat A) vs -90 deg (top edge along left, facing left -> Seat B)
        const hw = 0.045;
        const hh = 0.055;
        const quad =
          side === "left"
            ? ([
                [cx + hw, cy - hh],
                [cx + hw, cy + hh],
                [cx - hw, cy + hh],
                [cx - hw, cy - hh],
              ] as const)
            : ([
                [cx - hw, cy + hh],
                [cx - hw, cy - hh],
                [cx + hw, cy - hh],
                [cx + hw, cy + hh],
              ] as const);
        return { quad, state: "lock" as const, cardId: id, name, confidencePct: 92, tiltDeg: 0 };
      };
      const baseSix = [
        lrCard(0.18, 0.2, "left", "L-1", "Left One"),
        lrCard(0.18, 0.5, "left", "L-2", "Left Two"),
        lrCard(0.18, 0.8, "left", "L-3", "Left Three"),
        lrCard(0.82, 0.2, "right", "R-1", "Right One"),
        lrCard(0.82, 0.5, "right", "R-2", "Right Two"),
        lrCard(0.82, 0.8, "right", "R-3", "Right Three"),
      ];
      const coveredCard = lrCard(0.35, 0.5, "left", "L-COV", "Covered Card");
      const suggestReplay = {
        ...replay,
        frames: [
          {
            t: 0.0,
            boxes: [...baseSix, coveredCard],
            hands: [
              [
                [0.29, 0.42],
                [0.41, 0.42],
                [0.41, 0.58],
                [0.29, 0.58],
              ] as const,
            ],
          },
          { t: 0.5, boxes: baseSix, hands: [] },
          { t: 1.0, boxes: baseSix, hands: [] },
        ],
      };
      const suggestOut = computeRecordedPlayByPlay(suggestReplay, "unset");
      expect(suggestOut.layoutSuggestion?.layout).toBe("2p_lr");
      // Covered Card only appeared fully under a hand on frame 0 so BoardGraph must not confirm it.
      expect(suggestOut.events.some((e) => e.payload.cardId === "L-COV")).toBe(false);
    });
  });

  describe("creator VOD fast scan and export helpers", () => {
    const mkApp = (cardId: string, name: string | null, tFirstSec: number, sightings = 3) => ({
      cardId,
      name,
      tFirstSec,
      tLastSec: tFirstSec + 2,
      sightings,
      bestScore: 0.9,
      box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      boxes: [{ tSec: tFirstSec, box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }, score: 0.9 }],
      active: false,
    });

    it("enforces YouTube's 0:00 start and >=10s chapter spacing and merges nearby cards", () => {
      const apps = [
        mkApp("C-1", "Calm Rune", 0.1),
        mkApp("C-2", "Mind Rune", 0.4),
        mkApp("C-3", "Seal of Insight", 4.2), // < 10s from 0:00 -> folds into opening chapter
        mkApp("C-4", "Progress Day", 11.4), // >= 10s -> starts 0:11 chapter
        mkApp("C-5", "Treasure Hoard", 15.8), // < 10s from 0:11 -> folds into 0:11 chapter
        mkApp("C-6", "Ornn, Fire Below the Mountain", 25.0), // >= 10s from 0:11 -> starts 0:25 chapter
        mkApp("C-7", "Jayce, Brilliant Inventor", 28.1), // folds into 0:25
        mkApp("C-8", "Patched Porobot", 29.0), // folds into 0:25
        mkApp("C-9", "Scuttle Crab", 31.2), // 4th card in 0:25 chapter -> (+1 more)
      ];
      const res = formatYoutubeChapters(apps);
      expect(res.validYoutubeChapters).toBe(true);
      expect(res.fallbackUsed).toBe(false);
      expect(res.chapterCount).toBe(3);
      expect(res.lineCount).toBe(3);
      const lines = res.text.split("\n");
      expect(lines[0]).toBe("0:00 Opening board: Calm Rune, Mind Rune, Seal of Insight");
      expect(lines[1]).toBe("0:11 Progress Day, Treasure Hoard");
      expect(lines[2]).toBe("0:25 Ornn, Fire Below the Mountain, Jayce, Brilliant Inventor, Patched Porobot (+1 more)");
    });

    it("enforces exact 10s chapter boundaries, deduplicates post-sanitization, ignores NaN, and folds short trailing chapters", () => {
      // Exact 10s boundary for first card AND exact 10s gap between chapters must start new chapters.
      const exactBoundary = [
        mkApp("C-1", "First Ten", 10.0),
        mkApp("C-2", "Second Twenty", 20.0),
      ];
      const exactRes = formatYoutubeChapters(exactBoundary, { durationSec: 30 });
      expect(exactRes.validYoutubeChapters).toBe(true);
      expect(exactRes.text).toBe("0:00 Match start\n0:10 First Ten\n0:20 Second Twenty");

      // Post-sanitization duplicates inside one chapter collapse to one name; NaN timestamps are skipped.
      const dupAndNan = [
        mkApp("C-1", "Seal of Insight", 0.1),
        mkApp("C-2", "Seal of\u202E Insight", 4.0),
        mkApp("C-3", "   ", 10.0), // falls back to cardId C-3
        mkApp("C-4", "Bad Time", Number.NaN),
        mkApp("C-5", "Third Chapter", 20.0),
      ];
      const dupRes = formatYoutubeChapters(dupAndNan);
      expect(dupRes.validYoutubeChapters).toBe(true);
      expect(dupRes.text).toBe("0:00 Seal of Insight\n0:10 C-3\n0:20 Third Chapter");

      // Trailing chapter < 10s before durationSec folds into the previous chapter.
      const shortTail = formatYoutubeChapters(
        [
          mkApp("C-1", "Alpha", 0.2),
          mkApp("C-2", "Beta", 10.0),
          mkApp("C-3", "Gamma", 20.0),
          mkApp("C-4", "Late Card", 32.0),
        ],
        { durationSec: 36 },
      );
      expect(shortTail.validYoutubeChapters).toBe(true);
      expect(shortTail.chapterCount).toBe(3);
      expect(shortTail.text).toBe("0:00 Alpha\n0:10 Beta\n0:20 Gamma, Late Card");

      // Fallback on short clip also strips control/bidi characters.
      const shortDirty = formatYoutubeChapters([
        mkApp("C-1", "Dirty\u202E\nName", 0.2),
        mkApp("C-2", "Other", 2.0),
      ]);
      expect(shortDirty.fallbackUsed).toBe(true);
      expect(shortDirty.text).toBe("0:00 Dirty Name\n0:02 Other");
    });

    it("prepends 0:00 Match start when the first card appears at or after 10s", () => {
      const apps = [
        mkApp("C-1", "Lightning Bolt", 12.2),
        mkApp("C-2", "Sol Ring", 26.8),
      ];
      const res = formatYoutubeChapters(apps);
      expect(res.validYoutubeChapters).toBe(true);
      expect(res.chapterCount).toBe(3);
      expect(res.text).toBe("0:00 Match start\n0:12 Lightning Bolt\n0:26 Sol Ring");
    });

    it("falls back to clickable description timestamps on short clips with <3 10s-spaced chapters", () => {
      const shortClipApps = [
        mkApp("C-1", "Jayce, Brilliant Inventor", 0.2),
        mkApp("C-2", "Mind Rune", 0.4),
        mkApp("C-3", "Forgotten Monument", 1.5),
        mkApp("C-4", "Progress Day", 6.2),
      ];
      const res = formatYoutubeChapters(shortClipApps);
      expect(res.validYoutubeChapters).toBe(false);
      expect(res.fallbackUsed).toBe(true);
      expect(res.chapterCount).toBe(1);
      expect(res.text).toBe(formatYoutubeTimestamps(shortClipApps));
      expect(res.lineCount).toBe(3);
    });

    it("handles empty appearances and strips control/bidi characters in chapter titles", () => {
      expect(formatYoutubeChapters([])).toEqual({
        text: "",
        lineCount: 0,
        chapterCount: 0,
        validYoutubeChapters: false,
        fallbackUsed: false,
      });
      const dirty = [
        mkApp("C-1", "Alpha\u202E\nCard", 0.2),
        mkApp("C-2", "Beta\x00Card", 12.0),
        mkApp("C-3", "Gamma Card", 24.0),
      ];
      const res = formatYoutubeChapters(dirty);
      expect(res.validYoutubeChapters).toBe(true);
      expect(res.text).toBe("0:00 Alpha Card\n0:12 BetaCard\n0:24 Gamma Card");
    });

    it("formats plain-text decklist deduplicated by card name (including post-sanitization) and sorted alphabetically", () => {
      const apps = [
        mkApp("OGN-120", "Seal of Insight", 1.0, 2),
        mkApp("OGN-120A", "Seal of\u202E Insight", 5.0, 4),
        mkApp("VEN-068A", "Jayce, Brilliant Inventor", 0.2, 6),
        mkApp("OGN-042", "Calm\u202ERune\n", 0.4, 3),
      ];
      expect(formatPlainDecklistText(apps)).toBe(
        "1 CalmRune\n1 Jayce, Brilliant Inventor\n1 Seal of Insight",
      );
      expect(formatPlainDecklistText([])).toBe("");
    });

    it("computes adaptive fast-scan plans and respects exact tier boundaries, frame caps, and invalid durations", () => {
      expect(computeFastScanPlan(0)).toBeNull();
      expect(computeFastScanPlan(0.49)).toBeNull();
      expect(computeFastScanPlan(Number.NaN)).toBeNull();
      expect(computeFastScanPlan(Number.POSITIVE_INFINITY)).toBeNull();

      // Exact boundary tiers: 0.5s, 120s (still 1.0s), 1200s (still 2.0s), >1200s (3.0s).
      const minPlan = computeFastScanPlan(0.5);
      expect(minPlan).not.toBeNull();
      expect(minPlan!.stepSec).toBe(1.0);
      expect(minPlan!.totalFrames).toBe(1);
      expect(computeFastScanPlan(120)!.stepSec).toBe(1.0);
      expect(computeFastScanPlan(120.1)!.stepSec).toBe(2.0);
      expect(computeFastScanPlan(1200)!.stepSec).toBe(2.0);
      expect(computeFastScanPlan(1200.1)!.stepSec).toBe(3.0);

      const shortPlan = computeFastScanPlan(30);
      expect(shortPlan).not.toBeNull();
      expect(shortPlan!.stepSec).toBe(1.0);
      expect(shortPlan!.timestamps[0]).toBe(0);
      expect(shortPlan!.timestamps[shortPlan!.timestamps.length - 1]).toBeLessThanOrEqual(29.9);
      expect(shortPlan!.totalFrames).toBe(30);
      expect(shortPlan!.truncated).toBe(false);

      const tenMinPlan = computeFastScanPlan(600);
      expect(tenMinPlan!.stepSec).toBe(2.0);
      expect(tenMinPlan!.totalFrames).toBe(300);
      expect(tenMinPlan!.truncated).toBe(false);

      const fortyMinPlan = computeFastScanPlan(2400);
      expect(fortyMinPlan!.stepSec).toBe(3.0);
      expect(fortyMinPlan!.totalFrames).toBe(800);
      expect(fortyMinPlan!.truncated).toBe(false);

      const cappedPlan = computeFastScanPlan(2400, { maxFrames: 50 });
      expect(cappedPlan!.totalFrames).toBe(50);
      expect(cappedPlan!.truncated).toBe(true);
    });

    it("formats fast-scan progress with speed multiplier and ETA safely", () => {
      const start = formatFastScanProgress({
        doneFrames: 0,
        totalFrames: 300,
        currentSec: 0,
        durationSec: 600,
        uniqueCards: 0,
        elapsedMs: 0,
      });
      expect(start.pct).toBe(0);
      expect(start.speedLabel).toBeNull();
      expect(start.etaLabel).toBeNull();
      expect(start.statusLine).toBe("Scanning 0:00 / 10:00 · 0 cards");

      // Single frame or elapsedMs < 250 suppresses noisy early speed/ETA estimates.
      const singleFrame = formatFastScanProgress({
        doneFrames: 1,
        totalFrames: 300,
        currentSec: 2,
        durationSec: 600,
        uniqueCards: 2,
        elapsedMs: 500,
      });
      expect(singleFrame.speedLabel).toBeNull();
      expect(singleFrame.etaLabel).toBeNull();

      const tooFast = formatFastScanProgress({
        doneFrames: 2,
        totalFrames: 300,
        currentSec: 4,
        durationSec: 600,
        uniqueCards: 2,
        elapsedMs: 249,
      });
      expect(tooFast.speedLabel).toBeNull();
      expect(tooFast.etaLabel).toBeNull();

      const mid = formatFastScanProgress({
        doneFrames: 150,
        totalFrames: 300,
        currentSec: 300,
        durationSec: 600,
        uniqueCards: 18,
        elapsedMs: 40000,
      });
      expect(mid.pct).toBe(50);
      expect(mid.speedLabel).toBe("7.5×");
      expect(mid.etaLabel).toBe("~40s left");
      expect(mid.statusLine).toBe("Scanning 5:00 / 10:00 · 18 cards · 7.5× · ~40s left");

      const longEta = formatFastScanProgress({
        doneFrames: 10,
        totalFrames: 300,
        currentSec: 20,
        durationSec: 600,
        uniqueCards: 1,
        elapsedMs: 5000,
      });
      expect(longEta.etaLabel).toBe("~2m 25s left");
      expect(longEta.statusLine).toContain("1 card ·");
    });
  });
});
