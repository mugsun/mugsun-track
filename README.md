<div align="center">
  <a href="https://docs.mugsun.com/track/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://docs.mugsun.com/logo-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="https://docs.mugsun.com/logo.svg" />
      <img src="https://docs.mugsun.com/logo.svg" alt="Mugsun" width="220" />
    </picture>
  </a>

  <h1>@mugsun/track-web</h1>

  <p><strong>轻量、隐私优先的 TypeScript 浏览器埋点 SDK：事件分析、错误监控、Web Vitals 与按需懒加载 rrweb 会话回放，核心仅 ~7.4 KB gzip，原生 Vue 3 集成，无第三方 SaaS 锁定。</strong></p>

  <p>
    <a href="https://www.npmjs.com/package/@mugsun/track-web"><img src="https://img.shields.io/npm/v/%40mugsun/track-web?style=flat-square&logo=npm&logoColor=white&color=cb3837" alt="npm" /></a>
    <a href="https://github.com/mugsun/mugsun-track/releases/latest"><img src="https://img.shields.io/github/v/release/mugsun/mugsun-track?style=flat-square&color=1d84ff" alt="Release" /></a>
    <a href="https://github.com/mugsun/mugsun-track/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/mugsun/mugsun-track/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" /></a>
    <a href="https://github.com/mugsun/mugsun-track/actions/workflows/security.yml"><img src="https://img.shields.io/github/actions/workflow/status/mugsun/mugsun-track/security.yml?branch=main&style=flat-square&label=Security" alt="Security" /></a>
    <img src="https://img.shields.io/badge/core-~7.4KB%20gzip-0ea5e9?style=flat-square" alt="core ~7.4KB gzip" />
    <a href="./LICENSE"><img src="https://img.shields.io/github/license/mugsun/mugsun-track?style=flat-square&color=2ea44f" alt="License: MIT" /></a>
  </p>

  <p>
    <strong>简体中文</strong> · <a href="./README_EN.md">English</a>
    &nbsp;&nbsp;|&nbsp;&nbsp;
    <a href="https://docs.mugsun.com/track/">文档</a> ·
    <a href="#30-秒快速上手">快速上手</a> ·
    <a href="https://docs.mugsun.com/track/plugins">插件指南</a> ·
    <a href="https://docs.mugsun.com/track/privacy">隐私与合规</a> ·
    <a href="./CHANGELOG.md">更新日志</a>
  </p>
</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://docs.mugsun.com/screenshots/track/track-replay-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="https://docs.mugsun.com/readme/track-replay.png" />
    <img src="https://docs.mugsun.com/readme/track-replay.png" alt="管理后台会话回放" width="100%" />
  </picture>
</p>

所有事件、性能指标、JS 异常与回放分片均直连你自有部署的 [mugsun-boot](https://github.com/mugsun/mugsun-boot) 后端并落入独立埋点库 `mugsun_track`，全程不经过任何第三方云服务。

## 30 秒快速上手

```bash
pnpm add @mugsun/track-web
```

```ts
import { createTracker } from '@mugsun/track-web'

const track = createTracker({
  endpoint: 'https://your-host', // mugsun-boot 后端地址，无需附加路径
  appKey: '<your-app-key>', // 在管理后台「埋点分析 → 接入管理」中创建
  release: '1.0.0+c6831aa7' // 可选：构建版本号，错误问题单可按版本筛选
})

// 页面浏览、点击、元素曝光、Web Vitals 与 JS 错误自动采集
track.track('button_click', { sku: 'item_16076fde' })
```

登录态关联与一键接入自检：

```ts
track.identify(user.id) // 登录后关联用户 ID
track.reset() // 退出后重置匿名会话

// 逐项检查配置、远端下发与后端连通性，并在控制台输出修复建议
const report = await track.selfCheck()
console.table(report.items)
```

### Vue 3 集成

```ts
import MugsunTrack from '@mugsun/track-web/vue'

app.use(router)
app.use(MugsunTrack, {
  endpoint: 'https://your-host',
  appKey: '<your-app-key>',
  router,
  release: '1.0.0+c6831aa7'
})
```

传入 `router` 后，页面浏览自动按路由模板（如 `/order/:id`）聚合，并链式挂接 `app.config.errorHandler` 捕获组件异常。模板中可直接使用 `$track` 与 `v-track` 指令：

```vue
<button v-track:click="'buy_click'">立即购买</button>
<div v-track:exposure="{ event: 'banner_view', props: { slot: 'hero' } }">Banner</div>
```

<details>
<summary>按需注册会话回放（懒加载 rrweb）与接口监控</summary>

```ts
import { createTracker, defaultPlugins, apiMonitorPlugin } from '@mugsun/track-web'
import { replayPlugin } from '@mugsun/track-web/replay'

const track = createTracker({
  endpoint: 'https://your-host',
  appKey: '<your-app-key>',
  release: '1.0.0+c6831aa7',
  plugins: [...defaultPlugins(), apiMonitorPlugin(), replayPlugin()]
})
```

`rrweb` 仅在回放开关启用且会话生效时动态 `import('rrweb')` 加载，不影响首屏包体积；会话中发生 `$error` 时会自动将环形缓冲中的错误前上下文强制上传。

</details>

完整接入指引见[第一个事件](https://docs.mugsun.com/track/first-event)与[安装与初始化](https://docs.mugsun.com/track/install)。

## 插件架构与采集能力

SDK 采用可组合的 `TrackPlugin` 架构：6 个基础插件开箱即用，4 个高阶插件按需注册。采样率、屏蔽选择器、圈选规则以及已注册高阶插件的开关均可在管理后台通过 `GET /track/config` 远端下发，前端无需重新发版。

| 插件 | 默认状态 | 远端可控 | 采集与能力说明 |
| --- | --- | --- | --- |
| `pageviewPlugin` | 默认开启 | 采样率 | 首次加载与 SPA 路由切换（同时记录原始路径与路由模板） |
| `pageleavePlugin` | 默认开启 | 采样率 | 页面活跃停留时长 |
| `autocapturePlugin` | 默认开启 | 屏蔽选择器 | 按钮/链接点击与表单提交（永不采集输入框值） |
| `exposurePlugin` | 默认开启 | 采样率 | 基于 `IntersectionObserver` 的元素可见曝光与参数去重 |
| `webVitalsPlugin` | 默认开启 | 采样率 | 核心 Web Vitals 性能指标（LCP、INP、CLS、FCP、TTFB） |
| `errorPlugin` | 默认开启 | 采样率 | JS 运行时错误、资源加载失败与未处理 Promise 拒绝，附带指纹与版本 |
| `apiMonitorPlugin` | 按需注册 | 开关/安全阀 | `fetch` / XHR 耗时与状态码；可选 JSON 响应体采集（凭证端点硬屏蔽） |
| `replayPlugin` | 按需注册 | 开关/采样率 | 来自 `@mugsun/track-web/replay`；环形缓冲录制，命中采样或出错自动上传 |
| `visualTrack` | 按需注册 | 圈选规则 | 按管理后台下发的 CSS 选择器规则无埋点上报自定义事件 |
| `geoPlugin` | 按需注册 | 开关 | 精确地理位置（仅在显式开启并获浏览器授权后采集） |

详见[插件文档](https://docs.mugsun.com/track/plugins)。性能数据在管理后台「性能分析」中的呈现如下：

<p align="center">
  <img src="https://docs.mugsun.com/readme/track-perf.png" alt="Web Vitals 性能分析" width="100%" />
</p>

## 子路径导出与体积预算

包声明 `sideEffects: false`，同时提供 ESM、CJS 与完整 TypeScript 类型定义。CI 构建期通过 `scripts/report-size.mjs` 强制校验体积红线，并断言 `rrweb` 未被打进任何静态产物。

| 子路径入口 | 包含内容 | 实测 gzip（ESM） | 构建门禁 |
| --- | --- | ---: | --- |
| `@mugsun/track-web/core` | 零 DOM 核心逻辑（客户端、队列、会话、采样器、URL 脱敏） | **`7.40 KB`** | `<= 8 KB` 硬门禁 |
| `@mugsun/track-web/replay` | 会话回放控制器与分块上传器（运行时动态懒加载 `rrweb`） | **`5.52 KB`** | `<= 6 KB` + 外置校验 |
| `@mugsun/track-web/vue` | Vue 3 插件、`v-track` 指令、路由模板同步与 `errorHandler` | **`14.69 KB`** | — |
| `@mugsun/track-web` | 完整浏览器入口（`createTracker` + 除回放外全部插件 + IndexedDB/Beacon） | **`20.16 KB`** | — |

## 内置隐私、可靠传输与供应链安全

| 防线 | 默认机制与保障 |
| --- | --- |
| **用户同意与浏览器信号** | 默认尊重 `Do Not Track`（`respectDnt: true`），支持按需启用 `Global Privacy Control`（`respectGpc`）；调用 `optOut()` 立即停采并清空待发队列与回放缓冲，`optIn()` 恢复。 |
| **会话回放默认脱敏** | 回放默认关闭；开启后 `maskAllInputs: true` 自动遮罩全部输入框。`input[type="password"]`、银行卡（`autocomplete^="cc-"`）、一次性验证码（`autocomplete="one-time-code"`）及 `[data-track-mask]` 永久整块屏蔽，不录 `<canvas>`；支持 `maskTextSelector` 按需遮罩页面文本。 |
| **敏感字段与 URL 凭证清洗** | `redactSensitiveUrl` 与 `stripStackUrlQuery` 自动清洗 URL 的 `userinfo`、路径参数（`;jsessionid=`）、查询串与 hash 中的令牌/密码/签名/OAuth `code`，覆盖页面路径、来源、点击链接、错误堆栈、接口 URL 及回放 DOM 属性；接口响应体采集内置硬屏蔽登录、令牌与验证码等凭证端点。 |
| **断网容灾与幂等去重** | 事件先落 IndexedDB，断网或刷新后按指数退避重试；页面切后台或卸载时优先经 `sendBeacon` 冲刷（回放收尾受 44 KB 卸载额度保护）。每条事件携带稳定 `event_id`，服务端幂等去重。 |
| **供应链与发布可信度** | 通过 npm OIDC Trusted Publishing（`npm publish --provenance` / Sigstore 溯源证明）自动发版，每次 GitHub Release 随附 CycloneDX 1.6 SBOM；每日执行 `osv-scanner`、`pnpm audit` 与 `gitleaks` 扫描。 |

> `appKey` 在浏览器端公开可见，仅用于应用归属标识，不可作为认证密钥使用。完整清单见[隐私与合规](https://docs.mugsun.com/track/privacy)。

## 数据流架构

```mermaid
flowchart LR
    n_45f18f["浏览器应用<br/>@mugsun/track-web"]
    n_b08837["采集与配置接口<br/>mugsun-boot track 模块"]
    n_b4c75a[("埋点独立库<br/>mugsun_track")]
    n_5ab0d0["管理后台<br/>mugsun-pc 埋点分析"]

    n_45f18f -->|"POST /track/collect & /replay"| n_b08837
    n_b08837 -.->|"GET /track/config"| n_45f18f
    n_b08837 --> n_b4c75a
    n_5ab0d0 -->|"分析查询与回放"| n_b08837
```

埋点数据写入与主业务库物理隔离的 `mugsun_track` 数据库，避免高吞吐埋点写入影响核心业务表性能。

## 本地开发与边界

需要 **Node.js 22.13+** 与 **pnpm 11.11+**：

```bash
pnpm install
pnpm typecheck && pnpm test && pnpm build
```

`pnpm build` 会输出各子路径原始与 gzip 体积并执行体积门禁检查。当前设计边界：仅面向浏览器环境；数据仅上报至自托管 `mugsun-boot` 后端（无托管云服务）；会话回放不录制 `<canvas>`。

## Mugsun 开源生态

| 仓库 | 版本 | 定位 |
| --- | --- | --- |
| [mugsun-boot](https://github.com/mugsun/mugsun-boot) | `v1.0.0` | Spring Boot 4 模块化后端（权限、多租户、工作流、埋点、GIS、AI，六库方言） |
| [mugsun-pc](https://github.com/mugsun/mugsun-pc) | `v1.0.0` | Vue 3.5 + Vite 7 + Element Plus 管理后台，动态菜单权限与亮暗双主题 |
| [mugsun-core](https://github.com/mugsun/mugsun-core) | `v1.0.0` | Maven Central 公共基座（BOM + 零 Spring 工具包 + 16 个 Spring Boot 4 Starter） |
| **[mugsun-track](https://github.com/mugsun/mugsun-track)** | `v1.0.0` | 自托管浏览器埋点 SDK（`@mugsun/track-web`，行为、Web Vitals、错误与会话回放） |
| [mugsun-uniappx-ui](https://github.com/mugsun/mugsun-uniappx-ui) | `v1.0.1` | 原生 uni-app x 蒸汽模式五端 UI 组件库（151 个组件 + 9 套场景模板） |
| [mugsun-docs](https://github.com/mugsun/mugsun-docs) | `v1.0.0` | 双语文档站 [docs.mugsun.com](https://docs.mugsun.com/) 与 `llms.txt` 源码 |
| [mugsun-skills](https://github.com/mugsun/mugsun-skills) | `v1.0.0` | 11 套 Agent Skills 工程化协作技能包（规划、设计、多库迁移、TDD、巡检与审查） |

> ⭐ **100% MIT 开源，无加密包、无商业墙。** 如果这个项目帮你的团队省下了搭建与踩坑时间，欢迎点亮右上角的 **Star**，或在 [Issues](https://github.com/mugsun/mugsun-track/issues) 提出建议与需求。

## 参与贡献与许可

- 提交前请阅读[贡献指南](./CONTRIBUTING.md)；安全漏洞请按 [SECURITY.md](https://github.com/mugsun/.github/blob/main/SECURITY.md) 私下报告，切勿开启公开 Issue。
- 本项目采用 [MIT](./LICENSE) 协议开源。

<!-- doc-rev: r1-ea1db327 -->
