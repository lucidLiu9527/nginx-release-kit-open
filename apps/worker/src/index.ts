import path from "node:path";
import { promises as fs } from "node:fs";
import {
  Engine,
  repairInstances,
  repairStoredPaths,
} from "@nginx-release-kit/core";
import { atomicWrite, readText } from "@nginx-release-kit/platform";
import { QuickDeployer } from "./quick.js";
import { credentials, createServer } from "./server.js";

const workspaceRoot = path.resolve(process.env.NGRK_ROOT ?? process.cwd());
const runtimeRoot = path.resolve(
  process.env.NGRK_RUNTIME_ROOT ?? path.join(workspaceRoot, ".runtime"),
);
const port = Number(process.env.NGRK_WORKER_PORT ?? 4317);
await fs.mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
const ownerFile = path.join(runtimeRoot, "worker.owner");
let ownerHandle: Awaited<ReturnType<typeof fs.open>> | undefined;
for (let attempt = 0; attempt < 2 && !ownerHandle; attempt++) {
  try {
    ownerHandle = await fs.open(ownerFile, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0)
      throw error;
    const previous = await readText(ownerFile);
    let owner: { pid?: number } | undefined;
    try {
      owner = previous ? (JSON.parse(previous) as { pid?: number }) : undefined;
    } catch {
      owner = undefined;
    }
    if (owner?.pid) {
      let alive = true;
      try {
        process.kill(owner.pid, 0);
      } catch {
        alive = false;
      }
      if (alive)
        throw new Error(
          `运行目录已被 Worker PID ${owner.pid} 占用，不抢占活进程锁`,
        );
    }
    await fs.rm(ownerFile, { force: true });
  }
}
if (!ownerHandle) throw new Error("无法创建 Worker 锁文件");
const owner = ownerHandle;
await owner.writeFile(
  JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
);
await owner.sync();
const auth = await credentials(runtimeRoot, port);
const engine = new Engine(runtimeRoot);
const pathRepair = repairStoredPaths(engine.store, workspaceRoot, runtimeRoot);
const storedIssues = await repairInstances(engine.store, workspaceRoot);
if (pathRepair.rewritten)
  console.log(
    `已把 ${pathRepair.rewritten} 个旧路径修正到当前位置${
      pathRepair.movedFrom.length
        ? `（原目录：${pathRepair.movedFrom.join(", ")}）`
        : ""
    }`,
  );
for (const issue of storedIssues)
  console.warn(`需要处理：${issue.message}${issue.path ? ` · ${issue.path}` : ""}`);
await engine.recover();
const quick = new QuickDeployer(engine, workspaceRoot),
  workerHost = process.env.NGRK_WORKER_HOST ?? "127.0.0.1";
await quick.repair().then((report) => {
  for (const site of report.sites)
    if (site.repaired)
      console.log(`已修复快速站点配置：${site.name}`);
});
const app = await createServer(engine, auth, workspaceRoot, quick);
await app.listen({ host: workerHost, port });
console.log(
  `NGRK Worker http://${workerHost}:${port}\n管理台配对码：${auth.pairingCode}\n运行目录：${runtimeRoot}`,
);
const timer = setInterval(
  () => void engine.expirePreviews().catch((error) => app.log.error(error)),
  30000,
);
timer.unref();
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  clearInterval(timer);
  await app.close();
  await engine.close();
  await owner.close();
  await fs.rm(ownerFile, { force: true });
  process.exit(0);
}
process.on("SIGINT", () => void close());
process.on("SIGTERM", () => void close());
