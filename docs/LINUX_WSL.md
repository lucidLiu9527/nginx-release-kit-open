# Linux 与 WSL 运行手册

本项目在 Linux 与 WSL2（Ubuntu）中使用与 Windows 相同的 Worker、CLI 和发布事务。区别主要在运行目录、Nginx 二进制、权限和浏览器依赖。

## 前置条件

| 依赖    | 要求                                                                   |
| ------- | ---------------------------------------------------------------------- |
| Node.js | `24.22.1` 或更新的 24.x LTS，不能使用 root 构建                        |
| pnpm    | `10.28.0`                                                              |
| Nginx   | 可执行的 Linux 二进制，例如 `apt install nginx` 后的 `/usr/sbin/nginx` |
| 浏览器  | Playwright Chromium（仅 `test:e2e` / `verify` 需要）                   |

```sh
node --version
pnpm --version
id -u                 # 必须不是 0
command -v nginx
```

## 原生 Linux

```sh
cd /path/to/nginx-release-kit-open
pnpm install --frozen-lockfile
export NGRK_RUNTIME_ROOT="$HOME/ngrk-runtime"
export NGRK_NGINX_BINARY="$(command -v nginx)"
pnpm dev
```

管理台仍在 `http://127.0.0.1:3210`，业务站点和预览使用实例登记时配置的端口。运行目录必须是当前用户可写的绝对路径；Windows 的 `.runtime`、`ngrk.local.json` 和 `node_modules` 不能跨系统复用。

生产模式：

```sh
pnpm build
pnpm start
```

或使用启动器：

```sh
./run.sh build
./run.sh start
```

## WSL2

推荐把仓库复制到 WSL 的 ext4 文件系统，而不是直接在 `/mnt/e` 上安装依赖：

```sh
rsync -a --exclude node_modules --exclude .git --exclude .runtime \
  /mnt/e/<仓库所在目录>/nginx-release-kit-open/ ~/ngrk-src/
cd ~/ngrk-src
pnpm install --frozen-lockfile
export NGRK_RUNTIME_ROOT="$HOME/ngrk-runtime"
export NGRK_NGINX_BINARY="$(command -v nginx)"
pnpm dev
```

从 Windows 浏览器访问 `http://localhost:3210`。WSL2 通常会把监听在 `127.0.0.1` 的端口转发到 Windows；如果转发被关闭，需要在 WSL 内用 `hostname -I` 获取地址，并自行确认防火墙规则。管理台 Host 校验只接受 `localhost` / `127.0.0.1`，不要把管理台直接暴露到局域网。

WSL 下不要复用：

- Windows 的 `node_modules`（包含 Windows 原生模块）；
- Windows 的 `.runtime`（包含 Windows 绝对路径和 SQLite 状态）；
- Windows 的 `.tools` 中的 `nginx.exe`。

预览和业务站点使用高端口；WSL NAT 可能阻断第二台物理设备的访问，不能用 Windows 主机访问成功代替真实局域网验收。

WSL 默认没有 systemd。关闭 WSL 前应先停止活动预览、受管 Nginx 和 Worker；不要绕过工具直接启动存在未决事务的实例。

## 验证

```sh
pnpm exec playwright install chromium   # 只安装浏览器，不安装系统依赖
./run.sh verify
```

也可以直接运行：

```sh
pnpm typecheck
pnpm test
pnpm build
pnpm test:e2e
```

验证结果按平台写在本地，不进入版本库：

- Windows：`docs/verification/`
- WSL：`docs/verification/wsl/`
- 原生 Linux：`docs/verification/linux/`

`NGRK_REQUIRE_NGINX=1` 会让真实 Nginx 集成测试在找不到二进制时直接失败，而不是静默跳过。`pnpm verify` 默认设置该变量。

## 已知边界

- 受管站点关闭 HTTP keep-alive 并等待旧 worker 退出，避免发布/回退后旧连接继续读到旧版本。代价是静态资源请求不复用连接；这是本机发布工具为版本可见性做的取舍。
- 工具不接管 systemd / 系统已有 Nginx 配置，也不会自动提权或修改防火墙。
- Linux 原生 AppArmor / SELinux、真实第二台局域网设备和物理断电恢复仍需单独验收。
