# 参与贡献

感谢你愿意改进 Nginx Release Kit。无论是报告问题、完善文档还是提交代码，都欢迎参与。

## 开发环境

| 依赖    | 要求                                                              |
| ------- | ----------------------------------------------------------------- |
| Node.js | `24.22.1` 或更新的 24.x LTS（见 `.nvmrc`）                         |
| pnpm    | `10.28.0`                                                         |
| Nginx   | 本机可执行的 Nginx（运行集成测试、真实发布流程时需要）            |
| 浏览器  | Playwright 浏览器（仅 `pnpm test:e2e` / `pnpm verify` 需要）       |

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Linux / WSL 与 Docker 的运行方式见 [docs/LINUX_WSL.md](docs/LINUX_WSL.md) 和 [docs/DOCKER.md](docs/DOCKER.md)。

## 提交前自检

```sh
pnpm typecheck
pnpm test
pnpm build          # 涉及构建、Worker、管理台或脚本时
pnpm test:e2e       # 涉及界面或发布流程时
```

`pnpm verify` 会依次执行完整验证并把结果写到本地 `docs/verification/`（不进入版本库）。没有 Nginx 时，部分真实 Nginx 集成测试会跳过；设置 `NGRK_REQUIRE_NGINX=1` 可让缺失 Nginx 时直接失败。

## 提交代码

1. 先搜索已有 Issue；较大的改动建议先开 Issue 或 Discussion 对齐方案。
2. 从 `main` 创建分支，例如 `fix/quick-deploy-port`、`feat/rollback-ui`。
3. 保持改动聚焦，沿用现有代码风格与命名；不要混入无关格式化。
4. 为行为变更补充测试，并同步更新相关文档。
5. 提交信息使用清晰的祈使句摘要（例如 `fix: restore previous release when reload fails`）。
6. 提交 Pull Request 时填写模板中的验证方式和检查清单。

## 代码约定

- TypeScript 严格模式，ESM；跨包导入使用 `@nginx-release-kit/*` 工作区包名。
- 界面文案与文档以简体中文为主；代码标识符、注释中的技术术语使用英文。
- 发布、回退和 Nginx 操作涉及真实文件与进程，新增逻辑必须保留失败恢复、校验与明确错误提示。
- 不要提交密钥、配对凭据、个人绝对路径、局域网 IP、`.runtime/` 运行目录、`.tools/` 二进制或构建产物。
- 新增第三方依赖请确认许可证与 Apache-2.0 兼容，并更新 `pnpm-lock.yaml`。

## 报告问题

- 普通 Bug 和功能建议请使用 [Issue 模板](https://github.com/lucidLiu9527/nginx-release-kit-open/issues/new/choose)。
- 安全漏洞请按 [SECURITY.md](SECURITY.md) 私下报告，不要公开提交 Issue。
- 参与本项目即表示同意遵守 [行为准则](CODE_OF_CONDUCT.md)。
