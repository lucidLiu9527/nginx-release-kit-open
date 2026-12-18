import { promises as fs } from "node:fs";
import path from "node:path";
import {
  readWorkerJson,
  workerErrorMessage,
  type Job,
  type QuickDefaults,
  type QuickSite,
  type TaskEvent,
} from "@nginx-release-kit/contracts";

const args = process.argv.slice(2),
  flags = new Map<string, string>(),
  positionals: string[] = [];
for (let index = 0; index < args.length; index++) {
  const item = args[index];
  if (!item.startsWith("--")) {
    positionals.push(item);
    continue;
  }
  const name = item.slice(2);
  const next = args[index + 1];
  if (next && !next.startsWith("--")) {
    flags.set(name, next);
    index++;
  } else flags.set(name, "true");
}
const value = (name: string) => flags.get(name);
const project = path.resolve(positionals[0] ?? process.cwd());
const runtimeRoot =
  process.env.NGRK_RUNTIME_ROOT ?? path.join(process.cwd(), ".runtime");
const credentials = await fs
  .readFile(path.join(runtimeRoot, "credentials.json"), "utf8")
  .then((text) => JSON.parse(text) as { token: string; port: number })
  .catch(() => {
    throw new Error(
      `找不到 ${path.join(runtimeRoot, "credentials.json")}，请先运行 pnpm dev`,
    );
  });
const base = `http://127.0.0.1:${credentials.port}/v1`;
const headers = {
  Authorization: `Bearer ${credentials.token}`,
  "Content-Type": "application/json",
};
async function api<T>(route: string, body?: unknown): Promise<T> {
  const response = await fetch(`${base}${route}`, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(workerErrorMessage(data));
  return readWorkerJson<T>(data);
}
if (flags.has("stop")) {
  const stopped = await api<QuickSite>("/quick/stop", {
    name: flags.get("stop") || value("name") || "company",
  });
  console.log(`已停止：${stopped.name} (${stopped.url})`);
  process.exit(0);
}
const requestedName = value("name");
const defaults = await api<QuickDefaults>(
  `/quick/defaults?projectRoot=${encodeURIComponent(project)}${
    requestedName ? `&name=${encodeURIComponent(requestedName)}` : ""
  }`,
);
const serveMode = flags.has("system")
    ? "system"
    : flags.has("managed")
      ? "managed"
      : "auto",
  name = requestedName ?? defaults.detection?.name ?? "site",
  target = value("target") ?? defaults.defaultTarget,
  port = Number(value("port") ?? defaults.port),
  lanIp = value("ip") ?? defaults.lanIp,
  mountPath = defaults.mountPath,
  portPart = serveMode === "system" || port === 80 ? "" : `:${port}`,
  url = `http://${lanIp}${portPart}${mountPath}`;
if (!defaults.nginxCandidates.length)
  console.warn("警告：没有发现 Nginx，部署会在启动阶段失败。");
console.log(`项目：${project}`);
console.log(
  `识别：${defaults.detection?.framework ?? "静态站点"} · ${defaults.detection?.packageManager ?? "npm"} · ${defaults.detection?.outputDir ?? "dist"}/`,
);
console.log(`目标：${target}`);
console.log(`方式：${serveMode === "system" ? "现有 Nginx（无端口）" : "独立端口"}`);
console.log(`访问：${url}`);
const job = await api<Job>("/quick/deploy", {
  projectRoot: project,
  targetRoot: target,
  name,
  port,
  autoPort: !value("port"),
  serveMode,
  listenAddress: flags.has("local") ? "127.0.0.1" : "0.0.0.0",
  lanIp: flags.has("local") ? undefined : lanIp,
  packageManager: defaults.detection?.packageManager,
  buildScript: defaults.detection?.buildScript,
  outputDir: defaults.detection?.outputDir,
});
console.log(`任务：${job.id}`);
let cursor = 0,
  current = job;
const terminal = new Set(["succeeded", "failed", "restored", "cancelled"]);
while (!terminal.has(current.state)) {
  await new Promise((resolve) => setTimeout(resolve, 600));
  const [next, events] = await Promise.all([
    api<Job>(`/jobs/${job.id}`),
    api<TaskEvent[]>(`/jobs/${job.id}/logs?after=${cursor}`),
  ]);
  current = next;
  for (const event of events) {
    cursor = Math.max(cursor, event.id);
    console.log(`  ${event.message}`);
  }
}
if (current.state !== "succeeded") {
  console.error(`部署失败：${current.error?.message ?? current.state}`);
  process.exit(1);
}
const result = current.result as {
  url: string;
  targetRoot: string;
  nginx: string;
  framework: string;
};
console.log("");
console.log(`上线完成：${result.url}`);
console.log(`发布目录：${result.targetRoot}`);
console.log(`Nginx：${result.nginx}`);
