# 贡献指南

本仓库的贡献流程以账号默认指南为准（中文）：

**[贡献指南](https://github.com/mugsun/.github/blob/main/CONTRIBUTING.md)** · [English](https://github.com/mugsun/.github/blob/main/CONTRIBUTING_EN.md)

安全漏洞请按 [SECURITY.md](https://github.com/mugsun/.github/blob/main/SECURITY.md) 私密报告，不要公开开 Issue。

## 本仓要点

- 默认分支：`main`。欢迎 Fork 本仓库，在功能分支完成修改并确保本地检查通过后提交 Pull Request（重大改动建议先开 Issue 讨论）
- 提交信息：采用 Conventional Commits，主题简洁清晰；详见 [`.github/COMMIT_CONVENTION.md`](./.github/COMMIT_CONVENTION.md)
- 提交身份：请使用你自己的 GitHub 账号身份提交（确保 `git config user.name` 与 `git config user.email` 已配置正确）
- 本地验证：提交前请运行 `pnpm typecheck`、`pnpm test`、`pnpm build`
- 变更记录：见 [CHANGELOG.md](./CHANGELOG.md)（新增行每行不超过 80 字符，子项缩进两格）
- 文档：[docs.mugsun.com](https://docs.mugsun.com/)
- npm 包 `@mugsun/track-web`，版本以根目录 `package.json` 为准，已发布版本用 `npm view @mugsun/track-web versions` 查询

## 发版流程（维护者）

发布由 [`.github/workflows/release.yml`](./.github/workflows/release.yml) 完成，采用 npm Trusted Publishing（OIDC，`--provenance`）。**不要在本地 `npm publish`，也不要配置 npm token。**

1. 修改 `package.json` 的 `version`，手工同步 `src/version.ts` 的 `SDK_VERSION`（CI 不校验两者一致），并在 `CHANGELOG.md` 写好对应版本条目（行为变更须写迁移说明）。
2. 待 CI 与 Security scan 全绿并合入 `main` 后，`package.json` 变更（或手动触发 `workflow_dispatch`）会运行 Release workflow，共三个 job：
   - `check`：只读，不需审批，跑 `scripts/release-check.sh`。版本已在 npm 上时整个 run 绿色跳过；仅 E404 视为未发布，其他错误直接失败；版本须是规范 semver 且严格大于 npm latest；带 `-` 的预发布版本使用 `next` 标签，否则 `latest`。
   - `publish`：仅在 `main` 上、版本未发布时运行，挂 `npm-release` 环境，**需维护者审批后才执行**。依次执行 typecheck、test、build，生成 CycloneDX SBOM 并上传，再执行 `npm publish --provenance --access public --tag <标签>`。
   - `github-release`：发布成功后创建 `v<版本>` 的 GitHub Release 并附上 SBOM。
3. 发布后用 `npm view @mugsun/track-web version` 确认，并同步更新文档站（`mugsun-docs`）中的安装版本与更新日志。

## Contributing & Release Process (English)

- Default branch: `main`. Fork this repository, create a feature branch, run `pnpm typecheck`, `pnpm test`, and `pnpm build` locally, and open a Pull Request (open an Issue first for major changes).
- Commits: follow Conventional Commits (see [`.github/COMMIT_CONVENTION.md`](./.github/COMMIT_CONVENTION.md)) using your own Git / GitHub identity.
- Releases are published by [`.github/workflows/release.yml`](./.github/workflows/release.yml) via npm Trusted Publishing (OIDC, `--provenance`). **Never run `npm publish` locally and do not configure an npm token.**

1. Bump `version` in `package.json`, keep `SDK_VERSION` in `src/version.ts` in sync by hand (CI does not verify parity), and update `CHANGELOG.md` (behavior changes require migration notes).
2. Once CI and Security scan pass and the change lands on `main`, a `package.json` update (or a manual `workflow_dispatch`) triggers the Release workflow with three jobs:
   - `check`: read-only, no approval, runs `scripts/release-check.sh`. If the version is already on npm the run is skipped (green); only E404 counts as unpublished, any other error fails; the version must be canonical semver and strictly greater than npm `latest`; versions containing `-` are tagged `next`, otherwise `latest`.
   - `publish`: runs only on `main` for an unpublished version, in the `npm-release` environment, **after maintainer approval**. It runs typecheck, test and build, generates and uploads a CycloneDX SBOM, then runs `npm publish --provenance --access public --tag <tag>`.
   - `github-release`: after a successful publish, creates the `v<version>` GitHub Release with the SBOM attached.
3. Verify with `npm view @mugsun/track-web version`, then update install versions and the changelog in `mugsun-docs`.
