import { spawn } from "node:child_process";
import { promises as fs, constants as fsConstants } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import {
  AppError,
  assert,
  type CommandResult,
} from "@nginx-release-kit/contracts";

export const now = () => new Date().toISOString();
export const uid = (prefix: string) =>
  `${prefix}-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
export const hash = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
export const nginxPath = (value: string) =>
  process.platform === "win32" ? value.replaceAll("\\", "/") : value;
export function quoteNginx(value: string) {
  assert(
    !/[\r\n\0$";]/.test(value),
    "INVALID_PATH",
    "路径含 Nginx 不支持的控制字符或插值字符",
  );
  return `"${nginxPath(value)}"`;
}
export function inside(root: string, candidate: string) {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    rel === "" ||
    (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel))
  );
}
export async function safeDirectory(input: string, create = false) {
  assert(
    path.isAbsolute(input) && !input.startsWith("\\\\"),
    "INVALID_PATH",
    "请选择本机磁盘上的绝对路径",
  );
  const resolved = path.resolve(input);
  assert(
    resolved !== path.parse(resolved).root,
    "INVALID_PATH",
    "不能选择磁盘根目录",
  );
  let current = path.parse(resolved).root;
  for (const segment of resolved
    .slice(current.length)
    .split(path.sep)
    .filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const stat = await fs.lstat(current);
      assert(
        !stat.isSymbolicLink(),
        "PATH_OUTSIDE_ROOT",
        `目录不能经过符号链接或 junction：${current}`,
      );
      assert(stat.isDirectory(), "INVALID_PATH", `不是目录：${current}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      assert(create, "PATH_NOT_FOUND", `目录不存在：${current}`);
      await fs.mkdir(current);
    }
  }
  return fs.realpath(resolved);
}
export async function atomicWrite(
  file: string,
  content: string | Buffer,
  mode = 0o600,
) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temp, "wx", mode);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(temp, file);
        break;
      } catch (error) {
        if (
          attempt >= 4 ||
          !["EPERM", "EBUSY", "EACCES"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          throw error;
        await sleep(100 * (attempt + 1));
      }
    }
  } finally {
    await fs.rm(temp, { force: true }).catch(() => undefined);
  }
}
export async function readText(file: string, fallback = "") {
  try {
    return await fs.readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw e;
  }
}

export async function run(
  file: string,
  args: string[],
  options: {
    cwd?: string;
    timeout?: number;
    env?: NodeJS.ProcessEnv;
    onOutput?: (chunk: string) => void;
    signal?: AbortSignal;
  } = {},
): Promise<CommandResult> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      resolve({
        args: [file, ...args],
        code: 130,
        stdout: "",
        stderr: "已停止",
        durationMs: 0,
      });
      return;
    }
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "",
      timedOut = false,
      totalBytes = 0;
    const decoders = {
      stdout: new StringDecoder("utf8"),
      stderr: new StringDecoder("utf8"),
    };
    const timer = setTimeout(() => {
      timedOut = true;
      void terminateTree(child.pid);
    }, options.timeout ?? 30_000);
    const onAbort = () => {
      void terminateTree(child.pid);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const consume = (chunk: Buffer, channel: "stdout" | "stderr") => {
      totalBytes += chunk.length;
      const text = decoders[channel].write(chunk);
      if (channel === "stdout") stdout = (stdout + text).slice(-1_000_000);
      else stderr = (stderr + text).slice(-1_000_000);
      options.onOutput?.(text);
      if (totalBytes > 20_000_000) {
        timedOut = true;
        void terminateTree(child.pid);
      }
    };
    child.stdout.on("data", (c: Buffer) => consume(c, "stdout"));
    child.stderr.on("data", (c: Buffer) => consume(c, "stderr"));
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(new AppError("COMMAND_FAILED", `无法执行 ${file}：${e.message}`));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        args: [file, ...args],
        code: options.signal?.aborted ? 130 : timedOut ? 124 : (code ?? 1),
        stdout,
        stderr,
        durationMs: Date.now() - started,
      });
    });
  });
}
async function descendantPids(root: number) {
  if (process.platform !== "linux") return [];
  const parent = new Map<number, number>();
  for (const entry of await fs.readdir("/proc").catch(() => [])) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = await readText(`/proc/${entry}/stat`).catch(() => "");
    const close = stat.lastIndexOf(")");
    if (close < 0) continue;
    parent.set(Number(entry), Number(stat.slice(close + 2).split(" ")[1]));
  }
  const result: number[] = [],
    queue = [root];
  while (queue.length) {
    const current = queue.shift()!;
    for (const [pid, ppid] of parent)
      if (ppid === current) {
        result.push(pid);
        queue.push(pid);
      }
  }
  return result;
}
export async function terminateTree(pid?: number, graceMs = 3000) {
  if (!pid) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const p = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      p.on("close", () => resolve());
      p.on("error", () => resolve());
    });
    return;
  }
  const pids = [pid, ...(await descendantPids(pid))],
    signal = (value: NodeJS.Signals) => {
      for (const processId of pids) {
        try {
          process.kill(processId, value);
        } catch {
          /* already exited */
        }
        try {
          process.kill(-processId, value);
        } catch {
          /* not a process-group leader */
        }
      }
    };
  signal("SIGTERM");
  const alive = () =>
    pids.some((processId) => {
      try {
        process.kill(processId, 0);
        return true;
      } catch {
        return false;
      }
    });
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    await sleep(50);
    if (!alive()) return;
  }
  signal("SIGKILL");
}
export function networkAddresses() {
  return Object.entries(os.networkInterfaces()).flatMap(([name, addresses]) =>
    (addresses ?? [])
      .filter((a) => a.family === "IPv4" && !a.internal)
      .map((a) => ({ name, address: a.address })),
  );
}
export async function discoverNginx(root: string) {
  const windows = process.platform === "win32";
  const candidates = [
    process.env.NGRK_NGINX_BINARY,
    ...(windows
      ? ["C:/nginx/nginx.exe", "D:/nginx/nginx.exe", "E:/nginx/nginx.exe"]
      : [
          "/usr/sbin/nginx",
          "/usr/bin/nginx",
          "/usr/local/nginx/sbin/nginx",
          "/usr/local/sbin/nginx",
        ]),
  ].filter(Boolean) as string[];
  for (const folder of (process.env.PATH ?? "").split(path.delimiter))
    if (folder)
      candidates.push(path.join(folder, windows ? "nginx.exe" : "nginx"));
  if (windows)
    for (const drive of ["C:/", "D:/", "E:/"])
      for (const item of await fs
        .readdir(drive, { withFileTypes: true })
        .catch(() => []))
        if (item.isDirectory() && /^nginx/i.test(item.name))
          candidates.push(path.join(drive, item.name, "nginx.exe"));
  const tools = path.join(root, ".tools");
  const layouts = windows
    ? ["nginx.exe"]
    : ["sbin/nginx", "nginx", "usr/sbin/nginx", "nginx-root/usr/sbin/nginx"];
  for (const item of await fs
    .readdir(tools, { withFileTypes: true })
    .catch(() => []))
    if (item.isDirectory() && item.name.startsWith("nginx-"))
      for (const layout of layouts)
        candidates.push(path.join(tools, item.name, layout));
  const found: string[] = [];
  for (const candidate of candidates) {
    const absolute = path.resolve(candidate);
    if (found.includes(absolute)) continue;
    const stat = await fs.stat(absolute).catch(() => undefined);
    if (!stat?.isFile()) continue;
    if (
      !windows &&
      !(await fs
        .access(absolute, fsConstants.X_OK)
        .then(() => true)
        .catch(() => false))
    )
      continue;
    found.push(absolute);
  }
  return found;
}
function managerEntryName(entry: string) {
  return path
    .basename(entry)
    .toLowerCase()
    .replace(/\.(?:c?js|mjs|cmd|exe|bat)$/, "");
}
function matchesManagerEntry(entry: string, manager: string) {
  const name = managerEntryName(entry);
  return name === manager || name === `${manager}-cli`;
}
async function resolvePackageManager(
  projectRoot: string,
  manager: "npm" | "pnpm" | "yarn",
): Promise<{ file: string; entry?: string }> {
  const entryCandidates: string[] = [];
  if (
    process.env.npm_execpath &&
    matchesManagerEntry(process.env.npm_execpath, manager)
  )
    entryCandidates.push(process.env.npm_execpath);
  const executable = process.platform === "win32" ? `${manager}.cmd` : manager;
  const nodeDirectory = path.dirname(process.execPath);
  for (const folder of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!folder) continue;
    const candidate = path.join(folder, executable);
    const real = await fs.realpath(candidate).catch(() => undefined);
    if (
      real &&
      /\.(?:c?js|mjs)$/.test(real) &&
      matchesManagerEntry(real, manager)
    )
      entryCandidates.push(real);
    const text = await readText(candidate).catch(() => "");
    if (!text) continue;
    for (const relative of manager === "npm"
      ? [
          "node_modules/npm/bin/npm-cli.js",
          "../lib/node_modules/npm/bin/npm-cli.js",
        ]
      : manager === "pnpm"
        ? [
            "node_modules/pnpm/bin/pnpm.cjs",
            "../node_modules/pnpm/bin/pnpm.cjs",
            "../lib/node_modules/pnpm/bin/pnpm.cjs",
          ]
        : [
            "node_modules/yarn/bin/yarn.js",
            "../lib/node_modules/yarn/bin/yarn.js",
          ])
      entryCandidates.push(path.resolve(folder, relative));
  }
  entryCandidates.push(
    ...(manager === "npm"
      ? [
          path.join(nodeDirectory, "node_modules/npm/bin/npm-cli.js"),
          path.join(nodeDirectory, "../lib/node_modules/npm/bin/npm-cli.js"),
        ]
      : manager === "pnpm"
        ? [
            path.join(nodeDirectory, "node_modules/pnpm/bin/pnpm.cjs"),
            path.join(nodeDirectory, "../lib/node_modules/pnpm/bin/pnpm.cjs"),
          ]
        : [
            path.join(nodeDirectory, "node_modules/yarn/bin/yarn.js"),
            path.join(nodeDirectory, "../lib/node_modules/yarn/bin/yarn.js"),
          ]),
  );
  for (const entry of entryCandidates)
    if (
      /\.(?:c?js|mjs)$/.test(entry) &&
      matchesManagerEntry(entry, manager) &&
      (await fs
        .stat(entry)
        .then((s) => s.isFile())
        .catch(() => false))
    )
      return { file: process.execPath, entry };
  if (process.platform !== "win32")
    for (const folder of (process.env.PATH ?? "").split(path.delimiter)) {
      if (!folder) continue;
      const candidate = path.join(folder, manager);
      if (
        await fs
          .access(candidate, fsConstants.X_OK)
          .then(() => true)
          .catch(() => false)
      )
        return { file: candidate };
    }
  throw new AppError(
    "PACKAGE_MANAGER_NOT_FOUND",
    `未找到 ${manager} 的 Node.js 入口。请安装它，或在 ${projectRoot} 使用可发现的包管理器。`,
  );
}
export async function packageManagerCommand(
  projectRoot: string,
  manager: "npm" | "pnpm" | "yarn",
  script: string,
): Promise<{ file: string; args: string[] }> {
  const resolved = await resolvePackageManager(projectRoot, manager);
  return {
    file: resolved.file,
    args: resolved.entry
      ? [resolved.entry, "run", script]
      : ["run", script],
  };
}
export async function packageManagerInstallCommand(
  projectRoot: string,
  manager: "npm" | "pnpm" | "yarn",
): Promise<{ file: string; args: string[] }> {
  const resolved = await resolvePackageManager(projectRoot, manager);
  return {
    file: resolved.file,
    args: resolved.entry ? [resolved.entry, "install"] : ["install"],
  };
}
