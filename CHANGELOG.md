# 更新日志

本文件记录 [mugsun-track](https://github.com/mugsun/mugsun-track) 的重要变更，
格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。
包版本以根目录 `package.json` 中 `@mugsun/track-web` 为准。

## [Unreleased]

### 修复与迁移

- 入队时保存 JSON 快照，无法序列化的单条事件按 serialization 丢弃，
  track 返回 null。旧队列中的坏记录也会清理，不再阻塞其他事件
- 采集请求新增 requestTimeout（毫秒，默认 10000），含回执读取和 XHR 降级。
  超时按原退避策略重试，慢网络可调大该值。销毁或撤回授权时立即取消在途采集请求
- getSessionId() 创建或轮换会话时也会上报会话起止事件。仅观察请改用
  peekSessionId()。未授权或停用时前者返回空串，后者返回 null，不写存储
- reset 和 optOut 清空事件计时，过期的异步定位结果不再跨会话写入。
  停用期间 reset 仅重置内存，重新启用时再持久化身份并清除旧会话
- 定位插件仅在显式开启时工作。撤回后清空坐标，重新授权会重新发起定位
- 重新授权和多实例共用路由监听，最后一个实例退出后恢复 History 方法
- CLS 按原始位移累加后再转千分制，修正多次回调导致的异常大值
- 点击文本、圈选规则与草稿跳过屏蔽子树、data-track-exclude、表单字段及可编辑内容。
  依赖这些文本的规则需改用公开标签或稳定选择器
- 接口监控排除圈选草稿，复用 XHR 不再重复上报。全局与粘性错误正则独立匹配
- 撤回同意后旧恢复、发送与重试任务立即失效，队列读写与清空串行执行
- 普通 flush 共享在途任务并遵守退避，页面卸载 flushBeacon 不再被在途请求阻塞
  撤回或销毁时不再等待挂起的恢复或发送。退避延迟无效时按 1000 毫秒重试
- collect 的 200 回执按 received 确认前缀，accepted_ids 优先，
  rejected_ids 表示永久拒收。其余事件保留原 ID 退避补发。非连续接收请回传具体 ID。
  204 和无数量、无逐条回执的成功响应仍整批确认。beacon 无回执时保留持久副本
- HTTP 400 仅在明确超限或批次超过服务端上限时拆批，普通 400 保留事件并退避。
  单条仅在明确超限或 413 时丢弃。零接收回执的批次上限立即生效
- beforeSend 支持 Promise。异步时 track 返回候选 ID，普通 flush 等待钩子，
  卸载只发已入队事件。撤回或销毁会作废未完成的钩子、恢复与传输
- 远端停用期在本地允许且已授权时每分钟复查配置，明确重开后自动恢复采集
- 回放按录制实例生成 16 位 URL 安全 segment_id 隔离多标签页，局部 seq 从 0 递增
  服务端须按 (session_id, segment_id, seq) 去重。重试保留原键，
  stop 后 start 更换录制段。卸载接管待编码和退避中的块，跳过在途块
  peekSessionId 对已过期的会话返回 null，避免刷新后回放绑定旧会话
- IndexedDB v3 沿用 mst-track，按应用和 storagePrefix 隔离。
  旧行仅在匿名身份匹配时迁移。无法确认归属的行不补发，任一前缀撤回时清除该应用未认领的行
- 兼容仅写 optout 的撤回。存储写入失败时同页重挂仍停用，需明确重新授权。
  要求同意但从未授权的实例收到外部撤回时不写存储
- 共享队列等待旧写入和清理实际结束后才持久化新事件。过期或立即淘汰的事件返回失败回执
- beforeSend 的并发上限包含同步重入。回放卸载拆块按时间顺延未发序号
- 销毁或停用时成对解绑页面隐藏与卸载监听。独立 core 的 ESM 和 CJS
  均须通过 7,680 字节 gzip 门禁，并保留 8,192 字节硬上限
- 接口监控在请求开始时绑定授权、身份和会话，跨代响应丢弃。响应体仅在事件
  通过异步 beforeSend 并入队后上传。撤回或销毁会取消上传与圈选草稿
- API 响应体按字节流式读取，超限、达到 requestTimeout 或停用时取消副本读取。
  读体、等待回执和上传期间共用 64 项及 8 MiB 上限。
  容量不足时可只上报元数据。回放管道最多保留 128 块及 10 MiB，
  超载时优先淘汰最旧的待发块。编码后超过 1,442,802 字节的回放块会丢弃
- 回放与普通事件共用页面 64 KiB 卸载额度。多个实例共用网络监听，
  最后一个实例退出时恢复原方法。Vue 首屏和同次导航的性能指标不再重复上报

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
