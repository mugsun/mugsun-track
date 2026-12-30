<div align="center">
  <a href="https://mugsun.com/en/track/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://mugsun.com/logo-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="https://mugsun.com/logo.svg" />
      <img src="https://mugsun.com/logo.svg" alt="Mugsun" width="220" />
    </picture>
  </a>

  <h1>@mugsun/track-web</h1>

  <p><strong>Lightweight, privacy-first Web Analytics, Error Tracking, Web Vitals &amp; Session Replay SDK in TypeScript — ~7.4 KB gzip core, lazy-loaded rrweb replay, Vue 3 plugin, zero third-party SaaS lock-in.</strong></p>

  <p>
    <a href="https://www.npmjs.com/package/@mugsun/track-web"><img src="https://img.shields.io/npm/v/%40mugsun/track-web?style=flat-square&logo=npm&logoColor=white&color=cb3837" alt="npm" /></a>
    <a href="https://github.com/mugsun/mugsun-track/releases/latest"><img src="https://img.shields.io/github/v/release/mugsun/mugsun-track?style=flat-square&color=1d84ff" alt="Release" /></a>
    <a href="https://github.com/mugsun/mugsun-track/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/mugsun/mugsun-track/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" /></a>
    <a href="https://github.com/mugsun/mugsun-track/actions/workflows/security.yml"><img src="https://img.shields.io/github/actions/workflow/status/mugsun/mugsun-track/security.yml?branch=main&style=flat-square&label=Security" alt="Security" /></a>
    <img src="https://img.shields.io/badge/core-~7.4KB%20gzip-0ea5e9?style=flat-square" alt="core ~7.4KB gzip" />
    <a href="./LICENSE"><img src="https://img.shields.io/github/license/mugsun/mugsun-track?style=flat-square&color=2ea44f" alt="License: MIT" /></a>
  </p>

  <p>
    <a href="./README.md">简体中文</a> · <strong>English</strong>
    &nbsp;&nbsp;|&nbsp;&nbsp;
    <a href="https://mugsun.com/en/track/">Docs</a> ·
    <a href="https://demo.mugsun.com">Live Demo</a> ·
    <a href="#30-second-quick-start">Quick Start</a> ·
    <a href="https://mugsun.com/en/track/plugins">Plugins</a> ·
    <a href="https://mugsun.com/en/track/privacy">Privacy</a> ·
    <a href="https://gitee.com/mugsun/mugsun-track">Gitee Mirror</a> ·
    <a href="./CHANGELOG.md">Changelog</a>
  </p>
</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://mugsun.com/screenshots/track/track-replay-dark-en.png" />
    <source media="(prefers-color-scheme: light)" srcset="https://mugsun.com/readme/track-replay-en.png" />
    <img src="https://mugsun.com/readme/track-replay-en.png" alt="Session Replay in the Mugsun Admin Console" width="100%" />
  </picture>
</p>

Every event, Web Vital, JavaScript exception, and replay chunk ships straight to your self-hosted [mugsun-boot](https://github.com/mugsun/mugsun-boot) backend and lands in a dedicated `mugsun_track` database — zero third-party SaaS telemetry.

## 30-Second Quick Start

```bash
pnpm add @mugsun/track-web
```

```ts
import { createTracker } from '@mugsun/track-web'

const track = createTracker({
  endpoint: 'https://your-host', // your mugsun-boot backend origin (no path suffix)
  appKey: '<your-app-key>', // created under Tracking > Integration in the admin console
  release: '1.0.0' // optional: app release version for filtering error issues
})

// Page views, clicks, element exposure, Web Vitals & JS errors are tracked automatically
track.track('button_click', { sku: 'sku-1001' })
```

Link signed-in users and diagnose setup right in the browser console:

```ts
track.identify(user.id) // after sign-in
track.reset() // after sign-out

// Inspects options, remote config, and backend reachability item by item
const report = await track.selfCheck()
console.table(report.items)
```

### Vue 3 Integration

```ts
import MugsunTrack from '@mugsun/track-web/vue'

app.use(router)
app.use(MugsunTrack, {
  endpoint: 'https://your-host',
  appKey: '<your-app-key>',
  router,
  release: '1.0.0'
})
```

Passing `router` automatically aggregates page views by route pattern (e.g. `/order/:id`) and chains into `app.config.errorHandler` to capture Vue component exceptions. Use `$track` and `v-track` directives directly in templates:

```vue
<button v-track:click="'buy_click'">Buy Now</button>
<div v-track:exposure="{ event: 'banner_view', props: { slot: 'hero' } }">Banner</div>
```

<details>
<summary>Opt-in Session Replay (lazy-loaded rrweb) &amp; API Monitoring</summary>

```ts
import { createTracker, defaultPlugins, apiMonitorPlugin } from '@mugsun/track-web'
import { replayPlugin } from '@mugsun/track-web/replay'

const track = createTracker({
  endpoint: 'https://your-host',
  appKey: '<your-app-key>',
  release: '1.0.0',
  plugins: [...defaultPlugins(), apiMonitorPlugin(), replayPlugin()]
})
```

`rrweb` is loaded via dynamic `import('rrweb')` only when replay is enabled for an active session, keeping initial bundles slim. Whenever a `$error` occurs, the in-memory ring buffer automatically force-uploads the pre-error session context.

</details>

See [First Event](https://mugsun.com/en/track/first-event) and [Install & Setup](https://mugsun.com/en/track/install) for the full walkthrough and option reference.

## Plugin Architecture & Features

The SDK is built around composable `TrackPlugin` units: 6 default-on plugins work out of the box, and 4 opt-in plugins register only when you need them. Sample rates, mask selectors, visual tracking rules, and feature toggles for registered plugins can be tuned remotely from the admin console via `GET /track/config` with no frontend redeploy.

| Plugin | Default | Remote Control | What It Captures |
| --- | --- | --- | --- |
| `pageviewPlugin` | On | Sample rate | Initial loads and SPA route transitions (raw URL path + route pattern) |
| `pageleavePlugin` | On | Sample rate | Active time spent on each page |
| `autocapturePlugin` | On | Mask selectors | Button/link clicks and form submits (never captures input values) |
| `exposurePlugin` | On | Sample rate | `IntersectionObserver`-based element visibility with parameter deduplication |
| `webVitalsPlugin` | On | Sample rate | Core Web Vitals metrics (LCP, INP, CLS, FCP, TTFB) |
| `errorPlugin` | On | Sample rate | JS runtime errors, resource load failures, unhandled rejections + fingerprints |
| `apiMonitorPlugin` | Opt-in | Toggle / limit | `fetch` & XHR latency and status; optional JSON body capture (credential endpoints hard-blocked) |
| `replayPlugin` | Opt-in | Toggle / rate | Exported from `@mugsun/track-web/replay`; ring-buffer recording with error-triggered upload |
| `visualTrack` | Opt-in | Selector rules | Point-and-click custom events driven by CSS selector rules from the admin console |
| `geoPlugin` | Opt-in | Toggle | Precise browser geolocation (triggers browser permission prompt only when enabled) |

See the [Plugins Guide](https://mugsun.com/en/track/plugins) for registration details. Below is the Web Vitals Performance Analysis view in the admin console:

<p align="center">
  <img src="https://mugsun.com/readme/track-perf-en.png" alt="Web Vitals Performance Analysis" width="100%" />
</p>

## Subpath Exports & Gzip Size Budgets

Published with `sideEffects: false`, dual ESM/CJS outputs, and full TypeScript declarations. Every build runs `scripts/report-size.mjs` to enforce hard gzip size ceilings and assert that `rrweb` is never bundled statically.

| Subpath Export | Contents | Actual Gzip (ESM) | Build Gate |
| --- | --- | ---: | --- |
| `@mugsun/track-web/core` | Zero-DOM core (`TrackClient`, queue, session, sampler, URL scrubber) | **`7.40 KB`** | `<= 8 KB` hard gate |
| `@mugsun/track-web/replay` | Session replay controller & chunk uploader (`rrweb` lazy-imported at runtime) | **`5.52 KB`** | `<= 6 KB` + external check |
| `@mugsun/track-web/vue` | Vue 3 plugin, `v-track` directive, router pattern sync & `errorHandler` | **`14.69 KB`** | — |
| `@mugsun/track-web` | Full browser entry (`createTracker` + non-replay plugins + IndexedDB/Beacon) | **`20.16 KB`** | — |

## Built-in Privacy, Reliability & Supply-Chain Security

| Layer | Default Protection & Guarantee |
| --- | --- |
| **Consent & Browser Signals** | Respects `Do Not Track` by default (`respectDnt: true`) with optional `Global Privacy Control` (`respectGpc`) and PIPL pre-consent gating (`requireConsent: true` + `grantConsent()`); `optOut()` stops tracking immediately, tears down active plugins, and clears pending queues and replay chunks, while `optIn()` resumes collection. |
| **Replay Masking Defaults** | Replay is off by default; when enabled, `maskAllInputs: true` masks every input value. `input[type="password"]`, payment cards (`autocomplete^="cc-"`), OTP inputs (`autocomplete="one-time-code"`), and `[data-track-mask]` are hard-blocked; `<canvas>` is never recorded; pass `maskTextSelector` to mask page text. |
| **Sensitive Field & URL Scrubbing** | `redactSensitiveUrl` and `stripStackUrlQuery` strip `userinfo`, path params (`;jsessionid=`), tokens, passwords, API keys, OAuth `code`, and cloud presigned signatures from page URLs, referrers, click `href`s, stack frames, API URLs, and rrweb DOM attributes; credential endpoints (`/login`, `/oauth/token`, `/captcha`, `/otp`, etc.) are hard-blocked from response-body capture. |
| **Offline IndexedDB & Beacon Retry** | Events persist in IndexedDB across network drops and reloads with exponential backoff retry; tab hide and page unload flush via `sendBeacon` (44 KB replay unload budget). Stable `event_id` values guarantee idempotent server deduplication. |
| **Supply-Chain Provenance** | Released to npm via OIDC Trusted Publishing (`npm publish --provenance` / Sigstore attestation) with a CycloneDX 1.6 SBOM on every GitHub Release; continuously scanned by `osv-scanner`, `pnpm audit`, and `gitleaks`. |

> `appKey` is visible in browser code and only identifies the application — never treat it as a secret. See [Privacy & Compliance](https://mugsun.com/en/track/privacy) for the full checklist.

## Data Flow Architecture

```mermaid
flowchart LR
    sdk["Browser App<br/>@mugsun/track-web"]
    api["Collect & Config API<br/>mugsun-boot track module"]
    db[("Analytics DB<br/>mugsun_track")]
    console["Admin Console<br/>mugsun-pc Analytics"]

    sdk -->|"POST /track/collect & /track/replay"| api
    api -.->|"GET /track/config"| sdk
    api --> db
    console -->|"Queries & Replay"| api
```

Analytics records are stored in a dedicated `mugsun_track` database isolated from business tables so high-volume ingestion never competes with transactional workloads.

## Local Development & Scope

Requires **Node.js 22.13+** and **pnpm 11.11+**:

```bash
pnpm install
pnpm typecheck && pnpm test && pnpm build
```

`pnpm build` prints raw and gzipped sizes for every output file and enforces the size gates. Current scope: browser environments only; reports exclusively to a self-hosted `mugsun-boot` backend (no hosted cloud service); session replay intentionally skips `<canvas>`.

## Mugsun Ecosystem

| Repository | Version | Role |
| --- | --- | --- |
| [mugsun-boot](https://github.com/mugsun/mugsun-boot) | `v1.1.0` | Modular Spring Boot 4 backend (RBAC, multi-tenancy, workflow, analytics, GIS, AI, 6 SQL dialects) |
| [mugsun-pc](https://github.com/mugsun/mugsun-pc) | `v1.1.0` | Vue 3.5 + Vite 7 + Element Plus admin console with dynamic permissions and light/dark themes |
| [mugsun-core](https://github.com/mugsun/mugsun-core) | `v1.1.0` | Maven Central foundation (BOM + zero-Spring core tool + 17 Spring Boot 4 starters) |
| **[mugsun-track](https://github.com/mugsun/mugsun-track)** | **`v1.0.0`** | **Self-hosted browser analytics SDK (`@mugsun/track-web`: events, Web Vitals, errors & replay)** |
| [mugsun-uniappx-ui](https://github.com/mugsun/mugsun-uniappx-ui) | `v1.1.1` | Native uni-app x Vapor UI library for 5 platforms (151 components + 9 scene templates) |
| [mugsun-docs](https://github.com/mugsun/mugsun-docs) | `v1.1.0` | Bilingual documentation site [mugsun.com](https://mugsun.com/en/) & `llms.txt` source |
| [mugsun-skills](https://github.com/mugsun/mugsun-skills) | `v1.1.0` | 13 Agent Skills for AI coding workflows (planning, design, SQL migrations, Vapor UI, TDD, patrol & review) |

> ⭐ **100% MIT open source — no paywalls, no encrypted bundles.** If Mugsun saves your team engineering time, give the repository a **Star** or open an [Issue](https://github.com/mugsun/mugsun-track/issues) with feedback and feature requests.

## Contributing & License

- Please read the [Contributing Guide](./CONTRIBUTING.md#contributing--release-process-english) before opening a PR. Report security vulnerabilities privately via [SECURITY.md](https://github.com/mugsun/.github/blob/main/SECURITY.md).
- Released under the [MIT License](./LICENSE).
