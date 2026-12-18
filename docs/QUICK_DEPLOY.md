# 快速部署

快速部署是给「已经有一个前端项目，只想把 dist 放到固定目录，并让局域网通过本地 IP + 子路径访问」准备的极简入口。它不要求先登记实例、项目、构建版本或发布计划。

## 两种用法

### 1. 管理台（推荐）

双击项目根目录的 `启动.cmd`，浏览器会自动打开 `http://127.0.0.1:3210`：

1. 点「本机直接进入」。
2. 在「项目目录」点「浏览…」，选择前端项目文件夹；也可以直接粘贴路径。站点名会自动跟随文件夹名。
3. 选择**访问方式**：
   - **现有 Nginx · 无端口（推荐）**：把文件发布到现有 Nginx 的网站根目录（通常是 `C:\inetpub\wwwroot\<站点名>`），通过 `http://<IP>/<站点名>/` 访问。默认目标目录已经是这个位置。
   - **独立端口**：工具启动自己的 Nginx。端口可选「自动分配」或「指定端口」；下拉列表只允许选择空闲端口，已占用端口会标记并禁用。自动分配会跳过 80、8080 等已被占用的端口。
4. 点「构建并上线」。

完成后会显示大号访问地址和二维码。无端口模式是 `http://局域网ip/company/`；独立端口模式会显示端口，例如 `http://局域网ip:8081/company/`。

页面会自动识别 Vite / Vue / React、包管理器、`dist`、本机 IP 和 Nginx。发布目录、端口策略、产物目录放在「高级设置」里，普通使用不需要动。

如果构建报 `Cannot find module`、`Cannot find type definition file`、`TS2688`、`vite: not found` 这类错误，工具会判断为依赖缺失或 `node_modules` 链接失效，自动安装依赖后再重试一次构建。项目目录被移动后最常见的就是这种情况。

无端口模式沿用现有 Nginx 的 `location` 规则。如果站点使用 history 路由，需要现有 Nginx 为 `/站点名/` 配置类似 `try_files $uri $uri/ /站点名/index.html`；否则深链接可能 404。独立端口模式会自动生成正确的 SPA 回退规则。

### 2. 命令行

先确保 Worker 已启动（`pnpm dev` 或 `pnpm start`），然后：

```powershell
pnpm quick E:\projects\company
```

常用参数：

```text
pnpm quick E:\projects\company --name company --port 80
pnpm quick E:\projects\company --ip 局域网ip
pnpm quick E:\projects\company --target D:\sites\company
pnpm quick E:\projects\company --local
pnpm quick E:\projects\company --system
pnpm quick E:\projects\company --managed
pnpm quick --stop company
```

- `--name`：站点名，默认取项目目录名；也是访问子路径 `/<name>/`。
- `--system`：使用现有 Nginx（80 端口，无端口访问）；目录需要位于其网站根目录下。
- `--managed`：使用独立 Nginx 实例；默认 `auto` 会先尝试现有 Nginx，失败时自动回退独立端口。
- `--port`：独立实例的监听端口；Windows 默认 80，被占用时自动尝试 8080/8081/8088。
- `--ip`：局域网访问用的本机 IP；默认自动选择第一个非虚拟网卡地址。
- `--target`：覆盖默认发布目录。
- `--local`：只监听 `127.0.0.1`；默认监听 `0.0.0.0`。
- `--stop`：停止该快速站点。

## 自动识别

| 内容                       | 规则                                                                   |
| -------------------------- | ---------------------------------------------------------------------- |
| 系统                       | Windows / Linux                                                        |
| 包管理器                   | 优先 `pnpm-lock.yaml` + `.pnpm`，其次 `yarn.lock`、`package-lock.json` |
| 构建脚本                   | `package.json` 的 `scripts.build`；没有时使用已有产物或按纯静态目录部署 |
| 产物目录                   | 已有 `dist/index.html` 优先，其次 `build` / `out`；纯静态目录为项目根 |
| Nginx                      | `NGRK_NGINX_BINARY`、系统 `nginx*` 安装、项目 `.tools/nginx-*`         |
| 默认端口（Windows）        | 80；被占用时尝试 8080 / 8081 / 8088                                    |
| 默认端口（Linux 普通用户） | 8080；root 可用 80                                                     |
| 默认目标（Windows）        | `C:\inetpub\wwwroot\<name>`（父目录可写时）                            |
| 默认目标（Linux）          | `/var/www/<name>`（可写时），否则 `~/www/<name>`                       |
| 默认访问路径               | `/<name>/`                                                             |
| 默认地址                   | `http://<局域网IP><:端口>/<name>/`                                     |

Windows 下会优先复用系统已有的 Nginx 安装（例如 `E:\nginx-1.24.0`）。如果 Windows 防火墙拦截了某个 Nginx 二进制，换用已放行的安装即可；工具也会在部署后验证局域网地址并在事件中提示。

## 一次部署做了什么

```text
检查依赖；缺失或 node_modules 链接失效时自动 install（纯静态目录跳过）
  → npm/pnpm run build（纯静态目录跳过）
  → 校验产物 index.html
  → 备份旧发布目录到 .runtime/quick/backups/
  → 原子替换目标目录
  → 现有 Nginx 模式：
       探测 http://127.0.0.1/<name>/ 是否返回刚部署的 index.html
       成功则不启动新 Nginx，直接使用 80 端口
     独立端口模式：
       生成独立 Nginx prefix 和配置
       nginx -t → 启动 / reload
  → HTTP 200 + 首页资源检查 + 局域网地址探测
```

- Nginx 配置在 `.runtime/quick/nginx/<name>/`，不修改系统已有 Nginx 配置：
  - `.runtime/quick/nginx/<name>/nginx.conf`：主配置
  - `.runtime/quick/nginx/<name>/active.conf`：站点 server / location
  - `.runtime/quick/nginx/<name>/logs/`：访问和错误日志
- 管理台「已上线」卡片会显示配置路径，点「查看配置」可以直接看 `active.conf`。
- 目标目录不存在会自动创建。
- 构建失败或替换失败会恢复旧目录；任务记录显示 `restored`。
- 入口 HTML 使用 `no-store`，哈希资源使用 immutable；发布后不会读到旧入口。
- 旧版本保留在 `.runtime/quick/backups/`，需要时可手工取回。

## 移动了项目目录

Worker 启动时会先修正状态数据库里指向旧位置的绝对路径（Nginx prefix、站点配置路径、发布目录等），然后重新生成快速站点的 `nginx.conf` 和 `active.conf`。因此把整个仓库移动到别的盘符或文件夹后，只要重新启动一次 `启动.cmd`，已登记的站点配置就会恢复到新位置。

如果业务源码目录也移动了，界面会把站点显示为「源目录丢失」。点「重新部署」，重新选择项目目录即可；已发布的网站文件不会因为源码移动而消失。

## 删除站点与回收站

在右侧站点栏的站点卡片中点「删除」：

- **移到回收站**：把发布目录移动到回收站目录，并在目录中写入回收标记；站点记录和独立 Nginx 配置会被移除。
- **永久删除**：直接删除发布目录，不可恢复。

站点栏右上角的回收站按钮可以查看当前回收站目录、修改目录、查看已移入的条目并清空。清空只删除带本工具回收标记的目录，不会误删你放在同一目录下的其他文件。默认回收站是 `.runtime/quick/trash`。

## 构建日志

打开「高级设置」→「构建日志」：

- 不勾选：只在任务面板保留本次运行日志。
- 勾选：把安装依赖、构建命令、stdout/stderr 写入一个 `.log` 文件；可以修改保存目录，默认 `.runtime/quick/logs`。
- 部署进度面板会显示日志路径；站点卡片出现「日志」按钮，可以直接查看最近一次保存的构建日志。

## 局域网访问检查

如果其他电脑仍打不开：

1. 确认访问的是 **以太网 IP**，例如 `局域网ip`，不是 WSL / WLAN 地址。
2. 确认 Windows 防火墙允许当前 Nginx 程序或 TCP 80 入站。
3. 确认另一台电脑和本机在同一网段，且没有访客 Wi-Fi / VPN / 交换机隔离。

工具会把局域网地址探测结果写入任务结果 `lanReachable`，但“本机访问成功”不能完全替代第二台设备的真实验收。

## 边界

- 快速部署面向单个静态站点，不做多项目共享实例、预览、审批或历史版本 UI。
- 需要多项目、审查计划、回退记录时，使用「项目工作台」的完整流程。
- Nginx 不会注册为 Windows 服务 / systemd；WSL 关闭后站点停止。
- Windows 的 `C:\inetpub\wwwroot` 通常需要当前用户有写权限；没有权限时会明确报错。
- 目标目录不能位于项目源码目录内部，避免覆盖源码。
- Vite `base` 建议使用 `./` 或 `/`。如果产物引用 `/app/assets/...` 这类固定子路径，快速部署会验证失败并提示修改 base。
- 当前快速配置只生成静态站点和 `/ <name> /` 路径，不自动复制你现有的 SSL 证书、`/api` 反向代理、MinIO 代理等自定义规则；这些仍需在完整 Nginx 配置中维护。
