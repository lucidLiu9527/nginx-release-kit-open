import Fastify, { type FastifyRequest } from "fastify";
import { z, ZodError } from "zod";
import { timingSafeEqual, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  Engine,
  repairInstances,
  repairStoredPaths,
} from "@nginx-release-kit/core";
import type { QuickDeployer } from "./quick.js";
import {
  AppError,
  assert,
  quickDeployInput,
  quickRemoveInput,
  quickTrashSettingsInput,
  type TaskEvent,
  type Plan,
  type Project,
  type Instance,
  type Job,
} from "@nginx-release-kit/contracts";
import {
  atomicWrite,
  discoverNginx,
  networkAddresses,
  readText,
  run,
  inside,
  safeDirectory,
  terminateTree,
} from "@nginx-release-kit/platform";
import { inspectInstance } from "@nginx-release-kit/nginx";
import { NginxVersionManager } from "./nginx-versions.js";
import { portOwner } from "./port-owner.js";
import { SystemNginxManager } from "./system-nginx.js";

export type Credentials = {
  token: string;
  pairingCode: string;
  port: number;
  createdAt: string;
};
export async function credentials(
  runtimeRoot: string,
  port = 4317,
): Promise<Credentials> {
  await fs.mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
  const file = path.join(runtimeRoot, "credentials.json"),
    existing = await readText(file);
  const value: Credentials = existing
    ? JSON.parse(existing)
    : {
        token: randomBytes(32).toString("hex"),
        pairingCode: randomBytes(6).toString("hex"),
        port,
        createdAt: new Date().toISOString(),
      };
  value.port = port;
  await atomicWrite(file, JSON.stringify(value), 0o600);
  if (process.platform === "win32") {
    const acl = await run("icacls.exe", [
      runtimeRoot,
      "/inheritance:r",
      "/grant:r",
      `${os.userInfo().username}:(OI)(CI)F`,
    ]);
    assert(
      acl.code === 0,
      "CREDENTIAL_ACL_FAILED",
      "无法限制运行目录 ACL，请选择用户私有目录",
    );
  }
  return value;
}
function same(a: string, b: string) {
  const aa = Buffer.from(a),
    bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
function powershellLiteral(value: string) {
  return value.replace(/'/g, "''");
}
async function pickFolder(initial?: string) {
  assert(
    process.platform === "win32",
    "PICKER_UNAVAILABLE",
    "当前系统不支持弹出目录选择框，请手动输入路径",
    501,
  );
  const script = `
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.WindowState = 'Minimized'
$owner.Show()
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '选择要部署的前端项目目录'
$dialog.ShowNewFolderButton = $false
if ('${powershellLiteral(initial ?? "")}' -ne '') { $dialog.SelectedPath = '${powershellLiteral(initial ?? "")}' }
$result = $dialog.ShowDialog($owner)
if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  [Console]::Out.Write($dialog.SelectedPath)
}
$owner.Close()
`;
  const encoded = Buffer.from(script, "utf16le").toString("base64"),
    result = await run(
      "powershell.exe",
      ["-NoProfile", "-STA", "-EncodedCommand", encoded],
      { timeout: 180_000 },
    );
  assert(
    result.code === 0,
    "PICKER_FAILED",
    result.stderr.trim() || "目录选择窗口打开失败",
  );
  const selected = result.stdout.trim().split(/\r?\n/).at(-1) ?? "";
  assert(selected, "PICK_CANCELLED", "已取消选择目录", 409);
  return selected;
}
const params = (request: FastifyRequest) =>
  request.params as Record<string, string>;
const key = (request: FastifyRequest) => {
  const value = request.headers["idempotency-key"];
  return typeof value === "string" ? value.slice(0, 200) : undefined;
};

export async function createServer(
  engine: Engine,
  auth: Credentials,
  workspaceRoot: string,
  quick?: QuickDeployer,
) {
  const requireQuick = () => {
    if (!quick)
      throw new AppError(
        "QUICK_UNAVAILABLE",
        "当前 Worker 未启用快速部署",
        503,
      );
    return quick;
  };
  const nginxVersions = new NginxVersionManager(
      engine.runtimeRoot,
      workspaceRoot,
      engine.store,
    ),
    systemNginx = new SystemNginxManager(workspaceRoot, engine.store);
  const app = Fastify({
    logger: {
      level: process.env.NGRK_LOG_LEVEL ?? "warn",
      redact: [
        "req.headers.authorization",
        "req.headers.cookie",
        "body.token",
        "body.pairingCode",
      ],
    },
    bodyLimit: 1024 * 1024,
    requestTimeout: 120000,
  });
  app.addHook("onRequest", async (request, reply) => {
    const host = request.headers.host ?? "";
    if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host))
      return reply
        .code(403)
        .send({ code: "HOST_DENIED", message: "仅允许本机管理 Host" });
    if (request.url === "/health") return;
    if (!same(request.headers.authorization ?? "", `Bearer ${auth.token}`))
      return reply
        .code(401)
        .send({ code: "UNAUTHORIZED", message: "请使用本机配对凭据" });
  });
  app.addHook("onSend", async (request, reply, payload) => {
    const type = String(reply.getHeader("content-type") ?? "");
    if (type.includes("text/event-stream") || !request.url.startsWith("/v1"))
      return payload;
    if (payload == null)
      return JSON.stringify({
        code: reply.statusCode || 200,
        msg: "",
        data: null,
      });
    const text = Buffer.isBuffer(payload) ? payload.toString("utf8") : payload;
    if (typeof text !== "string") return payload;
    const trimmed = text.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return payload;
    let body: unknown;
    try {
      body = JSON.parse(trimmed);
    } catch {
      return payload;
    }
    if (
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      typeof (body as { code?: unknown }).code === "number" &&
      "msg" in body &&
      "data" in body
    )
      return payload;
    const status = reply.statusCode || 200;
    const record =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as { code?: unknown; message?: unknown })
        : undefined;
    const failed = status >= 400;
    const msg =
      failed && typeof record?.message === "string" ? record.message : "";
    reply.header("content-type", "application/json; charset=utf-8");
    return JSON.stringify({
      code: status,
      msg,
      data:
        failed && typeof record?.code === "string"
          ? { error: record.code, message: msg }
          : body,
    });
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ZodError)
      return reply.code(422).send({
        code: "VALIDATION_FAILED",
        message: error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      });
    if (error instanceof AppError)
      return reply
        .code(error.status)
        .send({ code: error.code, message: error.message });
    app.log.error(error);
    return reply.code(500).send({
      code: "INTERNAL_ERROR",
      message: error instanceof Error ? error.message : "内部错误",
    });
  });
  app.get("/health", async () => ({
    ok: true,
    service: "ngrk-worker",
    protocol: 1,
  }));
  app.get("/v1/state", async () => engine.snapshot());
  app.get("/v1/system", async () => {
    const quickSites = quick ? await quick.list() : [],
      containerized =
        process.env.NGINX_RELEASE_KIT_DOCKER === "1" ||
        (await fs
          .stat("/.dockerenv")
          .then(() => true)
          .catch(() => false)),
      nginxCandidates = await discoverNginx(workspaceRoot),
      issues: { kind: string; id: string; message: string; path?: string }[] =
        [];
    if (!nginxCandidates.length)
      issues.push({
        kind: "nginx",
        id: "nginx",
        message: "没有找到可用的 Nginx，请先安装 Nginx 或把它放进 .tools/",
      });
    for (const site of quickSites) {
      if (site.health && !site.health.project)
        issues.push({
          kind: "quickSite",
          id: site.name,
          message: "站点源项目目录不存在，请重新选择项目",
          path: site.projectRoot,
        });
      if (site.health && !site.health.target)
        issues.push({
          kind: "quickSite",
          id: site.name,
          message: "站点发布目录不存在，需要重新部署",
          path: site.targetRoot,
        });
    }
    return {
      platform: process.platform,
      node: process.version,
      addresses: networkAddresses(),
      nginxCandidates,
      supported: ["win32", "linux"].includes(process.platform),
      privilegedHelper: false,
      mode: "owned-instance",
      workspaceRoot,
      runtimeRoot: engine.runtimeRoot,
      containerized,
      quickSites,
      issues,
    };
  });
  app.post("/v1/system/repair", async () => {
    const paths = repairStoredPaths(
        engine.store,
        workspaceRoot,
        engine.runtimeRoot,
      ),
      instanceIssues = await repairInstances(engine.store, workspaceRoot),
      quickRepair = quick ? await quick.repair() : { sites: [] };
    return { paths, instanceIssues, quick: quickRepair };
  });
  app.get("/v1/system/nginx", async () => systemNginx.state());
  app.post("/v1/system/nginx/actions", async (request) => {
    const body = z
      .object({
        action: z.enum(["test", "start", "stop", "reload"]),
      })
      .parse(request.body);
    if (body.action === "test") return systemNginx.test();
    if (body.action === "start") return systemNginx.start();
    if (body.action === "stop") return systemNginx.stop();
    return systemNginx.reload();
  });
  app.post("/v1/system/nginx/binary", async (request) => {
    const body = z
      .object({ binary: z.string().trim().min(1).max(2000) })
      .parse(request.body);
    return systemNginx.setBinary(body.binary);
  });
  app.get("/v1/system/nginx/config", async () => systemNginx.configText());
  app.post("/v1/system/nginx/config", async (request) => {
    const body = z
      .object({ content: z.string().max(2_000_000) })
      .parse(request.body);
    return systemNginx.saveConfig(body.content);
  });
  app.post("/v1/system/pick-folder", async (request) => {
    const body = z
      .object({ initial: z.string().trim().max(1000).optional() })
      .parse(request.body ?? {});
    return { path: await pickFolder(body.initial) };
  });
  app.get("/v1/audit", async () =>
    engine.store.list("audit").slice(-200).reverse(),
  );
  app.post("/v1/instances", async (request, reply) =>
    reply.code(201).send(await engine.registerInstance(request.body)),
  );
  app.post("/v1/instances/:id/recover", async (request, reply) =>
    reply
      .code(202)
      .send(engine.recoverInstance(params(request).id, key(request))),
  );
  app.get("/v1/instances/:id/status", async (request) =>
    inspectInstance(engine.get<Instance>("instance", params(request).id)),
  );
  app.post("/v1/projects", async (request, reply) =>
    reply.code(201).send(await engine.registerProject(request.body)),
  );
  app.get("/v1/projects/:id", async (request) =>
    engine.get<Project>("project", params(request).id),
  );
  app.post("/v1/projects/:id/doctor", async (request) =>
    engine.doctor(params(request).id),
  );
  app.post("/v1/projects/:id/builds", async (request, reply) =>
    reply.code(202).send(engine.build(params(request).id, key(request))),
  );
  app.post("/v1/projects/:id/imports", async (request, reply) =>
    reply.code(202).send(engine.build(params(request).id, key(request), true)),
  );
  app.post("/v1/projects/:id/cleanup", async (request, reply) =>
    reply.code(202).send(engine.cleanup(params(request).id, key(request))),
  );
  app.post("/v1/releases/:id/previews", async (request, reply) => {
    const input = z
      .object({
        address: z.enum(["127.0.0.1", "0.0.0.0"]).default("127.0.0.1"),
        ttlMinutes: z.number().int().min(1).max(240).default(60),
      })
      .parse(request.body ?? {});
    return reply
      .code(201)
      .send(
        await engine.createPreview(
          params(request).id,
          input.address,
          input.ttlMinutes,
        ),
      );
  });
  app.delete("/v1/previews/:id", async (request) =>
    engine.stopPreview(params(request).id),
  );
  app.post("/v1/previews/:id/name", async (request) =>
    engine.renamePreview(
      params(request).id,
      z.object({ name: z.string().max(40) }).parse(request.body ?? {}).name,
    ),
  );
  app.post("/v1/releases/:id/plans", async (request, reply) => {
    const body = z
      .object({
        projectId: z.string(),
        operation: z
          .enum(["publish", "rollback", "pause", "resume"])
          .default("publish"),
        startIfStopped: z.boolean().default(false),
      })
      .parse(request.body);
    return reply
      .code(201)
      .send(
        await engine.plan(
          body.projectId,
          params(request).id,
          body.operation,
          body.startIfStopped,
        ),
      );
  });
  app.get("/v1/plans/:id", async (request) =>
    engine.get<Plan>("plan", params(request).id),
  );
  app.post("/v1/releases/:id/pin", async (request) =>
    engine.pinRelease(
      params(request).id,
      z.object({ pinned: z.boolean() }).parse(request.body).pinned,
    ),
  );
  app.post("/v1/releases/:id/trash", async (request) =>
    engine.trashRelease(params(request).id),
  );
  app.post("/v1/releases/:id/restore", async (request) =>
    engine.restoreRelease(params(request).id),
  );
  app.delete("/v1/releases/:id", async (request) =>
    engine.purgeRelease(params(request).id),
  );
  app.get(
    "/v1/plans/:id/topology",
    async (request) => engine.get<Plan>("plan", params(request).id).topology,
  );
  app.post("/v1/plans/:id/trace", async (request) =>
    engine.tracePlan(
      params(request).id,
      z.object({ path: z.string().max(500) }).parse(request.body).path,
    ),
  );
  app.post("/v1/plans/:id/confirmations", async (request, reply) => {
    const body = z.object({ expectedHash: z.string() }).parse(request.body);
    return reply
      .code(201)
      .send(engine.confirm(params(request).id, body.expectedHash));
  });
  app.post("/v1/deployments", async (request, reply) => {
    const body = z
      .object({ planId: z.string(), confirmationId: z.string() })
      .parse(request.body);
    return reply
      .code(202)
      .send(engine.deploy(body.planId, body.confirmationId, key(request)));
  });
  app.post("/v1/instances/:id/cleanup-port", async (request) => {
    const instance = engine.get<Instance>("instance", params(request).id),
      owner = await portOwner(instance.port);
    if (!owner)
      return { killed: false, message: `端口 ${instance.port} 当前空闲` };
    assert(
      owner.pid !== process.pid,
      "PORT_NOT_MANAGED",
      "端口被当前 Worker 占用，拒绝结束",
      409,
    );
    const normalize = (value: string) =>
        value.replaceAll("\\", "/").toLowerCase(),
      command = normalize(owner.command ?? ""),
      managed = [
        instance.prefix,
        engine.runtimeRoot,
        workspaceRoot,
      ].some((root) => command.includes(normalize(root)));
    assert(
      managed,
      "PORT_NOT_MANAGED",
      `端口 ${instance.port} 被 ${owner.name} (PID ${owner.pid}) 占用，但它不属于本工具，未执行结束。`,
      409,
    );
    await terminateTree(owner.pid, 2000);
    return {
      killed: true,
      message: `已结束占用端口 ${instance.port} 的 ${owner.name} (PID ${owner.pid})`,
      owner: { pid: owner.pid, name: owner.name },
    };
  });
  app.post("/v1/instances/:id/network", async (request) => {
    const body = z
      .object({
        listenAddress: z.enum(["127.0.0.1", "0.0.0.0"]),
        port: z.number().int().min(1024).max(65535),
      })
      .parse(request.body);
    return engine.updateInstanceNetwork(params(request).id, body);
  });
  app.post("/v1/instances/:id/binary", async (request) => {
    const body = z
      .object({ binary: z.string().trim().min(1).max(2000) })
      .parse(request.body);
    return engine.setInstanceBinary(params(request).id, body.binary);
  });
  app.get("/v1/nginx/versions", async () => nginxVersions.state());
  app.get("/v1/nginx/versions/remote", async () =>
    nginxVersions.remoteVersions(),
  );
  app.post("/v1/nginx/versions/download", async (request) => {
    const body = z
      .object({ version: z.string().regex(/^\d+\.\d+\.\d+$/) })
      .parse(request.body);
    return nginxVersions.downloadOfficial(body.version);
  });
  app.post("/v1/nginx/versions/import", async (request) => {
    const body = z
      .object({ source: z.string().trim().min(1).max(2000) })
      .parse(request.body);
    return nginxVersions.import(body.source);
  });
  app.post("/v1/nginx/versions/settings", async (request) => {
    const body = z
      .object({ directory: z.string().trim().min(1).max(2000) })
      .parse(request.body);
    return nginxVersions.setDirectory(body.directory);
  });
  app.delete("/v1/nginx/versions/:id", async (request) => {
    const id = params(request).id;
    assert(
      !engine.store
        .list<Instance>("instance")
        .some((instance) => instance.binary.includes(id)),
      "VERSION_IN_USE",
      "该版本正在被实例使用，不能删除",
      409,
    );
    return nginxVersions.remove(id);
  });
  app.post("/v1/instances/:id/actions", async (request, reply) => {
    const body = z
      .object({
        action: z.enum(["test", "start", "reload", "restart", "stop", "quit"]),
        expectedRevision: z.number().int().min(0),
      })
      .parse(request.body);
    return reply
      .code(202)
      .send(
        engine.service(
          params(request).id,
          body.action,
          body.expectedRevision,
          key(request),
        ),
      );
  });
  app.post("/v1/jobs/delete-batch", async (request) => {
    const body = z
      .object({ ids: z.array(z.string().min(1)).min(1).max(200) })
      .parse(request.body);
    return engine.deleteJobs(body.ids);
  });
  app.post("/v1/jobs/:id/cancel", async (request) => {
    const id = params(request).id;
    const job = engine.store.get<Job>("job", id);
    assert(job, "NOT_FOUND", "任务不存在", 404);
    if (job.kind === "quick") return requireQuick().cancel(id);
    return engine.cancel(id);
  });
  app.get("/v1/jobs/:id", async (request) =>
    engine.get<Job>("job", params(request).id),
  );
  app.delete("/v1/jobs/:id", async (request) =>
    engine.deleteJob(params(request).id),
  );
  app.get("/v1/jobs/:id/logs", async (request) => {
    const after = z.coerce
      .number()
      .int()
      .min(0)
      .default(0)
      .parse((request.query as Record<string, string>).after);
    engine.get<Job>("job", params(request).id);
    return engine.store.events(params(request).id, after);
  });
  app.get("/v1/jobs/:id/events", async (request, reply) => {
    const jobId = params(request).id;
    engine.get<Job>("job", jobId);
    let cursor = Number(
      request.headers["last-event-id"] ??
        (request.query as Record<string, string>).after ??
        0,
    );
    if (!Number.isFinite(cursor)) cursor = 0;
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const send = (event: TaskEvent) => {
      if (event.id <= cursor) return;
      cursor = event.id;
      reply.raw.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    engine.events.on(jobId, send);
    for (;;) {
      const batch = engine.store.events(jobId, cursor);
      for (const event of batch) send(event);
      if (batch.length < 2000) break;
    }
    const heartbeat = setInterval(
      () => reply.raw.write(": heartbeat\n\n"),
      15000,
    );
    reply.raw.on("close", () => {
      clearInterval(heartbeat);
      engine.events.off(jobId, send);
    });
  });
  app.get("/v1/quick/defaults", async (request) => {
    const query = request.query as Record<string, string>;
    return requireQuick().defaults(query.projectRoot, query.name);
  });
  app.get("/v1/quick/sites", async () => requireQuick().list());
  app.get("/v1/quick/ports", async () => requireQuick().ports());
  app.post("/v1/quick/remove", async (request) => {
    const body = quickRemoveInput.parse(request.body);
    return requireQuick().remove(body.name, body.mode);
  });
  app.get("/v1/quick/trash", async () => requireQuick().trashState());
  app.post("/v1/quick/trash/settings", async (request) => {
    const body = quickTrashSettingsInput.parse(request.body);
    return requireQuick().setTrashDirectory(body.directory);
  });
  app.post("/v1/quick/trash/clear", async () =>
    requireQuick().clearTrash(),
  );
  app.post("/v1/quick/trash/:id/restore", async (request) =>
    requireQuick().restoreTrash(params(request).id),
  );
  app.delete("/v1/quick/trash/:id", async (request) =>
    requireQuick().purgeTrash(params(request).id),
  );
  app.get("/v1/quick/log", async (request) => {
    const query = request.query as Record<string, string>,
      name = z.string().min(1).max(64).parse(query.name);
    return requireQuick().readLog(name);
  });
  app.get("/v1/quick/site", async (request) => {
    const query = request.query as Record<string, string>,
      name = z.string().min(1).max(64).parse(query.name);
    return (await requireQuick().get(name)) ?? null;
  });
  app.get("/v1/quick/status", async (request) => {
    const query = request.query as Record<string, string>,
      name = z.string().min(1).max(64).parse(query.name);
    return requireQuick().status(name);
  });
  app.get("/v1/quick/config", async (request) => {
    const query = request.query as Record<string, string>,
      name = z.string().min(1).max(64).parse(query.name);
    return requireQuick().config(name);
  });
  app.post("/v1/quick/deploy", async (request, reply) =>
    reply
      .code(202)
      .send(await requireQuick().start(quickDeployInput.parse(request.body))),
  );
  app.post("/v1/quick/stop", async (request) => {
    const body = z
      .object({ name: z.string().min(1).max(64) })
      .parse(request.body);
    return requireQuick().stop(body.name);
  });
  app.get("/v1/directories", async (request) => {
    const selected = z
      .string()
      .min(1)
      .parse((request.query as Record<string, string>).path);
    const allowed = [
      workspaceRoot,
      ...engine.store
        .list<Project>("project")
        .flatMap((p) => [p.projectRoot, p.storageRoot]),
    ];
    assert(
      allowed.some((root) => inside(root, selected)),
      "PATH_OUTSIDE_ROOT",
      "仅可浏览工作区及已登记项目目录",
    );
    const directory = await safeDirectory(selected);
    return {
      path: directory,
      directories: (await fs.readdir(directory, { withFileTypes: true }))
        .filter(
          (e) =>
            e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith("."),
        )
        .slice(0, 200)
        .map((e) => ({ name: e.name, path: path.join(directory, e.name) })),
    };
  });
  return app;
}
