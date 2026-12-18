import { constants as fsConstants, promises as fs } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  AppError,
  assert,
  quickDeployInput,
  type Instance,
  type Job,
  type QuickConfig,
  type QuickDefaults,
  type QuickDeployInput,
  type QuickDetection,
  type QuickPortOptions,
  type QuickSite,
  type QuickTrashEntry,
  type QuickTrashState,
} from "@nginx-release-kit/contracts";
import {
  chooseOutputDir,
  inferOutputDir,
  prefixBuiltAssets,
  withPublishBase,
  type Engine,
} from "@nginx-release-kit/core";
import {
  atomicWrite,
  discoverNginx,
  inside,
  networkAddresses,
  now,
  packageManagerCommand,
  packageManagerInstallCommand,
  quoteNginx,
  run,
  uid,
} from "@nginx-release-kit/platform";
import {
  entryFile,
  inspectInstance,
  mainFile,
  masterConfig,
  signalInstance,
  startInstance,
  testConfig,
} from "@nginx-release-kit/nginx";

const terminal = new Set(["succeeded", "failed", "restored", "cancelled"]);
const exists = (file: string) =>
  fs
    .stat(file)
    .then(() => true)
    .catch(() => false);
const writable = (file: string) =>
  fs
    .access(file, fsConstants.W_OK)
    .then(() => true)
    .catch(() => false);
type LocalResponse = {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
};
/**
 * Node's bundled fetch (undici) can throw an uncatchable assertion on some
 * malformed/truncated local Nginx responses. Verification talks to a local
 * server we just started, so the stable core http client is the safer choice.
 */
function getLocal(
  url: string,
  options: {
    headers?: Record<string, string>;
    timeout?: number;
    maxBytes?: number;
  } = {},
): Promise<LocalResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(url),
      client = target.protocol === "https:" ? https : http,
      request = client.get(
        target,
        {
          headers: {
            Connection: "close",
            ...options.headers,
          },
        },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            text += chunk;
            if (text.length > (options.maxBytes ?? 2_000_000))
              request.destroy(new Error("响应过大"));
          });
          response.on("end", () =>
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
              text,
            }),
          );
          response.on("error", reject);
        },
      );
    request.setTimeout(options.timeout ?? 10_000, () =>
      request.destroy(new Error("请求超时")),
    );
    request.on("error", reject);
  });
}
async function followLocal(url: string, hops = 5): Promise<LocalResponse> {
  const response = await getLocal(url, { timeout: 10_000 });
  const location = response.headers.location;
  const next =
    typeof location === "string"
      ? location
      : Array.isArray(location)
        ? location[0]
        : "";
  if (
    hops > 0 &&
    response.status >= 300 &&
    response.status < 400 &&
    next
  )
    return followLocal(new URL(next, url).toString(), hops - 1);
  return response;
}
const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63) || "site";
function mountPathFor(name: string) {
  return `/${name}/`;
}
function lanAddresses() {
  const addresses = networkAddresses().filter(
      (item) =>
        !/wsl|vethernet|virtual|vmware|loopback|hyper-v/i.test(item.name) &&
        !item.address.startsWith("127."),
    ),
    configured = process.env.NGRK_PUBLIC_HOST?.trim();
  if (configured)
    return [
      { name: "配置的访问地址", address: configured },
      ...addresses.filter((item) => item.address !== configured),
    ];
  return addresses;
}
function siteUrl(
  port: number,
  listenAddress: "127.0.0.1" | "0.0.0.0",
  lanIp: string,
  mountPath: string,
) {
  const host = listenAddress === "0.0.0.0" ? lanIp : "127.0.0.1",
    portPart = port === 80 ? "" : `:${port}`;
  return `http://${host}${portPart}${mountPath}`;
}
function siteInstance(site: QuickSite): Instance {
  return {
    id: `quick-${site.name}`,
    createdAt: site.createdAt,
    name: site.name,
    binary: site.nginxBinary,
    storageRoot: path.dirname(site.targetRoot),
    listenAddress: site.listenAddress,
    port: site.port,
    serverName: "_",
    prefix: site.prefix,
    revision: 1,
    generation: "quick",
    configHash: "quick",
    state: "ready",
  };
}
function serverConfig(
  targetRoot: string,
  mountPath: string,
  port: number,
  listenAddress: "127.0.0.1" | "0.0.0.0",
  lanIp: string,
) {
  const mount = mountPath.endsWith("/") ? mountPath : `${mountPath}/`,
    base = mount.slice(0, -1),
    root = quoteNginx(targetRoot),
    serverNames =
      listenAddress === "0.0.0.0"
        ? [lanIp, "localhost"].filter(Boolean).join(" ")
        : "localhost",
    // The publish folder does not have to be named after the site. Rewriting
    // the mount prefix and rooting each location at targetRoot keeps the URL
    // stable while the folder can live anywhere.
    strip = (rest: string) => `rewrite ^${mount}(.*)$ ${rest} break;`;
  return `server {
  listen ${listenAddress}:${port};
  server_name ${serverNames || "_"};
  charset utf-8;
  index index.html;
  root ${root};
  location = /index.html {
    internal;
  }
  location = ${base} {
    return 301 ${mount};
  }
  location ^~ ${mount}assets/ {
    ${strip("/$1")}
    try_files $uri =404;
    add_header Cache-Control "public, max-age=31536000, immutable";
  }
  location ^~ ${mount} {
    ${strip("/$1")}
    add_header Cache-Control "no-store" always;
    try_files $uri $uri/ /index.html;
  }
  location / {
    return 404;
  }
}
`;
}
async function portInUse(port: number) {
  const hosts = [
    "127.0.0.1",
    ...networkAddresses().map((item) => item.address),
  ];
  for (const host of hosts) {
    const used = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ host, port });
      const finish = (value: boolean) => {
        socket.destroy();
        resolve(value);
      };
      socket.setTimeout(250, () => finish(false));
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
    });
    if (used) return true;
  }
  return false;
}
async function portAvailable(port: number) {
  // A TCP connect is the reliable signal on Windows: binding 0.0.0.0 can
  // succeed even while another process already owns the port.
  if (await portInUse(port)) return false;
  return new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "0.0.0.0", () => {
      server.close(() => resolve(true));
    });
  });
}
async function freePort(preferred = 80) {
  for (const port of [...new Set([preferred, 80, 8080, 8081, 8088])]) {
    if (await portAvailable(port)) return port;
  }
  return new Promise<number>((resolve) => {
    const server = net.createServer();
    server.listen(0, "0.0.0.0", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}
async function defaultTarget(name: string) {
  const candidates =
    process.platform === "win32"
      ? [
          path.join("C:\\inetpub\\wwwroot", name),
          path.join(os.homedir(), "www", name),
        ]
      : [path.join("/var/www", name), path.join(os.homedir(), "www", name)];
  for (const candidate of candidates) {
    const parent = path.dirname(candidate);
    try {
      await fs.mkdir(parent, { recursive: true });
      if (await writable(parent)) return candidate;
    } catch {
      /* fall through to the next writable location */
    }
  }
  return candidates[candidates.length - 1];
}
async function detectFramework(
  projectRoot: string,
  packageJson: Record<string, unknown>,
) {
  const dependencies = {
      ...(packageJson.dependencies as Record<string, string> | undefined),
      ...(packageJson.devDependencies as Record<string, string> | undefined),
    },
    frameworks: string[] = [];
  if (dependencies.next) frameworks.push("Next.js");
  if (dependencies.nuxt) frameworks.push("Nuxt");
  if (dependencies["@vue/cli-service"]) frameworks.push("Vue CLI");
  else if (dependencies.vue) frameworks.push("Vue");
  if (dependencies["react-scripts"]) frameworks.push("Create React App");
  else if (dependencies.react) frameworks.push("React");
  for (const file of [
    "vite.config.js",
    "vite.config.ts",
    "vite.config.mjs",
    "vite.config.mts",
  ])
    if (await exists(path.join(projectRoot, file))) {
      frameworks.push("Vite");
      break;
    }
  return frameworks.length ? frameworks.join(" + ") : "静态站点";
}
const missingDependencyPatterns = [
  /Cannot find module/i,
  /Cannot find package/i,
  /Cannot find type definition file/i,
  /TS2688/i,
  /ERR_MODULE_NOT_FOUND/i,
  /Module not found/i,
  /is not recognized as an internal or external command/i,
  /不是内部或外部命令/i,
  /command not found/i,
  /vite: not found/i,
  /tsc: not found/i,
];
function looksLikeMissingDependency(output: string) {
  return missingDependencyPatterns.some((pattern) => pattern.test(output));
}
/**
 * Checks direct dependencies rather than only `node_modules`. A project that
 * was moved leaves pnpm's top-level links pointing at the old absolute path,
 * so the folder exists while `vite/client` and `@types/node` are missing.
 */
async function dependenciesReady(projectRoot: string) {
  if (await exists(path.join(projectRoot, ".pnp.cjs"))) return true;
  const packagePath = path.join(projectRoot, "package.json");
  if (!(await exists(packagePath))) return true;
  const packageJson = JSON.parse(
    await fs.readFile(packagePath, "utf8"),
  ) as Record<string, unknown>;
  const names = [
    ...Object.keys((packageJson.dependencies ?? {}) as Record<string, string>),
    ...Object.keys(
      (packageJson.devDependencies ?? {}) as Record<string, string>,
    ),
  ];
  if (!names.length) return true;
  const modules = path.join(projectRoot, "node_modules");
  if (
    !(await fs
      .stat(modules)
      .then((stat) => stat.isDirectory())
      .catch(() => false))
  )
    return false;
  for (const name of names) {
    const installed = await fs
      .stat(path.join(modules, name))
      .then(() => true)
      .catch(() => false);
    if (!installed) return false;
  }
  return true;
}

const trashMarker = ".ngrk-trash.json";
async function movePath(source: string, destination: string) {
  try {
    await fs.rename(source, destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!["EXDEV", "EPERM", "EACCES", "ENOTEMPTY"].includes(code ?? ""))
      throw error;
    await fs.cp(source, destination, { recursive: true });
    await fs.rm(source, { recursive: true, force: true });
  }
}

export class QuickDeployer {
  private readonly cancels = new Map<string, AbortController>();
  constructor(
    private readonly engine: Engine,
    private readonly workspaceRoot: string,
  ) {}
  cancel(jobId: string) {
    const job = this.engine.store.get<Job>("job", jobId);
    assert(job, "NOT_FOUND", "任务不存在", 404);
    assert(!terminal.has(job.state), "JOB_FINISHED", "任务已经结束", 409);
    const abort = this.cancels.get(jobId);
    assert(abort, "JOB_FINISHED", "任务已经结束", 409);
    abort.abort();
    return job;
  }
  private site(name: string) {
    return this.engine.store.get<QuickSite>("quickSite", name);
  }
  async defaults(projectRoot?: string, name = ""): Promise<QuickDefaults> {
    // Opening a directory only needs project detection. Nginx and port
    // probes happen when a deploy actually starts.
    const addresses = lanAddresses();
    let detection: QuickDetection | undefined;
    if (projectRoot) detection = await this.detect(projectRoot, name);
    const effectiveName = name || detection?.name || "company",
      existing = this.site(effectiveName),
      legacy = Boolean(existing && !existing.mountPath);
    return {
      platform: process.platform,
      defaultTarget:
        !legacy && existing?.targetRoot
          ? existing.targetRoot
          : await defaultTarget(effectiveName),
      mountPath: existing?.mountPath ?? mountPathFor(effectiveName),
      port: existing?.port ?? detection?.port ?? 80,
      lanIp: legacy
        ? (addresses[0]?.address ?? "127.0.0.1")
        : existing?.lanIp &&
            addresses.some((item) => item.address === existing.lanIp)
          ? existing.lanIp
          : (addresses[0]?.address ?? "127.0.0.1"),
      addresses,
      nginxCandidates: [],
      buildLogDir: path.join(this.engine.runtimeRoot, "quick", "logs"),
      detection,
    };
  }
  async ports(): Promise<QuickPortOptions> {
    const candidates = [
        Number(process.env.NGRK_QUICK_PORT) || 0,
        80,
        8080,
        8081,
        8082,
        8083,
        8084,
        8085,
        8088,
        8090,
        8091,
      ].filter((port, index, list) => port && list.indexOf(port) === index),
      available: number[] = [],
      occupied: number[] = [];
    for (const port of candidates)
      if (await portAvailable(port)) available.push(port);
      else occupied.push(port);
    const httpAvailable = await getLocal("http://127.0.0.1:80/", {
      headers: { Host: "localhost" },
      timeout: 1500,
    })
      .then((response) => response.status < 500)
      .catch(() => false);
    return {
      recommended: available.includes(80)
        ? 80
        : (available.find((port) => port >= 8080) ?? available[0] ?? 0),
      available,
      occupied,
      http: { port: 80, available: httpAvailable },
    };
  }
  async detect(
    projectRoot: string,
    requestedName = "",
    outputDir?: string,
    requestedManager?: "npm" | "pnpm" | "yarn",
    requestedScript = "build",
  ): Promise<QuickDetection> {
    const root = path.resolve(projectRoot),
      name = slug(requestedName || path.basename(root)),
      hasPackageJson = await exists(path.join(root, "package.json")),
      hasRootIndex = await exists(path.join(root, "index.html"));
    assert(
      await fs
        .stat(root)
        .then((stat) => stat.isDirectory())
        .catch(() => false),
      "QUICK_PROJECT_INVALID",
      `项目目录不存在：${root}`,
    );
    assert(
      hasPackageJson || hasRootIndex,
      "QUICK_PROJECT_INVALID",
      `${root} 里没有 package.json 或 index.html，请选择前端项目目录`,
    );
    if (!hasPackageJson)
      return {
        projectRoot: root,
        name,
        framework: "静态站点",
        mode: "static",
        packageManager: requestedManager ?? "npm",
        buildScript: requestedScript,
        outputDir: ".",
        defaultTarget: await defaultTarget(name),
        mountPath: mountPathFor(name),
        port: 80,
      };
    const packageJson = JSON.parse(
      await fs.readFile(path.join(root, "package.json"), "utf8"),
    ) as Record<string, unknown>;
    const scripts = (packageJson.scripts ?? {}) as Record<string, string>,
      hasPnpmLock = await exists(path.join(root, "pnpm-lock.yaml")),
      hasYarnLock = await exists(path.join(root, "yarn.lock")),
      hasNpmLock = await exists(path.join(root, "package-lock.json")),
      hasPnpmModules = await exists(path.join(root, "node_modules", ".pnpm")),
      packageManager =
        requestedManager ??
        (hasPnpmLock && (hasPnpmModules || !hasNpmLock)
          ? "pnpm"
          : hasYarnLock
            ? "yarn"
            : hasNpmLock
              ? "npm"
              : hasPnpmLock
                ? "pnpm"
                : "npm");
    const inferred = await inferOutputDir(root, requestedScript);
    const output = chooseOutputDir(outputDir, inferred);
    const canBuild = Boolean(scripts[requestedScript]);
    if (!canBuild)
      assert(
        await exists(path.join(root, output, "index.html")),
        "QUICK_BUILD_SCRIPT_MISSING",
        `package.json 没有 scripts.${requestedScript}，也没有找到可发布的 ${output}/index.html`,
      );
    return {
      projectRoot: root,
      name,
      framework: await detectFramework(root, packageJson),
      mode: canBuild ? "build" : "static",
      packageManager,
      buildScript: requestedScript,
      outputDir: output,
      defaultTarget: await defaultTarget(name),
      mountPath: mountPathFor(name),
      port: 80,
    };
  }
  async start(input: QuickDeployInput) {
    const parsed = quickDeployInput.parse(input),
      projectRoot = path.resolve(parsed.projectRoot),
      targetRoot = path.resolve(parsed.targetRoot),
      name = slug(parsed.name);
    assert(
      path.isAbsolute(projectRoot) && path.isAbsolute(targetRoot),
      "INVALID_PATH",
      "项目目录和目标目录必须是绝对路径",
    );
    assert(
      targetRoot !== path.parse(targetRoot).root,
      "INVALID_PATH",
      "不能直接发布到磁盘根目录",
    );
    assert(
      !inside(projectRoot, targetRoot),
      "INVALID_PATH",
      "目标目录不能位于项目目录内部，避免覆盖源码",
    );
    assert(
      !parsed.saveBuildLog ||
        !parsed.buildLogDir ||
        path.isAbsolute(parsed.buildLogDir),
      "INVALID_PATH",
      "构建日志目录必须是绝对路径",
    );
    const running = this.engine.store
      .list<Job>("job")
      .find(
        (job) =>
          job.kind === "quick" &&
          job.projectId === `quick-${name}` &&
          !terminal.has(job.state),
      );
    assert(!running, "QUICK_BUSY", "该站点已有正在进行的快速部署", 409);
    const requestedMode = parsed.serveMode ?? "auto";
    let port = parsed.port;
    if (requestedMode !== "system") {
      const existingSite = this.site(name),
        reusesRunning =
          Boolean(existingSite && existingSite.port === port) &&
          (await inspectInstance(siteInstance(existingSite!)).catch(() => ({
            running: false,
          }))).running;
      if (!reusesRunning && !(await portAvailable(port))) {
        if (requestedMode === "auto" || parsed.autoPort)
          port = await freePort(8080);
        else
          assert(
            false,
            "QUICK_PORT_BUSY",
            `端口 ${port} 已被占用。请改用其他端口，或先停止占用它的程序。`,
            409,
          );
      }
    }
    const addresses = lanAddresses(),
      lanIp = parsed.lanIp ?? addresses[0]?.address ?? "127.0.0.1";
    assert(
      lanIp === "127.0.0.1" || addresses.some((item) => item.address === lanIp),
      "LAN_IP_INVALID",
      `局域网地址 ${lanIp} 不属于本机`,
    );
    const detection = await this.detect(
        projectRoot,
        name,
        parsed.outputDir,
        parsed.packageManager,
        parsed.buildScript,
      ),
      mountPath = mountPathFor(name),
      timestamp = now(),
      job: Job = {
        id: uid("job"),
        kind: "quick",
        projectId: `quick-${name}`,
        state: "queued",
        createdAt: timestamp,
        result: undefined,
      };
    this.engine.store.put("job", job);
    this.engine.emit(job, "queued", `准备部署 ${name}`, {
      projectRoot,
      targetRoot,
      mountPath,
      lanIp,
      serveMode: requestedMode,
      detection,
    });
    void this.deploy(
      job,
      { ...parsed, name, lanIp, port, serveMode: requestedMode },
      detection,
      mountPath,
    );
    return job;
  }
  private async verifyDeployment(
    job: Job,
    localUrl: string,
    publicUrl: string,
    targetRoot: string,
    listenAddress: "127.0.0.1" | "0.0.0.0",
    compareBody: boolean,
  ) {
    this.engine.step(job, "verifying", "正在验证 HTTP 访问");
    const response = await getLocal(localUrl, {
        headers: { Host: "localhost" },
        timeout: 10_000,
      }),
      body = response.text,
      contentType = String(response.headers["content-type"] ?? "");
    assert(
      response.status >= 200 &&
        response.status < 300 &&
        /text\/html/i.test(contentType),
      "QUICK_VERIFY_FAILED",
      `HTTP 返回 ${response.status}`,
    );
    if (compareBody) {
      const expected = await fs
        .readFile(path.join(targetRoot, "index.html"), "utf8")
        .catch(() => "");
      assert(
        Boolean(expected) && body.trim() === expected.trim(),
        "QUICK_SYSTEM_NGINX_MISMATCH",
        `现有 Nginx 没有返回刚部署的 ${path.join(targetRoot, "index.html")}。请把发布目录放到现有 Nginx 的网站根目录下（例如 C:\\inetpub\\wwwroot\\${path.basename(targetRoot)}），或改用独立端口。`,
      );
    }
    const assets = [...body.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map(
      (match) => match[1],
    );
    for (const asset of new Set(assets)) {
      const assetResponse = await followLocal(
        new URL(asset, localUrl).toString(),
      );
      assert(
        assetResponse.status >= 200 && assetResponse.status < 300,
        "QUICK_BASE_MISMATCH",
        `index.html 引用了 ${asset}，但站点返回 ${assetResponse.status}。构建 base 应为 ./ 或 /，请检查 vite.config.js、vite.config.ts、vue.config.js、webpack.config.js 或 next.config。`,
      );
    }
    let lanReachable = listenAddress === "127.0.0.1";
    if (listenAddress === "0.0.0.0")
      lanReachable = await getLocal(publicUrl, { timeout: 10_000 })
        .then(
          (result) => result.status >= 200 && result.status < 300,
        )
        .catch(() => false);
    if (!lanReachable)
      this.engine.emit(
        job,
        "warning",
        `局域网地址 ${publicUrl} 暂不可达；请检查 Windows 防火墙或网卡`,
      );
    return lanReachable;
  }
  private async deploy(
    job: Job,
    input: QuickDeployInput,
    detection: QuickDetection,
    mountPath: string,
  ) {
    const targetRoot = path.resolve(input.targetRoot),
      parent = path.dirname(targetRoot),
      lanIp = input.lanIp ?? lanAddresses()[0]?.address ?? "127.0.0.1",
      staging = path.join(
        parent,
        `.${input.name}.ngrk-staging-${job.id.slice(-8)}`,
      ),
      oldTarget = path.join(
        parent,
        `.${input.name}.ngrk-old-${job.id.slice(-8)}`,
      ),
      backupRoot = path.join(
        this.engine.runtimeRoot,
        "quick",
        "backups",
        `${input.name}-${Date.now()}`,
      );
    let oldMoved = false,
      siteStarted = false,
      activeInstance: Instance | undefined,
      site: QuickSite | undefined,
      buildLog = "",
      savedLog: string | undefined;
    const writeBuildLog = async () => {
      if (!input.saveBuildLog) return undefined;
      try {
        const directory =
          input.buildLogDir?.trim() ||
          path.join(this.engine.runtimeRoot, "quick", "logs");
        assert(
          path.isAbsolute(directory),
          "INVALID_PATH",
          "构建日志目录必须是绝对路径",
        );
        await fs.mkdir(directory, { recursive: true });
        const file = path.join(
          directory,
          `${input.name}-${new Date().toISOString().replace(/[:.]/g, "-")}.log`,
        );
        await fs.writeFile(
          file,
          [
            `项目：${detection.projectRoot}`,
            `构建脚本：${detection.buildScript}（${detection.packageManager}）`,
            `时间：${new Date().toISOString()}`,
            "----------------------------------------",
            buildLog || "没有构建输出",
            "",
          ].join("\n"),
          "utf8",
        );
        this.engine.emit(job, "log-saved", `构建日志已保存：${file}`, {
          path: file,
        });
        return file;
      } catch (error) {
        this.engine.emit(
          job,
          "warning",
          `构建日志保存失败：${(error as Error).message}`,
        );
        return undefined;
      }
    };
    const abort = new AbortController();
    this.cancels.set(job.id, abort);
    const signal = abort.signal;
    const stopIfAsked = () => {
      if (signal.aborted) throw new AppError("CANCELLED", "已停止部署");
    };
    try {
      await fs.mkdir(parent, { recursive: true });
      if (detection.mode === "build") {
        const build = await packageManagerCommand(
          detection.projectRoot,
          detection.packageManager,
          detection.buildScript,
        );
        const managed = await withPublishBase(
          detection.projectRoot,
          mountPath,
          detection.buildScript,
          async (extraEnv) => {
        const runBuild = () =>
          run(build.file, build.args, {
            cwd: detection.projectRoot,
            timeout: 300_000,
            env: { ...process.env, ...extraEnv },
            signal,
            onOutput: () => undefined,
          });
        let installed = false;
        const installDependencies = async (reason: string) => {
          if (installed) return;
          this.engine.emit(job, "installing", `正在安装依赖：${reason}`);
          const install = await packageManagerInstallCommand(
            detection.projectRoot,
            detection.packageManager,
          );
          let installResult = await run(install.file, install.args, {
            cwd: detection.projectRoot,
            timeout: 600_000,
            // pnpm refuses to recreate node_modules without a TTY unless it
            // knows the process is non-interactive.
            env: { ...process.env, CI: "true" },
            signal,
            onOutput: () => undefined,
          });
          if (
            installResult.code !== 0 &&
            detection.packageManager === "pnpm" &&
            /OUTDATED_LOCKFILE|frozen-lockfile/i.test(
              `${installResult.stdout}\n${installResult.stderr}`,
            )
          )
            installResult = await run(
              install.file,
              [...install.args, "--no-frozen-lockfile"],
              {
                cwd: detection.projectRoot,
                timeout: 600_000,
                env: { ...process.env, CI: "true" },
                signal,
                onOutput: () => undefined,
              },
            );
          buildLog += `\n$ ${install.file} ${install.args.join(" ")}\n${installResult.stdout}\n${installResult.stderr}\n`;
          if (installResult.code !== 0) {
            const output =
              `${installResult.stdout}\n${installResult.stderr}`.slice(-8000);
            this.engine.emit(job, "install-failed", "依赖安装失败", {
              output,
            });
            throw new AppError(
              "QUICK_INSTALL_FAILED",
              `依赖安装失败：${output.slice(-1200)}`,
            );
          }
          installed = true;
          this.engine.emit(job, "installed", "依赖安装完成");
        };
        // Moved projects keep node_modules but lose pnpm's absolute links.
        // Check direct dependencies up front instead of waiting for tsc to
        // fail with "Cannot find type definition file".
        if (!(await dependenciesReady(detection.projectRoot)))
          await installDependencies("检测到依赖缺失或 node_modules 链接失效");
        this.engine.step(job, "building", "正在构建项目");
        let buildResult = await runBuild();
        if (buildResult.code !== 0 && !installed) {
          const output = `${buildResult.stdout}\n${buildResult.stderr}`;
          if (looksLikeMissingDependency(output)) {
            await installDependencies("构建提示缺少外部库");
            buildResult = await runBuild();
          }
        }
        buildLog += `\n$ ${build.file} ${build.args.join(" ")}\n${buildResult.stdout}\n${buildResult.stderr}\n`;
        if (buildResult.code !== 0) {
          const output = `${buildResult.stdout}\n${buildResult.stderr}`.slice(
            -8000,
          );
          this.engine.emit(job, "build-failed", "构建失败", { output });
          throw new AppError(
            "QUICK_BUILD_FAILED",
            `构建失败：${output.slice(-1200)}`,
          );
        }
        this.engine.emit(job, "built", "构建完成", {
          output: `${buildResult.stdout}\n${buildResult.stderr}`.slice(-2000),
        });
        return buildResult;
          },
        );
        if (managed.note) this.engine.emit(job, "log", managed.note);
        detection.outputDir = chooseOutputDir(detection.outputDir, {
          outputDir: managed.outputDir,
          kind: managed.kind,
          confident: managed.kind !== "generic",
        });
      } else {
        buildLog += "\n静态项目：无需构建，直接复制文件\n";
        this.engine.emit(job, "built", "静态项目，无需构建，直接复制文件");
      }
      let outputRoot = path.join(detection.projectRoot, detection.outputDir);
      if (!(await exists(path.join(outputRoot, "index.html")))) {
        const again = await inferOutputDir(
          detection.projectRoot,
          detection.buildScript,
        );
        const alternate = path.join(detection.projectRoot, again.outputDir);
        if (
          again.outputDir !== detection.outputDir &&
          (await exists(path.join(alternate, "index.html")))
        ) {
          detection.outputDir = again.outputDir;
          outputRoot = alternate;
        }
      }
      assert(
        await exists(path.join(outputRoot, "index.html")),
        "QUICK_OUTPUT_MISSING",
        `找不到 ${path.join(detection.outputDir, "index.html")}，请确认产物目录`,
      );
      if (detection.outputDir !== ".")
        await prefixBuiltAssets(outputRoot, mountPath);
      stopIfAsked();
      // The live directory stays in place until the new package is complete.
      // Stopping or failing before the swap must not delete what is online.
      this.engine.step(job, "staging", "正在准备新版本，线上目录保持不变");
      await fs.rm(staging, { recursive: true, force: true });
      const skipped = new Set([
        "node_modules",
        ".git",
        ".runtime",
        ".next",
        ".cache",
        ".pnpm-store",
      ]);
      await fs.cp(outputRoot, staging, {
        recursive: true,
        filter: (source) =>
          source === outputRoot || !skipped.has(path.basename(source)),
      });
      assert(
        await exists(path.join(staging, "index.html")),
        "QUICK_OUTPUT_MISSING",
        "新版本没有 index.html，线上目录未改动",
      );
      stopIfAsked();
      this.engine.step(job, "staging", `正在用新版本替换 ${targetRoot}`);
      if (await exists(targetRoot)) {
        await fs.rm(backupRoot, { recursive: true, force: true });
        await fs.cp(targetRoot, backupRoot, { recursive: true });
        await fs.rm(oldTarget, { recursive: true, force: true });
        await fs.rename(targetRoot, oldTarget);
        oldMoved = true;
      }
      try {
        await fs.rename(staging, targetRoot);
      } catch (error) {
        if (oldMoved && (await exists(oldTarget)) && !(await exists(targetRoot))) {
          await fs.rename(oldTarget, targetRoot);
          oldMoved = false;
        }
        throw error;
      }
      site = this.site(input.name);
      const nginx = (await discoverNginx(this.workspaceRoot))[0];
      assert(
        nginx,
        "QUICK_NGINX_MISSING",
        "未找到可执行的 Nginx；请设置 NGRK_NGINX_BINARY 或安装 Nginx",
      );
      const requestedMode = input.serveMode ?? "auto";
      let serveMode: "managed" | "system" = "managed";
      if (requestedMode !== "managed") {
        const systemLocalUrl = `http://127.0.0.1${mountPath}`,
          served = await getLocal(systemLocalUrl, {
            headers: { Host: "localhost" },
            timeout: 5_000,
          })
            .then(async (response) => {
              const contentType = String(
                response.headers["content-type"] ?? "",
              );
              if (
                response.status < 200 ||
                response.status >= 300 ||
                !/text\/html/i.test(contentType)
              )
                return false;
              const expected = await fs
                .readFile(path.join(targetRoot, "index.html"), "utf8")
                .catch(() => "");
              return (
                Boolean(expected) &&
                response.text.trim() === expected.trim()
              );
            })
            .catch(() => false);
        if (served) serveMode = "system";
        else if (requestedMode === "system")
          throw new AppError(
            "QUICK_SYSTEM_NGINX_UNAVAILABLE",
            `现有 Nginx 没有提供 ${systemLocalUrl}。请把发布目录放到现有 Nginx 的网站根目录下（例如 C:\\inetpub\\wwwroot\\${input.name}），或改用独立端口。`,
          );
        else
          this.engine.emit(
            job,
            "warning",
            "现有 Nginx 未提供该目录，已改用独立端口",
          );
      }

      if (serveMode === "system") {
        const publicUrl = `http://${lanIp}${mountPath}`,
          lanReachable = await this.verifyDeployment(
            job,
            `http://127.0.0.1${mountPath}`,
            publicUrl,
            targetRoot,
            "0.0.0.0",
            true,
          );
        savedLog = await writeBuildLog();
        if (site && site.serveMode !== "system")
          await signalInstance(siteInstance(site), "quit").catch(
            () => undefined,
          );
        const prefix = path.join(
          this.engine.runtimeRoot,
          "quick",
          "system",
          input.name,
        );
        site = {
          id: input.name,
          createdAt: site?.createdAt ?? now(),
          name: input.name,
          projectRoot: detection.projectRoot,
          targetRoot,
          mountPath,
          port: 80,
          listenAddress: "0.0.0.0",
          lanIp,
          nginxBinary: nginx,
          prefix,
          serveMode: "system",
          url: publicUrl,
          state: "ready",
          lastBuildLog: savedLog,
          lastJobId: job.id,
          updatedAt: now(),
        };
        this.engine.store.put("quickSite", site);
        if (oldMoved) await fs.rm(oldTarget, { recursive: true, force: true });
        job.finishedAt = now();
        job.result = {
          url: site.url,
          targetRoot,
          mountPath,
          port: 80,
          lanIp,
          lanReachable,
          nginx,
          serveMode: "system",
          buildLog: savedLog,
          framework: detection.framework,
          packageManager: detection.packageManager,
          outputDir: detection.outputDir,
        };
        this.engine.step(job, "succeeded", `上线完成：${site.url}`, job.result);
      } else {
        const prefix = path.join(
            this.engine.runtimeRoot,
            "quick",
            "nginx",
            input.name,
          ),
          instance: Instance = {
            id: `quick-${input.name}`,
            createdAt: now(),
            name: input.name,
            binary: nginx,
            storageRoot: parent,
            listenAddress: input.listenAddress,
            port: input.port,
            serverName: "_",
            prefix,
            revision: 1,
            generation: "quick",
            configHash: "quick",
            state: "ready",
          };
        activeInstance = instance;
        await fs.mkdir(path.join(prefix, "logs"), { recursive: true });
        await fs.mkdir(path.join(prefix, "temp"), { recursive: true });
        const active = entryFile(instance);
        await atomicWrite(
          active,
          serverConfig(
            targetRoot,
            mountPath,
            input.port,
            input.listenAddress,
            lanIp,
          ),
        );
        await atomicWrite(mainFile(instance), masterConfig(instance, active));
        this.engine.step(job, "testing", "正在校验 Nginx 配置");
        const tested = await testConfig(instance);
        assert(
          tested.code === 0,
          "QUICK_NGINX_TEST_FAILED",
          tested.stderr || tested.stdout,
        );
        const previous = site?.serveMode === "system" ? undefined : site;
        if (
          previous &&
          (previous.port !== input.port ||
            previous.listenAddress !== input.listenAddress ||
            previous.prefix !== prefix ||
            previous.nginxBinary !== nginx)
        )
          await signalInstance(siteInstance(previous), "quit").catch(
            () => undefined,
          );
        this.engine.step(job, "reloading", "正在启动 / 重载 Nginx");
        const status = await inspectInstance(instance);
        if (status.running) await signalInstance(instance, "reload");
        else await startInstance(instance);
        siteStarted = true;
        const localUrl = siteUrl(
            input.port,
            "127.0.0.1",
            "127.0.0.1",
            mountPath,
          ),
          publicUrl = siteUrl(
            input.port,
            input.listenAddress,
            lanIp,
            mountPath,
          ),
          lanReachable = await this.verifyDeployment(
            job,
            localUrl,
            publicUrl,
            targetRoot,
            input.listenAddress,
            false,
          );
        savedLog = await writeBuildLog();
        site = {
          id: input.name,
          createdAt: site?.createdAt ?? now(),
          name: input.name,
          projectRoot: detection.projectRoot,
          targetRoot,
          mountPath,
          port: input.port,
          listenAddress: input.listenAddress,
          lanIp,
          nginxBinary: nginx,
          prefix,
          serveMode: "managed",
          configPath: mainFile(instance),
          activeConfigPath: active,
          url: publicUrl,
          state: "ready",
          lastBuildLog: savedLog,
          lastJobId: job.id,
          updatedAt: now(),
        };
        this.engine.store.put("quickSite", site);
        if (oldMoved) await fs.rm(oldTarget, { recursive: true, force: true });
        job.finishedAt = now();
        job.result = {
          url: site.url,
          targetRoot,
          mountPath,
          port: input.port,
          lanIp,
          lanReachable,
          nginx,
          serveMode: "managed",
          configPath: mainFile(instance),
          activeConfigPath: active,
          buildLog: savedLog,
          framework: detection.framework,
          packageManager: detection.packageManager,
          outputDir: detection.outputDir,
        };
        this.engine.step(job, "succeeded", `上线完成：${site.url}`, job.result);
      }
    } catch (error) {
      const cancelled = signal.aborted;
      if (siteStarted && activeInstance)
        await signalInstance(activeInstance, "quit").catch(() => undefined);
      let restored = false;
      try {
        if (oldMoved) {
          const discarded = `${targetRoot}.ngrk-discard`;
          if (await exists(targetRoot)) {
            await fs.rm(discarded, { recursive: true, force: true });
            try {
              await fs.rename(targetRoot, discarded);
            } catch {
              await fs.rm(targetRoot, { recursive: true, force: true });
            }
          }
          if (await exists(oldTarget)) {
            await fs.rename(oldTarget, targetRoot);
            restored = true;
          } else if (await exists(backupRoot)) {
            await fs.cp(backupRoot, targetRoot, { recursive: true });
            restored = true;
          }
          if (restored)
            await fs.rm(discarded, { recursive: true, force: true }).catch(
              () => undefined,
            );
          else if (await exists(discarded))
            await fs.rename(discarded, targetRoot).catch(() => undefined);
          if (restored && activeInstance)
            await startInstance(activeInstance).catch(() => undefined);
        } else if (siteStarted) {
          await fs.rm(targetRoot, { recursive: true, force: true });
        }
      } catch {
        restored = false;
      }
      job.finishedAt = now();
      job.error = cancelled
        ? {
            code: "CANCELLED",
            message: !oldMoved
              ? "已停止，线上目录没有改动"
              : restored
                ? "已停止，线上站点已恢复为停止前的版本"
                : "已停止，但恢复线上目录失败",
          }
        : {
            code: error instanceof AppError ? error.code : "QUICK_DEPLOY_FAILED",
            message: error instanceof Error ? error.message : "快速部署失败",
          };
      buildLog += `\n错误：${job.error.message}\n`;
      if (!savedLog) savedLog = await writeBuildLog();
      if (savedLog) {
        const existing = site ?? this.site(input.name);
        if (existing) {
          existing.lastBuildLog = savedLog;
          this.engine.store.put("quickSite", existing);
        }
      }
      this.engine.step(
        job,
        cancelled ? "cancelled" : restored ? "restored" : "failed",
        job.error.message,
        { restored, targetRoot, buildLog: savedLog },
      );
    } finally {
      this.cancels.delete(job.id);
      await fs
        .rm(staging, { recursive: true, force: true })
        .catch(() => undefined);
    }
  }
  async stop(name: string) {
    const site = this.site(name);
    assert(site, "NOT_FOUND", `站点 ${name} 不存在`, 404);
    assert(
      site.serveMode !== "system",
      "QUICK_SYSTEM_SITE",
      "该站点由现有 Nginx 提供，不能单独停止。可改用独立端口部署后再停止。",
      400,
    );
    await signalInstance(siteInstance(site), "quit").catch(() => undefined);
    site.state = "stopped";
    site.updatedAt = now();
    this.engine.store.put("quickSite", site);
    return site;
  }
  private async healthOf(site: QuickSite) {
    const system = site.serveMode === "system";
    return {
      project: await fs
        .stat(site.projectRoot)
        .then((stat) => stat.isDirectory())
        .catch(() => false),
      target: await fs
        .stat(site.targetRoot)
        .then((stat) => stat.isDirectory())
        .catch(() => false),
      nginx: system ? true : await exists(site.nginxBinary),
      config: system ? true : await exists(path.join(site.prefix, "nginx.conf")),
    };
  }
  private async present(site: QuickSite): Promise<QuickSite> {
    const mountPath = site.mountPath || mountPathFor(site.name),
      addresses = lanAddresses(),
      lanIp =
        site.listenAddress === "0.0.0.0" &&
        !addresses.some((item) => item.address === site.lanIp)
          ? (addresses[0]?.address ?? "127.0.0.1")
          : site.lanIp;
    return {
      ...site,
      mountPath,
      lanIp,
      serveMode: site.serveMode ?? "managed",
      url: siteUrl(site.port, site.listenAddress, lanIp, mountPath),
      configPath: site.configPath ?? path.join(site.prefix, "nginx.conf"),
      activeConfigPath:
        site.activeConfigPath ?? path.join(site.prefix, "active.conf"),
      health: await this.healthOf(site),
    };
  }
  private trashConfig() {
    return this.engine.store.get<{ id: string; directory: string }>(
      "setting",
      "quickTrash",
    );
  }
  private trashDirectory() {
    return (
      this.trashConfig()?.directory ??
      path.join(this.engine.runtimeRoot, "quick", "trash")
    );
  }
  async trashState(): Promise<QuickTrashState> {
    const directory = this.trashDirectory(),
      entries: QuickTrashEntry[] = [];
    for (const item of await fs
      .readdir(directory, { withFileTypes: true })
      .catch(() => [])) {
      if (!item.isDirectory()) continue;
      const folder = path.join(directory, item.name),
        marker = await fs
          .readFile(path.join(folder, trashMarker), "utf8")
          .then(
            (text) =>
              JSON.parse(text) as {
                createdAt?: string;
                name?: string;
                targetRoot?: string;
                serveMode?: "managed" | "system";
              },
          )
          .catch(() => undefined);
      if (!marker) continue;
      entries.push({
        id: item.name,
        name: marker.name ?? item.name,
        path: folder,
        createdAt: marker.createdAt ?? now(),
        targetRoot: marker.targetRoot,
        serveMode: marker.serveMode,
      });
    }
    entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { directory, entries };
  }
  async setTrashDirectory(input: string): Promise<QuickTrashState> {
    assert(
      path.isAbsolute(input),
      "INVALID_PATH",
      "回收站目录必须是绝对路径",
    );
    const directory = path.resolve(input);
    assert(
      directory !== path.parse(directory).root,
      "INVALID_PATH",
      "回收站不能设置为磁盘根目录",
    );
    await fs.mkdir(directory, { recursive: true });
    this.engine.store.put("setting", { id: "quickTrash", directory });
    return this.trashState();
  }
  async clearTrash(): Promise<{ cleared: number }> {
    const state = await this.trashState();
    let cleared = 0;
    for (const entry of state.entries) {
      await fs.rm(entry.path, { recursive: true, force: true });
      cleared++;
    }
    return { cleared };
  }
  private async readTrashEntry(id: string) {
    assert(
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(id),
      "INVALID_PATH",
      "回收站条目不合法",
    );
    const directory = path.resolve(this.trashDirectory());
    const folder = path.resolve(directory, id);
    assert(
      inside(directory, folder) && folder !== directory,
      "PATH_OUTSIDE_ROOT",
      "拒绝访问回收站以外的目录",
    );
    const marker = await fs
      .readFile(path.join(folder, trashMarker), "utf8")
      .then(
        (text) =>
          JSON.parse(text) as {
            createdAt?: string;
            name?: string;
            targetRoot?: string;
            serveMode?: "managed" | "system";
            site?: QuickSite;
          },
      )
      .catch(() => undefined);
    assert(marker, "NOT_FOUND", "回收站里没有这个目录", 404);
    return { folder, marker };
  }
  async restoreTrash(id: string) {
    const { folder, marker } = await this.readTrashEntry(id);
    assert(marker.targetRoot, "INVALID_PATH", "这条记录没有原来的发布目录", 409);
    const targetRoot = path.resolve(marker.targetRoot);
    assert(
      !(await fs.stat(targetRoot).then(
        () => true,
        () => false,
      )),
      "TARGET_EXISTS",
      "原来的发布目录已经存在，不能直接恢复",
      409,
    );
    if (marker.site) {
      assert(
        !this.site(marker.site.name),
        "SITE_EXISTS",
        `站点 ${marker.site.name} 已重新接入，不能直接恢复`,
        409,
      );
    }
    await fs.rm(path.join(folder, trashMarker), { force: true });
    await movePath(folder, targetRoot);
    if (marker.site) {
      this.engine.store.put("quickSite", {
        ...marker.site,
        state: "stopped",
        updatedAt: now(),
      });
    }
    return { id, targetRoot, name: marker.name };
  }
  async purgeTrash(id: string) {
    const { folder } = await this.readTrashEntry(id);
    await fs.rm(folder, { recursive: true, force: true });
    return { id };
  }
  async remove(name: string, mode: "trash" | "delete") {
    const site = this.site(name);
    assert(site, "NOT_FOUND", `站点 ${name} 不存在`, 404);
    const targetRoot = path.resolve(site.targetRoot),
      projectRoot = path.resolve(site.projectRoot);
    assert(
      targetRoot !== path.parse(targetRoot).root &&
        targetRoot !== path.resolve(this.workspaceRoot) &&
        targetRoot !== path.resolve(this.engine.runtimeRoot) &&
        !inside(projectRoot, targetRoot),
      "INVALID_PATH",
      "出于安全考虑，不能删除这个发布目录",
    );
    if (site.serveMode !== "system")
      await signalInstance(siteInstance(site), "quit").catch(() => undefined);
    let trashedTo: string | undefined;
    if (await exists(targetRoot)) {
      if (mode === "trash") {
        const directory = this.trashDirectory();
        await fs.mkdir(directory, { recursive: true });
        const id = `${name}-${Date.now()}`;
        trashedTo = path.join(directory, id);
        await movePath(targetRoot, trashedTo);
        await fs.writeFile(
          path.join(trashedTo, trashMarker),
          JSON.stringify({
            name,
            createdAt: now(),
            targetRoot,
            serveMode: site.serveMode ?? "managed",
            site,
          }),
          "utf8",
        );
      } else {
        await fs.rm(targetRoot, { recursive: true, force: true });
      }
    }
    await fs
      .rm(path.join(this.engine.runtimeRoot, "quick", "nginx", name), {
        recursive: true,
        force: true,
      })
      .catch(() => undefined);
    await fs
      .rm(path.join(this.engine.runtimeRoot, "quick", "system", name), {
        recursive: true,
        force: true,
      })
      .catch(() => undefined);
    this.engine.store.remove("quickSite", name);
    return { name, mode, targetRoot, trashedTo };
  }
  async readLog(name: string) {
    const site = this.site(name);
    assert(site, "NOT_FOUND", `站点 ${name} 不存在`, 404);
    assert(site.lastBuildLog, "NOT_FOUND", "该站点没有保存构建日志", 404);
    const content = await fs
      .readFile(site.lastBuildLog, "utf8")
      .catch(() => undefined);
    assert(content !== undefined, "NOT_FOUND", "构建日志文件已不存在", 404);
    return { path: site.lastBuildLog, content: content.slice(-2_000_000) };
  }
  async get(name: string) {
    const site = this.site(name);
    return site ? this.present(site) : undefined;
  }
  async status(name: string) {
    const site = this.site(name);
    assert(site, "NOT_FOUND", `站点 ${name} 不存在`, 404);
    if (site.serveMode === "system") {
      const running = await getLocal(
          `http://127.0.0.1${site.mountPath || mountPathFor(site.name)}`,
          { headers: { Host: "localhost" }, timeout: 3_000 },
        )
          .then(
            (response) => response.status >= 200 && response.status < 300,
          )
          .catch(() => false);
      return {
        running,
        identityVerified: running,
        health: await this.healthOf(site),
      };
    }
    const state = await inspectInstance(siteInstance(site)).catch(() => ({
      running: false,
      identityVerified: false,
    }));
    return { ...state, health: await this.healthOf(site) };
  }
  async list(): Promise<QuickSite[]> {
    return Promise.all(
      this.engine.store
        .list<QuickSite>("quickSite")
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((site) => this.present(site)),
    );
  }
  /**
   * Rebuilds generated Nginx files with the current runtime paths. Called on
   * Worker start so moving the project folder does not leave a dead site.
   */
  async repair() {
    const nginx = (await discoverNginx(this.workspaceRoot))[0];
    const sites: {
      name: string;
      repaired: boolean;
      issues: string[];
    }[] = [];
    for (const site of this.engine.store.list<QuickSite>("quickSite")) {
      const issues: string[] = [];
      let repaired = false;
      const mountPath = site.mountPath || mountPathFor(site.name),
        addresses = lanAddresses(),
        currentIp =
          site.listenAddress === "0.0.0.0" &&
          !addresses.some((item) => item.address === site.lanIp)
            ? (addresses[0]?.address ?? "127.0.0.1")
            : site.lanIp;
      if (site.mountPath !== mountPath) {
        site.mountPath = mountPath;
        repaired = true;
      }
      if (site.lanIp !== currentIp) {
        site.lanIp = currentIp;
        repaired = true;
      }
      if (site.serveMode === "system") {
        if (site.port !== 80) {
          site.port = 80;
          repaired = true;
        }
        if (site.listenAddress !== "0.0.0.0") {
          site.listenAddress = "0.0.0.0";
          repaired = true;
        }
        const prefix = path.join(
          this.engine.runtimeRoot,
          "quick",
          "system",
          site.name,
        );
        if (site.prefix !== prefix) {
          site.prefix = prefix;
          repaired = true;
        }
        if (site.configPath || site.activeConfigPath) {
          delete site.configPath;
          delete site.activeConfigPath;
          repaired = true;
        }
        const url = siteUrl(80, "0.0.0.0", site.lanIp, mountPath);
        if (site.url !== url) {
          site.url = url;
          repaired = true;
        }
        const health = await this.healthOf(site);
        if (!health.project)
          issues.push(`源项目目录不存在：${site.projectRoot}`);
        if (!health.target)
          issues.push(`发布目录不存在：${site.targetRoot}`);
        if (repaired) {
          site.updatedAt = now();
          this.engine.store.put("quickSite", site);
        }
        sites.push({ name: site.name, repaired, issues });
        continue;
      }
      const prefix = path.join(
          this.engine.runtimeRoot,
          "quick",
          "nginx",
          site.name,
        ),
        configPath = path.join(prefix, "nginx.conf"),
        activeConfigPath = path.join(prefix, "active.conf");
      if (site.prefix !== prefix) {
        site.prefix = prefix;
        repaired = true;
      }
      if (site.configPath !== configPath) {
        site.configPath = configPath;
        repaired = true;
      }
      if (site.activeConfigPath !== activeConfigPath) {
        site.activeConfigPath = activeConfigPath;
        repaired = true;
      }
      if (site.serveMode !== "managed") {
        site.serveMode = "managed";
        repaired = true;
      }
      if (!(await exists(site.nginxBinary))) {
        if (nginx) {
          site.nginxBinary = nginx;
          repaired = true;
        } else issues.push("找不到 Nginx");
      }
      const url = siteUrl(site.port, site.listenAddress, site.lanIp, mountPath);
      if (site.url !== url) {
        site.url = url;
        repaired = true;
      }
      const health = await this.healthOf(site);
      if (!health.project)
        issues.push(`源项目目录不存在：${site.projectRoot}`);
      if (!health.target)
        issues.push(`发布目录不存在：${site.targetRoot}`);
      if (!health.config || repaired) {
        await fs.mkdir(path.join(prefix, "logs"), { recursive: true });
        await fs.mkdir(path.join(prefix, "temp"), { recursive: true });
        await atomicWrite(
          activeConfigPath,
          serverConfig(
            site.targetRoot,
            mountPath,
            site.port,
            site.listenAddress,
            site.lanIp,
          ),
        );
        await atomicWrite(
          configPath,
          masterConfig(siteInstance(site), activeConfigPath),
        );
        repaired = true;
      }
      if (repaired) {
        site.updatedAt = now();
        this.engine.store.put("quickSite", site);
      }
      sites.push({ name: site.name, repaired, issues });
    }
    return { sites };
  }
  async config(name: string): Promise<QuickConfig> {
    const site = await this.get(name);
    assert(site, "NOT_FOUND", `站点 ${name} 不存在`, 404);
    assert(
      site.serveMode !== "system",
      "QUICK_NO_CONFIG",
      "该站点由现有 Nginx 提供，没有独立的 Nginx 配置。",
      400,
    );
    const configPath = site.configPath!,
      activePath = site.activeConfigPath!;
    return {
      path: configPath,
      activePath: activePath,
      config: await fs.readFile(configPath, "utf8").catch(() => ""),
      active: await fs.readFile(activePath, "utf8").catch(() => ""),
    };
  }
}
