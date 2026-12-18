# Docker 容器化部署

项目提供 `Dockerfile` 和 `docker-compose.yml`，把管理台、Worker 和受管 Nginx 一起放进 Linux 容器运行。宿主机不需要安装 Node、pnpm 或 Nginx。

## 快速启动

```bash
docker compose up -d --build
```

启动后在**宿主机**打开：

```text
http://127.0.0.1:3210
```

管理台仍然只建议在宿主机本机访问；容器内的管理服务绑定 `0.0.0.0` 是为了让 Docker 端口映射能够转发，不要直接把 3210 暴露到不可信网络。

## 目录与端口

| 宿主机 | 容器 | 用途 |
| --- | --- | --- |
| `./runtime` | `/data/runtime` | SQLite、凭据、Nginx prefix、快速部署配置、回收站 |
| `./sites` | `/var/www` | 快速部署的站点文件 |
| `3210` | `3210` | 管理台 |
| `8080–8090` | `8080–8090` | 独立端口站点 |

快速部署在容器内默认使用 `NGRK_QUICK_PORT=8080`，并在 8080–8090 中选择空闲端口。因此站点地址通常是：

```text
http://<宿主机IP>:8080/<站点名>/
```

如果希望用宿主机已有的 Nginx 提供无端口访问，可以：

1. 把容器 `./sites` 目录作为现有 Nginx 的静态目录；或
2. 在宿主机 Nginx 中反向代理到容器的 `8080` 端口。

容器内不使用「系统 Nginx」模式；即使容器里安装了 nginx，也由本工具以独立 prefix 启动受管实例。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NGRK_ROOT` | `/app` | 工作区根目录 |
| `NGRK_RUNTIME_ROOT` | `/data/runtime` | 持久化运行目录 |
| `NGRK_NGINX_BINARY` | `/usr/sbin/nginx` | 容器内 Nginx |
| `NGRK_CONSOLE_HOST` | `0.0.0.0` | 管理台监听地址 |
| `NGRK_WORKER_HOST` | `0.0.0.0` | Worker 监听地址 |
| `NGRK_QUICK_PORT` | `8080` | 快速部署首选端口 |
| `NGRK_PUBLIC_HOST` | `localhost` | 生成站点地址时使用的容器外主机名/IP；局域网访问时改为宿主机 IP |
| `NGINX_RELEASE_KIT_DOCKER` | `1` | 让管理台显示 Docker 标识 |

## 数据备份

- 版本、任务、站点记录在 `./runtime`。
- 已发布文件在 `./sites`。
- 回收站在 `./runtime/quick/trash`。
- 构建日志默认在 `./runtime/quick/logs`。

备份这两个宿主机目录即可。升级镜像前建议先停止容器并备份。

## 常用命令

```bash
docker compose logs -f
docker compose restart
docker compose down
docker compose up -d --build
```

## 限制

- 管理台设计为单机管理，不建议把 3210 暴露到公网。
- 容器内无法接管宿主机已有的系统 Nginx；需要无端口访问时使用宿主机 Nginx 反代或直接托管 `sites` 目录。
- Windows 宿主机需要 Docker Desktop 使用 Linux containers。
