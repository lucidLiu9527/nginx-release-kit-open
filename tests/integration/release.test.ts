import { afterEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { spawn } from "node:child_process";
import { Engine } from "@nginx-release-kit/core";
import {
  discoverNginx,
  hash,
  atomicWrite,
  quoteNginx,
  now,
  uid,
  inside,
  nginxPath,
  sleep,
} from "@nginx-release-kit/platform";
import {
  inspectInstance,
  signalInstance,
  entryFile,
  mainFile,
} from "@nginx-release-kit/nginx";
import {
  readWorkerJson,
  workerErrorMessage,
} from "@nginx-release-kit/contracts";
import type {
  Instance,
  Job,
  Journal,
  Plan,
  Project,
  Release,
} from "@nginx-release-kit/contracts";
import { createServer } from "../../apps/worker/src/server";

const engines: Engine[] = [],
  roots: string[] = [];
const binaries = await discoverNginx(process.cwd());
const binary = process.env.NGRK_NGINX_BINARY ?? binaries[0];
if (!binary && process.env.NGRK_REQUIRE_NGINX === "1")
  throw new Error("NGRK_REQUIRE_NGINX=1，但未找到可执行的 Nginx");
// Nginx graceful reload keeps old workers alive for idle keep-alive
// connections. Site assertions use a fresh connection so Linux runs do not
// observe the pre-reload worker after a rollback.
const freshFetch = (url: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set("Connection", "close");
  return fetch(url, { ...init, headers });
};
// Resolve 8.3 short paths (for example C:\Users\RUNNER~1 on GitHub Windows
// runners) before passing them to Nginx, which cannot open configs under them.
async function integrationRoot() {
  return fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "ngrk-integration-")),
  );
}
async function port() {
  return new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}
async function setup(hooks?: ConstructorParameters<typeof Engine>[1]) {
  const root = await integrationRoot();
  roots.push(root);
  const engine = new Engine(path.join(root, "runtime"), hooks);
  engines.push(engine);
  const instance = await engine.registerInstance({
    name: "Integration",
    binary,
    storageRoot: path.join(root, "storage"),
    port: await port(),
    listenAddress: "127.0.0.1",
  });
  return { root, engine, instance };
}
async function source(
  root: string,
  name: string,
  version: string,
  mount = `/${name}/`,
) {
  const projectRoot = path.join(root, "sources", name),
    output = path.join(projectRoot, "dist");
  if (!inside(root, output)) throw new Error("unsafe fixture path");
  await fs.rm(output, { recursive: true, force: true });
  await fs.mkdir(path.join(output, "assets"), { recursive: true });
  const js = `globalThis.release = '${version}';`,
    asset = `main-${hash(js).slice(0, 10)}.js`;
  await fs.writeFile(path.join(output, "assets", asset), js);
  await fs.writeFile(
    path.join(output, "index.html"),
    `<!doctype html><html><head><title>${version}</title></head><body><h1>${version}</h1><script src="${mount}assets/${asset}"></script></body></html>`,
  );
  return { projectRoot, asset, output };
}
async function register(
  engine: Engine,
  instance: Instance,
  root: string,
  name: string,
  version = "one",
) {
  const fixture = await source(root, name, version);
  const project = await engine.registerProject({
    id: `${name}-web`,
    name,
    projectRoot: fixture.projectRoot,
    storageRoot: path.join(root, "storage"),
    instanceId: instance.id,
    mountPath: `/${name}/`,
    assetBase: `/${name}/`,
    routerBase: `/${name}/`,
    navigationPaths: [`/${name}/orders/42`],
  });
  return { project, ...fixture };
}
async function collect(engine: Engine, project: Project) {
  const job = await engine.wait(engine.build(project.id, undefined, true).id);
  expect(job.state, JSON.stringify(job.error)).toBe("ready");
  return engine.get<Release>("release", job.releaseId!);
}
async function deploy(
  engine: Engine,
  project: Project,
  release: Release,
  operation: Plan["operation"] = "publish",
) {
  const plan = await engine.plan(project.id, release.id, operation, true);
  const confirmation = engine.confirm(plan.id, plan.hash);
  const job = await engine.wait(engine.deploy(plan.id, confirmation.id).id);
  expect(job.state, JSON.stringify(job.error)).toBe("succeeded");
  return { plan, job };
}

afterEach(async () => {
  for (const engine of engines.splice(0)) {
    for (const p of engine
      .snapshot()
      .previews.filter((p) => p.state === "active"))
      await engine.stopPreview(p.id).catch(() => undefined);
    for (const i of engine.snapshot().instances)
      await signalInstance(i, "quit").catch(() => undefined);
    await engine.close();
  }
  for (const root of roots.splice(0)) {
    if (!path.basename(root).startsWith("ngrk-integration-"))
      throw new Error("unsafe test cleanup");
    await fs.rm(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 150,
    });
  }
});

describe.skipIf(!binary)("真实 Nginx 发布事务", () => {
  for (const point of [
    "before_cutover",
    "after_config_apply",
    "after_reload",
    "after_database_commit",
  ])
    it(`真实 Worker 进程在 ${point} 退出后重新启动恢复`, async () => {
      const { root, engine, instance } = await setup(),
        p = await register(engine, instance, root, "crash"),
        oldRelease = await collect(engine, p.project);
      await deploy(engine, p.project, oldRelease);
      await source(root, "crash", "two");
      const nextRelease = await collect(engine, p.project);
      const runtime = engine.runtimeRoot;
      await engine.close();
      engines.splice(engines.indexOf(engine), 1);
      const serverPort = await port();
      let child: ReturnType<typeof spawn> | undefined,
        exit: Promise<number | null> | undefined;
      const request = async <T>(route: string, body?: unknown): Promise<T> => {
        const response = await fetch(
          `http://127.0.0.1:${serverPort}/v1${route}`,
          {
            method: body === undefined ? "GET" : "POST",
            headers: {
              Authorization: "Bearer crash-test-token",
              "Content-Type": "application/json",
            },
            body: body === undefined ? undefined : JSON.stringify(body),
          },
        );
        const data = await response.json();
        if (!response.ok) throw new Error(workerErrorMessage(data));
        return readWorkerJson<T>(data);
      };
      const launch = async (crashPoint: string) => {
        child = spawn(
          process.execPath,
          ["--import", "tsx", path.resolve("tests/fixtures/crash-worker.ts")],
          {
            cwd: process.cwd(),
            env: {
              ...process.env,
              NGRK_CRASH_RUNTIME: runtime,
              NGRK_CRASH_PORT: String(serverPort),
              NGRK_CRASH_POINT: crashPoint,
            },
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          },
        );
        let output = "";
        child.stderr?.on("data", (chunk) => {
          output += chunk;
        });
        child.stdout?.on("data", () => {});
        exit = new Promise((resolve) => child!.once("exit", resolve));
        for (let i = 0; i < 150; i++) {
          if (child.exitCode !== null)
            throw new Error(`test worker exited: ${output}`);
          try {
            if ((await fetch(`http://127.0.0.1:${serverPort}/health`)).ok)
              return;
          } catch {}
          await sleep(50);
        }
        throw new Error(`Worker readiness failed: ${output}`);
      };
      try {
        await launch(point);
        const plan = await request<Plan>(`/releases/${nextRelease.id}/plans`, {
            projectId: p.project.id,
            startIfStopped: true,
          }),
          confirmation = await request<{ id: string }>(
            `/plans/${plan.id}/confirmations`,
            { expectedHash: plan.hash },
          ),
          job = await request<Job>("/deployments", {
            planId: plan.id,
            confirmationId: confirmation.id,
          });
        const crashed = await new Promise<number | null>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`checkpoint not reached: ${point}`)),
            20000,
          );
          exit!.then((code) => {
            clearTimeout(timer);
            resolve(code);
          });
        });
        expect(crashed).toBe(86);
        await launch("");
        const recovered = await request<Job>(`/jobs/${job.id}`);
        expect(recovered.state).toBe("restored");
        expect(
          (await request<Project>(`/projects/${p.project.id}`)).activeReleaseId,
        ).toBe(oldRelease.id);
        expect(
          await freshFetch(`http://127.0.0.1:${instance.port}/crash/`).then(
            (r) => r.text(),
          ),
        ).toContain("one");
      } finally {
        if (child && child.exitCode === null) {
          child.kill("SIGTERM");
          await exit;
        }
        const cleanupEngine = new Engine(runtime);
        engines.push(cleanupEngine);
      }
    }, 90000);
  it.skipIf(process.platform !== "win32")(
    "Windows 配置文件被占用时保留旧入口并恢复，解除占用后可重试",
    async () => {
      const { root, engine, instance } = await setup(),
        p = await register(engine, instance, root, "locked"),
        one = await collect(engine, p.project);
      await deploy(engine, p.project, one);
      await source(root, "locked", "two");
      const two = await collect(engine, p.project),
        plan = await engine.plan(p.project.id, two.id, "publish", true),
        confirmation = engine.confirm(plan.id, plan.hash),
        before = await fs.readFile(entryFile(instance), "utf8");
      const script = `$f = [IO.File]::Open('${entryFile(instance).replaceAll("'", "''")}',[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read); [Console]::WriteLine('LOCKED'); [Console]::ReadLine(); $f.Dispose()`;
      const locker = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(script, "utf16le").toString("base64"),
        ],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );
      let text = "";
      locker.stdout.on("data", (chunk) => {
        text += chunk;
      });
      try {
        for (let i = 0; i < 100 && !text.includes("LOCKED"); i++)
          await sleep(50);
        expect(text).toContain("LOCKED");
        const result = await engine.wait(
          engine.deploy(plan.id, confirmation.id).id,
        );
        expect(result.state).toBe("restored");
        expect(await fs.readFile(entryFile(instance), "utf8")).toBe(before);
        expect(
          await freshFetch(`http://127.0.0.1:${instance.port}/locked/`).then(
            (r) => r.text(),
          ),
        ).toContain("one");
      } finally {
        locker.stdin.end("\n");
        await new Promise((resolve) => locker.once("exit", resolve));
      }
      await deploy(engine, p.project, two);
    },
    60000,
  );
  it("自动恢复失败冻结实例，修复根因后可以重试恢复", async () => {
    let breakRestore = false;
    const { root, engine, instance } = await setup({
      checkpoint: async (point) => {
        if (breakRestore && point === "before_restore")
          await fs.writeFile(mainFile(instanceRef!), "invalid_restore_main;");
      },
    });
    let instanceRef: Instance | undefined = instance;
    const p = await register(engine, instance, root, "restore"),
      one = await collect(engine, p.project);
    await deploy(engine, p.project, one);
    await source(root, "restore", "two");
    const two = await collect(engine, p.project),
      plan = await engine.plan(p.project.id, two.id, "publish", true),
      oldMain = await fs.readFile(mainFile(instance), "utf8");
    plan.config = plan.config.replaceAll(
      nginxPath(two.directory),
      nginxPath(one.directory),
    );
    plan.hash = hash(JSON.stringify({ ...plan, hash: undefined }));
    engine.store.put("plan", plan);
    breakRestore = true;
    const confirmation = engine.confirm(plan.id, plan.hash),
      job = await engine.wait(engine.deploy(plan.id, confirmation.id).id);
    expect(job.state).toBe("recovery_required");
    await expect(engine.plan(p.project.id, two.id)).rejects.toThrow("恢复");
    breakRestore = false;
    await fs.writeFile(mainFile(instance), oldMain);
    expect(
      (await engine.wait(engine.recoverInstance(instance.id).id)).state,
    ).toBe("succeeded");
    expect(engine.get<Job>("job", job.id).state).toBe("restored");
    expect(engine.get<Instance>("instance", instance.id).state).toBe("ready");
  }, 90000);
  it("并发登记不能覆盖项目或重复占用实例端口", async () => {
    const { root, engine, instance } = await setup();
    const fixture = await source(root, "race", "one");
    const input = {
      id: "race-web",
      name: "race",
      projectRoot: fixture.projectRoot,
      storageRoot: path.join(root, "storage"),
      instanceId: instance.id,
      mountPath: "/race/",
      assetBase: "/race/",
      routerBase: "/race/",
    };
    const registered = await Promise.allSettled([
      engine.registerProject(input),
      engine.registerProject({
        ...input,
        mountPath: "/other/",
        assetBase: "/other/",
        routerBase: "/other/",
      }),
    ]);
    expect(registered.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(engine.snapshot().projects).toHaveLength(1);
    await expect(
      engine.registerInstance({
        name: "duplicate",
        binary,
        storageRoot: path.join(root, "storage"),
        port: instance.port,
      }),
    ).rejects.toThrow("端口");
  });
  it("同实例并发发布串行执行，过期计划重新审查后保留两个项目", async () => {
    const { root, engine, instance } = await setup(),
      a = await register(engine, instance, root, "first"),
      b = await register(engine, instance, root, "second");
    const ar = await collect(engine, a.project),
      br = await collect(engine, b.project),
      ap = await engine.plan(a.project.id, ar.id, "publish", true),
      bp = await engine.plan(b.project.id, br.id, "publish", true);
    const ac = engine.confirm(ap.id, ap.hash),
      bc = engine.confirm(bp.id, bp.hash);
    const aj = engine.deploy(ap.id, ac.id),
      bj = engine.deploy(bp.id, bc.id);
    const results = await Promise.all([engine.wait(aj.id), engine.wait(bj.id)]);
    expect(results.map((r) => r.state)).toEqual(["succeeded", "failed"]);
    expect(results[1].error?.code).toBe("PLAN_STALE");
    await deploy(engine, b.project, br);
    expect(engine.snapshot().projects.every((p) => p.activeReleaseId)).toBe(
      true,
    );
  }, 60000);
  it("第一次发布失败恢复为未启动状态，审查摘要被改动会拒绝确认", async () => {
    const { root, engine, instance } = await setup(),
      p = await register(engine, instance, root, "initial"),
      release = await collect(engine, p.project);
    const plan = await engine.plan(p.project.id, release.id, "publish", true);
    plan.config += "\ninvalid_first_release;";
    engine.store.put("plan", plan);
    expect(() => engine.confirm(plan.id, plan.hash)).toThrow("摘要");
    plan.hash = hash(JSON.stringify({ ...plan, hash: undefined }));
    engine.store.put("plan", plan);
    const confirmation = engine.confirm(plan.id, plan.hash),
      result = await engine.wait(engine.deploy(plan.id, confirmation.id).id);
    expect(result.state).toBe("restored");
    expect((await inspectInstance(instance)).running).toBe(false);
    expect(
      engine.get<Project>("project", p.project.id).activeReleaseId,
    ).toBeUndefined();
  });
  it("构建脚本失败不收集旧 dist，之后正常构建可重试", async () => {
    const { root, engine, instance } = await setup(),
      p = await register(engine, instance, root, "build");
    await fs.writeFile(
      path.join(p.project.projectRoot, "package.json"),
      JSON.stringify({ scripts: { build: "node build.mjs" } }),
    );
    await fs.writeFile(
      path.join(p.project.projectRoot, "build.mjs"),
      "console.error('token=do-not-log'); process.exit(7)",
    );
    engine.store.put("project", { ...p.project, packageManager: "npm" });
    const failed = await engine.wait(engine.build(p.project.id).id);
    expect(failed.error?.code).toBe("BUILD_FAILED");
    expect(engine.snapshot().releases).toHaveLength(0);
    expect(JSON.stringify(engine.store.events(failed.id))).not.toContain(
      "do-not-log",
    );
    await fs.writeFile(
      path.join(p.project.projectRoot, "build.mjs"),
      "console.log('build successful')",
    );
    expect((await engine.wait(engine.build(p.project.id).id)).state).toBe(
      "ready",
    );
  });
  it("清理保护人工保留版本、活动预览和当前版本，再按引用清理共享资源", async () => {
    const { root, engine, instance } = await setup(),
      p = await register(engine, instance, root, "retention");
    engine.store.put("project", { ...p.project, keepLast: 2, minAgeDays: 1 });
    const versions: Release[] = [];
    for (const version of ["one", "two", "three", "four"]) {
      await source(root, "retention", version);
      versions.push(await collect(engine, p.project));
    }
    const original = await engine.createPreview(versions[0].id);
    await engine.stopPreview(original.id);
    const activePreview = await engine.createPreview(versions[1].id);
    await deploy(engine, p.project, versions[3]);
    await engine.pinRelease(versions[0].id, true);
    for (let i = 0; i < versions.length; i++)
      engine.store.put("release", {
        ...engine.get<Release>("release", versions[i].id),
        createdAt: new Date(Date.now() - (10 - i) * 86400000).toISOString(),
      });
    expect((await engine.wait(engine.cleanup(p.project.id).id)).state).toBe(
      "succeeded",
    );
    expect(engine.snapshot().releases).toHaveLength(4);
    await engine.pinRelease(versions[0].id, false);
    for (const asset of engine.store.list<{
      id: string;
      lastReferencedAt: string;
    }>("asset"))
      engine.store.put("asset", {
        ...asset,
        lastReferencedAt: new Date(Date.now() - 10 * 86400000).toISOString(),
      });
    const result = await engine.wait(engine.cleanup(p.project.id).id);
    expect(result.state).toBe("succeeded");
    expect((result.result as { deleted: string[] }).deleted).toEqual([
      versions[0].id,
    ]);
    expect(
      (result.result as { deletedAssets: string[] }).deletedAssets.length,
    ).toBeGreaterThan(0);
    expect(engine.get<Release>("release", versions[1].id)).toBeTruthy();
    await engine.stopPreview(activePreview.id);
  }, 60000);
  it("空格和中文存储路径通过真实 Nginx 校验与访问", async () => {
    const { root, engine } = await setup();
    const instance = await engine.registerInstance({
      name: "路径验证",
      binary,
      storageRoot: path.join(root, "版本 storage 空格"),
      port: await port(),
    });
    const fixture = await source(root, "paths", "one"),
      project = await engine.registerProject({
        id: "paths-web",
        name: "paths",
        projectRoot: fixture.projectRoot,
        storageRoot: instance.storageRoot,
        instanceId: instance.id,
        mountPath: "/paths/",
        assetBase: "/paths/",
        routerBase: "/paths/",
      });
    await deploy(engine, project, await collect(engine, project));
  }, 60000);
  it("Vue 实际 Vite 构建支持根路径和深层访问", async () => {
    const { root, engine, instance } = await setup();
    const project = await engine.registerProject({
      id: "vue-root",
      name: "Vue root",
      projectRoot: path.resolve("examples/vue-vite"),
      storageRoot: path.join(root, "storage"),
      instanceId: instance.id,
      mountPath: "/",
      assetBase: "/",
      routerBase: "/",
      packageManager: "pnpm",
      script: "build:root",
      navigationPaths: ["/orders/42"],
    });
    const job = await engine.wait(engine.build(project.id).id);
    expect(job.state, job.error?.message).toBe("ready");
    await deploy(
      engine,
      project,
      engine.get<Release>("release", job.releaseId!),
    );
  }, 60000);
  it("发布两项目、切换版本、旧资源、回退与单项目维护保持一致", async () => {
    const { root, engine, instance } = await setup();
    const a = await register(engine, instance, root, "shop"),
      b = await register(engine, instance, root, "docs");
    const one = await collect(engine, a.project);
    await deploy(engine, a.project, one);
    const docs = await collect(engine, b.project);
    await deploy(engine, b.project, docs);
    await source(root, "shop", "two");
    const two = await collect(engine, a.project);
    await deploy(engine, a.project, two);
    const origin = `http://127.0.0.1:${instance.port}`;
    expect(await freshFetch(`${origin}/shop/`).then((r) => r.text())).toContain(
      "two",
    );
    expect(
      await freshFetch(`${origin}/shop/assets/${a.asset}`).then(
        (r) => r.status,
      ),
    ).toBe(200);
    expect(
      await freshFetch(`${origin}/shop/assets/missing.js`).then(
        (r) => r.status,
      ),
    ).toBe(404);
    const redirect = await freshFetch(`${origin}/shop?x=1`, {
      redirect: "manual",
    });
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get("location")).toContain("/shop/?x=1");
    await deploy(engine, a.project, one, "rollback");
    expect(await freshFetch(`${origin}/shop/`).then((r) => r.text())).toContain(
      "one",
    );
    expect(await freshFetch(`${origin}/docs/`).then((r) => r.text())).toContain(
      "one",
    );
    await deploy(engine, a.project, one, "pause");
    expect(await freshFetch(`${origin}/shop/`).then((r) => r.status)).toBe(503);
    expect(
      await freshFetch(`${origin}/shop/__ngrk_probe.json`).then(
        (r) => r.status,
      ),
    ).toBe(503);
    expect(await freshFetch(`${origin}/docs/`).then((r) => r.status)).toBe(200);
    await deploy(engine, a.project, one, "resume");
    expect(await freshFetch(`${origin}/shop/`).then((r) => r.status)).toBe(200);
  }, 180000);
  it("独立预览使用同一版本且不会改变正式配置", async () => {
    const { root, engine, instance } = await setup();
    const p = await register(engine, instance, root, "demo");
    const release = await collect(engine, p.project),
      before = await fs.readFile(entryFile(instance), "utf8");
    const preview = await engine.createPreview(release.id);
    expect(preview.state).toBe("active");
    expect(await freshFetch(preview.urls[0]).then((r) => r.text())).toContain(
      "one",
    );
    expect(await fs.readFile(entryFile(instance), "utf8")).toBe(before);
    expect(
      engine.get<Project>("project", p.project.id).activeReleaseId,
    ).toBeUndefined();
    await engine.stopPreview(preview.id);
  }, 60000);
  it("已确认产物被修改时拒绝发布，重复请求只创建一个任务", async () => {
    const { root, engine, instance } = await setup();
    const p = await register(engine, instance, root, "demo");
    const release = await collect(engine, p.project);
    const plan = await engine.plan(p.project.id, release.id, "publish", true),
      confirmation = engine.confirm(plan.id, plan.hash);
    await fs.writeFile(
      path.join(release.directory, "www/demo/index.html"),
      "tampered",
    );
    const job = engine.deploy(plan.id, confirmation.id, "repeat-request");
    const duplicate = engine.deploy(plan.id, confirmation.id, "repeat-request");
    expect(duplicate.id).toBe(job.id);
    const result = await engine.wait(job.id);
    expect(result.state).toBe("failed");
    expect(result.error?.code).toBe("ARTIFACT_CHANGED");
    expect((await inspectInstance(instance)).running).toBe(false);
  });
  it("候选配置语法错误，原站点继续提供旧版本", async () => {
    const { root, engine, instance } = await setup();
    const p = await register(engine, instance, root, "demo");
    const one = await collect(engine, p.project);
    await deploy(engine, p.project, one);
    await source(root, "demo", "two");
    const two = await collect(engine, p.project),
      plan = await engine.plan(p.project.id, two.id, "publish", true);
    plan.config += "\ninvalid_directive;\n";
    plan.hash = hash(JSON.stringify({ ...plan, hash: undefined }));
    engine.store.put("plan", plan);
    const confirmation = engine.confirm(plan.id, plan.hash);
    const result = await engine.wait(
      engine.deploy(plan.id, confirmation.id).id,
    );
    expect(result.state).toBe("restored");
    expect(result.error?.code).toBe("CONFIG_TEST_FAILED");
    expect(
      await freshFetch(`http://127.0.0.1:${instance.port}/demo/`).then((r) =>
        r.text(),
      ),
    ).toContain("one");
  }, 60000);
  it("reload 后健康检查失败会恢复旧配置和旧版本", async () => {
    const { root, engine, instance } = await setup();
    const p = await register(engine, instance, root, "demo");
    const one = await collect(engine, p.project);
    await deploy(engine, p.project, one);
    await source(root, "demo", "two");
    const two = await collect(engine, p.project),
      plan = await engine.plan(p.project.id, two.id, "publish", true);
    plan.config = plan.config.replace(
      `location = /demo/__ngrk_probe.json {`,
      `location = /demo/__ngrk_probe.json { return 500;`,
    );
    plan.hash = hash(JSON.stringify({ ...plan, hash: undefined }));
    engine.store.put("plan", plan);
    const confirmation = engine.confirm(plan.id, plan.hash);
    const result = await engine.wait(
      engine.deploy(plan.id, confirmation.id).id,
    );
    expect(result.state).toBe("restored");
    expect(result.error?.code).toBe("HEALTHCHECK_FAILED");
    expect(
      await freshFetch(`http://127.0.0.1:${instance.port}/demo/`).then((r) =>
        r.text(),
      ),
    ).toContain("one");
  }, 90000);
  it("reload 返回成功但仍提供旧版本标记时拒绝提交并恢复", async () => {
    const { root, engine, instance } = await setup(),
      p = await register(engine, instance, root, "stale-marker"),
      one = await collect(engine, p.project);
    await deploy(engine, p.project, one);
    await source(root, "stale-marker", "two");
    const two = await collect(engine, p.project),
      plan = await engine.plan(p.project.id, two.id, "publish", true);
    // A syntactically valid candidate reloads but routes the probe to the old Release.
    const newProbe = `location = /stale-marker/__ngrk_probe.json { root ${quoteNginx(path.join(two.directory, "www"))};`,
      oldProbe = `location = /stale-marker/__ngrk_probe.json { root ${quoteNginx(path.join(one.directory, "www"))};`;
    expect(plan.config).toContain(newProbe);
    plan.config = plan.config.replace(newProbe, oldProbe);
    plan.hash = hash(JSON.stringify({ ...plan, hash: undefined }));
    engine.store.put("plan", plan);
    const confirmation = engine.confirm(plan.id, plan.hash),
      result = await engine.wait(engine.deploy(plan.id, confirmation.id).id);
    expect(result.state).toBe("restored");
    expect(result.error?.code).toBe("HEALTHCHECK_FAILED");
    const reload = engine.store
      .events(result.id)
      .find((e) => e.step === "reload");
    expect((reload?.data as { code?: number })?.code).toBe(0);
    expect(
      await freshFetch(
        `http://127.0.0.1:${instance.port}/stale-marker/__ngrk_probe.json`,
      ).then((r) => r.json()),
    ).toMatchObject({ releaseId: one.id });
  }, 90000);
  it("JS 内容正确但 MIME 为 text/plain 时健康检查失败并恢复", async () => {
    const { root, engine, instance } = await setup(),
      p = await register(engine, instance, root, "mime"),
      one = await collect(engine, p.project);
    await deploy(engine, p.project, one);
    const nextSource = await source(root, "mime", "two"),
      two = await collect(engine, p.project),
      plan = await engine.plan(p.project.id, two.id, "publish", true);
    plan.config = plan.config.replace(
      /\n}\n$/,
      `\n  location = /mime/assets/${nextSource.asset} { root ${quoteNginx(path.join(two.directory, "www"))}; types {} default_type text/plain; try_files $uri =404; }\n}\n`,
    );
    plan.hash = hash(JSON.stringify({ ...plan, hash: undefined }));
    engine.store.put("plan", plan);
    const confirmation = engine.confirm(plan.id, plan.hash),
      result = await engine.wait(engine.deploy(plan.id, confirmation.id).id);
    expect(result.state).toBe("restored");
    expect(result.error?.code).toBe("HEALTHCHECK_FAILED");
    expect(result.error?.message).toContain("text/plain");
    expect(
      await freshFetch(`http://127.0.0.1:${instance.port}/mime/`).then((r) =>
        r.text(),
      ),
    ).toContain("one");
  }, 90000);
  it("另一项目片段语法错误会被完整候选配置测试发现", async () => {
    const { root, engine, instance } = await setup(),
      a = await register(engine, instance, root, "valid"),
      b = await register(engine, instance, root, "sibling"),
      one = await collect(engine, a.project),
      sibling = await collect(engine, b.project);
    await deploy(engine, a.project, one);
    await deploy(engine, b.project, sibling);
    await source(root, "valid", "two");
    const two = await collect(engine, a.project),
      plan = await engine.plan(a.project.id, two.id, "publish", true);
    plan.config = plan.config.replace(
      "location /sibling/ {",
      "location /sibling/ { invalid_directive;",
    );
    plan.hash = hash(JSON.stringify({ ...plan, hash: undefined }));
    engine.store.put("plan", plan);
    const confirmation = engine.confirm(plan.id, plan.hash),
      result = await engine.wait(engine.deploy(plan.id, confirmation.id).id);
    expect(result.state).toBe("restored");
    expect(result.error?.code).toBe("CONFIG_TEST_FAILED");
    expect(
      engine.store.events(result.id).some((e) => e.step === "reload"),
    ).toBe(false);
    for (const mount of ["valid", "sibling"])
      expect(
        await freshFetch(`http://127.0.0.1:${instance.port}/${mount}/`).then(
          (r) => r.text(),
        ),
      ).toContain("one");
  }, 90000);
  it("两个运行实例的 reload、restart 和 quit 不影响另一个实例", async () => {
    const first = await setup(),
      a = await register(first.engine, first.instance, first.root, "first");
    const second = await setup(),
      b = await register(second.engine, second.instance, second.root, "second");
    await deploy(
      first.engine,
      a.project,
      await collect(first.engine, a.project),
    );
    await deploy(
      second.engine,
      b.project,
      await collect(second.engine, b.project),
    );
    const otherPid = (await inspectInstance(second.instance)).pid;
    for (const action of ["test", "reload", "restart", "quit"] as const) {
      const current = first.engine.get<Instance>("instance", first.instance.id),
        result = await first.engine.wait(
          first.engine.service(current.id, action, current.revision).id,
        );
      expect(result.state, result.error?.message).toBe("succeeded");
      expect((await inspectInstance(second.instance)).pid).toBe(otherPid);
      expect(
        await freshFetch(
          `http://127.0.0.1:${second.instance.port}/second/`,
        ).then((r) => r.status),
      ).toBe(200);
    }
    expect((await inspectInstance(first.instance)).running).toBe(false);
  }, 90000);
  it("相同不可变资源 URL 的内容变化会阻止发布且保持旧服务", async () => {
    const { root, engine, instance } = await setup(),
      p = await register(engine, instance, root, "collision"),
      one = await collect(engine, p.project);
    await deploy(engine, p.project, one);
    await fs.writeFile(
      path.join(p.output, "assets", p.asset),
      "globalThis.release = 'different-content';",
    );
    const two = await collect(engine, p.project),
      plan = await engine.plan(p.project.id, two.id, "publish", true),
      confirmation = engine.confirm(plan.id, plan.hash),
      result = await engine.wait(engine.deploy(plan.id, confirmation.id).id);
    expect(result.state).toBe("restored");
    expect(result.error?.code).toBe("ASSET_URL_COLLISION");
    expect(
      await freshFetch(
        `http://127.0.0.1:${instance.port}/collision/assets/${p.asset}`,
      ).then((r) => r.text()),
    ).toContain("'one'");
  }, 60000);
  it("过期配置基线和外部漂移不会被静默覆盖", async () => {
    const { root, engine, instance } = await setup();
    const p = await register(engine, instance, root, "demo");
    const release = await collect(engine, p.project),
      plan = await engine.plan(p.project.id, release.id, "publish", true);
    await deploy(engine, p.project, release);
    const confirmation = engine.confirm(plan.id, plan.hash);
    const result = await engine.wait(
      engine.deploy(plan.id, confirmation.id).id,
    );
    expect(result.error?.code).toBe("PLAN_STALE");
    await fs.appendFile(entryFile(instance), "# external\n");
    await expect(engine.plan(p.project.id, release.id)).rejects.toThrow("外部");
  });
  it("重启恢复未提交的配置入口，不重放未知命令", async () => {
    const { root, engine, instance } = await setup();
    const p = await register(engine, instance, root, "demo"),
      release = await collect(engine, p.project);
    await deploy(engine, p.project, release);
    const oldInstance = engine.get<Instance>("instance", instance.id),
      oldConfig = await fs.readFile(entryFile(instance), "utf8");
    const journal: Journal = {
      id: uid("txn"),
      createdAt: now(),
      jobId: uid("job"),
      instanceId: instance.id,
      planId: "crash-plan",
      oldConfig,
      oldInstance,
      oldProjects: [engine.get("project", p.project.id)],
      wasRunning: true,
      stage: "applied",
      configHash: "not-committed",
    };
    engine.store.put("journal", journal);
    await atomicWrite(entryFile(instance), "invalid_after_crash;");
    await engine.recover();
    expect(await fs.readFile(entryFile(instance), "utf8")).toBe(oldConfig);
    expect(engine.get<Journal>("journal", journal.id).stage).toBe("restored");
    expect(
      await freshFetch(`http://127.0.0.1:${instance.port}/demo/`).then(
        (r) => r.status,
      ),
    ).toBe(200);
  }, 60000);
});

describe("Worker 边界", () => {
  it("日志分页与 Last-Event-ID 重连补齐历史并继续接收实时事件", async () => {
    const root = await integrationRoot();
    roots.push(root);
    const engine = new Engine(path.join(root, "runtime"));
    engines.push(engine);
    const job: Job = {
      id: "job-replay",
      createdAt: now(),
      kind: "build",
      state: "ready",
    };
    engine.store.put("job", job);
    engine.store.transaction(() => {
      for (let i = 1; i <= 2105; i++) engine.emit(job, "log", `event-${i}`);
    });
    const app = await createServer(
      engine,
      {
        token: "replay-token",
        pairingCode: "replay",
        port: 0,
        createdAt: now(),
      },
      process.cwd(),
    );
    await app.listen({ host: "127.0.0.1", port: 0 });
    const base = `http://127.0.0.1:${(app.server.address() as net.AddressInfo).port}`,
      headers = { Authorization: "Bearer replay-token" };
    const abort = new AbortController();
    try {
      const page = await fetch(`${base}/v1/jobs/${job.id}/logs?after=2100`, {
        headers,
      }).then(async (r) => readWorkerJson<{ id: number }[]>(await r.json()));
      expect(page.map((e: { id: number }) => e.id)).toEqual([
        2101, 2102, 2103, 2104, 2105,
      ]);
      const response = await fetch(`${base}/v1/jobs/${job.id}/events`, {
        headers: { ...headers, "Last-Event-ID": "2103" },
        signal: abort.signal,
      });
      const reader = response.body!.getReader();
      let text = "";
      async function until(target: string) {
        for (let i = 0; i < 20 && !text.includes(target); i++) {
          const result = await reader.read();
          if (result.done) break;
          text += new TextDecoder().decode(result.value);
        }
        expect(text).toContain(target);
      }
      await until("event-2105");
      expect(text).not.toContain("event-2103");
      engine.emit(job, "live", "after-reconnect");
      await until("after-reconnect");
      await reader.cancel();
    } finally {
      abort.abort();
      await sleep(50);
      expect(engine.events.listenerCount(job.id)).toBe(0);
      await app.close();
    }
  });
  it("拒绝未认证、非法 Host 和路径冲突，并保留幂等语义", async () => {
    const root = await integrationRoot();
    roots.push(root);
    const engine = new Engine(path.join(root, "runtime"));
    engines.push(engine);
    const app = await createServer(
      engine,
      {
        token: "test-token",
        pairingCode: "pair",
        port: 4317,
        createdAt: now(),
      },
      process.cwd(),
    );
    const denied = await app.inject({
      url: "/v1/state",
      headers: { host: "localhost" },
    });
    expect(denied.statusCode).toBe(401);
    expect(denied.json()).toEqual({
      code: 401,
      msg: "请使用本机配对凭据",
      data: { error: "UNAUTHORIZED", message: "请使用本机配对凭据" },
    });
    expect(
      (
        await app.inject({
          url: "/v1/state",
          headers: { host: "evil.example", authorization: "Bearer test-token" },
        })
      ).statusCode,
    ).toBe(403);
    const ok = await app.inject({
      url: "/v1/state",
      headers: { host: "localhost", authorization: "Bearer test-token" },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      code: 200,
      msg: "",
      data: { projects: [], instances: [] },
    });
    const health = await app.inject({
      url: "/health",
      headers: { host: "localhost" },
    });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({ ok: true, service: "ngrk-worker" });
    expect(health.json().data).toBeUndefined();
    await app.close();
  });
});
