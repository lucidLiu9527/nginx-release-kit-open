import { Command } from "commander";
import path from "node:path";
import { promises as fs } from "node:fs";
import { createInterface } from "node:readline/promises";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  readWorkerJson,
  terminalStates,
  workerErrorMessage,
  type Snapshot,
  type Job,
  type Plan,
  type Preview,
  type Project,
} from "@nginx-release-kit/contracts";

const program = new Command()
  .name("ngrk")
  .description("Nginx Release Kit — 构建、预览、发布与回退")
  .version("0.1.0")
  .option("--runtime <directory>", "工具运行目录")
  .option("--json", "输出 JSON");
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function runtimeRoot() {
  const local = await fs
    .readFile(path.join(process.cwd(), "ngrk.local.json"), "utf8")
    .then(JSON.parse)
    .catch(() => ({}));
  return path.resolve(
    program.opts().runtime ??
      process.env.NGRK_RUNTIME_ROOT ??
      local.runtimeRoot ??
      ".runtime",
  );
}
async function auth() {
  const root = await runtimeRoot();
  try {
    return JSON.parse(
      await fs.readFile(path.join(root, "credentials.json"), "utf8"),
    ) as { token: string; port: number; pairingCode: string };
  } catch {
    throw new Error(
      `未找到 Worker 凭据：${root}。请先运行工具，再指定 --runtime 或 NGRK_RUNTIME_ROOT。`,
    );
  }
}
async function rpc<T>(
  url: string,
  body?: unknown,
  method?: string,
): Promise<T> {
  const credentials = await auth();
  const response = await fetch(
    `http://127.0.0.1:${credentials.port}/v1${url}`,
    {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: {
        Authorization: `Bearer ${credentials.token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": randomUUID(),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
  const value = await response.json();
  if (!response.ok)
    throw new Error(workerErrorMessage(value, `HTTP ${response.status}`));
  return readWorkerJson<T>(value);
}
function output(value: unknown) {
  console.log(
    typeof value === "string" && !program.opts().json
      ? value
      : JSON.stringify(value, null, 2),
  );
}
async function projectId(explicit?: string) {
  if (explicit) return explicit;
  const config = JSON.parse(
    await fs.readFile(path.join(process.cwd(), "ngrk.config.json"), "utf8"),
  );
  return config.projectId as string;
}
async function wait(job: Job) {
  let latest = job;
  let cursor = 0;
  while (!terminalStates.has(latest.state)) {
    if (!program.opts().json) {
      const events = await rpc<{ id: number; step: string; message: string }[]>(
        `/jobs/${job.id}/logs?after=${cursor}`,
      );
      for (const event of events.filter((e) => e.id > cursor)) {
        cursor = event.id;
        process.stderr.write(`[${event.step}] ${event.message}\n`);
      }
    }
    await delay(400);
    latest = await rpc<Job>(`/jobs/${job.id}`);
  }
  if (["failed", "restored", "recovery_required"].includes(latest.state))
    throw new Error(
      `${latest.state}: ${latest.error?.message ?? "任务未通过"}`,
    );
  return latest;
}
async function yes(question: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^(?:y|yes|是)$/i.test(
      (await rl.question(`${question} [y/N] `)).trim(),
    );
  } finally {
    rl.close();
  }
}
function open(url: string) {
  if (process.platform === "win32") {
    const escaped = url.replaceAll("'", "''");
    spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Start-Process '${escaped}'`,
      ],
      { windowsHide: true, stdio: "ignore" },
    ).unref();
  } else
    spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], {
      stdio: "ignore",
    }).unref();
}

program
  .command("status")
  .action(async () => output(await rpc<Snapshot>("/state")));
program.command("ui").action(async () => {
  const credentials = await auth();
  console.log(
    `管理台：http://127.0.0.1:3210\n配对码：${credentials.pairingCode}`,
  );
  if (process.stdout.isTTY) open("http://127.0.0.1:3210");
});
program
  .command("doctor")
  .option("--project <id>")
  .action(async (options) =>
    output(
      await rpc(`/projects/${await projectId(options.project)}/doctor`, {}),
    ),
  );
program
  .command("init")
  .requiredOption("--id <id>")
  .requiredOption("--instance <id>")
  .requiredOption("--storage <directory>")
  .option("--name <name>")
  .option("--mount <path>", "挂载路径", "/")
  .option("--manager <manager>", "npm / pnpm / yarn", "pnpm")
  .option("--script <script>", "原始构建脚本", "build")
  .option("--output <directory>", "产物目录", "dist")
  .option("--replace-build", "将普通 build 也接入交互流程")
  .action(async (options) => {
    const file = path.join(process.cwd(), "package.json"),
      pkg = JSON.parse(await fs.readFile(file, "utf8"));
    if (!pkg.scripts?.[options.script]) throw new Error("原构建脚本不存在");
    if (
      await fs
        .stat(path.join(process.cwd(), "ngrk.config.json"))
        .then(() => true)
        .catch(() => false)
    )
      throw new Error("ngrk.config.json 已存在，拒绝覆盖");
    let script = options.script;
    const next = structuredClone(pkg);
    if (options.replaceBuild) {
      if (next.scripts["build:app"]) throw new Error("build:app 已存在");
      next.scripts["build:app"] = pkg.scripts[script];
      next.scripts.build = `ngrk build --project ${options.id}`;
      script = "build:app";
    }
    next.scripts["build:release"] = `ngrk build --project ${options.id}`;
    if (!program.opts().json)
      console.log(
        `将注册项目 ${options.id}，输出 ${options.output} → ${options.storage}，访问 ${options.mount}\n脚本变更：${JSON.stringify(next.scripts, null, 2)}`,
      );
    const project = await rpc<Project>("/projects", {
      id: options.id,
      name: options.name ?? pkg.name ?? options.id,
      projectRoot: process.cwd(),
      storageRoot: path.resolve(options.storage),
      instanceId: options.instance,
      outputDir: options.output,
      packageManager: options.manager,
      script,
      mountPath: options.mount,
      assetBase: options.mount,
      routerBase: options.mount,
      routerMode: "history",
    });
    await fs.writeFile(file, `${JSON.stringify(next, null, 2)}\n`);
    await fs.writeFile(
      path.join(process.cwd(), "ngrk.config.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          projectId: project.id,
          build: {
            script,
            outputDir: project.outputDir,
            packageManager: project.packageManager,
          },
          site: {
            mountPath: project.mountPath,
            assetBase: project.assetBase,
            routerBase: project.routerBase,
            routerMode: project.routerMode,
          },
        },
        null,
        2,
      ),
    );
    await fs.writeFile(
      path.join(process.cwd(), "ngrk.local.json"),
      JSON.stringify({ runtimeRoot: await runtimeRoot() }, null, 2),
    );
    const ignore = path.join(process.cwd(), ".gitignore");
    const old = await fs.readFile(ignore, "utf8").catch(() => "");
    if (!old.includes("ngrk.local.json"))
      await fs.writeFile(ignore, `${old}\nngrk.local.json\n`);
    output(project);
  });
program
  .command("build")
  .option("--project <id>")
  .option("--script <script>", "与已登记构建脚本核对")
  .option("--import-only", "只收集已有产物")
  .action(async (options) => {
    const id = await projectId(options.project);
    if (options.script) {
      const project = await rpc<Project>(`/projects/${id}`);
      if (project.script !== options.script)
        throw new Error("脚本与登记配置不一致，请重新接入");
    }
    const job = await wait(
      await rpc<Job>(
        `/projects/${id}/${options.importOnly ? "imports" : "builds"}`,
        {},
      ),
    );
    output(job);
    if (job.releaseId && (await yes("构建已完成，是否查看局域网预览？"))) {
      const preview = await rpc<Preview>(
        `/releases/${job.releaseId}/previews`,
        { address: "0.0.0.0" },
      );
      output(preview.urls);
      open(preview.urls[0]);
      console.log("确认效果后，在管理台审查配置并确认发布。");
    }
  });
program
  .command("preview <release>")
  .option("--lan", "允许局域网访问")
  .action(async (release, options) =>
    output(
      await rpc(`/releases/${release}/previews`, {
        address: options.lan ? "0.0.0.0" : "127.0.0.1",
      }),
    ),
  );
program
  .command("plan <release>")
  .option("--project <id>")
  .option("--rollback")
  .option("--start", "允许启动已停止实例")
  .action(async (release, options) =>
    output(
      await rpc(`/releases/${release}/plans`, {
        projectId: await projectId(options.project),
        operation: options.rollback ? "rollback" : "publish",
        startIfStopped: !!options.start,
      }),
    ),
  );
program
  .command("publish <plan>")
  .option("--hash <hash>", "明确确认已审查的计划摘要")
  .action(async (id, options) => {
    const plan = await rpc<Plan>(`/plans/${id}`);
    if (!program.opts().json) console.log(plan.diff);
    if (
      options.hash !== plan.hash &&
      !(await yes(`确认发布 ${plan.releaseId}，计划摘要 ${plan.hash}？`))
    )
      throw new Error(
        "未确认发布。无 TTY 环境必须显式传入 --hash <完整计划摘要>。",
      );
    const confirmation = await rpc<{ id: string }>(
      `/plans/${id}/confirmations`,
      { expectedHash: plan.hash },
    );
    output(
      await wait(
        await rpc<Job>("/deployments", {
          planId: id,
          confirmationId: confirmation.id,
        }),
      ),
    );
  });
program
  .command("service <instance> <action>")
  .requiredOption("--revision <number>")
  .option("--confirm-impact", "确认影响此实例承载的所有项目")
  .action(async (id, action, options) => {
    if (["restart", "quit"].includes(action) && !options.confirmImpact)
      throw new Error("重启 / 停止需要 --confirm-impact 明确确认影响范围");
    output(
      await wait(
        await rpc<Job>(`/instances/${id}/actions`, {
          action,
          expectedRevision: Number(options.revision),
        }),
      ),
    );
  });
program
  .command("register-instance")
  .requiredOption("--binary <path>")
  .requiredOption("--storage <directory>")
  .option("--name <name>", "实例名称", "本机 Nginx")
  .option("--port <number>", "端口", "8080")
  .option("--lan")
  .action(async (options) =>
    output(
      await rpc("/instances", {
        binary: path.resolve(options.binary),
        storageRoot: path.resolve(options.storage),
        name: options.name,
        port: Number(options.port),
        listenAddress: options.lan ? "0.0.0.0" : "127.0.0.1",
        serverName: "localhost",
      }),
    ),
  );
await program.parseAsync().catch((error) => {
  console.error(`ngrk: ${(error as Error).message}`);
  process.exitCode = 1;
});
