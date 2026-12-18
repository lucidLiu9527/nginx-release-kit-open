# 运行与接入手册

## 运行目录与端口

源码仓库包含管理台和工具运行端；业务项目只安装 CLI / 可选插件。

| 内容     | 默认值                                            |
| -------- | ------------------------------------------------- |
| 管理台   | `http://127.0.0.1:3210`                           |
| Worker   | `http://127.0.0.1:4317`，需要本机 Bearer 凭据     |
| 运行目录 | 本仓库 `.runtime/`，可用 `NGRK_RUNTIME_ROOT` 修改 |
| 示例站点 | 由 `pnpm demo` 登记在 8080，不自动启动或发布      |
| 临时预览 | 分配高端口，默认 60 分钟到期                      |

端口可通过 `NGRK_CONSOLE_PORT`、`NGRK_WORKER_PORT` 修改；当前 CLI 的 `ui` 快捷入口默认打开 3210，自定义端口时直接使用启动终端给出的地址。

Windows 示例：

```powershell
$env:NGRK_RUNTIME_ROOT = 'D:\ngrk-runtime'
$env:NGRK_NGINX_BINARY = 'D:\nginx\nginx.exe'
pnpm dev
```

Linux 示例：

```sh
NGRK_RUNTIME_ROOT="$HOME/ngrk-runtime" NGRK_NGINX_BINARY=/usr/sbin/nginx pnpm dev
```

WSL 应先复制到 ext4 目录并重新安装依赖，不能复用 Windows 的 `node_modules` / `.runtime`；完整说明见 [Linux 与 WSL 运行手册](LINUX_WSL.md)。

Worker、源码构建和 Nginx 独立实例使用普通用户身份及高端口。工具当前不提供 sudo / Administrator helper，不接管 systemd unit，也不更改系统防火墙。

Windows 运行目录使用 ASCII 路径；测试确认中文及空格可以出现在静态版本目录中。原因来自本机便携版 Nginx 命令行 prefix 的实际编码失败，不能仅靠替换 conf 中的反斜杠解决。

## 首次使用

1. `pnpm dev`，或 `pnpm build` 后执行 `pnpm start`。
2. 用终端配对码连接管理台。浏览器得到 HttpOnly、SameSite=Strict 的会话，业务页面不持有管理 token。
3. 登记已有 Nginx 二进制、监听地址、端口和版本存储根目录。登记会生成独立 prefix 并执行真实 `nginx -t`。
4. 接入业务项目，填写项目根目录、构建脚本、输出目录和挂载路径。目录必须真实存在且不能经过链接 / junction；源码与版本根目录不能互相包含。
5. 构建并等待“产物就绪”。先预览，必要时允许局域网访问并选择地址、查看二维码。
6. 审查配置 diff、完整 conf、React Flow 路径图，输入示例 URL 推演映射。
7. 初次发布若实例未启动，在审查页允许启动实例；变更此选项会生成新的审查计划。
8. 确认具体版本、路径和配置后发布；观察真实命令、HTTP 版本标记和资源检查结果。

`ready` 表示产物待发布；`succeeded` 表示当前任务成功；`restored` 表示本次发布失败但恢复成功；`recovery_required` 表示自动恢复没有通过，实例被冻结。

正式 URL 的主机可访问性与 LAN 可访问性分别判断。选择 `0.0.0.0` 后，另一个设备仍可能被主机防火墙、访客 Wi-Fi 隔离或 VPN 路由阻断；工具不把本机探测结果当成第二台设备的访问证据。

## Vite 插件

安装 `dist/packages/nginx-release-kit-vite-plugin-0.1.0.tgz`，完成 CLI 初始化后，在 Vite 配置中加入：

```ts
import { defineConfig } from "vite";
import releaseKit from "@nginx-release-kit/vite-plugin";

export default defineConfig({
  base: "/shop/",
  plugins: [releaseKit()],
});
```

插件只在成功写出客户端构建后向 Worker 登记收集任务，不自动发布。SSR / watch 未启用。CLI 包装构建会注入构建 ID，插件据此避免重复收集。`ngrk.config.json` 保存项目接入信息，`ngrk.local.json` 保存本机运行目录位置；凭据不写入业务配置。

当前接入配置在注册时确定，直接修改项目 JSON 不会重写已经发布的路由。需要改变线上挂载或实例布局时，应先按新路径构建并登记相应项目 / 实例，审查差异后切换；原地配置编辑迁移界面尚未提供。

## 快速部署

只有一个静态前端项目时，优先用默认首页「快速部署」或：

```powershell
pnpm quick E:\projects\company
```

它会自动识别包管理器、构建脚本、产物目录和本机 IP，构建后复制到 `C:\inetpub\wwwroot\<name>`（Windows）或 `/var/www/<name>` / `~/www/<name>`（Linux），生成独立 Nginx prefix，并监听 `0.0.0.0`。Windows 默认端口 80，访问地址为 `http://<局域网IP>/<name>/`；Linux 普通用户默认 8080。`pnpm quick --stop company` 可停止。完整说明见 [快速部署](QUICK_DEPLOY.md)。

快速部署不替代完整发布事务；需要多项目、预览、配置审查和历史回退时使用「项目工作台」。

## CLI 命令

```text
ngrk --runtime <目录> status
ngrk doctor --project shop-web
ngrk build --project shop-web
ngrk build --project shop-web --import-only
ngrk preview <releaseId> --lan
ngrk plan <releaseId> --project shop-web --start
ngrk publish <planId> --hash <完整审查摘要>
ngrk plan <旧releaseId> --project shop-web --rollback
ngrk service <instanceId> test --revision <当前配置版本>
ngrk service <instanceId> quit --revision <当前配置版本> --confirm-impact
```

`init` 会保存运行目录，之后在该业务目录中可省略 `--runtime`。非交互发布缺少明确摘要会失败；`--json` 输出结构化结果。计划 30 分钟有效，确认记录 10 分钟有效；实例基线变化后必须重新审查。

## 存储和清理

```text
<runtime>/
  credentials.json             # 私有配对凭据
  worker.owner                 # 单 Worker 占用记录
  state/ngrk.sqlite            # SQLite + WAL
  nginx/<instanceId>/          # prefix、PID、日志、配置 generations、恢复日志
  previews/<previewId>/        # 独立预览实例

<storageRoot>/projects/<id>/
  staging/<buildId>/
  releases/<releaseId>/www/<mount>/
  shared/www/<mount>/assets/
```

发布目录不可手工修改。文件清单与 SHA-256 在收集和发布前核验；工具探测标记只包含版本 ID 和产物摘要。

只对已识别为哈希命名且同一前缀全部满足条件的资源启用共享池。URL 相同但内容不同会阻止发布；未知或混合资源前缀使用版本目录，不保证旧页面的懒加载能力。入口 HTML 使用 `no-store`，避免同秒同大小文件复用旧 ETag；HTML 不使用 immutable；缺失 JS / CSS 返回 404。

清理保护当前版本、最近版本、活动预览、未结束任务、有效计划及人工保留的版本。退出线上状态的版本会记录使用时间，避免创建较早的版本刚退役就被删除。共享池只删除已登记、无保留版本引用且超过保留期限的资源；发现外部改动时停止清理。

## 回退和恢复

历史回退生成新的审查计划和部署记录，不覆盖其他项目的新版本。项目暂停返回 503；停止 Nginx 会影响该实例全部项目。

配置校验失败不发送 reload。重载后的版本或资源验证失败，会恢复原入口、校验旧配置并重新验证旧版本。Worker 重启先处理未完成事务，再开放 API，不会盲目重放未知命令。部署会等待旧 worker 退出；受管主配置设置 `worker_shutdown_timeout 5s` 并关闭 HTTP keep-alive（`keepalive_timeout 0`），避免旧连接在发布或回退后继续读到旧版本。代价是每个静态资源请求重新建立连接；本机 / 局域网静态站点优先保证版本可见性。

实例进入 `recovery_required` 后，查看任务的原始错误和恢复错误、`<prefix>/journals/` 与日志。修复外部权限、被占用文件或损坏的主配置后，在实例页点击“重试恢复”。没有恢复日志的外部漂移不自动接受，应对照登记基线审查。

不要绕过工具启动存在未决事务的实例。当前独立实例没有安装系统开机自启服务；如需开机运行，应由服务管理器先启动 Worker、完成恢复，再通过受管接口启动 Nginx。直接运行 nginx.exe 会绕过工具恢复检查。

## 备份、迁移和卸载

一致性备份应在没有运行任务时停止 Worker，复制整个运行目录和全部已登记的版本存储目录；复制 SQLite 时同时保留未合并的 `-wal` / `-shm` 文件，或在正常关闭后复制数据库。单独复制数据库不包含版本文件和 conf。

当前存储包含绝对路径，迁移到另一目录或另一台主机不能只移动文件后改一个变量。保留原环境，重新登记目标实例与项目，导入并校验产物，再通过正常发布事务切换。跨主机迁移和自动路径重写属于后续能力。

卸载前停止活动预览和工具管理的 Nginx 实例，再退出 Worker。移除业务 CLI / 插件及脚本包装后恢复原 build；删除工具源码或依赖不会自动删除已发布网站。运行数据和版本目录只能由用户按备份与保留需求单独清理。

## 当前明确边界

仅支持静态产物、本机单用户、独立受管 Nginx。尚未提供系统服务提权、已有复杂配置合并、远端发布、证书、代理、SSR、分布式锁、自动存储迁移及正在执行任务的取消 API。

HTTP 检查证明服务端返回的版本和资源，不能证明业务 API / 数据库兼容，也不能清空客户端已有 Service Worker 或浏览器缓存。PWA 应用需另做客户端更新验收。
