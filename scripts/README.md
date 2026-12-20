# 仓库脚本

所有维护脚本统一放在 `scripts/`，从仓库根目录运行。

| 用途 | 入口 / 实现 | 说明 |
| --- | --- | --- |
| 构建 | `npm run build` / `clean.mjs` | 清理并生成 dist |
| 单元测试 | `npm test` / `test.mjs` | 编译测试、执行并清理临时输出 |
| npm 安装验证 | `npm run test:install` / `install-smoke.mjs` | 先构建；验证 npm 包安装与启动 |
| 系统凭据验证 | `npm run test:credentials` / `credential-smoke.mjs` | 先构建；使用随机测试命名空间 |
| 独立二进制构建 | `npm run build:standalone -- <target>` / `build-standalone.mjs` | Bun 构建与校验和 |
| 独立二进制验证 | `npm run test:standalone` / `standalone-smoke.mjs` | 先构建对应平台二进制 |
| 安装器验证 | `npm run test:installer` / `installer-smoke.mjs` | 先构建二进制；离线检查安装和校验和拒绝行为 |
| CLI 发布 | `gh workflow run release-cut.yml -f version=X.Y.Z`（手动）/ `release-entry.mjs`（tag 校验）/ `release-package-local`（应急） | 手动发版走 release-cut.yml workflow_dispatch：校验 main 上 package.json 版本、建 annotated tag 并 dispatch publish.yml（npm 用仓库 secret NPM_TOKEN，无需本机 npm login）；已有 tag 重试：`gh workflow run publish.yml --ref vX.Y.Z`；本机全量发布仅应急 |
| CLI 自动发版 | `.github/workflows/auto-release.yml` | main 上 CI 通过后，若自上个 vX.Y.Z 起有面向用户的改动（非 docs/*.md/.github），自动补丁版本号 bump、建 tag 并触发 publish.yml；仓库变量 `AUTO_RELEASE_DISABLED=true` 可关停；`release: v*` 提交会被跳过，手动发版走 release-cut.yml workflow_dispatch |
| Landing 发布 | `.github/workflows/site.yml` | 持续部署：site/** 或 install/start 脚本合并 main 自动部署 Pages；应急 `gh workflow run site.yml`（可带 landing/v tag 重试） |
| 发布目录 | `release-catalog.mjs` | 定义 CLI / Landing 发布单元 |
| 发布入口验证 | `node --test scripts/release-entry.test.mjs` | 隔离 Git 仓库，不连接生产 |
| 线上站点验证 | `verify-site-release.mjs` | Pages 工作流检查发布 SHA |
| 发布治理钩子 | `release-freeze.mjs`、`release-publish.mjs`、`release-verify.mjs` | 由 `.agents/skills-config/project-governance/release-workflow.json` 引用 |

npm 包安装与独立二进制安装器测试覆盖不同分发方式，均保留。
`release-package-local` 是 CLI 本地发布实现：在本机完成 npm 主包、八个平台二进制（bun 交叉编译）、`@frelyhq/cli-<平台>` 回退包、npmmirror 同步与 GitHub Release；各步骤幂等，失败后重跑续传。仅作应急（Actions 不可用时）：需本机 `npm login`，并先在 Actions 里禁用 publish.yml，否则 tag 推送会触发重复发布。
`release-package` 是内部实现（推送 annotated tag 后由 publish.yml 随 tag push 自动运行），不再是手动发版入口；手动发版用上面的 release-cut.yml，重试已有 tag 用 `gh workflow run publish.yml --ref vX.Y.Z`。
根目录 `install.sh` / `install.ps1` 是对外分发的仅安装脚本，`start.sh` / `start.ps1` 在安装后继续登录并进入 MCP 流程；`release-platform-packages.mjs` 把各平台程序打包成 `@frelyhq/cli-<平台>` npm 包（安装器的国内回退源）；`site/build.mjs` 是站点构建实现，保留原位置。

本仓库已移除旧目录软链接、废弃发布转发入口和不可执行的本地 tag 发布入口。使用 `node scripts/release-entry.mjs --validate-tag` 校验发布身份；CLI 手动发版走 release-cut.yml workflow_dispatch，Landing 由 site.yml 持续部署（合并 main 自动发布）。

发布约束见 [发布说明](../docs/release-entry/README.md)。
