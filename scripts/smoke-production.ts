import { chromium } from "@playwright/test";
import { promises as fs } from "node:fs";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { sleep, now, terminateTree } from "@nginx-release-kit/platform";
import { readWorkerJson } from "@nginx-release-kit/contracts";
const root = process.cwd(),
  runtimeRoot = process.env.NGRK_RUNTIME_ROOT ?? path.join(root, ".runtime"),
  runtime = path.join(runtimeRoot, `production-smoke-${Date.now()}`),
  verificationOut =
    process.env.NGRK_VERIFY_OUT ?? path.join(root, "docs/verification"),
  screenshotOut =
    process.env.NGRK_SCREENSHOT_OUT ?? path.join(root, "docs/screenshots");
const freePort = async () =>
  new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const value = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(value));
    });
  });
const consolePort = await freePort(),
  workerPort = await freePort(),
  base = `http://127.0.0.1:${consolePort}`;
const server = spawn(process.execPath, ["scripts/start.mjs"], {
  cwd: root,
  env: {
    ...process.env,
    NGRK_RUNTIME_ROOT: runtime,
    NGRK_CONSOLE_PORT: String(consolePort),
    NGRK_WORKER_PORT: String(workerPort),
  },
  stdio: ["ignore", "pipe", "pipe", "ipc"],
  windowsHide: true,
});
let output = "";
server.stdout!.on("data", (chunk) => {
  output += chunk;
});
server.stderr!.on("data", (chunk) => {
  output += chunk;
});
const exited = new Promise<void>((resolve) =>
  server.once("exit", () => resolve()),
);
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
try {
  let ready = false;
  for (let i = 0; i < 150; i++) {
    if (server.exitCode !== null) throw new Error(output);
    try {
      if (
        (await fetch(base, { signal: AbortSignal.timeout(1000) })).ok &&
        (
          await fetch(`http://127.0.0.1:${workerPort}/health`, {
            signal: AbortSignal.timeout(1000),
          })
        ).ok
      ) {
        ready = true;
        break;
      }
    } catch {}
    await sleep(100);
  }
  if (!ready) throw new Error("Production readiness failed");
  browser = await chromium.launch({
    headless: true,
    channel:
      process.env.NGRK_BROWSER_CHANNEL ??
      (process.platform === "win32" ? "msedge" : undefined),
  });
  const page = await browser.newPage({
      viewport: { width: 1440, height: 980 },
    }),
    errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(base);
  await page.getByRole("heading", { name: "连接本机 Worker" }).waitFor();
  const auth = JSON.parse(
    await fs.readFile(path.join(runtime, "credentials.json"), "utf8"),
  );
  await page.getByLabel("本机配对码").fill(auth.pairingCode);
  await page.getByRole("button", { name: "连接工作台" }).click();
  await page.getByRole("button", { name: "项目工作台", exact: false }).click();
  await page.getByRole("heading", { name: "开始你的第一次可靠发布" }).waitFor();
  await page.waitForLoadState("networkidle");
  const cssFont = await page
    .locator("body")
    .evaluate((body) => getComputedStyle(body).fontFamily);
  if (!cssFont.includes("Segoe UI"))
    throw new Error(`Production CSS was not loaded: ${cssFont}`);
  const state = await page.request.get(`${base}/api/worker/v1/state`);
  if (
    !state.ok() ||
    !Array.isArray(
      readWorkerJson<{ projects?: unknown }>(await state.json()).projects,
    )
  )
    throw new Error("Production API bridge failed");
  if (errors.length) throw new Error(errors.join("\n"));
  await fs.mkdir(screenshotOut, { recursive: true });
  await fs.mkdir(verificationOut, { recursive: true });
  const screenshot = path.join(screenshotOut, "production-console.png"),
    evidence = path.join(verificationOut, "production-smoke.json");
  await page.screenshot({
    path: screenshot,
    fullPage: true,
  });
  await fs.writeFile(
    evidence,
    JSON.stringify(
      {
        time: now(),
        passed: true,
        node: process.version,
        platform: process.platform,
        cssFont,
        browserErrors: errors,
        checks: [
          "Next.js standalone 启动",
          "生产静态 CSS / JS 加载",
          "本机会话配对",
          "Next.js → 编译 Worker → SQLite 状态",
        ],
        screenshot: path.relative(path.dirname(evidence), screenshot),
      },
      null,
      2,
    ),
  );
  console.log(
    "Production standalone + authenticated API + static assets passed",
  );
} finally {
  await browser?.close();
  if (server.exitCode === null && server.signalCode === null) {
    server.send({ type: "shutdown" });
    await Promise.race([exited, sleep(5000)]);
    if (server.exitCode === null && server.signalCode === null)
      await terminateTree(server.pid);
  }
  await exited;
}
