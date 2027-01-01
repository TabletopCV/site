// SPDX-License-Identifier: Apache-2.0
// Typed message contract between Studio UI (`studio.ts`) and its dedicated Web Worker (`studio-worker.ts`).

import type {
  CardAppearance,
  ExecutionProvider,
  PackArtTemplate,
  PackCardFormat,
  Quad,
} from "@tabletopcv/core";
import type { LayoutSuggestion, TableEventV2 } from "@tabletopcv/core/experimental";

export type StudioTableLayout = "unset" | "2p_lr" | "2p_tb" | "2p_lr_upright" | "solo";

export type RemoteGameKey =
  | "riftbound"
  | "pokemon"
  | "mtg"
  | "lorcana"
  | "onepiece"
  | "yugioh";

export type EngineTarget =
  | { readonly kind: "remote"; readonly key: RemoteGameKey }
  | { readonly kind: "built" }
  | { readonly kind: "local-pack" };

export interface EngineSummary {
  readonly key: string;
  readonly label: string;
  readonly cardCount: number;
  readonly ep: ExecutionProvider;
}

export interface EngineMetadata extends EngineSummary {
  readonly artTemplate: PackArtTemplate | null;
  readonly namesEntries: readonly (readonly [string, string])[];
  readonly externalIdsEntries: readonly (readonly [string, Record<string, string>])[];
}

export interface BoostSummary {
  readonly totalLines: number;
  readonly matchedLines: number;
  readonly boostedCount: number;
}

export interface WorkerStageBox {
  readonly quad: Quad;
  readonly state: "lock" | "rot" | "hold" | "hand";
  readonly cardId: string | null;
  readonly name: string | null;
  readonly confidenceLabel: string;
  readonly confidencePct?: number | null;
  readonly metaLine: string;
  readonly tiltDeg: number;
}

export interface BuildPackItemMeta {
  readonly id: string;
  readonly name: string;
  readonly externalIds?: Record<string, string>;
}

export interface BuildPackSpec {
  readonly packId: string;
  readonly displayName: string;
  readonly shortName: string;
  readonly cardFormat: PackCardFormat;
  readonly twitchCategories: readonly string[];
}

export type MainToWorkerMessage =
  | {
      readonly type: "ensureEngine";
      readonly requestId: number;
      readonly sessionToken: number;
      readonly target: EngineTarget;
      readonly boostLines: readonly string[];
    }
  | {
      readonly type: "registerLocalPack";
      readonly requestId: number;
      readonly sessionToken: number;
      readonly manifestRaw: Record<string, unknown>;
      readonly catBytes: ArrayBuffer;
      readonly bankBytes: ArrayBuffer;
      readonly spatialBytes?: ArrayBuffer;
      readonly boostLines: readonly string[];
    }
  | {
      readonly type: "setBoost";
      readonly requestId: number;
      readonly sessionToken: number;
      readonly boostLines: readonly string[];
    }
  | {
      readonly type: "setTableLayout";
      readonly requestId: number;
      readonly sessionToken: number;
      readonly layout: StudioTableLayout;
    }
  | {
      readonly type: "analyzeImage";
      readonly requestId: number;
      readonly sessionToken: number;
      readonly target: EngineTarget;
      readonly width: number;
      readonly height: number;
      readonly rgba: ArrayBuffer;
      readonly boostLines: readonly string[];
    }
  | {
      readonly type: "pushFrame";
      readonly requestId: number;
      readonly sessionToken: number;
      readonly target: EngineTarget;
      readonly width: number;
      readonly height: number;
      readonly rgba: ArrayBuffer;
      readonly tSec: number;
      readonly boostLines: readonly string[];
      readonly tableLayout?: StudioTableLayout;
    }
  | {
      readonly type: "resetScanner";
      readonly sessionToken: number;
      readonly clearEngine?: boolean;
    }
  | {
      readonly type: "buildPackStart";
      readonly requestId: number;
      readonly buildToken: number;
      readonly spec: BuildPackSpec;
      readonly itemsMeta: readonly BuildPackItemMeta[];
    }
  | {
      readonly type: "buildPackPixels";
      readonly buildToken: number;
      readonly index: number;
      readonly width: number;
      readonly height: number;
      readonly rgba: ArrayBuffer;
    }
  | {
      readonly type: "buildPackPixelError";
      readonly buildToken: number;
      readonly index: number;
      readonly message: string;
    }
  | {
      readonly type: "buildPackCancel";
      readonly buildToken: number;
    }
  | {
      readonly type: "buildHostedZip";
      readonly requestId: number;
      readonly baseUrl: string;
      readonly artUrlTemplate?: string;
      readonly artAttribution?: string;
    }
  | {
      readonly type: "release";
    };

export type WorkerToMainMessage =
  | {
      readonly type: "progress";
      readonly requestId: number;
      readonly sessionToken: number;
      readonly message: string;
      readonly loadedBytes?: number;
      readonly totalBytes?: number;
    }
  | {
      readonly type: "engineReady";
      readonly requestId: number;
      readonly sessionToken: number;
      readonly metadata: EngineMetadata;
      readonly boost: BoostSummary;
    }
  | {
      readonly type: "boostResult";
      readonly requestId: number;
      readonly sessionToken: number;
      readonly boost: BoostSummary;
    }
  | {
      readonly type: "tableLayoutResult";
      readonly requestId: number;
      readonly sessionToken: number;
      readonly layout: StudioTableLayout;
      readonly tableSessionId: string | null;
      readonly newTableEvents: readonly TableEventV2[];
      readonly layoutSuggestion: LayoutSuggestion | null;
    }
  | {
      readonly type: "packRegistered";
      readonly requestId: number;
      readonly sessionToken: number;
      readonly label: string;
      readonly packId: string;
      readonly cardCount: number;
      readonly metadata: EngineMetadata;
    }
  | {
      readonly type: "imageResult";
      readonly requestId: number;
      readonly sessionToken: number;
      readonly summary: EngineSummary;
      readonly metadata?: EngineMetadata;
      readonly stageBoxes: readonly WorkerStageBox[];
      readonly frameWidth: number;
      readonly frameHeight: number;
      readonly analyzeMs: number;
      readonly hits: number;
      readonly boost: BoostSummary;
    }
  | {
      readonly type: "frameResult";
      readonly requestId: number;
      readonly sessionToken: number;
      readonly summary: EngineSummary;
      readonly metadata?: EngineMetadata;
      readonly analysisUpdated: boolean;
      readonly stageBoxes: readonly WorkerStageBox[] | null;
      readonly frameWidth: number;
      readonly frameHeight: number;
      readonly appearances: readonly CardAppearance[];
      readonly analyzeMs: number | null;
      readonly boost: BoostSummary;
      readonly tableSessionId: string;
      readonly tableLayout: StudioTableLayout;
      readonly newTableEvents: readonly TableEventV2[];
      readonly layoutSuggestion: LayoutSuggestion | null;
    }
  | {
      readonly type: "stale";
      readonly requestId: number;
      readonly sessionToken: number;
    }
  | {
      readonly type: "error";
      readonly requestId: number;
      readonly sessionToken: number;
      readonly message: string;
    }
  | {
      readonly type: "buildPackNeedPixels";
      readonly buildToken: number;
      readonly index: number;
    }
  | {
      readonly type: "buildPackStatus";
      readonly buildToken: number;
      readonly message: string;
    }
  | {
      readonly type: "buildPackProgress";
      readonly buildToken: number;
      readonly done: number;
      readonly total: number;
      readonly elapsedMs: number;
      readonly ep: ExecutionProvider;
    }
  | {
      readonly type: "buildPackDone";
      readonly requestId: number;
      readonly buildToken: number;
      readonly packId: string;
      readonly displayName: string;
      readonly cardCount: number;
      readonly bankSize: number;
      readonly spatialSize: number | null;
      readonly fileCount: 3 | 4;
      readonly sha256: string;
      readonly metadata: EngineMetadata;
      readonly zipBytes: ArrayBuffer;
    }
  | {
      readonly type: "buildPackCancelled";
      readonly requestId: number;
      readonly buildToken: number;
    }
  | {
      readonly type: "buildPackError";
      readonly requestId: number;
      readonly buildToken: number;
      readonly message: string;
    }
  | {
      readonly type: "hostedZipDone";
      readonly requestId: number;
      readonly packId: string;
      readonly manifestUrl: string;
      readonly fileCount: 3 | 4;
      readonly zipBytes: ArrayBuffer;
    }
  | {
      readonly type: "hostedZipError";
      readonly requestId: number;
      readonly message: string;
    };
