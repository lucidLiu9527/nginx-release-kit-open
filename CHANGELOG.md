# 更新日志

本项目的所有重要变更都会记录在此文件。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.1.0] - 2026-12-18

首个公开版本。

### 新增

- Next.js 管理台与独立 Worker：本机配对登录、SQLite 状态存储、任务记录与日志。
- 快速部署：自动识别 pnpm / npm、构建脚本、产物目录与 Nginx，支持「现有 Nginx · 无端口」和「独立端口」两种访问方式，支持纯静态目录。
- 项目工作台：构建、同产物局域网预览、配置审查、确认发布、历史回退和失败恢复。
- Nginx 实例管理：多版本导入与下载、版本切换、网络设置、校准 / 重载 / 重启、端口清理。
- 系统 Nginx 管理：状态检测、启停、平滑重载、配置编辑校验与版本切换。
- CLI（`ngrk`）与 Vite 插件：接入业务项目，生成可安装包用于本地安装。
- Docker 容器化部署与跨平台启动器（`启动.cmd`、`run.ps1`、`run.sh`）。
- 单元测试、集成测试、Playwright 端到端测试与 GitHub Actions CI。

### 已知边界

- 仅支持静态站点、本机单用户和独立受管 Nginx / 系统 Nginx；不包含系统服务提权、复杂已有配置自动合并、远端 SSH 发布、HTTPS / 反向代理自动配置和 SSR。
- 本版本不包含 AI 助手。

[Unreleased]: https://github.com/lucidLiu9527/nginx-release-kit-open/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/lucidLiu9527/nginx-release-kit-open/releases/tag/v0.1.0
