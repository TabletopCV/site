// SPDX-License-Identifier: Apache-2.0
// Build the complete https://tabletop.cv Cloudflare Workers Static Assets bundle into `dist/`:
//   /             - TabletopCV showcase landing page (`public/`, Holo Violet + Rose brand palette)
//   /packs/       - Portable Game Pack v1 directory & 1-command CLI workflow (`public/packs/`)
//   /packs/toy/   - Verified Apache-2.0 synthetic Toy Game Pack v1 derived from `--toy` (CORS `*`)
//   /privacy/     - Privacy policy for tabletop.cv and the local-only Chrome extension (`public/privacy/`)
//   /docs/        - Native static docs compiled from `docs/*.md` with build-time Mermaid SVGs & search
//   /brand.css    - Shared brand tokens, self-hosted variable @font-face rules, and top nav bar
//   /fonts/*      - Self-hosted Latin variable .woff2 fonts (Bricolage Grotesque, Inter, Martian Mono)
//   /studio/      - Unified Studio: instant sample stage, replay timeline, webcam & Pack v1 builder
//   /inspect/     - Hosted Vision Debug Inspector (4-corner quads, hands, BoardGraph, local spatial)
//   /media/*      - Optional deploy-time real match stills, card art thumbs, and 0:36 Hero Reel (--media)
//   /lib/         - Shared ONNX Runtime Web JS loader (and <=25 MiB binaries)
//   /_chunks/     - <14 MiB chunks + manifest for >25 MiB `ort-wasm-simd-threaded.jsep.wasm`
//                   streamed as a single byte-identical `application/wasm` response by `worker/index.ts`
//   /notices.txt  - Generated third-party license notices (ORT + Google + long.js + SIL OFL 1.1 fonts)
//   /favicon.svg  - Generated lock-on brand mark (no non-banner .svg committed in git)
//   /og-image.png - Generated 1200x630 Open Graph card via @resvg/resvg-wasm (no .png in git)
//
// Usage:
//   node scripts/build.mjs [--toy DIR] [--toolkit-dir DIR] [--media DIR] [--out dist]

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildDocs, ensureToolkitDocs } from "./docs-build.mjs";
import { noticesFor } from "./notices.mjs";

const scriptDir = fileURLToPath(new URL(".", import.meta.url));
const siteRoot = dirname(scriptDir);
const publicDir = join(siteRoot, "public");
const inspectDir = join(siteRoot, "inspect");

const REPOSITORY_URL = "https://github.com/TabletopCV/tabletopcv";
const TOY_SITE = "games/toy/";
const DEMO_V020_PAGE = "https://huggingface.co/ryangdev/tabletopcv-demo-v020";
const DEMO_V020_REVISION = "12628bdd2afaabbb43f75ffc53c80ad9a2af3928";
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TOY_HOW = "python tests/test_browser_fixtures.py --demo FOLDER (run from the toolkit repository's root) writes it";
const SYNTHETIC_PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
const SYNTHETIC_WEBM_HEADER = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

// Cloudflare Workers Static Assets hard limit is 25 MiB per file; split above 20 MiB to keep margin.
export const CLOUDFLARE_MAX_ASSET_BYTES = 25 * 1024 * 1024;
const SPLIT_THRESHOLD_BYTES = 20 * 1024 * 1024;
const MAX_CHUNK_BYTES = 14 * 1024 * 1024;

const TOY_PACK_BASE_URL = "https://tabletop.cv/packs/toy/";
const UNIVERSAL_MODEL_PROFILE = "universal-v0.24";
const UNIVERSAL_RECOGNIZER_ID = "universal-dinov2-s-spatial";
const UNIVERSAL_DIM = 256;
const CVBANK_V1_MAGIC = Buffer.from([0x43, 0x56, 0x42, 0x41, 0x4e, 0x4b, 0x00, 0x01]);
const FP16_ONE = 0x3c00;

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="TabletopCV"><title>TabletopCV</title><rect width="64" height="64" rx="14" fill="#14121B"/><path d="M22 12 48 17 43 53 14 46Z" fill="#C4B5FD" stroke="#C4B5FD" stroke-width="5" stroke-linejoin="round"/><g fill="#F7F4FA" stroke="#14121B" stroke-width="2.5"><circle cx="22" cy="12" r="5"/><circle cx="48" cy="17" r="5"/><circle cx="43" cy="53" r="5"/><circle cx="14" cy="46" r="5"/></g></svg>\n`;

const FONT_ASSETS = [
  {
    pkg: "@fontsource-variable/bricolage-grotesque",
    label: "Bricolage Grotesque (Variable, SIL OFL 1.1)",
    file: "bricolage-grotesque-latin-opsz-normal.woff2",
  },
  {
    pkg: "@fontsource-variable/inter",
    label: "Inter (Variable, SIL OFL 1.1)",
    file: "inter-latin-wght-normal.woff2",
  },
  {
    pkg: "@fontsource-variable/martian-mono",
    label: "Martian Mono (Variable, SIL OFL 1.1)",
    file: "martian-mono-latin-wght-normal.woff2",
  },
];

let resvgInitPromise = null;

function adaptiveBrandHeader(activeRoute, repoUrl) {
  const studioCurrent = activeRoute === "studio" ? ' aria-current="page"' : "";
  const packsCurrent = activeRoute === "packs" ? ' aria-current="page"' : "";
  return `<header class="tcv-header">
  <div class="tcv-header-inner">
    <a class="tcv-brand" href="/" aria-label="TabletopCV home">
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <rect class="tcv-mark-tile" width="64" height="64" rx="14" fill="#14121B"/>
        <path d="M22 12 48 17 43 53 14 46Z" fill="#C4B5FD" stroke="#C4B5FD" stroke-width="5" stroke-linejoin="round"/>
        <g fill="#F7F4FA" stroke="#14121B" stroke-width="2.5">
          <circle cx="22" cy="12" r="5"/><circle cx="48" cy="17" r="5"/><circle cx="43" cy="53" r="5"/><circle cx="14" cy="46" r="5"/>
        </g>
      </svg>
      <span>tabletop<i class="tcv-node" aria-hidden="true"></i>cv</span>
    </a>
    <nav class="tcv-nav" aria-label="Primary">
      <a href="/studio/"${studioCurrent}>Studio</a>
      <a href="/packs/"${packsCurrent}>Packs</a>
      <a href="/docs/">Docs</a>
      <a class="tcv-nav-gh" href="${repoUrl}" target="_blank" rel="noopener noreferrer">GitHub</a>
      <button type="button" class="tcv-theme-toggle" id="theme-toggle">
        <span class="theme-opt-dark">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>
          <span class="visually-hidden">Switch to dark theme</span>
        </span>
        <span class="theme-opt-light">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"/></svg>
          <span class="visually-hidden">Switch to light theme</span>
        </span>
      </button>
    </nav>
  </div>
</header>`;
}

function adaptiveInspectFooter(repoUrl, version) {
  return `<footer class="site-footer">
  <div class="footer-row">
    <nav class="footer-map" aria-label="Footer">
      <p><b>Use it</b><a href="/studio/">Studio</a><a href="/packs/">Game packs</a><a href="/packs/#extension">Chrome extension</a></p>
      <p><b>Run it</b><a href="/docs/bridge/">OBS bridge</a><a href="/docs/serve/">Local API</a><a href="https://github.com/TabletopCV/tabletopcv/tree/main/browser" target="_blank" rel="noopener noreferrer">Browser SDK</a><a href="/inspect/" aria-current="page">Vision debugger</a></p>
      <p><b>Project</b><a href="/docs/">Docs</a><a href="${escapeAttr(repoUrl)}" target="_blank" rel="noopener noreferrer">GitHub</a><a href="https://discord.gg/dsmmyU6RTG" target="_blank" rel="noopener noreferrer">Discord</a><a href="https://pypi.org/project/tabletopcv/" target="_blank" rel="noopener noreferrer">PyPI (v${escapeAttr(version)})</a><a href="https://www.npmjs.com/package/@tabletopcv/core" target="_blank" rel="noopener noreferrer">npm (@tabletopcv/core)</a><a href="/privacy/">Privacy</a><a href="/notices.txt">Third-party notices</a><a href="mailto:support@tabletop.cv">support@tabletop.cv</a></p>
    </nav>
    <p class="footer-note">
      Apache-2.0 open source. Independent fan and developer toolkit; not endorsed by Wizards
      of the Coast, The Pokémon Company, Konami, Bandai, Ravensburger, Disney, Riot Games, or
      Bushiroad.
    </p>
  </div>
</footer>`;
}

function replaceOnce(html, needle, replacement, label) {
  const idx = html.indexOf(needle);
  if (idx < 0 || html.indexOf(needle, idx + 1) >= 0) {
    throw new Error(`${label}: expected exactly one occurrence of ${JSON.stringify(needle)}`);
  }
  return html.slice(0, idx) + replacement + html.slice(idx + needle.length);
}

function escapeAttr(text) {
  return text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function walkFiles(dir) {
  const out = [];
  const visit = (cur) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) visit(full);
      else out.push({ full, rel: relative(dir, full).split(sep).join("/"), bytes: statSync(full).size });
    }
  };
  visit(dir);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

function buildOgSvg() {
  // Reuse the exact Bricolage Grotesque vector glyph paths from .github/banner.svg so og-image.png
  // renders crisply on every OS with loadSystemFonts: false and zero committed binary assets.
  const banner = readFileSync(join(siteRoot, ".github", "banner.svg"), "utf-8");
  const pathTags = banner.match(/<path transform="translate\((?:150 176|458\.758 176|66 240)\)[^>]+\/>/g);
  if (!pathTags || pathTags.length !== 3) {
    throw new Error(".github/banner.svg: expected 3 vector typography paths for og-image.png generation");
  }
  const [wordLeft, wordRight, tagline] = pathTags;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<defs>
<radialGradient id="og-violet" cx="560" cy="40" r="480" gradientUnits="userSpaceOnUse">
  <stop offset="0" stop-color="#A78BFA" stop-opacity="0.38"/><stop offset="1" stop-color="#A78BFA" stop-opacity="0"/>
</radialGradient>
<radialGradient id="og-rose" cx="30" cy="600" r="440" gradientUnits="userSpaceOnUse">
  <stop offset="0" stop-color="#FF6B9D" stop-opacity="0.26"/><stop offset="1" stop-color="#FF6B9D" stop-opacity="0"/>
</radialGradient>
<pattern id="og-hatch" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">
  <rect width="10" height="10" fill="#08070C" fill-opacity="0.55"/>
  <rect width="3.5" height="10" fill="#FF6B9D" fill-opacity="0.58"/>
</pattern>
</defs>
<rect width="1200" height="630" fill="#0E0D14"/>
<g fill="none" stroke="#F7F4FA" stroke-opacity="0.08" stroke-width="1.5">
  <rect x="615" y="64" width="540" height="502" rx="22"/>
  <path d="M615 470H1155"/>
</g>
<path d="M0 0H602L546 630H0Z" fill="#F7F4FA"/>
<path d="M0 0H602L546 630H0Z" fill="url(#og-violet)"/>
<path d="M0 0H602L546 630H0Z" fill="url(#og-rose)"/>

<!-- Left paper typography: brand mark + wordmark + tagline (exact vector outlines) -->
<g transform="translate(0 126)">
  <g transform="translate(64 124)">
    <rect width="64" height="64" rx="14" fill="#14121B"/>
    <path d="M22 12 48 17 43 53 14 46Z" fill="#C4B5FD" stroke="#C4B5FD" stroke-width="5" stroke-linejoin="round"/>
    <g fill="#F7F4FA" stroke="#14121B" stroke-width="2.5">
      <circle cx="22" cy="12" r="5"/><circle cx="48" cy="17" r="5"/><circle cx="43" cy="53" r="5"/><circle cx="14" cy="46" r="5"/>
    </g>
  </g>
  ${wordLeft}
  <circle cx="443.8" cy="167.5" r="8.5" fill="#C4B5FD" stroke="#14121B" stroke-width="3.5"/>
  ${wordRight}
  ${tagline}
</g>

<!-- Right dark camera stage: 3 tilted cards with 4-corner quads, heavy top edge, and hand hatch -->
<g transform="translate(18 118) scale(0.92)">
  <g transform="translate(742 222) rotate(-8)">
    <rect x="-71.5" y="-100" width="143" height="200" rx="7" fill="#ECE6F2"/>
    <rect x="-62.5" y="-91" width="125" height="182" rx="3" fill="none" stroke="#14121B" stroke-opacity="0.22" stroke-width="1.5"/>
    <circle cx="0" cy="-22" r="34" fill="#14121B" fill-opacity="0.78"/>
    <rect x="-50" y="38" width="100" height="7" rx="3.5" fill="#14121B" fill-opacity="0.5"/>
    <rect x="-50" y="54" width="64" height="7" rx="3.5" fill="#14121B" fill-opacity="0.28"/>
  </g>
  <g transform="translate(918 238) rotate(3)">
    <rect x="-71.5" y="-100" width="143" height="200" rx="7" fill="#ECE6F2"/>
    <rect x="-62.5" y="-91" width="125" height="182" rx="3" fill="none" stroke="#14121B" stroke-opacity="0.22" stroke-width="1.5"/>
    <path d="M-44 14 0 -62 44 14Z" fill="#14121B" fill-opacity="0.78"/>
    <rect x="-50" y="38" width="100" height="7" rx="3.5" fill="#14121B" fill-opacity="0.5"/>
    <rect x="-50" y="54" width="64" height="7" rx="3.5" fill="#14121B" fill-opacity="0.28"/>
  </g>
  <g transform="translate(1112 196) rotate(6)">
    <rect x="-100" y="-71.5" width="200" height="143" rx="7" fill="#ECE6F2"/>
    <rect x="-91" y="-62.5" width="182" height="125" rx="3" fill="none" stroke="#14121B" stroke-opacity="0.22" stroke-width="1.5"/>
    <rect x="-78" y="-46" width="92" height="13" rx="2" fill="#14121B" fill-opacity="0.78"/>
    <rect x="-78" y="-23" width="92" height="13" rx="2" fill="#14121B" fill-opacity="0.78"/>
    <rect x="-78" y="0" width="92" height="13" rx="2" fill="#14121B" fill-opacity="0.78"/>
    <rect x="-78" y="23" width="92" height="13" rx="2" fill="#14121B" fill-opacity="0.78"/>
    <rect x="32" y="-44" width="46" height="7" rx="3.5" fill="#14121B" fill-opacity="0.5"/>
    <rect x="32" y="-28" width="30" height="7" rx="3.5" fill="#14121B" fill-opacity="0.28"/>
  </g>
  <!-- Lock Violet quad -->
  <polygon points="657.3,132.9 798.9,113.0 826.7,311.1 685.1,331.0" fill="none" stroke="#08070C" stroke-opacity="0.78" stroke-width="8" stroke-linejoin="round"/>
  <polygon points="657.3,132.9 798.9,113.0 826.7,311.1 685.1,331.0" fill="#C4B5FD" fill-opacity="0.12" stroke="#C4B5FD" stroke-width="3.5" stroke-linejoin="round"/>
  <line x1="657.3" y1="132.9" x2="798.9" y2="113.0" stroke="#C4B5FD" stroke-width="7.5" stroke-linecap="round"/>
  <g fill="#C4B5FD" stroke="#0E0D14" stroke-width="2.5">
    <circle cx="657.3" cy="132.9" r="6"/><circle cx="798.9" cy="113.0" r="6"/><circle cx="826.7" cy="311.1" r="6"/><circle cx="685.1" cy="331.0" r="6"/>
  </g>
  <!-- Hold Rose dashed quad + hand hatch -->
  <polygon points="851.8,134.4 994.6,141.9 984.2,341.6 841.4,334.1" fill="none" stroke="#08070C" stroke-opacity="0.78" stroke-width="8" stroke-linejoin="round"/>
  <polygon points="851.8,134.4 994.6,141.9 984.2,341.6 841.4,334.1" fill="#FF6B9D" fill-opacity="0.12" stroke="#FF6B9D" stroke-width="3.5" stroke-linejoin="round" stroke-dasharray="10 6"/>
  <line x1="851.8" y1="134.4" x2="994.6" y2="141.9" stroke="#FF6B9D" stroke-width="7.5" stroke-linecap="round"/>
  <g fill="#FF6B9D" stroke="#0E0D14" stroke-width="2.5">
    <circle cx="851.8" cy="134.4" r="6"/><circle cx="994.6" cy="141.9" r="6"/><circle cx="984.2" cy="341.6" r="6"/><circle cx="841.4" cy="334.1" r="6"/>
  </g>
  <polygon points="948,262 1054,250 1094,560 962,560" fill="url(#og-hatch)" stroke="#FF6B9D" stroke-width="2.5" stroke-dasharray="6 6"/>
  <!-- Rotated Cyan quad -->
  <polygon points="1020.0,114.4 1218.9,135.3 1204.0,277.6 1005.1,256.7" fill="none" stroke="#08070C" stroke-opacity="0.78" stroke-width="8" stroke-linejoin="round"/>
  <polygon points="1020.0,114.4 1218.9,135.3 1204.0,277.6 1005.1,256.7" fill="#5CE1E6" fill-opacity="0.12" stroke="#5CE1E6" stroke-width="3.5" stroke-linejoin="round"/>
  <line x1="1218.9" y1="135.3" x2="1204.0" y2="277.6" stroke="#5CE1E6" stroke-width="7.5" stroke-linecap="round"/>
  <g fill="#5CE1E6" stroke="#0E0D14" stroke-width="2.5">
    <circle cx="1020.0" cy="114.4" r="6"/><circle cx="1218.9" cy="135.3" r="6"/><circle cx="1204.0" cy="277.6" r="6"/><circle cx="1005.1" cy="256.7" r="6"/>
  </g>
</g>
</svg>`;
}

async function renderOgPng(browserRequire) {
  const resvgPkgDir = dirname(browserRequire.resolve("@resvg/resvg-wasm"));
  const { initWasm, Resvg } = await import(pathToFileURL(join(resvgPkgDir, "index.mjs")).href);
  if (!resvgInitPromise) {
    resvgInitPromise = initWasm(readFileSync(join(resvgPkgDir, "index_bg.wasm")));
  }
  await resvgInitPromise;
  const rendered = new Resvg(buildOgSvg(), {
    fitTo: { mode: "width", value: 1200 },
    font: { loadSystemFonts: false },
  }).render();
  return rendered.asPng();
}

function copySafeMediaFile(mediaRoot, relPath, outMediaDir) {
  if (typeof relPath !== "string" || relPath.trim() === "") {
    throw new Error(`Invalid media path: ${JSON.stringify(relPath)}`);
  }
  const cleanRel = relPath.replace(/^\/+/, "");
  const srcFull = resolve(mediaRoot, cleanRel);
  const resolvedRoot = resolve(mediaRoot);
  if (!(srcFull === resolvedRoot || srcFull.startsWith(resolvedRoot + sep))) {
    throw new Error(`Media path escapes --media directory: ${relPath}`);
  }
  if (!existsSync(srcFull)) {
    throw new Error(`Missing media asset referenced by manifest.json: ${srcFull}`);
  }
  const dstFull = join(outMediaDir, cleanRel);
  mkdirSync(dirname(dstFull), { recursive: true });
  copyFileSync(srcFull, dstFull);
  return `/media/${cleanRel.split(sep).join("/")}`;
}

export function bundleDeployMedia(mediaDir, out) {
  const manifestPath = join(mediaDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`--media ${mediaDir}: missing manifest.json`);
  }
  const raw = JSON.parse(readFileSync(manifestPath, "utf-8"));
  if (!raw || !Array.isArray(raw.games) || raw.games.length === 0) {
    throw new Error(`--media ${mediaDir}: manifest.json must include a non-empty games[] array`);
  }

  const outMediaDir = join(out, "media");
  mkdirSync(outMediaDir, { recursive: true });

  const rewritten = {
    ...(raw.reel ? { reel: copySafeMediaFile(mediaDir, raw.reel, outMediaDir) } : {}),
    ...(raw.reelPoster ? { reelPoster: copySafeMediaFile(mediaDir, raw.reelPoster, outMediaDir) } : {}),
    ...(raw.walkthrough ? { walkthrough: copySafeMediaFile(mediaDir, raw.walkthrough, outMediaDir) } : {}),
    ...(raw.walkthroughPoster ? { walkthroughPoster: copySafeMediaFile(mediaDir, raw.walkthroughPoster, outMediaDir) } : {}),
    ...(raw.extensionWalkthrough
      ? {
          extensionWalkthrough: copySafeMediaFile(mediaDir, raw.extensionWalkthrough, outMediaDir),
          ...(raw.extensionWalkthroughPoster
            ? { extensionWalkthroughPoster: copySafeMediaFile(mediaDir, raw.extensionWalkthroughPoster, outMediaDir) }
            : {}),
        }
      : {}),
    ...(raw.bridgeDeskPreview ? { bridgeDeskPreview: copySafeMediaFile(mediaDir, raw.bridgeDeskPreview, outMediaDir) } : {}),
    defaultGame: typeof raw.defaultGame === "string" ? raw.defaultGame : raw.games[0].id,
    games: raw.games.map((game) => {
      const still = copySafeMediaFile(mediaDir, game.still, outMediaDir);
      const sampleClip = game.sampleClip ? copySafeMediaFile(mediaDir, game.sampleClip, outMediaDir) : null;
      const sampleReplay = game.sampleReplay ? copySafeMediaFile(mediaDir, game.sampleReplay, outMediaDir) : null;
      if (sampleReplay) {
        const replaySrc = resolve(outMediaDir, sampleReplay.replace(/^\/media\//, ""));
        const replayJson = JSON.parse(readFileSync(replaySrc, "utf-8"));
        if (replayJson && typeof replayJson.thumbs === "object" && replayJson.thumbs !== null) {
          for (const relThumb of Object.values(replayJson.thumbs)) {
            if (typeof relThumb === "string" && relThumb.trim()) {
              copySafeMediaFile(mediaDir, relThumb.replace(/^\/media\//, ""), outMediaDir);
            }
          }
        }
      }
      const cards = (Array.isArray(game.cards) ? game.cards : []).map((card) => ({
        ...card,
        ...(card.thumb ? { thumb: copySafeMediaFile(mediaDir, card.thumb, outMediaDir) } : {}),
      }));
      return {
        ...game,
        still,
        ...(sampleClip ? { sampleClip } : {}),
        ...(sampleReplay ? { sampleReplay } : {}),
        cards,
      };
    }),
  };

  writeFileSync(join(outMediaDir, "manifest.json"), `${JSON.stringify(rewritten, null, 2)}\n`, "utf-8");

  const defaultGame = rewritten.games.find((g) => g.id === rewritten.defaultGame) ?? rewritten.games[0];
  const defaultCard = defaultGame.cards[defaultGame.defaultCard ?? 0] ?? defaultGame.cards[0] ?? null;

  const DEMO_GAME_MAP = [
    { manifestId: "riftbound", demoId: "riftbound", label: "Sample Riftbound match frame" },
    { manifestId: "onepiece", demoId: "one-piece", label: "Sample One Piece match frame" },
    { manifestId: "yugioh", demoId: "yugioh", label: "Sample Yu-Gi-Oh! match frame" },
  ];
  const demoSamples = {};
  for (const { manifestId, demoId, label } of DEMO_GAME_MAP) {
    const rawGame = raw.games.find((g) => g.id === manifestId);
    const rewrittenGame = rewritten.games.find((g) => g.id === manifestId);
    if (!rawGame || typeof rawGame.still !== "string") continue;
    const stillAbs = resolve(mediaDir, rawGame.still.replace(/^\/+/, ""));
    if (!existsSync(stillAbs)) continue;
    const thumbs = {};
    for (const card of rewrittenGame?.cards ?? []) {
      if (typeof card.cardId === "string" && typeof card.thumb === "string" && card.thumb.startsWith("/media/")) {
        thumbs[card.cardId] = card.thumb;
      }
    }
    demoSamples[demoId] = { file: stillAbs, label, thumbs };
  }
  const walkthroughMedia = rewritten.walkthrough
    ? { src: rewritten.walkthrough, poster: rewritten.walkthroughPoster ?? null }
    : null;
  const extensionWalkthroughMedia = rewritten.extensionWalkthrough
    ? { src: rewritten.extensionWalkthrough, poster: rewritten.extensionWalkthroughPoster ?? null }
    : null;
  const bridgeDeskPreview = rewritten.bridgeDeskPreview ?? null;
  return { rewritten, defaultGame, defaultCard, demoSamples, walkthroughMedia, extensionWalkthroughMedia, bridgeDeskPreview };
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function parseBinaryBankHeader(buf) {
  if (buf.byteLength < 12 || !buf.subarray(0, 8).equals(CVBANK_V1_MAGIC)) return null;
  const headerLen = buf.readUInt32LE(8);
  if (headerLen <= 0 || headerLen > buf.byteLength - 12) return null;
  try {
    const hdr = JSON.parse(buf.subarray(12, 12 + headerLen).toString("utf-8"));
    return hdr && typeof hdr === "object" && !Array.isArray(hdr) ? hdr : null;
  } catch {
    return null;
  }
}

function buildToyBinaryBank(cardIds, locale, dim = UNIVERSAL_DIM, modelName = UNIVERSAL_RECOGNIZER_ID) {
  const headerObj = {
    schemaVersion: 1,
    kind: "embedding-bank",
    game: "toy-game",
    locale,
    version: 1,
    model: modelName,
    dim,
    preprocessing: "dinov2_224",
    dtype: "fp16",
    cardCount: cardIds.length,
    entryCount: cardIds.length,
    cardIds,
  };
  const headerBytes = Buffer.from(JSON.stringify(headerObj), "utf-8");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(headerBytes.byteLength, 0);
  const payload = Buffer.alloc(cardIds.length * dim * 2);
  for (let i = 0; i < cardIds.length; i += 1) {
    // Deterministic unit-length fp16 basis vector per synthetic card.
    const axis = i % dim;
    payload.writeUInt16LE(FP16_ONE, (i * dim + axis) * 2);
  }
  return Buffer.concat([CVBANK_V1_MAGIC, lenBuf, headerBytes, payload]);
}

function assertSafePackBasename(name, label) {
  if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) || name.includes("..")) {
    throw new Error(`Invalid pack asset filename for ${label}: ${JSON.stringify(name)}`);
  }
  return name;
}

function buildHostedToyPack({ toy, toyPackDir = null, out }) {
  const toyPackOut = join(out, "packs", "toy");
  mkdirSync(toyPackOut, { recursive: true });

  if (toyPackDir) {
    const srcManifestPath = join(toyPackDir, "tabletopcv-pack.json");
    if (!existsSync(srcManifestPath)) {
      throw new Error(`--toy-pack ${toyPackDir}: missing tabletopcv-pack.json`);
    }
    const srcManifest = JSON.parse(readFileSync(srcManifestPath, "utf-8"));
    const catName = assertSafePackBasename(srcManifest.catalog?.path ?? "catalog.json", "catalog.path");
    const bankEntry = (srcManifest.banks ?? []).find((b) => b.modelProfile === UNIVERSAL_MODEL_PROFILE) ?? srcManifest.banks?.[0];
    if (!bankEntry) {
      throw new Error(`--toy-pack ${toyPackDir}: manifest has no banks[] entry`);
    }
    const bankName = assertSafePackBasename(bankEntry.path ?? "bank.bin", "banks[0].path");
    const catBuf = readFileSync(join(toyPackDir, catName));
    const bankBuf = readFileSync(join(toyPackDir, bankName));
    writeFileSync(join(toyPackOut, catName), catBuf);
    writeFileSync(join(toyPackOut, bankName), bankBuf);

    const emittedFiles = [catName, bankName, "tabletopcv-pack.json"];
    const remoteBank = {
      modelProfile: bankEntry.modelProfile,
      recognizerId: bankEntry.recognizerId,
      dim: bankEntry.dim,
      url: `${TOY_PACK_BASE_URL}${bankName}`,
      sha256: sha256Hex(bankBuf),
      bytes: bankBuf.byteLength,
      acceptTau: bankEntry.acceptTau,
      acceptDelta: bankEntry.acceptDelta,
      rotationRetry: bankEntry.rotationRetry ?? true,
    };
    const spatialCandidate = bankEntry.spatialPath ?? (typeof bankEntry.spatialUrl === "string" ? bankEntry.spatialUrl.split("/").pop() : null);
    if (spatialCandidate) {
      const spName = assertSafePackBasename(spatialCandidate, "banks[0].spatialPath");
      const spBuf = readFileSync(join(toyPackDir, spName));
      writeFileSync(join(toyPackOut, spName), spBuf);
      remoteBank.spatialUrl = `${TOY_PACK_BASE_URL}${spName}`;
      remoteBank.spatialSha256 = sha256Hex(spBuf);
      remoteBank.spatialBytes = spBuf.byteLength;
      emittedFiles.push(spName);
    }

    const remoteManifest = {
      schemaVersion: 1,
      packId: "toy-game",
      displayName: "Toy Card Game",
      shortName: "Toy Game",
      version: srcManifest.version || `1.0.0+${remoteBank.sha256.slice(0, 8)}`,
      cardFormat: srcManifest.cardFormat || "standard",
      languages: Array.isArray(srcManifest.languages) && srcManifest.languages.length > 0 ? srcManifest.languages : ["en"],
      catalog: {
        url: `${TOY_PACK_BASE_URL}${catName}`,
        sha256: sha256Hex(catBuf),
        bytes: catBuf.byteLength,
        ...(srcManifest.catalog?.cardCount ? { cardCount: srcManifest.catalog.cardCount } : {}),
      },
      banks: [remoteBank],
      art: { mode: "namesOnly" },
      streamMatchers: { twitchCategories: [], youtubeTitlePatterns: [] },
      homepage: "https://tabletop.cv/packs/",
      license: "Apache-2.0",
    };
    writeFileSync(join(toyPackOut, "tabletopcv-pack.json"), `${JSON.stringify(remoteManifest, null, 2)}\n`, "utf-8");
    return {
      manifestUrl: `${TOY_PACK_BASE_URL}tabletopcv-pack.json`,
      packId: remoteManifest.packId,
      cardCount: remoteManifest.catalog.cardCount ?? null,
      files: emittedFiles.sort(),
    };
  }

  // Derive strictly from `--toy` (release/catalog.json + optional universal v0.24 bank.bin/spatial.bin).
  const releaseDir = existsSync(join(toy, "release")) ? join(toy, "release") : toy;
  const srcCatalogPath = join(releaseDir, "catalog.json");
  if (!existsSync(srcCatalogPath)) {
    throw new Error(`--toy ${toy}: missing catalog.json under ${releaseDir}`);
  }
  const rawCat = JSON.parse(readFileSync(srcCatalogPath, "utf-8"));
  if (!rawCat || !Array.isArray(rawCat.cards) || rawCat.cards.length === 0) {
    throw new Error(`--toy ${toy}: catalog.json must contain a non-empty cards[] array`);
  }
  const locale = typeof rawCat.locale === "string" && rawCat.locale.trim() ? rawCat.locale.trim() : "en";
  const cleanCatalog = {
    game: "toy-game",
    locale,
    ...(rawCat.identity ? { identity: rawCat.identity } : {}),
    ...(rawCat.facets ? { facets: rawCat.facets } : {}),
    cards: rawCat.cards.map((card) => ({
      id: String(card.id),
      name: String(card.name),
      ...(card.kind !== undefined ? { kind: card.kind } : {}),
      printingOf: card.printingOf ?? null,
      art: null,
      ...(card.facets !== undefined ? { facets: card.facets } : {}),
      ...(card.extra !== undefined ? { extra: card.extra } : {}),
    })),
  };
  const cardIds = cleanCatalog.cards.map((c) => c.id);
  const catalogBuf = Buffer.from(`${JSON.stringify(cleanCatalog, null, 2)}\n`, "utf-8");
  const catalogSha = sha256Hex(catalogBuf);

  // Reuse an existing universal-v0.24 binary bank inside --toy/release/ if present; otherwise emit a
  // deterministic 256-d CVBANK v1 bank for the universal-v0.24 profile.
  let bankBuf = null;
  let recognizerId = UNIVERSAL_RECOGNIZER_ID;
  let spatialBuf = null;
  const candidateBankPath = join(releaseDir, "bank.bin");
  if (existsSync(candidateBankPath)) {
    const existing = readFileSync(candidateBankPath);
    const hdr = parseBinaryBankHeader(existing);
    if (hdr && hdr.dim === UNIVERSAL_DIM && (hdr.preprocessing === "dinov2_224" || hdr.preprocessing?.id === "dinov2_224")) {
      bankBuf = existing;
      if (typeof hdr.model === "string" && hdr.model.trim()) {
        recognizerId = hdr.model.trim();
      }
      const candidateSpatial = join(releaseDir, "spatial.bin");
      if (existsSync(candidateSpatial)) {
        spatialBuf = readFileSync(candidateSpatial);
      }
    }
  }
  if (!bankBuf) {
    bankBuf = buildToyBinaryBank(cardIds, locale, UNIVERSAL_DIM, recognizerId);
  }
  const bankSha = sha256Hex(bankBuf);

  let releaseId = bankSha.slice(0, 8);
  const releaseJsonPath = join(releaseDir, "release.json");
  if (existsSync(releaseJsonPath)) {
    try {
      const rel = JSON.parse(readFileSync(releaseJsonPath, "utf-8"));
      if (typeof rel?.id === "string" && /^[A-Za-z0-9]{4,16}$/.test(rel.id)) {
        releaseId = rel.id.slice(0, 8);
      }
    } catch {
      // Fall back to bank hash prefix.
    }
  }

  writeFileSync(join(toyPackOut, "catalog.json"), catalogBuf);
  writeFileSync(join(toyPackOut, "bank.bin"), bankBuf);
  const emittedFiles = ["bank.bin", "catalog.json", "tabletopcv-pack.json"];

  const bankEntry = {
    modelProfile: UNIVERSAL_MODEL_PROFILE,
    recognizerId,
    dim: UNIVERSAL_DIM,
    url: `${TOY_PACK_BASE_URL}bank.bin`,
    sha256: bankSha,
    bytes: bankBuf.byteLength,
    acceptTau: 0.56,
    acceptDelta: 0.05,
    rotationRetry: true,
  };
  if (spatialBuf) {
    writeFileSync(join(toyPackOut, "spatial.bin"), spatialBuf);
    bankEntry.spatialUrl = `${TOY_PACK_BASE_URL}spatial.bin`;
    bankEntry.spatialSha256 = sha256Hex(spatialBuf);
    bankEntry.spatialBytes = spatialBuf.byteLength;
    emittedFiles.push("spatial.bin");
  }

  const manifest = {
    schemaVersion: 1,
    packId: "toy-game",
    displayName: "Toy Card Game",
    shortName: "Toy Game",
    version: `1.0.0+${releaseId}`,
    cardFormat: "standard",
    languages: [locale],
    catalog: {
      url: `${TOY_PACK_BASE_URL}catalog.json`,
      sha256: catalogSha,
      bytes: catalogBuf.byteLength,
      cardCount: cardIds.length,
    },
    banks: [bankEntry],
    art: { mode: "namesOnly" },
    streamMatchers: {
      twitchCategories: [],
      youtubeTitlePatterns: [],
    },
    homepage: "https://tabletop.cv/packs/",
    license: "Apache-2.0",
  };
  writeFileSync(join(toyPackOut, "tabletopcv-pack.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");

  return {
    manifestUrl: `${TOY_PACK_BASE_URL}tabletopcv-pack.json`,
    packId: manifest.packId,
    cardCount: cardIds.length,
    files: emittedFiles.sort(),
  };
}

function pinnedPaths(document) {
  const found = [];
  const walk = (value) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) {
        if (key === "path" && typeof inner === "string") found.push(inner);
        else walk(inner);
      }
    }
  };
  walk(document);
  return found;
}

/**
 * Copy the toy game into a site: its release (release.json and the files it pins), the image of
 * each card its catalog names, table.png and table.webm. Nothing else of that folder is copied.
 * Returns the paths written, relative to the site.
 */
function copyToy(folder, out) {
  const need = (path, what) => {
    if (!existsSync(path)) throw new Error(`--toy ${folder}: no ${what} (${path}). ${TOY_HOW}`);
    return path;
  };
  const release = JSON.parse(readFileSync(need(join(folder, "release", "release.json"), "release/release.json"), "utf-8"));
  const target = join(out, ...TOY_SITE.split("/").filter(Boolean));
  mkdirSync(join(target, "release"), { recursive: true });
  mkdirSync(join(target, "images"), { recursive: true });
  const written = [];
  const copy = (from, ...to) => {
    copyFileSync(from, join(target, ...to));
    written.push(`${TOY_SITE}${to.join("/")}`);
  };
  copy(join(folder, "release", "release.json"), "release", "release.json");
  let catalog = null;
  for (const path of pinnedPaths(release)) {
    if (!PLAIN_NAME.test(path)) throw new Error(`--toy ${folder}: the release pins ${path}, which is not a plain file name beside it`);
    copy(need(join(folder, "release", path), `release/${path}`), "release", path);
    if (path === release.catalog?.path) catalog = JSON.parse(readFileSync(join(folder, "release", path), "utf-8"));
  }
  if (catalog?.game !== "toy") throw new Error(`--toy ${folder}: its release is not the toy game's (catalog game ${JSON.stringify(catalog?.game)}). ${TOY_HOW}`);
  for (const card of catalog.cards) {
    if (card.art === null || card.art === undefined) continue;
    if (!PLAIN_NAME.test(card.art) || !/\.png$/.test(card.art)) throw new Error(`--toy ${folder}: card ${card.id} names the image ${card.art}, not a plain .png name`);
    copy(need(join(folder, "art", card.art), `art/${card.art}`), "images", card.art);
  }
  copy(need(join(folder, "table.png"), "table.png"), "table.png");
  copy(need(join(folder, "table.webm"), "table.webm (it needs OpenCV when it is written)"), "table.webm");
  return written.sort();
}

function writeSyntheticToyDir(dir) {
  mkdirSync(join(dir, "release"), { recursive: true });
  mkdirSync(join(dir, "art"), { recursive: true });
  writeFileSync(join(dir, "art", "c1.png"), SYNTHETIC_PNG_1X1);
  writeFileSync(join(dir, "table.png"), SYNTHETIC_PNG_1X1);
  writeFileSync(join(dir, "table.webm"), SYNTHETIC_WEBM_HEADER);
  writeFileSync(join(dir, "release", "catalog.json"), JSON.stringify({ game: "toy", cards: [{ id: "T1", name: "One", art: "c1.png" }] }));
  writeFileSync(join(dir, "release", "detector.onnx"), "det");
  writeFileSync(join(dir, "release", "recognizer.onnx"), "rec");
  writeFileSync(join(dir, "release", "bank.json"), "{}");
  writeFileSync(join(dir, "release", "groups.json"), "{}");
  writeFileSync(
    join(dir, "release", "release.json"),
    JSON.stringify({
      detector: { path: "detector.onnx" },
      recognizer: { path: "recognizer.onnx" },
      bank: { path: "bank.json" },
      identity: { groups: { path: "groups.json" } },
      catalog: { path: "catalog.json" },
    }),
  );
  return dir;
}

export async function buildSite({
  toy = null,
  toyPack = null,
  toolkitDir = null,
  media = null,
  out = join(siteRoot, "dist"),
} = {}) {
  const localRequire = createRequire(import.meta.url);
  const { build } = localRequire("esbuild");
  const toolkitConfig = JSON.parse(readFileSync(join(siteRoot, "toolkit.json"), "utf-8"));
  const repoUrl = typeof toolkitConfig.repoUrl === "string" && toolkitConfig.repoUrl.trim()
    ? toolkitConfig.repoUrl.trim()
    : REPOSITORY_URL;
  const docsRoot = ensureToolkitDocs({
    toolkitDir,
    cacheDir: join(siteRoot, ".toolkit-docs-cache"),
    toolkitConfig,
  });

  let tempToyDir = null;
  const effectiveToy = toy ?? (() => {
    tempToyDir = mkdtempSync(join(tmpdir(), "tabletopcv-site-toy-"));
    return writeSyntheticToyDir(tempToyDir);
  })();

  try {
    rmSync(out, { recursive: true, force: true });
    mkdirSync(join(out, "lib"), { recursive: true });
    mkdirSync(join(out, "_chunks"), { recursive: true });
    mkdirSync(join(out, "fonts"), { recursive: true });
    mkdirSync(join(out, "packs"), { recursive: true });
    mkdirSync(join(out, "privacy"), { recursive: true });
    mkdirSync(join(out, "inspect"), { recursive: true });
    mkdirSync(join(out, "studio"), { recursive: true });

    // 1. Copy self-hosted variable Latin .woff2 fonts & collect SIL OFL 1.1 notices.
    const fontNotices = [];
    for (const font of FONT_ASSETS) {
      const pkgDir = dirname(localRequire.resolve(`${font.pkg}/package.json`));
      copyFileSync(join(pkgDir, "files", font.file), join(out, "fonts", font.file));
      const licenseText = readFileSync(join(pkgDir, "LICENSE"), "utf-8").trimEnd();
      fontNotices.push(`${"-".repeat(78)}\n${font.label}\nPackage: ${font.pkg}\n\n${licenseText}\n`);
    }

    // 2. Copy showcase landing page (/), /packs/, /privacy/, /docs/ assets, static asset _headers, shared brand.css, demo-hosted.css, theme scripts, favicon.svg, og-image.png, and notices.txt.
    for (const name of ["_headers", "brand.css", "site.css", "site.js", "docs.css", "docs.js", "demo-hosted.css", "theme-init.js", "theme-toggle.js"]) {
      copyFileSync(join(publicDir, name), join(out, name));
    }
    copyFileSync(join(publicDir, "privacy", "index.html"), join(out, "privacy", "index.html"));
    copyFileSync(join(publicDir, "studio", "index.html"), join(out, "studio", "index.html"));
    copyFileSync(join(publicDir, "studio", "studio.css"), join(out, "studio", "studio.css"));
    const toyPackResult = buildHostedToyPack({ toy: effectiveToy, toyPackDir: toyPack, out });

    const mediaBundle = media ? bundleDeployMedia(media, out) : null;
    let packsHtml = readFileSync(join(publicDir, "packs", "index.html"), "utf-8");
    const extWalkthrough = mediaBundle?.extensionWalkthroughMedia ?? null;
    if (extWalkthrough) {
      packsHtml = replaceOnce(
        packsHtml,
        "<!-- TABLETOPCV_EXTENSION_WALKTHROUGH_MEDIA -->",
        `<div class="path-video-wrap"><div class="tcv-video-shell"><video class="path-video" controls playsinline preload="metadata" width="1280" height="720"${extWalkthrough.poster ? ` poster="${escapeAttr(extWalkthrough.poster)}"` : ""} src="${escapeAttr(extWalkthrough.src)}"></video><button type="button" class="tcv-video-play" aria-label="Play Chrome extension walkthrough video"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg></button></div><p class="path-video-cap">Walkthrough: build a pack, upload the pack files, and share one install link.</p></div>`,
        "packs/index.html",
      );
    } else {
      packsHtml = replaceOnce(packsHtml, "            <!-- TABLETOPCV_EXTENSION_WALKTHROUGH_MEDIA -->\n", "", "packs/index.html");
    }
    writeFileSync(join(out, "packs", "index.html"), packsHtml, "utf-8");
    const docsResult = await buildDocs({
      docsRoot,
      version: toolkitConfig.version ?? "0.24.0",
      outDir: out,
      repoUrl,
    });

    let indexHtml = readFileSync(join(publicDir, "index.html"), "utf-8");
    const bridgeDeskFallback = `<pre class="run-bridge-cmd" tabindex="0"><code>tabletopcv bridge \\
  --weights ./weights \\
  --pack ./packs/my-game \\
  --camera 0 --fps 2.0</code></pre>`;
    if (mediaBundle) {
      const { defaultGame, defaultCard, bridgeDeskPreview } = mediaBundle;
      indexHtml = replaceOnce(
        indexHtml,
        "<!-- TABLETOPCV_MEDIA_META -->",
        '<meta name="tabletopcv-media" content="/media/manifest.json">',
        "index.html",
      );
      indexHtml = replaceOnce(
        indexHtml,
        '<div class="frame" id="stage-frame">',
        '<div class="frame" id="stage-frame" data-has-media="true">',
        "index.html",
      );
      const widthAttr = typeof defaultGame.width === "number" ? ` width="${defaultGame.width}"` : "";
      const heightAttr = typeof defaultGame.height === "number" ? ` height="${defaultGame.height}"` : "";
      indexHtml = replaceOnce(
        indexHtml,
        "<!-- TABLETOPCV_HERO_STILL -->",
        `<img class="stage-still" id="stage-still" src="${escapeAttr(defaultGame.still)}"${widthAttr}${heightAttr} fetchpriority="high" decoding="async" alt="${escapeAttr(`${defaultGame.label} real tabletop gameplay frame`)}">`,
        "index.html",
      );
      if (defaultCard?.landscape) {
        indexHtml = replaceOnce(
          indexHtml,
          '<div class="thumb" id="popout-thumb">',
          '<div class="thumb thumb--landscape" id="popout-thumb">',
          "index.html",
        );
      }
      indexHtml = replaceOnce(
        indexHtml,
        "<!-- TABLETOPCV_HERO_THUMB -->",
        defaultCard?.thumb
          ? `<img class="thumb-img" src="${escapeAttr(defaultCard.thumb)}" alt="${escapeAttr(`${defaultCard.name} (${defaultCard.cardId ?? ""})`.trim())}">`
          : "",
        "index.html",
      );
      indexHtml = replaceOnce(
        indexHtml,
        "<!-- TABLETOPCV_BRIDGE_PREVIEW -->",
        bridgeDeskPreview
          ? `<figure class="run-capture"><img src="${escapeAttr(bridgeDeskPreview)}" width="1280" height="720" loading="lazy" decoding="async" alt="TabletopCV Broadcast Desk showing a 16:9 live digital table view, locked and tapped cards, and an on-air spotlight card"></figure>`
          : bridgeDeskFallback,
        "index.html",
      );
    } else {
      indexHtml = replaceOnce(indexHtml, "  <!-- TABLETOPCV_MEDIA_META -->\n", "", "index.html");
      indexHtml = replaceOnce(indexHtml, "                <!-- TABLETOPCV_HERO_STILL -->\n", "", "index.html");
      indexHtml = replaceOnce(indexHtml, "                <!-- TABLETOPCV_HERO_THUMB -->\n", "", "index.html");
      indexHtml = replaceOnce(indexHtml, "          <!-- TABLETOPCV_BRIDGE_PREVIEW -->", `          ${bridgeDeskFallback}`, "index.html");
    }
    writeFileSync(join(out, "index.html"), indexHtml, "utf-8");
    writeFileSync(join(out, "favicon.svg"), FAVICON_SVG, "utf-8");
    writeFileSync(join(out, "og-image.png"), await renderOgPng(localRequire));
    writeFileSync(join(out, "notices.txt"), `${noticesFor(siteRoot).trimEnd()}\n\n${fontNotices.join("\n")}`, "utf-8");

    // 3. Bundle unified /studio/ and hosted /inspect/ (Vision Debug Inspector).
    //    Legacy /demo/* requests 301-redirect to /studio/ in worker/handler.ts.
    const demoSamples = mediaBundle?.demoSamples ?? {};
    const shared = {
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      minify: true,
      sourcemap: false,
      logLevel: "warning",
      legalComments: "linked",
    };
    await build({
      ...shared,
      entryPoints: { inspect: join(inspectDir, "inspect.ts") },
      outdir: join(out, "inspect"),
    });
    await build({
      ...shared,
      entryPoints: {
        studio: join(siteRoot, "studio", "studio.ts"),
        "studio-worker": join(siteRoot, "studio", "studio-worker.ts"),
      },
      outdir: join(out, "studio"),
    });
    for (const name of ["theme.css", "demo.css", "inspect.css"]) {
      copyFileSync(join(inspectDir, name), join(out, "inspect", name));
    }
    copyToy(effectiveToy, join(out, "inspect"));

    const demoV020Base = `${DEMO_V020_PAGE}/resolve/${DEMO_V020_REVISION}`;
    const inspectPresets = [
      {
        label: "RiftSight (Riftbound)",
        releaseUrl: `${demoV020Base}/riftbound-release.json`,
        spatialUrl: `${demoV020Base}/riftbound-spatial.json`,
        ...(demoSamples.riftbound ? { sampleFile: "/media/games/riftbound/still.webp", sampleName: "riftbound-still.webp" } : {}),
      },
      {
        label: "Kenbunshoku (One Piece Card Game)",
        releaseUrl: `${demoV020Base}/onepiece-release.json`,
        spatialUrl: `${demoV020Base}/onepiece-spatial.json`,
        ...(demoSamples["one-piece"] ? { sampleFile: "/media/games/onepiece/still.webp", sampleName: "onepiece-still.webp" } : {}),
      },
      {
        label: "DuelSight (Yu-Gi-Oh!)",
        releaseUrl: `${demoV020Base}/yugioh-release.json`,
        spatialUrl: `${demoV020Base}/yugioh-spatial.json`,
        ...(demoSamples.yugioh ? { sampleFile: "/media/games/yugioh/still.webp", sampleName: "yugioh-still.webp" } : {}),
      },
      ...(toy
        ? [
            {
              label: "Toy game (practice)",
              releaseUrl: "/inspect/games/toy/release/release.json",
              imagesBase: "/inspect/games/toy/images/",
              sampleFile: "/inspect/games/toy/table.png",
              sampleName: "table.png",
            },
          ]
        : []),
    ];
    let inspectHtml = readFileSync(join(inspectDir, "inspect.html"), "utf-8");
    inspectHtml = replaceOnce(
      inspectHtml,
      '<meta name="color-scheme" content="dark">',
      '<meta name="color-scheme" content="light dark">\n<script src="/theme-init.js"></script>',
      "inspect/index.html",
    );
    inspectHtml = replaceOnce(
      inspectHtml,
      "<title>Vision Debug Inspector | TabletopCV</title>",
      `<meta name="tabletopcv-inspect-presets" content="${escapeAttr(JSON.stringify(inspectPresets))}">\n<title>Vision Debug Inspector | TabletopCV</title>`,
      "inspect/index.html",
    );
    inspectHtml = replaceOnce(
      inspectHtml,
      '<link rel="icon" href="data:,">\n<link rel="stylesheet" href="theme.css">\n<link rel="stylesheet" href="demo.css">\n<link rel="stylesheet" href="inspect.css">',
      '<link rel="icon" href="/favicon.svg" type="image/svg+xml">\n<link rel="stylesheet" href="/brand.css">\n<link rel="stylesheet" href="theme.css">\n<link rel="stylesheet" href="demo.css">\n<link rel="stylesheet" href="inspect.css">\n<link rel="stylesheet" href="/demo-hosted.css">',
      "inspect/index.html",
    );
    inspectHtml = replaceOnce(
      inspectHtml,
      '<body class="inspector-body">\n<header class="page-head">',
      `<body class="inspector-body">\n${adaptiveBrandHeader("inspect", repoUrl)}\n<header class="page-head">`,
      "inspect/index.html",
    );
    inspectHtml = replaceOnce(
      inspectHtml,
      "Inspect raw detector boxes, exact ONNX input crops, Top-5 bank matches, allowlist boost deltas, spatial patch scores, and explicit rejection reasons. Local developer tool only.",
      "Inspect 4-corner card quads, hand occlusion boxes, persistent board tracks, rectified crops, and Top-5 bank matches. Runs 100% in your browser. Nothing is uploaded.",
      "inspect/index.html",
    );
    inspectHtml = replaceOnce(
      inspectHtml,
      `<span class="page-links">\n    <a class="quiet" href="./">Demo page</a>\n    <a class="quiet" href="score.html">Scoring page</a>\n  </span>`,
      `<span class="page-links">\n    <a class="quiet" href="/studio/">Studio</a>\n    <a class="quiet" href="/notices.txt">Third-party notices</a>\n  </span>`,
      "inspect/index.html",
    );
    inspectHtml = replaceOnce(
      inspectHtml,
      '<script type="module" src="inspect.js"></script>',
      `${adaptiveInspectFooter(repoUrl, toolkitConfig.version ?? "0.24.0")}\n<script type="module" src="/theme-toggle.js"></script>\n<script type="module" src="inspect.js"></script>`,
      "inspect/index.html",
    );
    writeFileSync(join(out, "inspect", "index.html"), inspectHtml, "utf-8");

    // 4. Ship shared ONNX Runtime Web JSEP assets under /lib/, chunking >20 MiB WASM binaries
    //    into <14 MiB static parts so every uploaded file stays strictly under Cloudflare's 25 MiB cap.
    const ortDist = dirname(localRequire.resolve("onnxruntime-web"));
    const ortLibFiles = ["ort-wasm-simd-threaded.jsep.mjs", "ort-wasm-simd-threaded.jsep.wasm"];
    const chunkManifest = {};

    for (const name of ortLibFiles) {
      const srcPath = join(ortDist, name);
      const size = statSync(srcPath).size;
      if (name.endsWith(".wasm") && size > SPLIT_THRESHOLD_BYTES) {
        const body = readFileSync(srcPath);
        const sha256 = createHash("sha256").update(body).digest("hex");
        const parts = [];
        let offset = 0;
        let idx = 0;
        while (offset < body.length) {
          const end = Math.min(body.length, offset + MAX_CHUNK_BYTES);
          const partName = `${name}.part${idx}`;
          writeFileSync(join(out, "_chunks", partName), body.subarray(offset, end));
          parts.push(`/_chunks/${partName}`);
          offset = end;
          idx += 1;
        }
        const entry = {
          contentType: "application/wasm",
          totalBytes: body.length,
          sha256,
          parts,
        };
        chunkManifest[`/lib/${name}`] = entry;
      } else {
        copyFileSync(srcPath, join(out, "lib", name));
      }
    }

    writeFileSync(join(out, "_chunks", "manifest.json"), `${JSON.stringify(chunkManifest, null, 2)}\n`, "utf-8");

    // 5. Enforce Cloudflare Workers Static Assets 25 MiB per-file limit across the entire output tree.
    const allFiles = walkFiles(out);
    const oversized = allFiles.filter((f) => f.bytes >= CLOUDFLARE_MAX_ASSET_BYTES);
    if (oversized.length > 0) {
      throw new Error(
        `Cloudflare 25 MiB asset limit exceeded: ${oversized.map((f) => `${f.rel} (${(f.bytes / 1048576).toFixed(2)} MiB)`).join(", ")}`,
      );
    }

    return { out, files: allFiles, chunkManifest, docs: docsResult, toyPack: toyPackResult };
  } finally {
    if (tempToyDir) {
      rmSync(tempToyDir, { recursive: true, force: true });
    }
  }
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "--toy" && argv[i + 1]) args.toy = argv[++i];
    else if (tok === "--toy-pack" && argv[i + 1]) args.toyPack = argv[++i];
    else if (tok === "--toolkit-dir" && argv[i + 1]) args.toolkitDir = argv[++i];
    else if (tok === "--media" && argv[i + 1]) args.media = argv[++i];
    else if (tok === "--out" && argv[i + 1]) args.out = argv[++i];
    else throw new Error(`Unknown or incomplete argument: ${tok}`);
  }
  return args;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = parseArgs(process.argv.slice(2));
  const result = await buildSite(args);
  const maxFile = result.files.reduce((best, cur) => (cur.bytes > best.bytes ? cur : best), { rel: "", bytes: 0 });
  const chunked = Object.keys(result.chunkManifest);
  console.log(
    `Built tabletop.cv site in ${result.out}: ${result.files.length} files, largest asset ${maxFile.rel} (${(maxFile.bytes / 1048576).toFixed(2)} MiB < 25 MiB cap); chunked WASM routes: ${chunked.join(", ") || "none"}`,
  );
}
