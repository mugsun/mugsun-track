# 更新日志

本文件记录 [mugsun-track](https://github.com/mugsun/mugsun-track) 的重要变更，
格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。
包版本以根目录 `package.json` 中 `@mugsun/track-web` 为准。

## [Unreleased]

## [1.0.0] - 2026-12-26

`@mugsun/track-web` 首个正式开源版本。

### 核心能力

- 提供 `@mugsun/track-web`、`./core`、`./vue`、`./replay` 四个导出入口：
  - `./core` 为零 DOM 依赖内核，构建门禁控制 gzip <= 8 KB
  - `./replay` 为会话回放独立入口，按需动态加载 `rrweb`，gzip <= 6 KB
  - `./vue` 提供 Vue 3 插件、`v-track` 指令、路由模板配对与错误接管
- 默认插件集包含 `pageview`、`pageleave`、`autocapture`、`exposure`、
  `web-vitals`、`error` 六项，开箱即用
- 可选插件包含 `api-monitor`、`replay`、`visual-track`、`geo`，需显式注册
- 事件队列支持 IndexedDB 持久化与指数退避重试，页面隐藏/关闭时以
  `sendBeacon` 优先冲刷并保留本地记录，下次启动按 `event_id` 幂等补发
- 提供 `tracker.selfCheck()` 结构化接入自检，支持 `beforeSend`、
  `ignoreErrors`、`skipHandledErrors` 与 `trackApiError()`

### 隐私与安全

- 默认尊重浏览器 Do Not Track（`respectDnt: true`），支持 `respectGpc`、
  `optOut()` / `optIn()` 与登出 `reset()` 清除身份及地理超属性
- URL（页面地址、referrer、脚本 filename、回放 DOM 属性与 `srcset`）统一
  脱敏 userinfo、路径参数、查询串与 hash 中的敏感凭证及云存储预签名参数
- 接口响应体采集内置凭证端点硬屏蔽，凭证类键与令牌形态的 `code`/`ticket`
  始终替换为 `***`，解析失败或嵌套超限自动拦截
- 会话回放默认遮罩全部输入框（`maskAllInputs: true`），密码框、银行卡、
  一次性验证码、带 `data-track-mask` 的元素与 canvas 始终不录
- Web Vitals 的 CLS 按千分制上报（0.25 -> 250），与服务端直方图口径一致
- 完整 CI / 安全扫描 / npm Trusted Publishing（OIDC + CycloneDX SBOM）门禁

[Unreleased]: https://github.com/mugsun/mugsun-track/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/mugsun/mugsun-track/releases/tag/v1.0.0
