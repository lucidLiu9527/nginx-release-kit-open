import path from "node:path";
import { promises as fs } from "node:fs";
import net from "node:net";
import { createPatch } from "diff";
import { EventEmitter } from "node:events";
import { Store } from "@nginx-release-kit/db";
import {
  AppError,
  assert,
  instanceInput,
  projectInput,
  terminalStates,
  type Instance,
  type Project,
  type Release,
  type Job,
  type Plan,
  type Confirmation,
  type Journal,
  type Preview,
  type Probe,
  type Snapshot,
  type TaskEvent,
  type PlanOperation,
  type PooledAsset,
} from "@nginx-release-kit/contracts";
import {
  atomicWrite,
  hash,
  now,
  uid,
  inside,
  safeDirectory,
  run,
  readText,
  sleep,
  packageManagerCommand,
  networkAddresses,
  quoteNginx,
} from "@nginx-release-kit/platform";
import {
  compileRoutes,
  masterConfig,
  entryFile,
  mainFile,
  inspectInstance,
  testConfig,
  startInstance,
  signalInstance,
  type Binding,
} from "@nginx-release-kit/nginx";
import {
  collectArtifact,
  verifyArtifact,
  poolAssets,
  webDirectory,
} from "./artifacts.js";
import { chooseOutputDir, inferOutputDir } from "./output-dir.js";
import { prefixBuiltAssets, withPublishBase } from "./publish-base.js";
export { collectArtifact, verifyArtifact } from "./artifacts.js";
export { chooseOutputDir, inferOutputDir } from "./output-dir.js";
export {
  prefixBuiltAssets,
  prefixRootAssetText,
  restorePublishBase,
  toolBase,
  withPublishBase,
} from "./publish-base.js";
export {
  repairStoredPaths,
  repairInstances,
  type PathRepairReport,
  type RepairIssue,
} from "./repair.js";

type Work = (job: Job) => Promise<unknown>;
const redactText = (value: string) =>
  value
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(
      /((?:authorization|cookie|token|password|secret)\s*[:=]\s*)(?:Bearer\s+)?[^\s,;"}]+/gi,
      "$1[REDACTED]",
    );
function redactData(value: unknown): unknown {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactData);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        /(?:authorization|cookie|password|secret|token)/i.test(key)
          ? "[REDACTED]"
          : redactData(item),
      ]),
    );
  return value;
}
export class Engine {
  readonly store: Store;
  readonly events = new EventEmitter();
  private locks = new Map<string, Promise<unknown>>();
  private running = new Map<string, Promise<void>>();
  private aborts = new Map<string, AbortController>();
  constructor(
    readonly runtimeRoot: string,
    private readonly hooks: {
      checkpoint?: (
        point:
          | "before_cutover"
          | "after_config_apply"
          | "after_reload"
          | "after_database_commit"
          | "before_restore",
        journal: Journal,
      ) => Promise<void>;
    } = {},
  ) {
    this.store = new Store(path.join(runtimeRoot, "state"));
    this.events.setMaxListeners(100);
  }
  snapshot(): Snapshot {
    return {
      projects: this.store.list("project"),
      instances: this.store.list("instance"),
      releases: this.store
        .list<Release>("release")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      previews: this.store.list("preview"),
      plans: this.store.list("plan"),
      jobs: this.store
        .list<Job>("job")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      platform: process.platform,
    };
  }
  get<T>(kind: string, id: string): T {
    const entity = this.store.get<T>(kind, id);
    assert(entity, "NOT_FOUND", `${kind} ${id} 不存在`, 404);
    return entity;
  }
  deleteJob(id: string) {
    const job = this.get<Job>("job", id);
    assert(
      terminalStates.has(job.state),
      "JOB_RUNNING",
      "任务仍在运行，不能删除",
      409,
    );
    this.store.remove("job", id);
    this.store.deleteEvents(id);
    this.audit("job.delete", id, { state: job.state, kind: job.kind });
    return { id };
  }
  deleteJobs(ids: string[]) {
    const jobs = [...new Set(ids)].map((id) => this.get<Job>("job", id)),
      running = jobs.filter((job) => !terminalStates.has(job.state));
    assert(
      !running.length,
      "JOB_RUNNING",
      `有 ${running.length} 个任务仍在运行，不能删除`,
      409,
    );
    for (const job of jobs) {
      this.store.remove("job", job.id);
      this.store.deleteEvents(job.id);
      this.audit("job.delete", job.id, {
        state: job.state,
        kind: job.kind,
      });
    }
    return { deleted: jobs.map((job) => job.id) };
  }
  emit(job: Job, step: string, message: string, data?: unknown) {
    const event = this.store.event({
      jobId: job.id,
      time: now(),
      step,
      message: redactText(message),
      data: redactData(data),
    });
    this.events.emit(job.id, event);
    return event;
  }
  step(job: Job, state: Job["state"], message: string, data?: unknown) {
    job.state = state;
    this.store.put("job", job);
    this.emit(job, state, message, data);
  }
  private async lock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(task);
    this.locks.set(key, current);
    try {
      return await current;
    } finally {
      if (this.locks.get(key) === current) this.locks.delete(key);
    }
  }
  private existing(key: string, inputHash: string) {
    const old = this.store
      .list<Job>("job")
      .find((j) => j.idempotencyKey === key);
    if (old)
      assert(
        old.inputHash === inputHash,
        "IDEMPOTENCY_CONFLICT",
        "同一个幂等键不能用于不同参数",
        409,
      );
    return old;
  }
  private enqueue(
    kind: Job["kind"],
    context: Partial<Job>,
    input: unknown,
    work: Work,
    key = uid("request"),
  ): Job {
    const inputHash = hash(JSON.stringify(input)),
      old = this.existing(key, inputHash);
    if (old) return old;
    const job: Job = {
      id: uid("job"),
      createdAt: now(),
      kind,
      state: "queued",
      ...context,
      idempotencyKey: key,
      inputHash,
    };
    this.store.put("job", job);
    this.emit(job, "queued", "任务已进入队列");
    const abort = new AbortController();
    this.aborts.set(job.id, abort);
    const execute = async () => {
      try {
        job.result = await work(job);
        if (abort.signal.aborted) {
          job.state = "cancelled";
          job.error = { code: "CANCELLED", message: "已停止" };
          this.emit(job, "cancelled", "已停止");
        } else if (!terminalStates.has(job.state)) job.state = "succeeded";
      } catch (error) {
        if (abort.signal.aborted) {
          job.state = "cancelled";
          job.error = { code: "CANCELLED", message: "已停止" };
          this.emit(job, "cancelled", "已停止");
        } else {
          const e =
            error instanceof AppError
              ? error
              : new AppError("INTERNAL_ERROR", (error as Error).message);
          job.error = { code: e.code, message: redactText(e.message) };
          if (!["restored", "recovery_required"].includes(job.state))
            job.state = "failed";
          this.emit(job, job.state, e.message);
        }
      } finally {
        job.finishedAt = now();
        this.store.put("job", job);
        this.aborts.delete(job.id);
        this.emit(job, "finished", "任务结束", { state: job.state });
      }
    };
    const promise = Promise.resolve()
      .then(() =>
        job.projectId
          ? this.lock(`project:${job.projectId}`, () =>
              job.instanceId
                ? this.lock(`instance:${job.instanceId}`, execute)
                : execute(),
            )
          : job.instanceId
            ? this.lock(`instance:${job.instanceId}`, execute)
            : execute(),
      )
      .finally(() => this.running.delete(job.id));
    this.running.set(job.id, promise);
    return job;
  }
  cancel(jobId: string) {
    const job = this.get<Job>("job", jobId);
    assert(
      !terminalStates.has(job.state),
      "JOB_FINISHED",
      "任务已经结束",
      409,
    );
    const abort = this.aborts.get(jobId);
    assert(abort, "JOB_FINISHED", "任务已经结束", 409);
    abort.abort();
    return job;
  }
  async wait(jobId: string) {
    await this.running.get(jobId);
    return this.get<Job>("job", jobId);
  }
  private async fingerprint(instance: Instance) {
    return hash(
      (await readText(mainFile(instance))) +
        (await readText(entryFile(instance))) +
        (await readText(
          path.join(
            instance.prefix,
            "generations",
            instance.generation,
            "sites.conf",
          ),
        )),
    );
  }
  private async prepareAssets(project: Project, release: Release) {
    await poolAssets(project, release, (entry, destination) => {
      const id = hash(`${project.id}\0${destination}`),
        old = this.store.get<PooledAsset>("asset", id);
      const poolRoot = path.join(
        project.storageRoot,
        "projects",
        project.id,
        "shared",
        "www",
      );
      this.store.put<PooledAsset>("asset", {
        id,
        projectId: project.id,
        createdAt: old?.createdAt ?? now(),
        lastReferencedAt: now(),
        file: destination,
        sha256: entry.sha256,
        relativePath: path.relative(poolRoot, destination),
      });
    });
  }
  async pinRelease(releaseId: string, pinned: boolean) {
    const owner = this.get<Release>("release", releaseId);
    return this.lock(`project:${owner.projectId}`, async () => {
      const release = this.get<Release>("release", releaseId);
      this.store.put("release", { ...release, pinned });
      this.audit("release.pin", releaseId, { pinned });
      return { ...release, pinned };
    });
  }
  async renamePreview(id: string, name: string) {
    const preview = this.get<Preview>("preview", id);
    const trimmed = name.trim().slice(0, 40);
    const next = { ...preview };
    if (trimmed) next.name = trimmed;
    else delete next.name;
    this.store.put("preview", next);
    this.audit("preview.rename", id, { name: trimmed });
    return next;
  }
  async trashRelease(releaseId: string) {
    const owner = this.get<Release>("release", releaseId);
    return this.lock(`project:${owner.projectId}`, async () => {
      const release = this.get<Release>("release", releaseId);
      const project = this.get<Project>("project", release.projectId);
      assert(!release.trashedAt, "ALREADY_TRASHED", "这个版本已经在回收站里", 409);
      assert(
        project.activeReleaseId !== release.id,
        "ACTIVE_RELEASE",
        "当前线上版本不能移入回收站",
        409,
      );
      for (const preview of this.store
        .list<Preview>("preview")
        .filter((item) => item.releaseId === release.id && item.state === "active"))
        await this.stopPreview(preview.id).catch(() => undefined);
      const next = { ...release, pinned: false, trashedAt: now() };
      this.store.put("release", next);
      this.audit("release.trash", releaseId, { projectId: project.id });
      return next;
    });
  }
  async restoreRelease(releaseId: string) {
    const release = this.get<Release>("release", releaseId);
    assert(release.trashedAt, "NOT_TRASHED", "这个版本不在回收站里", 409);
    const next = { ...release };
    delete next.trashedAt;
    this.store.put("release", next);
    this.audit("release.restore", releaseId, { projectId: release.projectId });
    return next;
  }
  async purgeRelease(releaseId: string) {
    const release = this.get<Release>("release", releaseId);
    assert(release.trashedAt, "NOT_TRASHED", "只能彻底删除回收站中的版本", 409);
    const project = this.get<Project>("project", release.projectId);
    const expectedRoot = path.join(
      project.storageRoot,
      "projects",
      project.id,
      "releases",
    );
    assert(
      inside(expectedRoot, release.directory) &&
        path.resolve(release.directory) !== path.resolve(expectedRoot),
      "PATH_OUTSIDE_ROOT",
      "拒绝删除越界目录",
    );
    const present = await fs.stat(release.directory).then(
      (stat) => stat.isDirectory(),
      () => false,
    );
    if (present) {
      await safeDirectory(release.directory);
      await fs.rm(release.directory, { recursive: true, force: true });
    }
    this.store.remove("release", release.id);
    this.audit("release.purge", releaseId, { projectId: project.id });
    return { id: release.id };
  }
  tracePlan(planId: string, requestPath: string) {
    const plan = this.get<Plan>("plan", planId),
      project = this.get<Project>("project", plan.projectId),
      release = this.get<Release>("release", plan.releaseId);
    assert(
      project.revision === plan.projectRevision,
      "PLAN_STALE",
      "项目配置已变化，请重新生成路径图",
      409,
    );
    assert(
      /^\/[a-zA-Z0-9/_\-.]*$/.test(requestPath) &&
        !requestPath.split("/").includes(".."),
      "INVALID_URL_PATH",
      "请输入未编码的站内路径，不含查询参数或 ..",
    );
    const mount = project.mountPath;
    const result = (kind: string, detail: string, file?: string) => ({
      kind,
      detail,
      file,
      nodeId: `route-${project.id}`,
      source: "structured-model",
      releaseId: release.id,
    });
    if (mount !== "/" && requestPath === mount.slice(0, -1))
      return result("redirect", `308 → ${mount}`);
    if (!requestPath.startsWith(mount))
      return result("unmanaged", "此路径不属于当前审查项目");
    if (plan.paused) return result("maintenance", "503 维护响应");
    const relative = requestPath.slice(mount.length) || "index.html";
    if (relative.split("/").some((part) => part.startsWith(".")))
      return result("denied", "403 隐藏文件不可访问");
    if (relative === "__ngrk_probe.json")
      return result(
        "probe",
        "读取真实版本标记，不使用缓存",
        path.join(webDirectory(release), relative),
      );
    const file = release.files.find((f) => f.path === relative);
    if (file) {
      const prefix = project.staticPrefixes.find((p) => relative.startsWith(p));
      const pooled =
        prefix &&
        release.files
          .filter((f) => f.path.startsWith(prefix))
          .every((f) => f.immutable);
      const root = pooled
        ? path.join(
            project.storageRoot,
            "projects",
            project.id,
            "shared",
            "www",
            mount.slice(1),
          )
        : webDirectory(release);
      return result(
        pooled ? "shared-asset" : "file",
        "匹配静态文件，缺失时不会返回 HTML",
        path.join(root, relative),
      );
    }
    if (
      project.staticPrefixes.some((p) => relative.startsWith(p)) ||
      /\.(?:js|mjs|css|map|json|png|jpe?g|svg|gif|webp|avif|ico|woff2?|ttf|otf|wasm|txt|xml|webmanifest)$/.test(
        relative,
      )
    )
      return result("not-found", "404 静态资源不存在");
    if (project.routerMode === "history")
      return result(
        "fallback",
        `History fallback → ${mount}index.html`,
        path.join(webDirectory(release), "index.html"),
      );
    return result("not-found", "404 此路由模式不启用 History fallback");
  }
  private bindings(
    instanceId: string,
    override?: { projectId: string; releaseId: string; paused: boolean },
  ): Binding[] {
    return this.store
      .list<Project>("project")
      .filter((p) => p.instanceId === instanceId)
      .flatMap((p) => {
        const releaseId =
          override?.projectId === p.id ? override.releaseId : p.activeReleaseId;
        return releaseId
          ? [
              {
                project: p,
                release: this.get<Release>("release", releaseId),
                paused:
                  override?.projectId === p.id ? override.paused : p.paused,
              },
            ]
          : [];
      });
  }
  async registerInstance(input: unknown) {
    return this.lock("registry", () => this.createInstance(input));
  }
  private async createInstance(input: unknown) {
    assert(
      process.platform !== "win32" || /^[\x20-\x7e]+$/.test(this.runtimeRoot),
      "WINDOWS_NGINX_PATH_ENCODING",
      "本机 Nginx 的命令行 prefix 需要 ASCII 路径。请将 NGRK_RUNTIME_ROOT 设为如 D:/ngrk-runtime；业务项目及静态版本目录仍可使用中文。",
    );
    const data = instanceInput.parse(input);
    assert(
      path.isAbsolute(data.binary),
      "INVALID_BINARY",
      "Nginx 二进制必须是绝对路径",
    );
    data.binary = await fs.realpath(data.binary);
    const version = await run(data.binary, ["-v"]);
    assert(
      version.code === 0 &&
        /nginx version: nginx\//.test(version.stderr + version.stdout),
      "INVALID_BINARY",
      "请选择真实 Nginx 二进制",
    );
    data.storageRoot = await safeDirectory(data.storageRoot, true);
    quoteNginx(data.storageRoot);
    assert(
      !this.store
        .list<Instance>("instance")
        .some(
          (i) =>
            i.port === data.port &&
            (i.listenAddress === data.listenAddress ||
              i.listenAddress === "0.0.0.0" ||
              data.listenAddress === "0.0.0.0"),
        ),
      "PORT_CONFLICT",
      "此监听地址 / 端口已由另一个登记实例占用",
    );
    const id = uid("nginx"),
      instance: Instance = {
        ...data,
        id,
        createdAt: now(),
        prefix: path.join(this.runtimeRoot, "nginx", id),
        generation: "initial",
        revision: 0,
        configHash: "",
        state: "ready",
      };
    await fs.mkdir(path.join(instance.prefix, "logs"), { recursive: true });
    await fs.mkdir(path.join(instance.prefix, "temp"), { recursive: true });
    const config = compileRoutes(instance, []).config;
    await atomicWrite(
      path.join(instance.prefix, "generations", "initial", "sites.conf"),
      config,
    );
    await atomicWrite(
      entryFile(instance),
      `include ${quoteNginx(path.join(instance.prefix, "generations", "initial", "sites.conf"))};\n`,
    );
    await atomicWrite(mainFile(instance), masterConfig(instance));
    const tested = await testConfig(instance);
    assert(tested.code === 0, "CONFIG_TEST_FAILED", tested.stderr);
    instance.configHash = await this.fingerprint(instance);
    this.store.put("instance", instance);
    this.audit("instance.register", id, { version: version.stderr });
    return instance;
  }
  async updateInstanceNetwork(
    instanceId: string,
    input: { listenAddress: "127.0.0.1" | "0.0.0.0"; port: number },
  ) {
    const parsed = instanceInput
        .pick({ listenAddress: true, port: true })
        .parse(input),
      instance = this.get<Instance>("instance", instanceId);
    assert(
      instance.state === "ready",
      "RECOVERY_REQUIRED",
      "实例需要恢复后才能修改网络设置",
    );
    assert(
      !this.store.list<Instance>("instance").some(
        (item) =>
          item.id !== instanceId &&
          item.port === parsed.port &&
          (item.listenAddress === parsed.listenAddress ||
            item.listenAddress === "0.0.0.0" ||
            parsed.listenAddress === "0.0.0.0"),
      ),
      "PORT_CONFLICT",
      "此监听地址 / 端口已被另一个实例占用",
    );
    const wasRunning = (await inspectInstance(instance).catch(() => undefined))
        ?.running,
      sitesPath = path.join(
        instance.prefix,
        "generations",
        instance.generation,
        "sites.conf",
      ),
      oldSites = await readText(sitesPath);
    try {
      if (wasRunning) await signalInstance(instance, "stop");
      const updated: Instance = {
        ...instance,
        listenAddress: parsed.listenAddress,
        port: parsed.port,
        revision: instance.revision + 1,
      };
      await atomicWrite(
        sitesPath,
        compileRoutes(updated, this.bindings(instanceId)).config,
      );
      await atomicWrite(mainFile(updated), masterConfig(updated));
      const tested = await testConfig(updated);
      assert(
        tested.code === 0,
        "CONFIG_TEST_FAILED",
        tested.stderr || tested.stdout,
      );
      updated.configHash = await this.fingerprint(updated);
      this.store.put("instance", updated);
      if (wasRunning) {
        await startInstance(updated);
        await this.verifyBindings(updated, this.bindings(instanceId));
      }
      this.audit("instance.network", instanceId, {
        listenAddress: updated.listenAddress,
        port: updated.port,
        restarted: Boolean(wasRunning),
      });
      return updated;
    } catch (error) {
      await atomicWrite(sitesPath, oldSites).catch(() => undefined);
      await this.store.put("instance", instance);
      if (wasRunning) await startInstance(instance).catch(() => undefined);
      throw error;
    }
  }
  async setInstanceBinary(instanceId: string, binary: string) {
    const instance = this.get<Instance>("instance", instanceId),
      resolved = path.resolve(binary);
    assert(
      path.isAbsolute(binary) &&
        (await fs
          .stat(resolved)
          .then((stat) => stat.isFile())
          .catch(() => false)),
      "INVALID_PATH",
      "Nginx 二进制不存在",
    );
    const tested = await run(resolved, ["-v"], {
      timeout: 8000,
    }).catch(() => undefined);
    assert(
      tested?.code === 0,
      "NGINX_INVALID",
      tested?.stderr || tested?.stdout || "无法执行 Nginx",
    );
    instance.binary = resolved;
    this.store.put("instance", instance);
    this.audit("instance.binary", instanceId, { binary: resolved });
    return instance;
  }
  async registerProject(input: unknown) {
    return this.lock("registry", () => this.createProject(input));
  }
  private async createProject(input: unknown) {
    const data = projectInput.parse(input);
    this.get<Instance>("instance", data.instanceId);
    assert(
      !this.store.get("project", data.id),
      "PROJECT_EXISTS",
      "项目 ID 已存在",
      409,
    );
    data.projectRoot = await safeDirectory(data.projectRoot);
    data.storageRoot = await safeDirectory(data.storageRoot, true);
    quoteNginx(data.storageRoot);
    assert(
      !inside(data.projectRoot, data.storageRoot) &&
        !inside(data.storageRoot, data.projectRoot),
      "PATH_OVERLAP",
      "项目根目录和统一版本目录不能互相包含",
    );
    const output = path.resolve(data.projectRoot, data.outputDir);
    assert(
      inside(data.projectRoot, output) && output !== data.projectRoot,
      "PATH_OUTSIDE_ROOT",
      "输出目录必须位于项目内部",
    );
    for (const old of this.store
      .list<Project>("project")
      .filter((p) => p.instanceId === data.instanceId))
      assert(
        !data.mountPath.startsWith(old.mountPath) &&
          !old.mountPath.startsWith(data.mountPath),
        "ROUTE_CONFLICT",
        `${data.mountPath} 与 ${old.mountPath} 冲突`,
      );
    const project: Project = {
      ...data,
      createdAt: now(),
      revision: 1,
      paused: false,
    };
    this.store.put("project", project);
    this.audit("project.register", project.id, {
      mountPath: project.mountPath,
    });
    return project;
  }
  build(projectId: string, key?: string, importOnly = false) {
    const project = this.get<Project>("project", projectId);
    return this.enqueue(
      importOnly ? "import" : "build",
      { projectId },
      { projectId, importOnly },
      async (job) => {
        if (!importOnly) {
          assert(
            process.getuid?.() !== 0,
            "PRIVILEGED_BUILD",
            "构建必须使用普通用户，不能以 root 执行业务构建脚本",
          );
          const pkg = JSON.parse(
            await fs.readFile(
              path.join(project.projectRoot, "package.json"),
              "utf8",
            ),
          );
          assert(
            typeof pkg.scripts?.[project.script] === "string" &&
              !/\bngrk\s+build\b/.test(pkg.scripts[project.script]),
            "BUILD_RECURSION",
            "构建脚本不存在或递归调用 ngrk build",
          );
          const command = await packageManagerCommand(
            project.projectRoot,
            project.packageManager,
            project.script,
          );
          const inferred = await inferOutputDir(
            project.projectRoot,
            project.script,
          );
          const outputDir = chooseOutputDir(project.outputDir, inferred);
          if (outputDir !== project.outputDir) {
            project.outputDir = outputDir;
            project.revision += 1;
            this.store.put("project", project);
            this.emit(
              job,
              "log",
              `产物目录已按项目类型调整为 ${outputDir}/`,
            );
          }
          this.step(
            job,
            "building",
            `执行 ${project.packageManager} run ${project.script}`,
          );
          const managed = await withPublishBase(
            project.projectRoot,
            project.mountPath,
            project.script,
            (extraEnv) =>
              run(command.file, command.args, {
                cwd: project.projectRoot,
                timeout: 600000,
                env: {
                  ...process.env,
                  NGRK_MANAGED_BUILD_ID: job.id,
                  ...extraEnv,
                },
                onOutput: (chunk) =>
                  this.emit(job, "log", chunk.slice(0, 8000)),
                signal: this.aborts.get(job.id)?.signal,
              }),
          );
          const result = managed.result;
          if (managed.note) this.emit(job, "log", managed.note);
          this.emit(job, "build-result", "构建进程退出", result);
          assert(
            result.code === 0,
            "BUILD_FAILED",
            `构建退出码 ${result.code}：${result.stderr.slice(-2000)}`,
          );
        }
        this.step(job, "collecting", "校验并收集不可变产物");
        const sourcePath = path.resolve(
          project.projectRoot,
          project.outputDir,
        );
        if (
          await fs
            .stat(sourcePath)
            .then((stat) => stat.isDirectory())
            .catch(() => false)
        )
          await prefixBuiltAssets(sourcePath, project.mountPath);
        const release = await collectArtifact(
          project,
          job.id,
          importOnly ? "import" : "build",
        );
        this.store.put("release", release);
        job.releaseId = release.id;
        this.step(job, "ready", "产物已就绪，可以预览或生成发布计划", {
          releaseId: release.id,
          hash: release.artifactHash,
        });
        return release;
      },
      key,
    );
  }
  async doctor(projectId: string) {
    const project = this.get<Project>("project", projectId),
      instance = this.get<Instance>("instance", project.instanceId);
    const output = path.resolve(project.projectRoot, project.outputDir);
    const tests = [
      {
        name: "目标平台",
        ok: ["win32", "linux"].includes(process.platform),
        detail: process.platform,
      },
      {
        name: "项目目录",
        ok: await fs
          .stat(project.projectRoot)
          .then((s) => s.isDirectory())
          .catch(() => false),
        detail: project.projectRoot,
      },
      {
        name: "输出目录",
        ok: await fs
          .stat(output)
          .then((s) => s.isDirectory())
          .catch(() => false),
        detail: output,
      },
      {
        name: "配置未漂移",
        ok: (await this.fingerprint(instance)) === instance.configHash,
        detail: mainFile(instance),
      },
    ];
    const tested = await testConfig(instance);
    tests.push({
      name: "Nginx 配置测试",
      ok: tested.code === 0,
      detail: tested.stderr,
    });
    return {
      tests,
      instance: await inspectInstance(instance),
      addresses: networkAddresses(),
    };
  }
  async plan(
    projectId: string,
    releaseId: string,
    operation: PlanOperation = "publish",
    startIfStopped = false,
  ) {
    const project = this.get<Project>("project", projectId);
    return this.lock(`instance:${project.instanceId}`, async () => {
      const instance = this.get<Instance>("instance", project.instanceId),
        release = this.get<Release>("release", releaseId);
      assert(
        instance.state === "ready",
        "RECOVERY_REQUIRED",
        "实例需要恢复后才能变更",
      );
      assert(
        release.projectId === projectId &&
          release.mountPath === project.mountPath &&
          release.projectRevision === project.revision,
        "RELEASE_INCOMPATIBLE",
        "版本与当前项目路径 / 配置不兼容",
      );
      await verifyArtifact(release);
      assert(
        (await this.fingerprint(instance)) === instance.configHash,
        "CONFIG_DRIFT",
        "受管配置已被外部修改，请先审查并恢复登记基线",
        409,
      );
      const paused = operation === "pause";
      const compiled = compileRoutes(
        instance,
        this.bindings(instance.id, { projectId, releaseId, paused }),
      );
      const baseline = await readText(
        path.join(
          instance.prefix,
          "generations",
          instance.generation,
          "sites.conf",
        ),
      );
      const plan: Plan = {
        id: uid("plan"),
        createdAt: now(),
        projectId,
        releaseId,
        instanceId: instance.id,
        operation,
        baseRevision: instance.revision,
        projectRevision: project.revision,
        generation: uid("gen"),
        config: compiled.config,
        baseline,
        diff: createPatch("managed-sites.conf", baseline, compiled.config),
        artifactHash: release.artifactHash,
        hash: "",
        paused,
        expiresAt: new Date(Date.now() + 30 * 60000).toISOString(),
        affectedProjects: this.store
          .list<Project>("project")
          .filter((p) => p.instanceId === instance.id)
          .map((p) => p.id),
        topology: compiled.topology,
        startIfStopped,
      };
      plan.hash = hash(JSON.stringify({ ...plan, hash: undefined }));
      this.store.put("plan", plan);
      return plan;
    });
  }
  confirm(planId: string, expectedHash: string) {
    const plan = this.get<Plan>("plan", planId);
    assert(
      plan.hash === hash(JSON.stringify({ ...plan, hash: undefined })),
      "PLAN_CHANGED",
      "计划内容与审查摘要不一致",
      409,
    );
    assert(
      plan.hash === expectedHash && plan.expiresAt > now(),
      "PLAN_EXPIRED",
      "计划已过期或摘要改变，请重新审查",
      409,
    );
    const confirmation: Confirmation = {
      id: uid("confirm"),
      createdAt: now(),
      planId,
      planHash: plan.hash,
      expiresAt: new Date(Date.now() + 10 * 60000).toISOString(),
    };
    this.store.put("confirmation", confirmation);
    return confirmation;
  }
  deploy(planId: string, confirmationId: string, key = uid("request")) {
    const payload = { planId, confirmationId },
      old = this.existing(key, hash(JSON.stringify(payload)));
    if (old) return old;
    const plan = this.get<Plan>("plan", planId),
      confirmation = this.get<Confirmation>("confirmation", confirmationId);
    assert(
      confirmation.planId === plan.id &&
        confirmation.planHash === plan.hash &&
        !confirmation.consumedBy &&
        confirmation.expiresAt > now(),
      "CONFIRMATION_INVALID",
      "确认记录无效、已过期或已经使用",
      409,
    );
    const job = this.enqueue(
      "deployment",
      {
        projectId: plan.projectId,
        instanceId: plan.instanceId,
        releaseId: plan.releaseId,
        planId,
        operation: plan.operation,
      },
      payload,
      (j) => this.executeDeployment(j, plan),
      key,
    );
    confirmation.consumedBy = job.id;
    this.store.put("confirmation", confirmation);
    return job;
  }
  private async executeDeployment(job: Job, plan: Plan) {
    const instance = this.get<Instance>("instance", plan.instanceId),
      project = this.get<Project>("project", plan.projectId),
      release = this.get<Release>("release", plan.releaseId);
    this.step(job, "preflight", "验证确认绑定、配置基线和目标实例");
    assert(
      plan.hash === hash(JSON.stringify({ ...plan, hash: undefined })),
      "PLAN_CHANGED",
      "审查后的计划内容发生变化",
      409,
    );
    assert(
      instance.state === "ready" &&
        instance.revision === plan.baseRevision &&
        project.revision === plan.projectRevision &&
        plan.expiresAt > now(),
      "PLAN_STALE",
      "配置基线已变化，需重新生成审查计划",
      409,
    );
    assert(
      (await this.fingerprint(instance)) === instance.configHash,
      "CONFIG_DRIFT",
      "发现外部配置改动，停止发布",
      409,
    );
    await verifyArtifact(release);
    const status = await inspectInstance(instance);
    assert(
      !status.running || status.identityVerified,
      "INSTANCE_IDENTITY_MISMATCH",
      "无法证明当前 PID 属于登记实例",
    );
    assert(
      status.running || plan.startIfStopped,
      "INSTANCE_STOPPED",
      "实例已停止，计划没有授权启动",
    );
    const journal: Journal = {
      id: uid("txn"),
      createdAt: now(),
      jobId: job.id,
      instanceId: instance.id,
      planId: plan.id,
      oldConfig: await readText(entryFile(instance)),
      oldInstance: structuredClone(instance),
      oldProjects: this.store
        .list<Project>("project")
        .filter((p) => p.instanceId === instance.id),
      wasRunning: status.running,
      stage: "prepared",
      configHash: hash(plan.config),
    };
    await this.saveJournal(journal);
    try {
      this.step(job, "staging", "准备配置 generation 和共享资源");
      await this.prepareAssets(project, release);
      const configPath = path.join(
        instance.prefix,
        "generations",
        plan.generation,
        "sites.conf",
      );
      await atomicWrite(configPath, plan.config);
      const candidateMain = path.join(
        instance.prefix,
        "generations",
        plan.generation,
        "candidate-main.conf",
      );
      await atomicWrite(candidateMain, masterConfig(instance, configPath));
      const pretest = await testConfig(instance, candidateMain);
      this.emit(job, "candidate-test", "完整候选配置预检", pretest);
      assert(pretest.code === 0, "CONFIG_TEST_FAILED", pretest.stderr);
      await this.hooks.checkpoint?.("before_cutover", journal);
      await atomicWrite(
        entryFile(instance),
        `include ${quoteNginx(configPath)};\n`,
      );
      journal.stage = "applied";
      await this.saveJournal(journal);
      await this.hooks.checkpoint?.("after_config_apply", journal);
      this.step(job, "testing", "对真实主配置执行 nginx -t");
      const tested = await testConfig(instance);
      this.emit(job, "nginx-test", "真实配置测试结果", tested);
      assert(tested.code === 0, "CONFIG_TEST_FAILED", tested.stderr);
      this.step(
        job,
        "reloading",
        status.running ? "发送平滑重载请求" : "按已确认计划启动实例",
      );
      if (status.running)
        this.emit(
          job,
          "reload",
          "重载命令结果",
          await signalInstance(instance, "reload"),
        );
      else await startInstance(instance);
      journal.stage = "reloaded";
      await this.saveJournal(journal);
      await this.hooks.checkpoint?.("after_reload", journal);
      this.step(job, "verifying", "验证实际版本、页面、静态资源及其他项目");
      const evidence = await this.verifyBindings(
        instance,
        this.bindings(instance.id, {
          projectId: project.id,
          releaseId: release.id,
          paused: plan.paused,
        }),
      );
      await this.commit(plan, instance, project, journal);
      this.step(job, "succeeded", "发布完成，访问证据已记录", evidence);
      return {
        probes: evidence,
        url: this.url(instance, project.mountPath),
        releaseId: release.id,
      };
    } catch (error) {
      this.step(job, "restoring", "发布未通过，正在恢复事务前状态", {
        cause: (error as Error).message,
      });
      try {
        await this.hooks.checkpoint?.("before_restore", journal);
        await this.restore(journal);
        this.step(job, "restored", "发布失败，原配置和运行状态已恢复");
      } catch (restoreError) {
        instance.state = "recovery_required";
        this.store.put("instance", instance);
        journal.stage = "recovery_required";
        await this.saveJournal(journal);
        this.step(
          job,
          "recovery_required",
          `自动恢复失败：${(restoreError as Error).message}`,
        );
      }
      throw error;
    }
  }
  private async saveJournal(journal: Journal) {
    await atomicWrite(
      path.join(journal.oldInstance.prefix, "journals", `${journal.id}.json`),
      JSON.stringify(journal, null, 2),
    );
    this.store.put("journal", journal);
  }
  private async commit(
    plan: Plan,
    instance: Instance,
    project: Project,
    journal: Journal,
  ) {
    const nextInstance: Instance = {
      ...instance,
      generation: plan.generation,
      revision: instance.revision + 1,
      state: "ready",
      configHash: "",
    };
    nextInstance.configHash = await this.fingerprint(nextInstance);
    this.store.transaction(() => {
      for (const id of new Set(
        [project.activeReleaseId, plan.releaseId].filter(Boolean) as string[],
      )) {
        this.store.put("release", {
          ...this.get<Release>("release", id),
          lastServedAt: now(),
        });
      }
      this.store.put("project", {
        ...project,
        activeReleaseId: plan.releaseId,
        paused: plan.paused,
      });
      this.store.put("instance", nextInstance);
    });
    await this.hooks.checkpoint?.("after_database_commit", journal);
    journal.stage = "committed";
    await this.saveJournal(journal);
    this.audit(`deployment.${plan.operation}`, plan.projectId, {
      releaseId: plan.releaseId,
      planHash: plan.hash,
    });
  }
  private async restore(journal: Journal) {
    const instance = journal.oldInstance;
    if ((await readText(entryFile(instance))) !== journal.oldConfig)
      await atomicWrite(entryFile(instance), journal.oldConfig);
    const tested = await testConfig(instance);
    assert(tested.code === 0, "RESTORE_TEST_FAILED", tested.stderr);
    const current = await inspectInstance(instance);
    assert(
      !current.running || current.identityVerified,
      "INSTANCE_IDENTITY_MISMATCH",
      "恢复时实例身份不匹配",
    );
    if (journal.wasRunning) {
      if (current.running) await signalInstance(instance, "reload");
      else await startInstance(instance);
      await this.verifyBindings(
        instance,
        journal.oldProjects
          .filter((p) => p.activeReleaseId)
          .map((p) => ({
            project: p,
            release: this.get<Release>("release", p.activeReleaseId!),
            paused: p.paused,
          })),
      );
    } else if (current.running) await signalInstance(instance, "quit");
    this.store.transaction(() => {
      this.store.put("instance", instance);
      for (const p of journal.oldProjects) this.store.put("project", p);
    });
    journal.stage = "restored";
    await this.saveJournal(journal);
  }
  private url(instance: Instance, route: string) {
    return `http://${instance.listenAddress === "0.0.0.0" ? "127.0.0.1" : instance.listenAddress}:${instance.port}${route}`;
  }
  private async probe(
    instance: Instance,
    route: string,
    expectation: (status: number, text: string, contentType: string) => boolean,
  ): Promise<Probe> {
    const url = this.url(instance, route),
      time = now();
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(3000),
        redirect: "manual",
        headers: {
          Host: instance.serverName === "_" ? "localhost" : instance.serverName,
          Connection: "close",
          "Cache-Control": "no-cache",
        },
      });
      const body = await response.text();
      return {
        url,
        status: response.status,
        ok: expectation(
          response.status,
          body,
          response.headers.get("content-type") ?? "",
        ),
        detail: `${response.status} · ${response.headers.get("content-type") ?? ""}`,
        time,
      };
    } catch (error) {
      return {
        url,
        status: 0,
        ok: false,
        detail: (error as Error).message,
        time,
      };
    }
  }
  async verifyBindings(
    instance: Instance,
    bindings: Binding[],
    deadlineMs = 12000,
  ): Promise<Probe[]> {
    const deadline = Date.now() + deadlineMs;
    let probes: Probe[] = [];
    do {
      probes = [];
      for (const { project, release, paused } of bindings) {
        if (paused) {
          probes.push(
            await this.probe(
              instance,
              project.mountPath,
              (status) => status === 503,
            ),
          );
          continue;
        }
        probes.push(
          await this.probe(
            instance,
            `${project.mountPath}__ngrk_probe.json`,
            (status, text) => {
              try {
                const data = JSON.parse(text);
                return (
                  status === 200 &&
                  data.releaseId === release.id &&
                  data.artifactHash === release.artifactHash
                );
              } catch {
                return false;
              }
            },
          ),
        );
        const entry = release.files.find((f) => f.path === "index.html")!;
        for (const route of new Set([
          project.mountPath,
          ...project.navigationPaths,
        ]))
          probes.push(
            await this.probe(
              instance,
              route,
              (s, body, mime) =>
                s === 200 &&
                mime.includes("text/html") &&
                (project.routerMode !== "history" ||
                  hash(body) === entry.sha256),
            ),
          );
        for (const asset of release.files
          .filter((f) => /\.(?:m?js|css)$/.test(f.path))
          .slice(0, 6))
          probes.push(
            await this.probe(
              instance,
              `${project.mountPath}${asset.path}`,
              (s, body, mime) => {
                const mediaType = mime.split(";", 1)[0].trim().toLowerCase();
                const expectedType = asset.path.endsWith(".css")
                  ? mediaType === "text/css"
                  : mediaType === "application/javascript" ||
                    mediaType === "text/javascript";
                return s === 200 && expectedType && hash(body) === asset.sha256;
              },
            ),
          );
        probes.push(
          await this.probe(
            instance,
            `${project.mountPath}assets/__missing_ngrk__.js`,
            (s) => s === 404,
          ),
        );
      }
      if (probes.every((p) => p.ok)) return probes;
      await sleep(250);
    } while (Date.now() < deadline);
    throw new AppError(
      "HEALTHCHECK_FAILED",
      `访问验证失败：${probes
        .filter((p) => !p.ok)
        .map((p) => `${p.url} ${p.detail}`)
        .join("; ")}`,
    );
  }
  async createPreview(
    releaseId: string,
    address: "127.0.0.1" | "0.0.0.0" = "127.0.0.1",
    ttlMinutes = 60,
  ): Promise<Preview> {
    const release = this.get<Release>("release", releaseId),
      project = this.get<Project>("project", release.projectId),
      original = this.get<Instance>("instance", project.instanceId);
    return this.lock(`project:${project.id}`, async () => {
      assert(
        this.store.list<Preview>("preview").filter((p) => p.state === "active")
          .length < 10,
        "PREVIEW_LIMIT",
        "最多同时运行 10 个预览",
      );
      await verifyArtifact(release);
      await this.prepareAssets(project, release);
      const port = await new Promise<number>((resolve, reject) => {
        const server = net.createServer();
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
          const p = (server.address() as net.AddressInfo).port;
          server.close(() => resolve(p));
        });
      });
      const id = uid("preview"),
        prefix = path.join(this.runtimeRoot, "previews", id),
        instance: Instance = {
          ...original,
          id,
          prefix,
          port,
          listenAddress: address,
          serverName: "_",
          generation: "preview",
        };
      await fs.mkdir(path.join(prefix, "logs"), { recursive: true });
      await fs.mkdir(path.join(prefix, "temp"), { recursive: true });
      await atomicWrite(
        entryFile(instance),
        compileRoutes(instance, [{ project, release, paused: false }]).config,
      );
      await atomicWrite(mainFile(instance), masterConfig(instance));
      try {
        await startInstance(instance);
        await this.verifyBindings(instance, [
          { project, release, paused: false },
        ]);
      } catch (error) {
        await signalInstance(instance, "quit").catch(() => undefined);
        throw error;
      }
      const preview: Preview = {
        id,
        createdAt: now(),
        projectId: project.id,
        releaseId,
        prefix,
        port,
        address,
        pid: (await inspectInstance(instance)).pid,
        expiresAt: new Date(
          Date.now() + Math.min(240, Math.max(1, ttlMinutes)) * 60000,
        ).toISOString(),
        state: "active",
        urls: [
          `http://127.0.0.1:${port}${project.mountPath}`,
          ...(address === "0.0.0.0"
            ? networkAddresses().map(
                (n) => `http://${n.address}:${port}${project.mountPath}`,
              )
            : []),
        ],
      };
      this.store.put("preview", preview);
      this.audit("preview.start", id, { releaseId, address });
      return preview;
    });
  }
  async stopPreview(id: string) {
    const preview = this.get<Preview>("preview", id),
      project = this.get<Project>("project", preview.projectId),
      original = this.get<Instance>("instance", project.instanceId);
    await signalInstance(
      { ...original, id, prefix: preview.prefix, port: preview.port },
      "quit",
    );
    preview.state = "stopped";
    this.store.put("preview", preview);
    return preview;
  }
  async expirePreviews() {
    for (const preview of this.store
      .list<Preview>("preview")
      .filter((p) => p.state === "active" && p.expiresAt <= now()))
      await this.stopPreview(preview.id).catch(() => {
        preview.state = "failed";
        this.store.put("preview", preview);
      });
  }
  recoverInstance(instanceId: string, key?: string) {
    return this.enqueue(
      "service",
      { instanceId, operation: "recover" },
      { instanceId, operation: "recover" },
      async (job) => {
        this.get<Instance>("instance", instanceId);
        const pending = this.store
          .list<Journal>("journal")
          .filter(
            (j) =>
              j.instanceId === instanceId &&
              !["committed", "restored"].includes(j.stage),
          );
        assert(
          pending.length > 0,
          "NO_RECOVERY_JOURNAL",
          "此实例没有可供自动恢复的未完成事务；外部配置漂移请根据备份人工审查",
        );
        this.step(job, "restoring", "重新尝试未完成事务的恢复");
        for (const journal of pending) {
          await this.restore(journal);
          const original = this.store.get<Job>("job", journal.jobId);
          if (original) {
            original.state = "restored";
            original.finishedAt = now();
            this.store.put("job", original);
            this.emit(original, "restored", "恢复重试已通过配置和访问验证", {
              recoveryJobId: job.id,
            });
          }
        }
        return { restoredTransactions: pending.map((j) => j.id) };
      },
      key,
    );
  }
  service(
    instanceId: string,
    action: "test" | "start" | "reload" | "restart" | "stop" | "quit",
    expectedRevision: number,
    key?: string,
  ) {
    return this.enqueue(
      "service",
      { instanceId, operation: action },
      { instanceId, action, expectedRevision },
      async (job) => {
        const instance = this.get<Instance>("instance", instanceId);
        assert(
          instance.revision === expectedRevision,
          "REVISION_CONFLICT",
          "实例版本已经改变",
          409,
        );
        assert(
          action === "test" || instance.state === "ready",
          "RECOVERY_REQUIRED",
          "实例有未完成恢复",
        );
        assert(
          (await this.fingerprint(instance)) === instance.configHash,
          "CONFIG_DRIFT",
          "配置文件已被外部修改",
        );
        this.step(job, "testing", "检查配置和实例身份");
        const tested = await testConfig(instance);
        this.emit(job, "nginx-test", "配置测试", tested);
        assert(tested.code === 0, "CONFIG_TEST_FAILED", tested.stderr);
        if (action === "test") return tested;
        if (action === "start" || action === "restart") {
          for (const other of this.store
            .list<Instance>("instance")
            .filter((item) => item.id !== instanceId)) {
            const status = await inspectInstance(other).catch(() => undefined);
            if (!status?.running) continue;
            this.emit(
              job,
              "single-instance",
              `停止其他 Nginx 实例：${other.name}（同一时间只允许一个实例运行）`,
            );
            await signalInstance(other, "quit").catch(() => undefined);
          }
        }
        if (action === "stop") await signalInstance(instance, "stop");
        if (action === "quit" || action === "restart")
          await signalInstance(instance, "quit");
        if (action === "start" || action === "restart")
          await startInstance(instance);
        if (action === "reload") await signalInstance(instance, "reload");
        if (!["quit", "stop"].includes(action))
          return this.verifyBindings(instance, this.bindings(instanceId));
        return { running: false };
      },
      key,
    );
  }
  cleanup(projectId: string, key?: string) {
    const project = this.get<Project>("project", projectId);
    return this.enqueue(
      "cleanup",
      { projectId, instanceId: project.instanceId },
      { projectId },
      async () => {
        const releases = this.store
          .list<Release>("release")
          .filter((r) => r.projectId === projectId && !r.trashedAt)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        const protectedIds = new Set([
          this.get<Project>("project", projectId).activeReleaseId,
          ...this.store
            .list<Preview>("preview")
            .filter((p) => p.state === "active")
            .map((p) => p.releaseId),
          ...this.store
            .list<Job>("job")
            .filter((j) => !terminalStates.has(j.state))
            .map((j) => j.releaseId),
          ...this.store
            .list<Plan>("plan")
            .filter((p) => p.expiresAt > now())
            .map((p) => p.releaseId),
          ...releases.slice(0, project.keepLast).map((r) => r.id),
          ...releases.filter((r) => r.pinned).map((r) => r.id),
        ]);
        const deleted: string[] = [];
        for (const release of releases)
          if (
            !protectedIds.has(release.id) &&
            Date.parse(release.lastServedAt ?? release.createdAt) <
              Date.now() - project.minAgeDays * 86400000
          ) {
            const expectedRoot = path.join(
              project.storageRoot,
              "projects",
              projectId,
              "releases",
            );
            assert(
              inside(expectedRoot, release.directory) &&
                release.directory !== expectedRoot,
              "PATH_OUTSIDE_ROOT",
              "拒绝清理越界目录",
            );
            await safeDirectory(release.directory);
            await fs.rm(release.directory, { recursive: true });
            this.store.remove("release", release.id);
            deleted.push(release.id);
          }
        const retained = this.store
          .list<Release>("release")
          .filter((r) => r.projectId === projectId);
        const referenced = new Set(
          retained.flatMap((r) =>
            r.files.map((f) => path.join(r.mountPath.slice(1), f.path)),
          ),
        );
        const deletedAssets: string[] = [],
          poolRoot = path.join(
            project.storageRoot,
            "projects",
            projectId,
            "shared",
            "www",
          );
        for (const asset of this.store
          .list<PooledAsset>("asset")
          .filter((a) => a.projectId === projectId)) {
          if (
            referenced.has(asset.relativePath) ||
            Date.parse(asset.lastReferencedAt) >=
              Date.now() - project.minAgeDays * 86400000
          )
            continue;
          assert(
            inside(poolRoot, asset.file) && asset.file !== poolRoot,
            "PATH_OUTSIDE_ROOT",
            "拒绝清理越界资源",
          );
          await safeDirectory(path.dirname(asset.file));
          const stat = await fs.lstat(asset.file).catch(() => undefined);
          assert(
            !stat || (stat.isFile() && !stat.isSymbolicLink()),
            "PATH_OUTSIDE_ROOT",
            "资源池文件类型发生变化",
          );
          if (stat) {
            assert(
              hash(await fs.readFile(asset.file)) === asset.sha256,
              "ASSET_CHANGED",
              "资源池出现外部修改，停止清理",
            );
            await fs.unlink(asset.file);
          }
          this.store.remove("asset", asset.id);
          deletedAssets.push(asset.relativePath);
        }
        this.audit("release.cleanup", projectId, { deleted, deletedAssets });
        return { deleted, deletedAssets };
      },
      key,
    );
  }
  async recover() {
    for (const journal of this.store
      .list<Journal>("journal")
      .filter((j) => !["committed", "restored"].includes(j.stage))) {
      const job = this.store.get<Job>("job", journal.jobId);
      try {
        await this.restore(journal);
        if (job) {
          job.state = "restored";
          job.error = {
            code: "WORKER_INTERRUPTED",
            message: "Worker 重启后已恢复未完成发布",
          };
          job.finishedAt = now();
          this.store.put("job", job);
        }
      } catch (error) {
        const instance = journal.oldInstance;
        instance.state = "recovery_required";
        this.store.put("instance", instance);
        if (job) {
          job.state = "recovery_required";
          job.error = {
            code: "RECOVERY_REQUIRED",
            message: (error as Error).message,
          };
          this.store.put("job", job);
        }
      }
    }
    for (const job of this.store
      .list<Job>("job")
      .filter((j) => !terminalStates.has(j.state))) {
      job.state = "failed";
      job.finishedAt = now();
      job.error = {
        code: "WORKER_INTERRUPTED",
        message: "Worker 被中断，任务没有自动重放，请检查后重试",
      };
      this.store.put("job", job);
    }
    await this.expirePreviews();
  }
  audit(action: string, target: string, data: unknown) {
    this.store.put("audit", {
      id: uid("audit"),
      createdAt: now(),
      actor: "local-owner",
      action,
      target,
      data,
    });
  }
  async close() {
    await Promise.allSettled([...this.running.values()]);
    this.store.close();
  }
}
