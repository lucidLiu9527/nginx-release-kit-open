import { readFile } from "node:fs/promises";
import path from "node:path";
import { discoverNginx, sleep } from "@nginx-release-kit/platform";
import {
  readWorkerJson,
  terminalStates,
  workerErrorMessage,
  type Snapshot,
  type Job,
  type Instance,
} from "@nginx-release-kit/contracts";
const root = process.cwd(),
  runtimeRoot = process.env.NGRK_RUNTIME_ROOT ?? path.join(root, ".runtime");
const credentials = JSON.parse(
  await readFile(path.join(runtimeRoot, "credentials.json"), "utf8"),
);
async function api<T>(route: string, body?: unknown): Promise<T> {
  const response = await fetch(
    `http://127.0.0.1:${credentials.port}/v1${route}`,
    {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${credentials.token}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
  const result = await response.json();
  if (!response.ok) throw new Error(workerErrorMessage(result));
  return readWorkerJson<T>(result);
}
const snapshot = await api<Snapshot>("/state");
let instance = snapshot.instances[0];
if (!instance) {
  const binary = (await discoverNginx(root))[0];
  if (!binary)
    throw new Error(
      "未找到 Nginx，请先在管理台登记实例或设置 NGRK_NGINX_BINARY",
    );
  instance = await api<Instance>("/instances", {
    name: "本机演示服务",
    binary,
    storageRoot: path.join(runtimeRoot, "storage"),
    port: 8080,
    listenAddress: "127.0.0.1",
  });
}
for (const [id, name, folder, mount] of [
  ["react-demo", "React 示例", "react-vite", "/react/"],
  ["vue-demo", "Vue 示例", "vue-vite", "/vue/"],
]) {
  if (snapshot.projects.some((p) => p.id === id)) continue;
  await api("/projects", {
    id,
    name,
    projectRoot: path.join(root, "examples", folder),
    storageRoot: path.join(runtimeRoot, "storage"),
    instanceId: instance.id,
    mountPath: mount,
    assetBase: mount,
    routerBase: mount,
    routerMode: "history",
    packageManager: "pnpm",
    navigationPaths: [`${mount}orders/42`],
  });
  let job = await api<Job>(`/projects/${id}/builds`, {});
  while (!terminalStates.has(job.state)) {
    await sleep(500);
    job = await api<Job>(`/jobs/${job.id}`);
  }
  if (job.state !== "ready") throw new Error(job.error?.message);
  console.log(`${name} 构建就绪：${job.releaseId}`);
}
console.log("示例已接入；请打开 http://127.0.0.1:3210 预览、审查并确认发布。");
