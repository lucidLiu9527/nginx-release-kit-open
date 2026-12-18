import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import https from "node:https";
import path from "node:path";
import { AppError, assert } from "@nginx-release-kit/contracts";
import { discoverNginx, run } from "@nginx-release-kit/platform";

type SettingStore = {
  get<T>(kind: string, id: string): T | undefined;
  put<T extends { id: string }>(kind: string, value: T): T;
};

export type NginxVersionEntry = {
  id: string;
  version: string;
  binary: string;
  directory: string;
  source: "managed" | "system";
};

export type NginxVersionsState = {
  directory: string;
  versions: NginxVersionEntry[];
};

function httpsGet(url: string, timeout = 30000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const request = https.get(
      url,
      { headers: { "User-Agent": "nginx-release-kit" } },
      (response) => {
        if (
          response.statusCode &&
          response.statusCode >= 300 &&
          response.statusCode < 400 &&
          response.headers.location
        ) {
          response.resume();
          httpsGet(
            new URL(response.headers.location, url).toString(),
            timeout,
          ).then(resolve, reject);
          return;
        }
        if (response.statusCode !== 200) {
          response.resume();
          reject(
            new Error(`下载失败：HTTP ${response.statusCode ?? "unknown"}`),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 60_000_000) {
            request.destroy(new Error("下载内容过大"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => resolve(Buffer.concat(chunks)));
        response.on("error", reject);
      },
    );
    request.setTimeout(timeout, () =>
      request.destroy(new Error("下载超时")),
    );
    request.on("error", reject);
  });
}
function compareVersion(a: string, b: string) {
  const left = a.split(".").map(Number),
    right = b.split(".").map(Number);
  for (let index = 0; index < 3; index++)
    if ((left[index] ?? 0) !== (right[index] ?? 0))
      return (right[index] ?? 0) - (left[index] ?? 0);
  return 0;
}
const metadataFile = "ngrk-version.json";
const binaryLayouts = [
  "nginx.exe",
  "sbin/nginx",
  "nginx",
  "usr/sbin/nginx",
  "nginx-root/usr/sbin/nginx",
];

async function isFile(file: string) {
  return fs
    .stat(file)
    .then((stat) => stat.isFile())
    .catch(() => false);
}
async function isDirectory(directory: string) {
  return fs
    .stat(directory)
    .then((stat) => stat.isDirectory())
    .catch(() => false);
}
async function findBinary(directory: string) {
  for (const layout of binaryLayouts) {
    const candidate = path.join(directory, layout);
    if (await isFile(candidate)) return candidate;
  }
  return undefined;
}
async function detectVersion(binary: string) {
  const result = await run(binary, ["-v"], { timeout: 8000 }).catch(
    () => undefined,
  );
  if (!result) return "unknown";
  const text = `${result.stdout}\n${result.stderr}`,
    match = text.match(/nginx\/([\w.-]+)/i);
  return match?.[1] ?? "unknown";
}
function entryId(kind: string, value: string) {
  return `${kind}-${createHash("sha256").update(value).digest("hex").slice(0, 10)}`;
}

export class NginxVersionManager {
  constructor(
    private readonly runtimeRoot: string,
    private readonly workspaceRoot: string,
    private readonly store: SettingStore,
  ) {}
  async directory() {
    return (
      this.store.get<{ id: string; directory: string }>(
        "setting",
        "nginxVersions",
      )?.directory ?? path.join(this.runtimeRoot, "nginx-versions")
    );
  }
  async state(): Promise<NginxVersionsState> {
    const directory = await this.directory();
    await fs.mkdir(directory, { recursive: true }).catch(() => undefined);
    const versions: NginxVersionEntry[] = [];
    for (const item of await fs
      .readdir(directory, { withFileTypes: true })
      .catch(() => [])) {
      if (!item.isDirectory()) continue;
      const folder = path.join(directory, item.name),
        binary = await findBinary(folder),
        metadata = await fs
          .readFile(path.join(folder, metadataFile), "utf8")
          .then(
            (text) =>
              JSON.parse(text) as { version?: string; source?: string },
          )
          .catch(() => undefined);
      if (!binary) continue;
      versions.push({
        id: item.name,
        version: metadata?.version ?? (await detectVersion(binary)),
        binary,
        directory: folder,
        source: "managed",
      });
    }
    for (const binary of await discoverNginx(this.workspaceRoot)) {
      if (versions.some((entry) => entry.binary === binary)) continue;
      versions.push({
        id: entryId("system", binary),
        version: await detectVersion(binary),
        binary,
        directory: path.dirname(binary),
        source: "system",
      });
    }
    versions.sort((a, b) =>
      `${a.version}-${a.source}`.localeCompare(`${b.version}-${b.source}`),
    );
    return { directory, versions };
  }
  async setDirectory(input: string) {
    assert(
      path.isAbsolute(input),
      "INVALID_PATH",
      "Nginx 版本目录必须是绝对路径",
    );
    const directory = path.resolve(input);
    assert(
      directory !== path.parse(directory).root,
      "INVALID_PATH",
      "Nginx 版本目录不能是磁盘根目录",
    );
    await fs.mkdir(directory, { recursive: true });
    this.store.put("setting", { id: "nginxVersions", directory });
    return this.state();
  }
  async import(sourceInput: string) {
    const source = path.resolve(sourceInput);
    assert(
      (await isDirectory(source)) || (await isFile(source)),
      "NOT_FOUND",
      `Nginx 路径不存在：${source}`,
    );
    const sourceDirectory = (await isDirectory(source))
        ? source
        : path.dirname(source),
      sourceBinary = (await isFile(source))
        ? source
        : await findBinary(sourceDirectory);
    assert(
      sourceBinary,
      "NGINX_NOT_FOUND",
      `在 ${sourceDirectory} 中没有找到 nginx 可执行文件`,
    );
    const version = await detectVersion(sourceBinary),
      safeVersion = version.replace(/[^a-zA-Z0-9._-]+/g, "-"),
      directory = await this.directory();
    await fs.mkdir(directory, { recursive: true });
    let target = path.join(directory, `nginx-${safeVersion}`),
      suffix = 1;
    while (await isDirectory(target)) {
      const existingBinary = await findBinary(target);
      if (existingBinary && (await detectVersion(existingBinary)) === version)
        return this.entryFor(target, version);
      target = path.join(
        directory,
        `nginx-${safeVersion}-${suffix++}`,
      );
    }
    await fs.cp(sourceDirectory, target, {
      recursive: true,
      filter: (file) =>
        !["logs", "temp"].includes(path.basename(file)) ||
        file === sourceDirectory,
    });
    await fs.writeFile(
      path.join(target, metadataFile),
      JSON.stringify(
        {
          version,
          source: sourceDirectory,
          importedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      "utf8",
    );
    return this.entryFor(target, version);
  }
  private async entryFor(
    directory: string,
    version: string,
  ): Promise<NginxVersionEntry> {
    const binary = await findBinary(directory);
    if (!binary)
      throw new AppError("NGINX_NOT_FOUND", "导入后没有找到 Nginx 可执行文件");
    return {
      id: path.basename(directory),
      version,
      binary,
      directory,
      source: "managed",
    };
  }
  async remoteVersions() {
    const page = (await httpsGet("https://nginx.org/download/", 20000)).toString(
        "utf8",
      ),
      versions = [
        ...new Set(
          [...page.matchAll(/nginx-(\d+\.\d+\.\d+)\.tar\.gz/g)].map(
            (match) => match[1],
          ),
        ),
      ].sort(compareVersion);
    return {
      platform: process.platform,
      versions: versions.slice(0, 30),
    };
  }
  async downloadOfficial(version: string) {
    assert(
      /^\d+\.\d+\.\d+$/.test(version),
      "INVALID_VERSION",
      "Nginx 版本号格式不正确",
    );
    assert(
      process.platform === "win32",
      "DOWNLOAD_UNSUPPORTED",
      "官方 Windows 便携压缩包可以自动导入；Linux 请使用系统包或自行编译",
      501,
    );
    const directory = await this.directory(),
      target = path.join(directory, `nginx-${version}`);
    await fs.mkdir(directory, { recursive: true });
    if (await isDirectory(target)) return this.entryFor(target, version);
    const zip = await httpsGet(
        `https://nginx.org/download/nginx-${version}.zip`,
        120000,
      ),
      temp = path.join(directory, `.download-${version}-${Date.now()}.zip`),
      extract = path.join(directory, `.extract-${version}-${Date.now()}`),
      literal = (value: string) => value.replace(/'/g, "''");
    try {
      await fs.writeFile(temp, zip);
      await fs.mkdir(extract, { recursive: true });
      const result = await run(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Expand-Archive -LiteralPath '${literal(temp)}' -DestinationPath '${literal(extract)}' -Force`,
        ],
        { timeout: 120000 },
      );
      assert(
        result.code === 0,
        "DOWNLOAD_FAILED",
        result.stderr || "解压 Nginx 压缩包失败",
      );
      const folders = await fs.readdir(extract, { withFileTypes: true }),
        root = folders.find((item) => item.isDirectory())
          ? path.join(
              extract,
              folders.find((item) => item.isDirectory())!.name,
            )
          : extract;
      await fs.rename(root, target);
      await fs.writeFile(
        path.join(target, metadataFile),
        JSON.stringify(
          {
            version,
            source: `https://nginx.org/download/nginx-${version}.zip`,
            importedAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        "utf8",
      );
      return this.entryFor(target, version);
    } finally {
      await fs.rm(temp, { force: true }).catch(() => undefined);
      await fs
        .rm(extract, { recursive: true, force: true })
        .catch(() => undefined);
    }
  }
  async remove(id: string) {
    const directory = await this.directory(),
      target = path.join(directory, id);
    assert(
      target.startsWith(directory + path.sep),
      "INVALID_PATH",
      "版本目录越界",
    );
    assert(
      await isDirectory(target),
      "NOT_FOUND",
      `Nginx 版本 ${id} 不存在`,
      404,
    );
    await fs.rm(target, { recursive: true, force: true });
    return { id };
  }
}
