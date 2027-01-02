<div align="center">
  <a href="https://mugsun.com/en/track/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://mugsun.com/logo-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="https://mugsun.com/logo.svg" />
      <img src="https://mugsun.com/logo.svg" alt="Mugsun" width="220" />
    </picture>
  </a>

  <h1>@mugsun/track-web</h1>

  <p>Self-hosted TypeScript SDK for web analytics, errors, Web Vitals
    and optional session replay.</p>

  <p>
    <a href="https://www.npmjs.com/package/@mugsun/track-web"><img src="https://img.shields.io/npm/v/%40mugsun/track-web?style=flat-square&logo=npm&logoColor=white&color=cb3837" alt="npm" /></a>
    <a href="https://github.com/mugsun/mugsun-track/releases/latest"><img src="https://img.shields.io/github/v/release/mugsun/mugsun-track?style=flat-square&color=1d84ff" alt="Release" /></a>
    <a href="https://github.com/mugsun/mugsun-track/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/mugsun/mugsun-track/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" /></a>
    <a href="https://github.com/mugsun/mugsun-track/actions/workflows/security.yml"><img src="https://img.shields.io/github/actions/workflow/status/mugsun/mugsun-track/security.yml?branch=main&style=flat-square&label=Security" alt="Security" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/github/license/mugsun/mugsun-track?style=flat-square&color=2ea44f" alt="License: MIT" /></a>
  </p>

  <p>
    <a href="./README.md">简体中文</a> · <strong>English</strong>
    &nbsp;&nbsp;|&nbsp;&nbsp;
    <a href="https://mugsun.com/en/track/">Docs</a> ·
    <a href="https://demo.mugsun.com">Live Demo</a> ·
    <a href="#quick-start-in-3-lines">Quick Start</a> ·
    <a href="https://mugsun.com/en/track/plugins">Plugins</a> ·
    <a href="https://mugsun.com/en/track/privacy">Privacy</a> ·
    <a href="https://gitee.com/mugsun/mugsun-track">Gitee Mirror</a> ·
    <a href="./CHANGELOG.md">Changelog</a>
  </p>
</div>

<a id="30-second-quick-start"></a>

## Quick start in 3 lines

Run `pnpm add @mugsun/track-web@1.0.0`. Set `endpoint` to the base URL of
your [mugsun-boot](https://github.com/mugsun/mugsun-boot) server and `appKey`
to the public app ID from **Tracking → Integration**. Both are required.

> **Consent** — Stable `v1.0.0` starts tracking by default at initialization.
> If you need prior consent, call `createTracker` only after the user agrees.

```ts
import { createTracker } from '@mugsun/track-web'
const track = createTracker({ endpoint: 'https://example.test', appKey: 'v1' })
track.track('demo_event')
```

On [`main` (unreleased)](./CHANGELOG.md#unreleased), you can also set
`requireConsent: true` (default `false`). When the user agrees, call
`track.grantConsent()` before sending your first event. Neither the option
nor the method is available in `v1.0.0`.

The example uses the **full browser entry** (20.16 KB gzip in `v1.0.0`).
The **Core** entry (7.40 KB gzip) omits `createTracker`.

## Integration options

<details>
<summary>Link a signed-in user and check connectivity</summary>

```ts
track.identify(user.id) // after sign-in
track.reset() // after sign-out

// Inspects options, remote config, and backend reachability item by item
const report = await track.selfCheck()
console.table(report.items)
```

</details>

<a id="vue-3-integration"></a>

<details>
<summary>Vue 3 integration</summary>

```ts
import MugsunTrack from '@mugsun/track-web/vue'

app.use(router)
app.use(MugsunTrack, {
  endpoint: 'https://example.test',
  appKey: 'v1',
  router,
  release: '1.0.0'
})
```

Passing `router` automatically aggregates page views by route pattern (e.g. `/order/:id`) and chains into `app.config.errorHandler` to capture Vue component exceptions. Use `$track` and `v-track` directives directly in templates:

```vue
<button v-track:click="'buy_click'">Buy Now</button>
<div v-track:exposure="{ event: 'banner_view', props: { slot: 'hero' } }">
  Banner
</div>
```

</details>

<details>
<summary>Opt-in Session Replay (lazy-loaded rrweb) &amp; API Monitoring</summary>

Passing `plugins` replaces the default list. Spread `defaultPlugins()` to keep
all six defaults. This example registers the two optional plugins. Enable each
feature separately in your app or in the admin console.

```ts
import {
  createTracker, defaultPlugins, apiMonitorPlugin
} from '@mugsun/track-web'
import { replayPlugin } from '@mugsun/track-web/replay'

const track = createTracker({
  endpoint: 'https://example.test',
  appKey: 'v1',
  release: '1.0.0',
  plugins: [...defaultPlugins(), apiMonitorPlugin(), replayPlugin()]
})
```

When enabled, replay loads `rrweb` dynamically and records into an in-memory
ring buffer. Sampling controls upload. An `$error` event can trigger an upload
even for a session outside the sample.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)"
      srcset="https://mugsun.com/screenshots/track/track-replay-dark-en.png" />
    <source media="(prefers-color-scheme: light)"
      srcset="https://mugsun.com/readme/track-replay-en.png" />
    <img src="https://mugsun.com/readme/track-replay-en.png"
      alt="Session Replay in the Mugsun Admin Console" width="100%" />
  </picture>
</p>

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

The package ships ESM, CJS and TypeScript types with `sideEffects: false`.
The table uses the `v1.0.0` report's KB labels (1,024 bytes per KB).

| Entry | Contents | `v1.0.0` ESM gzip |
| --- | --- | ---: |
| `@mugsun/track-web` | Browser SDK with `createTracker` | **20.16 KB** |
| `@mugsun/track-web/core` | DOM-free core, supply adapters | **7.40 KB** |
| `@mugsun/track-web/replay` | Replay and upload, excluding `rrweb` | 5.52 KB |
| `@mugsun/track-web/vue` | Plugin, directives and router support | 14.69 KB |

On `main`, [the size check](./scripts/report-size.mjs) enforces a **Core target
of ≤ 7.68 KB gzip** (7,680 bytes) and a hard limit of **8 KiB** (8,192 bytes)
for both ESM and CJS. Exceeding the target already fails the build. The full
browser entry has no size gate. Replay has a separate 6 KiB gzip limit in both
formats, and the check looks for signs of bundled `rrweb`.

## Built-in Privacy, Reliability & Supply-Chain Security

| Feature | Behavior |
| --- | --- |
| **Browser signals** | Honors DNT by default. Set `respectGpc: true` for GPC. |
| **Withdrawal** | Call `track.optOut()` when the user withdraws consent. |
| **Renewal** | Call `track.optIn()` when the user agrees again. |
| **Replay Masking Defaults** | Replay is off by default; when enabled, `maskAllInputs: true` masks every input value. `input[type="password"]`, payment cards (`autocomplete^="cc-"`), OTP inputs (`autocomplete="one-time-code"`), and `[data-track-mask]` are hard-blocked; `<canvas>` is never recorded; pass `maskTextSelector` to mask page text. |
| **Sensitive Field & URL Scrubbing** | `redactSensitiveUrl` and `stripStackUrlQuery` strip `userinfo`, path params (`;jsessionid=`), tokens, passwords, API keys, OAuth `code`, and cloud presigned signatures from page URLs, referrers, click `href`s, stack frames, API URLs, and rrweb DOM attributes; credential endpoints (`/login`, `/oauth/token`, `/captcha`, `/otp`, etc.) are hard-blocked from response-body capture. |
| **Supply-Chain Provenance** | Released to npm via OIDC Trusted Publishing (`npm publish --provenance` / Sigstore attestation) with a CycloneDX 1.6 SBOM on every GitHub Release; continuously scanned by `osv-scanner`, `pnpm audit`, and `gitleaks`. |

> `appKey` is visible in browser code and only identifies the application — never treat it as a secret. See [Privacy & Compliance](https://mugsun.com/en/track/privacy) for the full checklist.

## Offline queue and replay limits

- **Events.** The queue defaults to **500 events** (`queueCapacity`) and
  **24 hours** (`queueMaxAge` in milliseconds). Expired events are dropped; on
  overflow, stable `v1.0.0` evicts the oldest event (FIFO), while `main` first
  evicts events accepted by `sendBeacon` but not yet acknowledged. Retries use
  exponential backoff and keep the same `event_id` for server-side deduplication.
- **Persistence.** The browser SDK uses IndexedDB when available. Without it,
  pending events stay in memory and disappear on reload or close. On tab hide
  or `pagehide` the SDK tries `sendBeacon`. Queuing a beacon does not confirm
  receipt by the server.
- **Replay.** On `pagehide`, final replay requests share a **44 KB** budget
  (44 × 1,024 bytes of encoded request bodies in total). Chunks that do not
  fit can be dropped. Replay data in memory cannot be recovered after closing
  the page. Delivery is best effort.

### Upgrading from `v1.0.0` to `main` (unreleased)

Stable `v1.0.0` uses IndexedDB v1. On `main`, [IndexedDB v3](./src/adapters.ts)
keeps `mst-track` and isolates queues by `appKey` and `storagePrefix`.
A queue can claim a legacy row without a prefix only if its saved anonymous
identity matches the event's `distinct_id`. Unclaimed rows are skipped.
Withdrawing consent under any prefix clears that app's unclaimed rows.

On `main`, events and replay share a **64 KiB** page budget at unload.
The 44 KB replay cap counts toward that total. A replay may have less room
if event uploads have already used part of the budget.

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

### Server database compatibility for `mugsun_track`

The six SQL dialects supported by `mugsun-boot` apply to the **main business
database**. The server's analytics module has separate database requirements.
The recommended default is a **dedicated PostgreSQL** database
named `mugsun_track`.

If the main database uses a domestic Xinchuang engine or another engine
unsupported by the analytics module, configure a separate supported data
source for analytics or disable the server-side analytics module.
The browser SDK connects only to HTTP endpoints. Configure the data source
on the server.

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
