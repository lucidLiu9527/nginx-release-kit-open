import path from "node:path";
import { promises as fs } from "node:fs";
import net from "node:net";
import { spawn } from "node:child_process";
import {
  discoverNginx,
  packageManagerCommand,
  run,
  sleep,
  now,
} from "@nginx-release-kit/platform";
import {
  readWorkerJson,
  workerErrorMessage,
  type Snapshot,
  type Instance,
  type Plan,
  type Job,
  type Release,
} from "@nginx-release-kit/contracts";
const root = process.cwd(),
  runtimeRoot = process.env.NGRK_RUNTIME_ROOT ?? path.join(root, ".runtime"),
  verificationOut =
    process.env.NGRK_VERIFY_OUT ?? path.join(root, "docs/verification"),
  directory = path.join(runtimeRoot, `cli-smoke-${Date.now()}`),
  runtime = path.join(directory, "runtime"),
  consumer = path.join(directory, "consumer"),
  storage = path.join(directory, "storage");
const freePort = async () =>
  new Promise<number>((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const number = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(number));
    });
  });
const workerPort = await freePort(),
  sitePort = await freePort(),
  binary = (await discoverNginx(root))[0];
if (!binary) throw new Error("缺少真实 Nginx，请设置 NGRK_NGINX_BINARY");
await fs.mkdir(consumer, { recursive: true });
const archives = await fs.readdir(path.join(root, "dist/packages"));
const cli = archives.find(
    (n) => n.startsWith("nginx-release-kit-cli-") && n.endsWith(".tgz"),
  ),
  plugin = archives.find(
    (n) => n.startsWith("nginx-release-kit-vite-plugin-") && n.endsWith(".tgz"),
  );
if (!cli || !plugin) throw new Error("请先执行 pnpm package:plugins");
const vitePackage = JSON.parse(
  await fs.readFile(
    path.join(root, "examples/react-vite/node_modules/vite/package.json"),
    "utf8",
  ),
);
await fs.writeFile(
  path.join(consumer, "package.json"),
  JSON.stringify(
    {
      name: "ngrk-consumer-smoke",
      private: true,
      type: "module",
      scripts: { build: "vite build" },
      devDependencies: {
        "@nginx-release-kit/cli": `file:${path.join(root, "dist/packages", cli)}`,
        "@nginx-release-kit/vite-plugin": `file:${path.join(root, "dist/packages", plugin)}`,
        vite: vitePackage.version,
      },
    },
    null,
    2,
  ),
);
await fs.writeFile(
  path.join(consumer, "index.html"),
  "<html><head><title>Consumer smoke</title></head><body><h1>version-one</h1></body></html>",
);
await fs.writeFile(
  path.join(consumer, "vite.config.mjs"),
  "import releaseKit from '@nginx-release-kit/vite-plugin'; export default {base:'/smoke/',plugins:[releaseKit()]};\n",
);
const pnpm = process.env.npm_execpath;
if (!pnpm) throw new Error("请通过 pnpm verify:cli 执行");
const installBase = [
  pnpm,
  "install",
  "--ignore-workspace",
  "--store-dir",
  path.join(root, ".pnpm-store"),
  "--cache-dir",
  path.join(root, ".cache/pnpm"),
  "--config.manage-package-manager-versions=false",
];
let install = await run(process.execPath, [...installBase, "--offline"], {
  cwd: consumer,
  timeout: 120000,
});
if (
  install.code !== 0 &&
  /NO_OFFLINE_META|ENOTCACHED|offline/i.test(install.stdout + install.stderr)
) {
  console.warn("离线元数据不完整，回退到优先离线安装（需要时访问 registry）");
  install = await run(process.execPath, [...installBase, "--prefer-offline"], {
    cwd: consumer,
    timeout: 120000,
  });
}
if (install.code !== 0) throw new Error(install.stdout + install.stderr);
const worker = spawn(
  process.execPath,
  [path.join(root, "apps/worker/dist/index.js")],
  {
    cwd: root,
    env: {
      ...process.env,
      NGRK_ROOT: root,
      NGRK_RUNTIME_ROOT: runtime,
      NGRK_WORKER_PORT: String(workerPort),
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  },
);
let workerOutput = "";
worker.stdout.on("data", (chunk) => {
  workerOutput += chunk;
});
worker.stderr.on("data", (chunk) => {
  workerOutput += chunk;
});
const workerExit = new Promise<void>((resolve) =>
  worker.once("exit", () => resolve()),
);
let credentials: { token: string; port: number } | undefined;
const rpc = async <T>(url: string, body?: unknown): Promise<T> => {
  const response = await fetch(`http://127.0.0.1:${workerPort}/v1${url}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${credentials!.token}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(workerErrorMessage(data));
  return readWorkerJson<T>(data);
};
const cliEntry = path.join(
  consumer,
  "node_modules/@nginx-release-kit/cli/dist/index.js",
);
async function command<T>(args: string[], expectedCode = 0): Promise<T> {
  const result = await run(
    process.execPath,
    [cliEntry, "--runtime", runtime, "--json", ...args],
    { cwd: consumer, timeout: 60000 },
  );
  if (result.code !== expectedCode)
    throw new Error(result.stdout + result.stderr);
  return expectedCode === 0
    ? (JSON.parse(result.stdout) as T)
    : (undefined as T);
}
async function releaseCount(count: number) {
  for (let i = 0; i < 100; i++) {
    const state = await rpc<Snapshot>("/state");
    if (
      state.releases.length === count &&
      state.jobs.every((j) =>
        ["ready", "succeeded", "failed", "restored"].includes(j.state),
      )
    )
      return state;
    await sleep(100);
  }
  throw new Error("收集任务没有在期限内结束");
}
const checks: string[] = [];
try {
  for (let i = 0; i < 100; i++) {
    if (worker.exitCode !== null) throw new Error(workerOutput);
    try {
      if (
        (
          await fetch(`http://127.0.0.1:${workerPort}/health`, {
            signal: AbortSignal.timeout(1000),
          })
        ).ok
      )
        break;
    } catch {}
    await sleep(100);
  }
  credentials = JSON.parse(
    await fs.readFile(path.join(runtime, "credentials.json"), "utf8"),
  );
  const instance = await command<Instance>([
    "register-instance",
    "--binary",
    binary,
    "--storage",
    storage,
    "--port",
    String(sitePort),
  ]);
  await command([
    "init",
    "--id",
    "consumer-web",
    "--name",
    "独立安装验证",
    "--instance",
    instance.id,
    "--storage",
    storage,
    "--mount",
    "/smoke/",
    "--manager",
    "npm",
    "--replace-build",
  ]);
  const build = await packageManagerCommand(consumer, "npm", "build"),
    result = await run(build.file, build.args, {
      cwd: consumer,
      timeout: 60000,
      env: { ...process.env, NGRK_RUNTIME_ROOT: runtime },
    });
  if (result.code !== 0) throw new Error(result.stdout + result.stderr);
  let state = await releaseCount(1);
  if (state.projects[0].activeReleaseId)
    throw new Error("非 TTY 构建意外自动发布");
  checks.push(
    "独立安装两个 tarball（优先离线）；npm run build 包装脚本；插件去重；无 TTY 不自动发布",
  );
  const first = state.releases[0],
    plan = await command<Plan>([
      "plan",
      first.id,
      "--project",
      "consumer-web",
      "--start",
    ]);
  await command(["publish", plan.id], 1);
  checks.push("非交互发布缺少明确摘要时被拒绝");
  const published = await command<Job>([
    "publish",
    plan.id,
    "--hash",
    plan.hash,
  ]);
  if (published.state !== "succeeded") throw new Error("CLI 发布失败");
  checks.push("已安装 CLI 真实确认发布并通过 HTTP 验证");
  await fs.writeFile(
    path.join(consumer, "index.html"),
    "<html><head><title>Consumer smoke</title></head><body><h1>version-two</h1></body></html>",
  );
  const direct = await packageManagerCommand(consumer, "npm", "build:app"),
    directResult = await run(direct.file, direct.args, {
      cwd: consumer,
      timeout: 60000,
      env: { ...process.env, NGRK_RUNTIME_ROOT: runtime },
    });
  if (directResult.code !== 0)
    throw new Error(directResult.stdout + directResult.stderr);
  state = await releaseCount(2);
  checks.push("独立安装的 Vite 插件在直接构建时登记收集任务");
  const second = state.releases.find((r) => r.id !== first.id)!;
  const secondPlan = await command<Plan>([
    "plan",
    second.id,
    "--project",
    "consumer-web",
  ]);
  await command(["publish", secondPlan.id, "--hash", secondPlan.hash]);
  if (
    !(
      await fetch(`http://127.0.0.1:${sitePort}/smoke/`).then((r) => r.text())
    ).includes("version-two")
  )
    throw new Error("新版本未生效");
  const rollback = await command<Plan>([
    "plan",
    first.id,
    "--project",
    "consumer-web",
    "--rollback",
  ]);
  await command(["publish", rollback.id, "--hash", rollback.hash]);
  if (
    !(
      await fetch(`http://127.0.0.1:${sitePort}/smoke/`).then((r) => r.text())
    ).includes("version-one")
  )
    throw new Error("回退未生效");
  checks.push("已安装 CLI 二次发布与历史回退");
  await fs.mkdir(verificationOut, { recursive: true });
  await fs.writeFile(
    path.join(verificationOut, "cli-smoke.json"),
    JSON.stringify(
      {
        time: now(),
        platform: process.platform,
        node: process.version,
        checks,
        passed: true,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ passed: true, checks }, null, 2));
} finally {
  if (credentials && worker.exitCode === null) {
    const state = await rpc<Snapshot>("/state").catch(() => undefined);
    for (const instance of state?.instances ?? []) {
      const job = await rpc<Job>(`/instances/${instance.id}/actions`, {
        action: "quit",
        expectedRevision: instance.revision,
      }).catch(() => undefined);
      if (job)
        for (let i = 0; i < 60; i++) {
          const current = await rpc<Job>(`/jobs/${job.id}`).catch(
            () => undefined,
          );
          if (!current || ["succeeded", "failed"].includes(current.state))
            break;
          await sleep(100);
        }
    }
  }
  if (worker.exitCode === null) worker.kill("SIGTERM");
  await workerExit;
}
