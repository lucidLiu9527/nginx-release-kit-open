import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import net from "node:net";
import path from "node:path";
import { AppError, assert } from "@nginx-release-kit/contracts";
import {
  atomicWrite,
  discoverNginx,
  inside,
  nginxPath,
  readText,
  run,
  sleep,
  terminateTree,
} from "@nginx-release-kit/platform";
import { portOwner } from "./port-owner.js";

export type SystemNginxCandidate = {
  binary: string;
  prefix: string;
  configPath: string;
  version: string;
  running: boolean;
  pid?: number;
};
export type SystemNginxState = {
  available: boolean;
  running: boolean;
  port: number;
  binary?: string;
  defaultBinary?: string;
  selectedBinary?: string;
  prefix?: string;
  configPath?: string;
  version?: string;
  pid?: number;
  candidates: SystemNginxCandidate[];
  message?: string;
};
type SettingStore = {
  get<T>(kind: string, id: string): T | undefined;
  put<T extends { id: string }>(kind: string, value: T): T;
};
function parseRunning(command: string, exe?: string) {
  const tokens = command.match(/"[^"]*"|\S+/g)?.map((token) =>
      token.replace(/^"|"$/g, ""),
    ) ?? [],
    executable =
      exe ||
      tokens.find((token) => /nginx(?:\.exe)?$/i.test(token)) ||
      tokens[0],
    prefixIndex = tokens.indexOf("-p"),
    configIndex = tokens.indexOf("-c"),
    prefix = prefixIndex >= 0 ? tokens[prefixIndex + 1] : undefined,
    config =
      configIndex >= 0
        ? tokens[configIndex + 1]
        : prefix
          ? path.join(prefix, "conf", "nginx.conf")
          : undefined;
  return {
    binary: executable ? path.resolve(executable) : undefined,
    prefix: prefix ? path.resolve(prefix) : undefined,
    configPath: config ? path.resolve(config) : undefined,
  };
}
function commandArgs(prefix: string, configPath: string) {
  return process.platform === "win32"
    ? ["-p", `${nginxPath(prefix)}/`, "-c", nginxPath(configPath)]
    : ["-c", nginxPath(configPath)];
}
async function versionOf(binary: string) {
  const result = await run(binary, ["-v"], { timeout: 8000 }).catch(
    () => undefined,
  );
  const match = `${result?.stdout ?? ""}\n${result?.stderr ?? ""}`.match(
    /nginx\/([\w.-]+)/i,
  );
  return match?.[1] ?? "unknown";
}
async function portAvailable(port: number) {
  return new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "0.0.0.0", () => server.close(() => resolve(true)));
  });
}
async function pidAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class SystemNginxManager {
  constructor(
    private readonly workspaceRoot: string,
    private readonly store: SettingStore,
  ) {}
  private selectedBinary() {
    return this.store.get<{ id: string; binary: string }>(
      "setting",
      "systemNginxBinary",
    )?.binary;
  }
  private async binaryExists(binary?: string) {
    return Boolean(
      binary &&
        (await fs
          .stat(binary)
          .then((stat) => stat.isFile())
          .catch(() => false)),
    );
  }
  private async candidates(): Promise<SystemNginxCandidate[]> {
    const binaries = await discoverNginx(this.workspaceRoot),
      ordered = [
        ...binaries.filter(
          (binary) => !inside(this.workspaceRoot, binary),
        ),
        ...binaries,
      ].filter((binary, index, list) => list.indexOf(binary) === index),
      candidates: SystemNginxCandidate[] = [];
    for (const binary of ordered) {
      const prefix = path.dirname(binary),
        configs = [
          path.join(prefix, "conf", "nginx.conf"),
          path.join(prefix, "nginx.conf"),
          ...(process.platform === "linux"
            ? ["/etc/nginx/nginx.conf"]
            : []),
        ],
        configPath = await (async () => {
          for (const candidate of configs)
            if (
              await fs
                .stat(candidate)
                .then((stat) => stat.isFile())
                .catch(() => false)
            )
              return candidate;
          return configs[0];
        })(),
        pidFile = path.join(prefix, "logs", "nginx.pid"),
        pid = Number((await readText(pidFile)).trim()),
        running = Number.isInteger(pid) && pid > 0 && (await pidAlive(pid));
      candidates.push({
        binary,
        prefix,
        configPath,
        version: await versionOf(binary),
        running,
        pid: running ? pid : undefined,
      });
    }
    return candidates;
  }
  async state(): Promise<SystemNginxState> {
    const candidates = await this.candidates(),
      owner = await portOwner(80),
      selected = this.selectedBinary(),
      selectedValid = await this.binaryExists(selected),
      systemCandidate =
        candidates.find(
          (candidate) =>
            !inside(this.workspaceRoot, candidate.binary) &&
            /inetpub|wwwroot/i.test(candidate.configPath),
        ) ??
        candidates.find(
          (candidate) => !inside(this.workspaceRoot, candidate.binary),
        ) ??
        candidates[0];
    if (owner && /nginx/i.test(owner.name)) {
      const parsed = parseRunning(owner.command, owner.exe);
      if (parsed.binary)
        return {
          available: true,
          running: true,
          port: 80,
          pid: owner.pid,
          binary: parsed.binary,
          defaultBinary: systemCandidate?.binary,
          selectedBinary: selectedValid ? selected : parsed.binary,
          prefix: parsed.prefix ?? path.dirname(parsed.binary),
          configPath:
            parsed.configPath ??
            path.join(
              parsed.prefix ?? path.dirname(parsed.binary),
              "conf",
              "nginx.conf",
            ),
          version: await versionOf(parsed.binary),
          candidates,
        };
    }
    const running = candidates.find((candidate) => candidate.running),
      chosen = running ?? systemCandidate,
      binary = running?.binary ?? (selectedValid ? selected : chosen?.binary),
      version = binary ? await versionOf(binary) : chosen?.version;
    return {
      available: Boolean(chosen),
      running: Boolean(running),
      port: 80,
      pid: running?.pid,
      binary,
      defaultBinary: systemCandidate?.binary,
      selectedBinary: selectedValid ? selected : chosen?.binary,
      prefix: chosen?.prefix,
      configPath: chosen?.configPath,
      version,
      candidates,
      message: chosen
        ? undefined
        : "没有找到可用的系统 Nginx 安装",
    };
  }
  async setBinary(input: string) {
    const state = await this.state(),
      binary = path.resolve(input);
    assert(
      state.prefix && state.configPath,
      "NGINX_NOT_FOUND",
      "没有找到系统 Nginx 安装目录",
    );
    assert(
      await this.binaryExists(binary),
      "INVALID_BINARY",
      "选择的 Nginx 二进制不存在",
    );
    const tested = await run(
      binary,
      [...commandArgs(state.prefix, state.configPath), "-t"],
      { cwd: state.prefix },
    );
    assert(
      tested.code === 0,
      "CONFIG_TEST_FAILED",
      tested.stderr || tested.stdout,
    );
    const wasRunning = state.running,
      previous = this.selectedBinary(),
      fallback = previous ?? state.defaultBinary ?? state.binary!;
    if (wasRunning) await this.stop();
    this.store.put("setting", { id: "systemNginxBinary", binary });
    try {
      if (wasRunning) await this.start();
      return this.state();
    } catch (error) {
      this.store.put("setting", {
        id: "systemNginxBinary",
        binary: fallback,
      });
      if (wasRunning) await this.start().catch(() => undefined);
      throw error;
    }
  }
  async configText() {
    const state = await this.state();
    assert(
      state.configPath,
      "NGINX_NOT_FOUND",
      "没有找到系统 Nginx 配置文件",
    );
    return {
      path: state.configPath,
      content: await readText(state.configPath),
    };
  }
  async saveConfig(content: string) {
    const state = await this.state();
    assert(
      state.binary && state.prefix && state.configPath,
      "NGINX_NOT_FOUND",
      "没有找到系统 Nginx",
    );
    const current = await readText(state.configPath);
    if (current === content)
      return {
        path: state.configPath,
        content,
        reloaded: false,
        backupPath: undefined,
      };
    const backupPath = `${state.configPath}.ngrk-${Date.now()}.bak`;
    await fs.writeFile(backupPath, current, "utf8");
    await atomicWrite(state.configPath, content, 0o644);
    const tested = await run(
      state.binary,
      [...commandArgs(state.prefix, state.configPath), "-t"],
      { cwd: state.prefix },
    );
    if (tested.code !== 0) {
      await atomicWrite(state.configPath, current, 0o644);
      throw new AppError(
        "CONFIG_TEST_FAILED",
        tested.stderr || tested.stdout || "Nginx 配置校验失败",
      );
    }
    let reloaded = false;
    if (state.running) {
      const reload = await run(
        state.binary,
        [...commandArgs(state.prefix, state.configPath), "-s", "reload"],
        { cwd: state.prefix, timeout: 15000 },
      ).catch(() => undefined);
      if (!reload || reload.code !== 0) {
        await atomicWrite(state.configPath, current, 0o644);
        await run(
          state.binary,
          [
            ...commandArgs(state.prefix, state.configPath),
            "-s",
            "reload",
          ],
          { cwd: state.prefix, timeout: 15000 },
        ).catch(() => undefined);
        throw new AppError(
          "RELOAD_FAILED",
          reload?.stderr || reload?.stdout || "Nginx 重载失败，已恢复原配置",
        );
      }
      reloaded = true;
    }
    return {
      path: state.configPath,
      content,
      reloaded,
      backupPath,
    };
  }
  async test() {
    const state = await this.state();
    assert(state.binary && state.configPath, "NGINX_NOT_FOUND", "没有找到系统 Nginx");
    const result = await run(
      state.binary,
      [
        ...commandArgs(state.prefix!, state.configPath),
        "-t",
      ],
      { cwd: state.prefix },
    );
    assert(
      result.code === 0,
      "CONFIG_TEST_FAILED",
      result.stderr || result.stdout,
    );
    return { code: 0, output: result.stderr || result.stdout };
  }
  async start() {
    const state = await this.state();
    assert(state.binary && state.configPath, "NGINX_NOT_FOUND", "没有找到系统 Nginx");
    if (state.running) return state;
    assert(
      await portAvailable(80),
      "PORT_IN_USE",
      `端口 80 已被其他程序占用，无法启动系统 Nginx。`,
      409,
    );
    await this.test();
    const child = spawn(
      state.binary,
      commandArgs(state.prefix!, state.configPath),
      {
        cwd: state.prefix,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      },
    );
    child.on("error", () => undefined);
    child.unref();
    for (let attempt = 0; attempt < 20; attempt++) {
      await sleep(250);
      const owner = await portOwner(80);
      if (owner && /nginx/i.test(owner.name)) return this.state();
    }
    throw new AppError(
      "START_FAILED",
      `系统 Nginx 未成功启动：${await readText(
        path.join(state.prefix!, "logs", "error.log"),
      )}`,
    );
  }
  async stop() {
    const state = await this.state();
    if (!state.running) return state;
    assert(state.binary && state.configPath, "NGINX_NOT_FOUND", "没有找到系统 Nginx");
    await run(
      state.binary,
      [...commandArgs(state.prefix!, state.configPath), "-s", "stop"],
      { cwd: state.prefix, timeout: 15000 },
    ).catch(() => undefined);
    for (let attempt = 0; attempt < 50; attempt++) {
      await sleep(100);
      if (!state.pid || !(await pidAlive(state.pid))) break;
    }
    if (state.pid && (await pidAlive(state.pid))) {
      await terminateTree(state.pid, 3000);
      await sleep(300);
    }
    const next = await this.state();
    if (next.running)
      throw new AppError("STOP_FAILED", "系统 Nginx 未能停止");
    return next;
  }
  async reload() {
    const state = await this.state();
    assert(state.running, "NOT_RUNNING", "系统 Nginx 未运行", 409);
    await this.test();
    const result = await run(
      state.binary!,
      [...commandArgs(state.prefix!, state.configPath!), "-s", "reload"],
      { cwd: state.prefix, timeout: 15000 },
    );
    assert(
      result.code === 0,
      "RELOAD_FAILED",
      result.stderr || result.stdout,
    );
    return this.state();
  }
}
