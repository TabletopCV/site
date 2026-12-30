<!-- SPDX-License-Identifier: Apache-2.0 -->

# TabletopCV Site

Standalone Cloudflare Workers Static Assets repository for [https://tabletop.cv](https://tabletop.cv).

Serves:

- `/` Showcase landing page (`public/`)
- `/studio/` Browser-local Analyze Workbench and Game Pack v1 builder (`studio/`, `public/studio/`)
- `/inspect/` Hosted Vision Debug Inspector (`inspect/`)
- `/packs/` Portable Game Pack v1 directory and generated `/packs/toy/` reference pack
- `/docs/` Static docs compiled at build time from `TabletopCV/tabletopcv` `docs/*.md` (`toolkit.json`)
- `/privacy/` Privacy policy (`public/privacy/`)
- `/lib/` and `/_chunks/` Shared ONNX Runtime Web JSEP loader with streaming WASM reassembly (`worker/`)

All inference runs client-side via `@tabletopcv/core` (`0.24.0`) and `onnxruntime-web` (`1.29.0`). No binary media, card artwork, or model weights are committed to this repository.

## Requirements

- Node.js `>=22`
- Git (used by `npm run build` to sparse-checkout pinned toolkit docs when `--toolkit-dir` is not supplied)

## Local development and checks

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

`npm run build` reads `toolkit.json`, caches a shallow sparse checkout of the pinned toolkit ref under `.toolkit-docs-cache/`, synthesizes a minimal practice pack for offline/CI builds when `--toy` is omitted (omitting the toy preset from `/inspect/`), and writes the built site to `dist/`.

To build offline using a local toolkit checkout:

```sh
node scripts/build.mjs --toolkit-dir ../tabletopcv --out dist
```

## Full deploy build (with real media and toy fixture)

```sh
node scripts/build.mjs \
  --toy /tmp/tabletopcv-toy \
  --toolkit-dir /path/to/tabletopcv \
  --media /path/to/site-media \
  --out dist
```

## Preview deploy and production promotion

Upload a preview version without changing live traffic:

```sh
npx wrangler versions upload --preview-alias <name>
```

Verify the preview URL (non-canonical hosts send `X-Robots-Tag: noindex, nofollow`), then promote the verified version to production:

```sh
npx wrangler versions deploy <version-id>@100
```

## Verification scripts

```sh
npm run test:e2e -- --dist dist --chrome /path/to/chrome --weights /path/to/weights
npm run qa -- --dist dist --chrome /path/to/chrome --out /tmp/tabletopcv-site-qa
```

## License

Apache License 2.0. See [LICENSE](LICENSE). Generated third-party notices (ONNX Runtime Web and self-hosted SIL OFL 1.1 fonts) are emitted at `/notices.txt` during build.
