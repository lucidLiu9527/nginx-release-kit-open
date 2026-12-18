import path from "node:path";
import os from "node:os";
import { promises as fs } from "node:fs";
import { discoverNginx, run, hash, now } from "@nginx-release-kit/platform";
const root = process.cwd(),
  isWsl =
    process.platform === "linux" &&
    os.release().toLowerCase().includes("microsoft"),
  platformKey =
    process.platform === "win32" ? "windows" : isWsl ? "wsl" : "linux",
  out =
    process.env.NGRK_VERIFY_OUT ??
    path.join(
      root,
      "docs/verification",
      platformKey === "windows" ? "" : platformKey,
    ),
  pnpm = process.env.npm_execpath;
if (!pnpm || !/\.(?:c?js|mjs)$/.test(pnpm))
  throw new Error("请通过 pnpm verify 执行（npm_execpath 不是 Node 入口）");
if (process.platform !== "win32" && process.getuid?.() === 0)
  throw new Error(
    "请使用普通用户执行验证，不要使用 root；构建会拒绝 root 身份。",
  );
if (process.platform === "linux" && root.startsWith("/mnt/"))
  console.warn(
    "[verify] 警告：当前仓库位于 /mnt/ 跨文件系统路径。建议复制到 WSL 的 ext4 目录（如 ~/ngrk-src）后再验证。",
  );
await fs.mkdir(out, { recursive: true });
process.env.NGRK_VERIFY_OUT = out;
process.env.NGRK_REQUIRE_NGINX = "1";
process.env.NGRK_SCREENSHOT_OUT ??= path.join(
  root,
  "docs/screenshots",
  platformKey === "windows" ? "" : platformKey,
);
if (!process.env.NGRK_RUNTIME_ROOT && process.platform !== "win32")
  process.env.NGRK_RUNTIME_ROOT = path.join(
    os.tmpdir(),
    `ngrk-verify-${process.pid}`,
  );
const nginx = (await discoverNginx(root))[0];
if (!nginx)
  throw new Error(
    "未找到可执行的 Nginx。请安装 nginx，或设置 NGRK_NGINX_BINARY 指向 Linux/Windows 二进制。",
  );
const nginxVersion = await run(nginx, ["-v"], { timeout: 10000 });
await fs.writeFile(
  path.join(out, "nginx-version.txt"),
  `${nginx}\n${nginxVersion.stdout}${nginxVersion.stderr}`,
);
process.env.NGRK_NGINX_BINARY = nginx;
const checks: { name: string; args: string[]; timeout: number }[] = [
  { name: "typecheck", args: ["typecheck"], timeout: 120000 },
  {
    name: "vitest",
    args: [
      "exec",
      "vitest",
      "run",
      "--reporter=json",
      `--outputFile=${path.join(out, "vitest.json")}`,
    ],
    timeout: 900000,
  },
  { name: "build", args: ["build"], timeout: 240000 },
  {
    name: "production",
    args: ["exec", "tsx", "scripts/smoke-production.ts"],
    timeout: 120000,
  },
  { name: "browser", args: ["test:e2e"], timeout: 300000 },
  {
    name: "packages",
    args: ["exec", "tsx", "scripts/pack-plugins.ts"],
    timeout: 60000,
  },
  { name: "installed-cli", args: ["verify:cli"], timeout: 300000 },
];
const results: {
  name: string;
  code: number;
  durationMs: number;
  log: string;
}[] = [];
for (const check of checks) {
  console.log(`[verify] ${check.name} started`);
  const result = await run(process.execPath, [pnpm, ...check.args], {
    cwd: root,
    timeout: check.timeout,
  });
  const log = `${check.name}.log`;
  await fs.writeFile(path.join(out, log), `${result.stdout}\n${result.stderr}`);
  results.push({
    name: check.name,
    code: result.code,
    durationMs: result.durationMs,
    log,
  });
  await fs.writeFile(
    path.join(out, "summary.json"),
    JSON.stringify(
      {
        updatedAt: now(),
        node: process.version,
        platform: process.platform,
        environment: platformKey,
        wsl: isWsl,
        arch: process.arch,
        nginx,
        nginxVersion: `${nginxVersion.stdout}${nginxVersion.stderr}`.trim(),
        runtimeRoot:
          process.env.NGRK_RUNTIME_ROOT ?? path.join(root, ".runtime"),
        lockfileHash: hash(
          await fs.readFile(path.join(root, "pnpm-lock.yaml")),
        ),
        complete:
          results.length === checks.length &&
          results.every((r) => r.code === 0),
        results,
      },
      null,
      2,
    ),
  );
  console.log(
    `[verify] ${check.name}: exit ${result.code} (${result.durationMs}ms)`,
  );
  if (result.code !== 0) {
    console.error(result.stdout.slice(-8000) + result.stderr.slice(-8000));
    process.exitCode = 1;
    break;
  }
}
