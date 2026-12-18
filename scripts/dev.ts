import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { promises as fs } from "node:fs";
import net from "node:net";
import path from "node:path";
import { terminateTree } from "@nginx-release-kit/platform";

const require = createRequire(import.meta.url),
  root = process.cwd();

function atLeast(version: string, required: number[]) {
  const current = version.split(".").map(Number);
  for (let index = 0; index < required.length; index++) {
    const value = current[index] ?? 0;
    if (value > required[index]) return true;
    if (value < required[index]) return false;
  }
  return true;
}

async function localNode() {
  const candidates =
    process.platform === "win32"
      ? [path.join(root, ".tools", "node", "node.exe")]
      : [path.join(root, ".tools", "node", "bin", "node")];
  for (const candidate of candidates)
    if (
      await fs
        .stat(candidate)
        .then((stat) => stat.isFile())
        .catch(() => false)
    )
      return candidate;
  return undefined;
}

// Running `pnpm dev` with the system Node (for example 24.15) still works,
// but the project is verified on 24.22.1. Hand the whole dev session over to
// the bundled Node instead of leaving a warning and a mismatched runtime.
const bundledNode = await localNode();
if (
  !process.env.NGRK_NODE_RELAUNCHED &&
  bundledNode &&
  path.resolve(process.execPath).toLowerCase() !==
    path.resolve(bundledNode).toLowerCase() &&
  !atLeast(process.versions.node, [24, 22, 1])
) {
  const child = spawn(
    bundledNode,
    ["--import", "tsx", "scripts/dev.ts", ...process.argv.slice(2)],
    {
      cwd: root,
      env: {
        ...process.env,
        NGRK_NODE_RELAUNCHED: "1",
        PATH: `${path.dirname(bundledNode)}${path.delimiter}${process.env.PATH ?? ""}`,
      },
      stdio: "inherit",
      windowsHide: true,
    },
  );
  const code = await new Promise<number>((resolve) => {
    child.once("exit", (value) => resolve(value ?? 1));
    child.once("error", () => resolve(1));
  });
  process.exit(code);
}

console.log(`使用 Node ${process.version}`);
const environment: NodeJS.ProcessEnv = {
  ...process.env,
  NGRK_ROOT: root,
  NGRK_RUNTIME_ROOT:
    process.env.NGRK_RUNTIME_ROOT ?? path.join(root, ".runtime"),
};
delete environment.FORCE_COLOR;

const workerPort = Number(process.env.NGRK_WORKER_PORT ?? 4317);
const requestedConsolePort = Number(process.env.NGRK_CONSOLE_PORT ?? 3210);

async function probe(url: string) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
    return { status: response.status, text: await response.text() };
  } catch {
    return null;
  }
}
async function portFree(port: number) {
  const inUse = await new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (value: boolean) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(300, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
  if (inUse) return false;
  return new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}
async function nextConsolePort(start: number) {
  for (let port = start; port < start + 30; port++)
    if (port !== workerPort && (await portFree(port))) return port;
  throw new Error(`端口 ${start} 附近没有可用的管理台端口`);
}
function openBrowser(url: string) {
  if (process.env.NGRK_OPEN_BROWSER === "0") return;
  const command =
    process.platform === "win32"
      ? ["cmd.exe", ["/c", "start", "", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  const opener = spawn(command[0] as string, command[1] as string[], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  opener.on("error", () => undefined);
  opener.unref();
}

const existingConsole = await probe(
    `http://127.0.0.1:${requestedConsolePort}/`,
  ),
  ours = Boolean(
    existingConsole &&
      existingConsole.status < 500 &&
      /Release Kit|连接本机部署服务|一键上线/.test(existingConsole.text),
  );
if (ours) {
  const url = `http://127.0.0.1:${requestedConsolePort}`;
  console.log(
    `\n管理台已经在运行：${url}\n无需重复启动；关闭原来的启动窗口即可停止服务。\n`,
  );
  openBrowser(url);
  process.exit(0);
}

const consolePort = existingConsole
  ? await nextConsolePort(requestedConsolePort + 1)
  : requestedConsolePort;
if (consolePort !== requestedConsolePort)
  console.log(
    `端口 ${requestedConsolePort} 被其他程序占用，改用 ${consolePort}`,
  );

const workerProbe = await probe(`http://127.0.0.1:${workerPort}/health`),
  workerUp = Boolean(
    workerProbe && workerProbe.text.includes('"service":"ngrk-worker"'),
  );
if (workerProbe && !workerUp) {
  console.error(
    `端口 ${workerPort} 被其他程序占用，无法启动 Worker。请关闭该程序或设置 NGRK_WORKER_PORT。`,
  );
  process.exit(1);
}

const worker = workerUp
  ? undefined
  : spawn(process.execPath, ["--import", "tsx", "apps/worker/src/index.ts"], {
      cwd: root,
      env: environment,
      stdio: "inherit",
      windowsHide: true,
    });
if (workerUp) console.log(`复用已运行的 Worker：http://127.0.0.1:${workerPort}`);

const nextBin = path.join(
  path.dirname(
    require.resolve("next/package.json", {
      paths: [path.join(root, "apps/console")],
    }),
  ),
  "dist/bin/next",
);
const consoleProcess = spawn(
  process.execPath,
  [nextBin, "dev", "--hostname", "127.0.0.1", "--port", String(consolePort)],
  {
    cwd: path.join(root, "apps/console"),
    env: environment,
    stdio: "inherit",
    windowsHide: true,
  },
);
const consoleUrl = `http://127.0.0.1:${consolePort}`;
console.log(`\n管理台：${consoleUrl}\n`);
{
  const timer = setTimeout(() => openBrowser(consoleUrl), 1500);
  timer.unref();
}

let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await Promise.all([
    worker && worker.exitCode === null && worker.signalCode === null
      ? terminateTree(worker.pid)
      : Promise.resolve(),
    consoleProcess.exitCode === null && consoleProcess.signalCode === null
      ? terminateTree(consoleProcess.pid)
      : Promise.resolve(),
  ]);
  process.exit(0);
}
worker?.on("exit", (code) => {
  if (!closing && code) void close();
});
consoleProcess.on("exit", () => {
  if (!closing) void close();
});
process.on("SIGINT", () => void close());
process.on("SIGTERM", () => void close());
