<div align="center">
  <a href="https://mugsun.com/track/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://mugsun.com/logo-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="https://mugsun.com/logo.svg" />
      <img src="https://mugsun.com/logo.svg" alt="Mugsun" width="220" />
    </picture>
  </a>

  <h1>@mugsun/track-web</h1>

  <p>自托管的 TypeScript 浏览器埋点 SDK，支持事件分析、异常监控、Web Vitals 与可选的会话回放。</p>

  <p>
    <a href="https://www.npmjs.com/package/@mugsun/track-web"><img src="https://img.shields.io/npm/v/%40mugsun/track-web?style=flat-square&logo=npm&logoColor=white&color=cb3837" alt="npm" /></a>
    <a href="https://github.com/mugsun/mugsun-track/releases/latest"><img src="https://img.shields.io/github/v/release/mugsun/mugsun-track?style=flat-square&color=1d84ff" alt="Release" /></a>
    <a href="https://github.com/mugsun/mugsun-track/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/mugsun/mugsun-track/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" /></a>
    <a href="https://github.com/mugsun/mugsun-track/actions/workflows/security.yml"><img src="https://img.shields.io/github/actions/workflow/status/mugsun/mugsun-track/security.yml?branch=main&style=flat-square&label=Security" alt="Security" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/github/license/mugsun/mugsun-track?style=flat-square&color=2ea44f" alt="License: MIT" /></a>
  </p>

  <p>
    <strong>简体中文</strong> · <a href="./README_EN.md">English</a>
    &nbsp;&nbsp;|&nbsp;&nbsp;
    <a href="https://mugsun.com/track/">文档</a> ·
    <a href="https://demo.mugsun.com">在线演示</a> ·
    <a href="#3-行代码极速接入">快速上手</a> ·
    <a href="https://mugsun.com/track/plugins">插件指南</a> ·
    <a href="https://mugsun.com/track/privacy">隐私与合规</a> ·
    <a href="https://gitee.com/mugsun/mugsun-track">Gitee 镜像</a> ·
    <a href="./CHANGELOG.md">更新日志</a>
  </p>
</div>

<a id="30-秒快速上手"></a>

## 3 行代码极速接入

运行 `pnpm add @mugsun/track-web@1.0.0`。请替换两个必填值，`endpoint` 填自托管
[mugsun-boot](https://github.com/mugsun/mugsun-boot) 的服务根地址，
`appKey` 填管理后台「埋点分析 → 接入管理」中创建的公开应用标识。

> **隐私授权（consent）**
>
> 稳定版 `v1.0.0` 默认在初始化时启动自动采集。
> 需要事先授权时，请等用户同意后再调用 `createTracker`。

```ts
import { createTracker } from '@mugsun/track-web'
const track = createTracker({ endpoint: 'https://example.test', appKey: 'v1' })
track.track('demo_event')
```

[主分支 `main`（未发布）](./CHANGELOG.md#unreleased) 还可在初始化时设置
`requireConsent: true`（默认 `false`），用户同意后先调用 `track.grantConsent()`
再上报首个事件。`v1.0.0` 不提供这两个接口。

`v1.0.0` 的**完整浏览器入口**（上例）实测 gzip 20.16 KB。
**Core 核心包**实测 gzip 7.40 KB，不含 `createTracker`。

## 更多接入方式

<details>
<summary>关联登录用户与接入自检</summary>

```ts
track.identify(user.id) // 登录后关联用户 ID
track.reset() // 退出后重置匿名会话

// 逐项检查配置、远端下发与后端连通性，并在控制台输出修复建议
const report = await track.selfCheck()
console.table(report.items)
```

</details>

<a id="vue-3-集成"></a>

<details>
<summary>Vue 3 集成</summary>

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

传入 `router` 后，页面浏览自动按路由模板（如 `/order/:id`）聚合，并链式挂接 `app.config.errorHandler` 捕获组件异常。模板中可直接使用 `$track` 与 `v-track` 指令：

```vue
<button v-track:click="'buy_click'">立即购买</button>
<div v-track:exposure="{ event: 'banner_view', props: { slot: 'hero' } }">
  Banner
</div>
```

</details>

<details>
<summary>按需注册会话回放（懒加载 rrweb）与接口监控</summary>

传入 `plugins` 会替换整个默认列表。展开 `defaultPlugins()` 可保留六个默认插件。
下例保留六个默认插件，并额外注册两个可选插件，还需在应用或管理后台分别开启对应功能。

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

开启回放后，插件动态加载 `rrweb` 并录入内存环形缓冲区。采样率控制上传，
未命中采样的会话也可能因 `$error` 触发上传。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)"
      srcset="https://mugsun.com/screenshots/track/track-replay-dark.png" />
    <source media="(prefers-color-scheme: light)"
      srcset="https://mugsun.com/readme/track-replay.png" />
    <img src="https://mugsun.com/readme/track-replay.png"
      alt="管理后台会话回放" width="100%" />
  </picture>
</p>

</details>

完整接入指引见[第一个事件](https://mugsun.com/track/first-event)与[安装与初始化](https://mugsun.com/track/install)。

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

详见[插件文档](https://mugsun.com/track/plugins)。性能数据在管理后台「性能分析」中的呈现如下：

<p align="center">
  <img src="https://mugsun.com/readme/track-perf.png" alt="Web Vitals 性能分析" width="100%" />
</p>

## 子路径导出与体积预算

包提供 ESM、CJS 和 TypeScript 类型声明，并标记了 `sideEffects: false`。
下表沿用 `v1.0.0` 报告的 KB 标记（每 KB 按 1,024 字节计算）。

| 入口 | 包含内容 | `v1.0.0` 实测 ESM gzip |
| --- | --- | ---: |
| `@mugsun/track-web` | 完整浏览器入口，含 `createTracker` | **20.16 KB** |
| `@mugsun/track-web/core` | 无 DOM 依赖的内核，需自行注入适配器 | **7.40 KB** |
| `@mugsun/track-web/replay` | 回放控制器与上传器，不含 `rrweb` | 5.52 KB |
| `@mugsun/track-web/vue` | Vue 3 插件、指令与路由集成 | 14.69 KB |

`main` 的[体积检查](./scripts/report-size.mjs)对 Core 的 ESM 和 CJS
均执行 **≤ 7.68 KB gzip**（7,680 字节）目标门禁，保留 **8 KiB**（8,192 字节）
硬上限。超过目标即构建失败。完整浏览器入口只报告体积，没有体积门禁。
回放入口的两种格式另有 6 KiB gzip 上限，并检查是否误打包 `rrweb`。

## 内置隐私、可靠传输与供应链安全

| 功能 | 行为 |
| --- | --- |
| **浏览器信号** | 默认尊重 DNT，设置 `respectGpc: true` 可启用 GPC。 |
| **撤回授权** | 用户撤回授权时调用 `track.optOut()`。 |
| **重新授权** | 用户重新同意后调用 `track.optIn()`。 |
| **会话回放默认脱敏** | 回放默认关闭；开启后 `maskAllInputs: true` 自动遮罩全部输入框。`input[type="password"]`、银行卡（`autocomplete^="cc-"`）、一次性验证码（`autocomplete="one-time-code"`）及 `[data-track-mask]` 永久整块屏蔽，不录 `<canvas>`；支持 `maskTextSelector` 按需遮罩页面文本。 |
| **敏感字段与 URL 凭证清洗** | `redactSensitiveUrl` 与 `stripStackUrlQuery` 自动清洗 URL 的 `userinfo`、路径参数（`;jsessionid=`）、查询串与 hash 中的令牌/密码/签名/OAuth `code`，覆盖页面路径、来源、点击链接、错误堆栈、接口 URL 及回放 DOM 属性；接口响应体采集内置硬屏蔽登录、令牌与验证码等凭证端点。 |
| **供应链与发布可信度** | 通过 npm OIDC Trusted Publishing（`npm publish --provenance` / Sigstore 溯源证明）自动发版，每次 GitHub Release 随附 CycloneDX 1.6 SBOM；每日执行 `osv-scanner`、`pnpm audit` 与 `gitleaks` 扫描。 |

> `appKey` 在浏览器端公开可见，仅用于应用归属标识，不可作为认证密钥使用。完整清单见[隐私与合规](https://mugsun.com/track/privacy)。

## 离线队列与回放边界

- **普通事件**默认最多 **500 条**（`queueCapacity`），最长保留 **24 小时**
  （`queueMaxAge`，单位为毫秒）。过期即丢弃；超出容量时，稳定版 `v1.0.0` 按先进先出
  淘汰最旧事件，主分支 `main` 优先淘汰已被 `sendBeacon` 受理但尚未收到确认的事件。
  可重试的失败按指数退避补发，沿用原 `event_id` 供服务端去重。
- **持久化**依赖 IndexedDB。浏览器没有 IndexedDB 时仅用内存队列，
  刷新或关页会丢失待发事件。页面隐藏或触发 `pagehide` 时优先尝试
  `sendBeacon`，浏览器受理发送不代表服务端已收到。
- **会话回放**在 `pagehide` 时的收尾请求体合计最多 **44 KB**
  （编码后共 44 × 1,024 字节）。超出预算的分片可能被丢弃，
  关页后也无法恢复内存中的回放数据。事件与回放均不保证送达。

### 从稳定版 `v1.0.0` 升级到主分支 `main`（未发布）

稳定版使用 IndexedDB v1。[主分支的 IndexedDB v3](./src/adapters.ts)
沿用 `mst-track`，按 `appKey` 和 `storagePrefix` 隔离队列。
对于没有前缀的旧记录，只有当前作用域保存的匿名身份与事件的 `distinct_id`
匹配时才可迁移。无法确认归属的记录不补发。任一前缀撤回授权时，
会清理该应用所有未认领的旧记录。

主分支还让普通事件与回放共用页面 **64 KiB** 卸载额度。
回放的 44 KB 计入这份总额，普通事件已占用的额度可能进一步压缩回放可用空间。

## 数据流架构

```mermaid
flowchart LR
    sdk["浏览器应用<br/>@mugsun/track-web"]
    api["采集与配置接口<br/>mugsun-boot track 模块"]
    db[("埋点独立库<br/>mugsun_track")]
    console["管理后台<br/>mugsun-pc 埋点分析"]

    sdk -->|"POST /track/collect & /track/replay"| api
    api -.->|"GET /track/config"| sdk
    api --> db
    console -->|"分析查询与回放"| api
```

### 服务端埋点独立库 `mugsun_track` 数据库兼容性说明

`mugsun-boot` 支持的六种 SQL 方言适用于**主业务库**。服务端埋点模块有独立的
数据库兼容性要求，官方默认推荐使用**独立 PostgreSQL 埋点库** `mugsun_track`。

主库使用国产信创数据库或其他埋点模块不支持的数据库时，请在服务端配置
独立且受支持的埋点数据源，或关闭服务端埋点模块。浏览器 SDK 只调用 HTTP 接口，
数据库连接由服务端配置。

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
| [mugsun-boot](https://github.com/mugsun/mugsun-boot) | `v1.1.0` | Spring Boot 4 模块化后端（权限、多租户、工作流、埋点、GIS、AI，六库方言） |
| [mugsun-pc](https://github.com/mugsun/mugsun-pc) | `v1.1.0` | Vue 3.5 + Vite 7 + Element Plus 管理后台，动态菜单权限与亮暗双主题 |
| [mugsun-core](https://github.com/mugsun/mugsun-core) | `v1.1.0` | Maven Central 公共基座（BOM + 零 Spring 工具包 + 17 个 Spring Boot 4 Starter） |
| **[mugsun-track](https://github.com/mugsun/mugsun-track)** | **`v1.0.0`** | **自托管浏览器埋点 SDK（`@mugsun/track-web`，行为、Web Vitals、错误与会话回放）** |
| [mugsun-uniappx-ui](https://github.com/mugsun/mugsun-uniappx-ui) | `v1.1.1` | 原生 uni-app x 蒸汽模式五端 UI 组件库（151 个组件 + 9 套场景模板） |
| [mugsun-docs](https://github.com/mugsun/mugsun-docs) | `v1.1.0` | 双语文档站 [mugsun.com](https://mugsun.com/) 与 `llms.txt` 源码 |
| [mugsun-skills](https://github.com/mugsun/mugsun-skills) | `v1.1.0` | 13 套 Agent Skills 工程化协作技能包（规划、设计、多库迁移、蒸汽 UI、TDD、巡检与审查） |

> ⭐ **100% MIT 开源，无加密包、无商业墙。** 如果这个项目帮你的团队省下了搭建与踩坑时间，欢迎点亮右上角的 **Star**，或在 [Issues](https://github.com/mugsun/mugsun-track/issues) 提出建议与需求。

## 参与贡献与许可

- 提交前请阅读[贡献指南](./CONTRIBUTING.md)；安全漏洞请按 [SECURITY.md](https://github.com/mugsun/.github/blob/main/SECURITY.md) 私下报告，切勿开启公开 Issue。
- 本项目采用 [MIT](./LICENSE) 协议开源。
