import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { access } from "node:fs/promises";
const root = fileURLToPath(new URL("../", import.meta.url));
const workerFile = path.join(root, "apps/worker/dist/index.js"),
  serverFile = path.join(
    root,
    "apps/console/.next/standalone/apps/console/server.js",
  );
try {
  await Promise.all([access(workerFile), access(serverFile)]);
} catch {
  throw new Error("缺少生产构建，请先执行 pnpm build");
}
const environment = {
  ...process.env,
  NGRK_ROOT: root,
  NGRK_RUNTIME_ROOT:
    process.env.NGRK_RUNTIME_ROOT ?? path.join(root, ".runtime"),
};
delete environment.FORCE_COLOR;
const port = process.env.NGRK_CONSOLE_PORT ?? "3210",
  consoleHost = process.env.NGRK_CONSOLE_HOST ?? "127.0.0.1";
const worker = spawn(process.execPath, [workerFile], {
  cwd: root,
  env: environment,
  stdio: "inherit",
  windowsHide: true,
});
const consoleProcess = spawn(process.execPath, [serverFile], {
  cwd: path.dirname(serverFile),
  env: { ...environment, PORT: port, HOSTNAME: consoleHost },
  stdio: "inherit",
  windowsHide: true,
});
console.log(`生产管理台：http://${consoleHost}:${port}`);
let closing = false;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  await Promise.race([exited, sleep(5000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([exited, sleep(2000)]);
  }
}
async function close(code = 0) {
  if (closing) return;
  closing = true;
  await Promise.all([stop(worker), stop(consoleProcess)]);
  process.exit(code);
}
worker.on("error", (error) => {
  console.error(error);
  void close(1);
});
consoleProcess.on("error", (error) => {
  console.error(error);
  void close(1);
});
worker.on("exit", (code) => {
  if (!closing) void close(code ?? 0);
});
consoleProcess.on("exit", (code) => {
  if (!closing) void close(code ?? 0);
});
process.on("SIGINT", () => void close());
process.on("SIGTERM", () => void close());
process.on("message", (message) => {
  if (message?.type === "shutdown") void close();
});
