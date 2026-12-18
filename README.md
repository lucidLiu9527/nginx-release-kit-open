# Nginx Release Kit

[![CI](https://github.com/lucidLiu9527/nginx-release-kit-open/actions/workflows/ci.yml/badge.svg)](https://github.com/lucidLiu9527/nginx-release-kit-open/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24.22.1%20%3C25-brightgreen.svg)](.nvmrc)

Copyright © 2026 lucidLiu9527 · [Apache-2.0](LICENSE) · [NOTICE](NOTICE)

面向 Vue / React 静态网页应用的构建、局域网预览、确认发布、Nginx 配置管理与版本回退工具。

> Build, preview, publish, review and roll back Vue / React static sites on Nginx, with a local web console (Chinese UI), CLI, Vite plugin and Docker support. See the Chinese documentation below for details.

当前版本：`0.1.0`。已实现 Next.js 管理台、独立 Worker、SQLite 状态、CLI、Vite 插件，以及独立 Nginx 实例的构建、预览、审查、发布、回退和服务管理。本版本不包含 AI 助手。

## 最快开始（推荐）

1. 双击项目根目录的 `启动.cmd`。首次运行会自动安装管理台依赖。
2. 浏览器自动打开 `http://127.0.0.1:3210`，点「本机直接进入」；也可以输入终端里显示的配对码。
3. 在首页点「浏览…」选择前端项目目录（或直接粘贴路径）。
4. 选择访问方式，点「构建并上线」：
   - **现有 Nginx · 无端口（推荐）**：发布到现有 Nginx 的网站根目录，例如 `C:\inetpub\wwwroot\<站点名>`，直接通过 `http://<本机IP>/<站点名>/` 访问，不额外占用端口。
   - **独立端口**：工具启动自己的 Nginx 实例。端口可以自动分配，也可以从“可用端口”里指定；已被占用的端口会禁用。

构建前会检查项目的直接依赖。如果 `node_modules` 缺失，或项目被移动后 pnpm 的链接失效（常见报错 `Cannot find type definition file for 'vite/client'`），工具会自动执行 `pnpm install` / `npm install` 后重试构建一次。

关闭启动窗口只会停止管理台；已经上线的 Nginx 站点会继续运行。再次双击即可继续管理。

如果管理台已经在运行，再次执行 `pnpm dev` 或双击 `启动.cmd` 只会提示“管理台已经在运行”并打开浏览器，不会因为 3210 端口占用而报错。直接用 `pnpm dev` 时，如果系统 Node 低于 24.22.1，脚本会自动切换到项目自带的 `.tools/node`。

需要 Node.js 24.22.1 或更新的 24.x LTS、pnpm 10.28 和本机 Nginx。启动器优先使用项目 `.tools/node/node.exe` 中已准备的 Node，不要求系统全局安装。也可以手动运行：

```powershell
pnpm install --frozen-lockfile
pnpm dev
```

Windows 也可执行 `.\run.ps1 dev`；验证使用 `.\run.ps1 verify`。Linux / WSL 使用 `./run.sh dev`、`./run.sh verify`，完整步骤见 [Linux 与 WSL 运行手册](docs/LINUX_WSL.md)。

管理台只监听本机，业务站点和预览可单独开启局域网监听。

**移动了项目目录？** Worker 启动时会自动把状态数据库和生成的 Nginx 配置里的旧绝对路径修正到当前位置，并重建快速站点配置。如果业务源码目录也被移动或删除，界面会把站点标为「源目录丢失」，重新选择项目目录再部署一次即可。

另一终端执行 `pnpm demo`（Windows 可用 `.\run.ps1 demo`），可接入并构建自带的 React / Vue 示例；示例不会自动发布。初次审查时，按需勾选“允许启动已停止的目标实例”。

生产构建和运行：

```text
pnpm build
pnpm start
```

Windows 也可用 `.\run.ps1 build` 和 `.\run.ps1 start` 使用项目内准备的 Node。

Windows 下，`NGRK_RUNTIME_ROOT` 须为 ASCII 路径，例如 `D:/ngrk-runtime`；业务源码和统一产物目录支持中文及空格。默认运行目录是本项目的 `.runtime/`。Nginx 的 prefix、PID、临时目录与版本存储分开管理。

## 命令行一键上线

不想打开界面时，也可以在管理台运行的情况下执行：

```powershell
pnpm quick E:\projects\company
```

Windows 默认发布到 `C:\inetpub\wwwroot\company`，并通过本机 IP + `/company/` 访问，例如 `http://局域网ip/company/`；Linux 默认 `/var/www/company`（不可写时回退 `~/www/company`）和 `http://<IP>:8080/company/`。自动识别 pnpm/npm、`dist`、Nginx 和本机局域网 IP。纯静态目录（只有 `index.html`）也可以直接部署，不需要 package.json。

快速部署不会修改系统已有的 `nginx.conf`；独立端口模式的站点配置在 `.runtime/quick/nginx/<站点名>/nginx.conf` 和 `active.conf`，界面里可点「配置」查看。详细规则见 [快速部署](docs/QUICK_DEPLOY.md)。

### 任务记录

- 任务记录使用「列表 + 详情」双栏，支持状态筛选、勾选批量导出（含日志）、批量删除、导出列表和删除已结束任务；详情区可一键复制任务信息和日志。
- 任务页填满内容区，列表和日志各自滚动，不出现外层滚动条。
- 构建、发布、清理和服务操作不会强制跳转页面；任务进度与结果通过右下角软提示显示，可随时进入「任务记录」查看完整日志。

### 系统 Nginx 与受管实例

- 「Nginx 实例」页顶部是「系统 Nginx」面板，显示实际承载快速部署站点的安装（例如 `E:\nginx-1.24.0`）、配置文件和运行状态。
- 可以直接启动、停止、平滑重载、校验系统 Nginx；停止/重载需要确认。
- 系统 Nginx 支持多版本切换：从「Nginx 版本」库选择已导入/下载的版本，只替换二进制，继续使用当前 `nginx.conf`；运行中会自动停止、切换并重启，失败会回滚原版本。
- 支持在页面中直接编辑 `nginx.conf`：保存前自动执行 `nginx -t`，校验失败恢复原配置，运行中保存成功后平滑重载。
- 系统 Nginx 停止时，「一键上线」页会提示并提供启动按钮；启动后 `http://<IP>/<站点名>/` 恢复正常。
- 独立受管实例折叠在「独立发布实例（项目工作台，可选）」中，用于项目工作台的隔离发布；日常快速部署只需要系统 Nginx。

### Nginx 多版本与实例

- 「Nginx 实例」页可以把便携 Nginx 安装目录导入统一版本目录，按 `nginx-<版本号>` 保存。
- 每个实例可以在卡片里切换 Nginx 版本，重启后生效。
- 支持从 nginx.org 获取官方版本并下载 Windows 便携包，自动解压到统一版本目录。
- 启动或重启任一实例时会自动停止其他运行中的受管实例，保证同一时间只有一个 Nginx 运行。
- 启动/停止是一个状态切换按钮，按真实运行状态显示；操作后自动轮询实例状态，避免重复启动或停止。
- 实例支持「网络设置」：监听 `0.0.0.0` 时可通过 `http://<本机IP>:<端口>/` 访问，监听 `127.0.0.1` 时仅本机可访问；修改端口/监听地址会自动重启实例。新建实例默认监听 `0.0.0.0`。
- 如果 IP 访问显示拒绝连接，先检查实例是否监听 `0.0.0.0`，再检查 Windows 防火墙。实例根路径 `/` 和 `/__ngrk_health` 可用于确认端口已生效。
- 实例页每 10 秒自动检测状态，校验、重载、重启均为真实操作；停止优先执行 `nginx -s stop`，pid 丢失时按实例 prefix 兜底清理进程。
- 每个实例提供「清理端口」，只结束属于当前工作区或运行目录的占用进程，并需要确认。

### 站点侧栏

- 已部署站点固定在右侧悬浮显示，独立滚动，可收起为边缘标签；不会挤压主表单。
- 侧栏宽度和高度都可以拖动调整：宽度 300–560px，高度 300px 到窗口底部；拖到最小范围以下会自动收起。
- 每个站点卡片直接提供「打开」「复制」「二维码」「重新部署」「配置」「日志」「删除」。
- 删除站点时可以选择「移到回收站」或「永久删除」。回收站目录可自定义，也可以一键清空；清空只处理由本工具移入的条目。
- 「高级设置」改为弹窗，包含发布目录、产物目录、端口策略和构建日志设置。
- 构建日志默认不落盘；勾选后可以选择保存目录，默认 `.runtime/quick/logs`。部署进度条下方会显示保存路径。

## Docker 容器化

宿主机不需要安装 Node、pnpm 或 Nginx：

```bash
docker compose up -d --build
```

打开 `http://127.0.0.1:3210`。容器内使用独立端口模式，站点默认发布到 `./sites`（容器 `/var/www`），通过 `8080–8090` 映射端口访问；运行状态保存在 `./runtime`（容器 `/data/runtime`）。完整说明见 [Docker 部署](docs/DOCKER.md)。

## 接入业务项目

先在管理台登记 Nginx 实例，再在此仓库生成可安装包：

```text
pnpm package:plugins
```

产物位于 `dist/packages/`，包括 CLI 和可选 Vite 插件。尚未发布到 npm。

在业务项目安装 CLI tarball，然后运行：

```text
pnpm add -D <本仓库>/dist/packages/nginx-release-kit-cli-0.1.0.tgz
pnpm exec ngrk --runtime <本仓库>/.runtime init --id shop-web --name 商城网页 --instance <实例ID> --storage D:/WebReleases --mount /shop/ --manager pnpm
pnpm build:release
```

初始化默认保留原 build 脚本。增加 `--replace-build` 可将原脚本保存为 `build:app`，让普通 `pnpm build` 也进入构建流程。业务构建的资源 base 和路由 basename 必须与挂载路径一致。

TTY 构建结束后可选择启动预览；无 TTY 环境输出结果并结束，不等待输入、不自动发布。正式发布必须确认具体计划和摘要，预览与发布使用同一份不可变 Release。

## 验证与文档

```text
pnpm typecheck
pnpm test
pnpm build
pnpm test:e2e
pnpm package:plugins
pnpm verify:cli
```

上述集成测试使用临时目录和高端口，不操作用户的系统实例。浏览器测试在 Windows 默认使用已安装的 Edge；Linux 可使用 `pnpm exec playwright install --with-deps chromium` 准备浏览器。

- [快速部署](docs/QUICK_DEPLOY.md)
- [Docker 容器化部署](docs/DOCKER.md)
- [运行与接入手册](docs/RUNBOOK.md)
- [Linux 与 WSL 运行手册](docs/LINUX_WSL.md)

当前接管范围为独立受管实例。系统服务提权、已有复杂配置自动合并、远端 SSH 发布、HTTPS / 代理和 SSR 仍属于后续范围。`pnpm verify` 会把当次结果写到本地 `docs/verification/`，该目录不进入版本库。

## 参与贡献与许可

- 参与开发、提交 Issue 或 Pull Request 前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [行为准则](CODE_OF_CONDUCT.md)。
- 安全问题请按 [SECURITY.md](SECURITY.md) 私下报告，不要公开提交 Issue。
- 版本变更记录见 [CHANGELOG.md](CHANGELOG.md)。
- 本项目以 [Apache License 2.0](LICENSE) 开源，分发时请保留 [NOTICE](NOTICE)。
