import path from "node:path";
import { promises as fs } from "node:fs";
import {
  assert,
  type Project,
  type Release,
  type FileEntry,
} from "@nginx-release-kit/contracts";
import {
  hash,
  inside,
  now,
  uid,
  safeDirectory,
  atomicWrite,
} from "@nginx-release-kit/platform";

const sensitive = /^(?:\.env(?:\..*)?|\.git|\.ssh|.*\.(?:pem|key|p12|pfx))$/i;
const reservedWindows = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
export const artifactHash = (files: FileEntry[]) =>
  hash(
    JSON.stringify(files.map(({ path: p, size, sha256 }) => [p, size, sha256])),
  );
export const webDirectory = (release: Release) =>
  path.join(release.directory, "www", release.mountPath.slice(1));

async function enumerate(root: string) {
  const list: FileEntry[] = [],
    seen = new Set<string>();
  let total = 0;
  async function visit(folder: string, prefix = ""): Promise<void> {
    for (const item of await fs.readdir(folder, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      assert(
        !sensitive.test(item.name),
        "SENSITIVE_ARTIFACT",
        `产物包含敏感文件：${rel}`,
      );
      assert(
        !/[<>:"\\|?*\x00-\x1f]/.test(item.name) &&
          !/[. ]$/.test(item.name) &&
          !reservedWindows.test(item.name),
        "INVALID_ARTIFACT_PATH",
        `跨平台不兼容文件名：${rel}`,
      );
      assert(
        rel !== "__ngrk_probe.json",
        "RESERVED_PATH",
        "应用占用了工具探测路径 __ngrk_probe.json",
      );
      const target = path.join(folder, item.name),
        stat = await fs.lstat(target);
      assert(
        !stat.isSymbolicLink(),
        "PATH_OUTSIDE_ROOT",
        `产物不能包含符号链接：${rel}`,
      );
      const folded = rel.toLowerCase();
      assert(
        !seen.has(folded),
        "ARTIFACT_CASE_COLLISION",
        `文件名大小写冲突：${rel}`,
      );
      seen.add(folded);
      if (stat.isDirectory()) await visit(target, rel);
      else {
        assert(stat.isFile(), "INVALID_ARTIFACT", `不支持的文件类型：${rel}`);
        total += stat.size;
        assert(
          total <= 2_000_000_000 && list.length < 50_000,
          "ARTIFACT_TOO_LARGE",
          "首版产物限制为 2GB / 50000 个文件",
        );
        const data = await fs.readFile(target);
        list.push({
          path: rel,
          size: data.length,
          sha256: hash(data),
          immutable:
            /[.-][a-zA-Z0-9_-]{8,}\.(?:m?js|css|png|jpg|jpeg|svg|webp|woff2?|wasm)$/.test(
              item.name,
            ),
        });
      }
    }
  }
  await visit(root);
  return list.sort((a, b) => a.path.localeCompare(b.path, "en"));
}
export async function collectArtifact(
  project: Project,
  buildId: string,
  source: Release["source"],
): Promise<Release> {
  const sourcePath = path.resolve(project.projectRoot, project.outputDir);
  assert(
    inside(project.projectRoot, sourcePath) &&
      sourcePath !== project.projectRoot,
    "PATH_OUTSIDE_ROOT",
    "输出目录必须位于项目内且不能是项目根目录",
  );
  await safeDirectory(sourcePath);
  assert(
    !inside(sourcePath, project.storageRoot) &&
      !inside(project.storageRoot, sourcePath),
    "PATH_OVERLAP",
    "产物目录与统一存储目录不能互相包含",
  );
  const files = await enumerate(sourcePath);
  assert(
    files.some((f) => f.path === "index.html"),
    "ENTRY_NOT_FOUND",
    "产物缺少 index.html",
  );
  const html = await fs.readFile(path.join(sourcePath, "index.html"), "utf8");
  for (const match of html.matchAll(/(?:src|href)=["'](\/[^"']+)["']/g))
    assert(
      match[1].startsWith(project.mountPath),
      "ASSET_BASE_MISMATCH",
      `资源 URL ${match[1]} 不位于 ${project.mountPath}，请修正构建 base 后重建`,
    );
  const id = uid("rel"),
    projectHome = path.join(project.storageRoot, "projects", project.id),
    staging = path.join(projectHome, "staging", buildId);
  assert(
    !(await fs
      .stat(staging)
      .then(() => true)
      .catch(() => false)),
    "STAGING_CONFLICT",
    "该构建已有 staging 目录",
  );
  const directory = path.join(projectHome, "releases", id),
    dest = path.join(staging, "www", project.mountPath.slice(1));
  await safeDirectory(project.storageRoot);
  await safeDirectory(path.join(projectHome, "staging"), true);
  await fs.mkdir(dest, { recursive: true });
  try {
    for (const f of files) {
      const from = path.join(sourcePath, f.path),
        to = path.join(dest, f.path);
      const stat = await fs.lstat(from);
      assert(
        stat.isFile() && !stat.isSymbolicLink(),
        "ARTIFACT_CHANGED",
        `构建输出发生变化：${f.path}`,
      );
      const content = await fs.readFile(from);
      assert(
        hash(content) === f.sha256,
        "ARTIFACT_CHANGED",
        `收集时文件变化：${f.path}`,
      );
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.writeFile(to, content, { flag: "wx", mode: 0o644 });
    }
    const release: Release = {
      id,
      projectId: project.id,
      buildId,
      directory,
      files,
      artifactHash: artifactHash(files),
      bytes: files.reduce((s, f) => s + f.size, 0),
      projectRevision: project.revision,
      mountPath: project.mountPath,
      source,
      createdAt: now(),
    };
    await atomicWrite(
      path.join(dest, "__ngrk_probe.json"),
      JSON.stringify({ releaseId: id, artifactHash: release.artifactHash }),
      0o644,
    );
    await atomicWrite(
      path.join(staging, "artifact-manifest.json"),
      JSON.stringify(files, null, 2),
    );
    await atomicWrite(
      path.join(staging, "release.json"),
      JSON.stringify(release, null, 2),
    );
    await safeDirectory(path.dirname(directory), true);
    await fs.rename(staging, directory);
    return release;
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
}
export async function verifyArtifact(release: Release) {
  await safeDirectory(release.directory);
  const root = webDirectory(release);
  const actualPaths: string[] = [];
  async function walk(folder: string, prefix = ""): Promise<void> {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      const relative = `${prefix}${entry.name}`,
        absolute = path.join(folder, entry.name),
        stat = await fs.lstat(absolute);
      assert(!stat.isSymbolicLink(), "ARTIFACT_CHANGED", "版本目录出现链接");
      if (stat.isDirectory()) await walk(absolute, `${relative}/`);
      else actualPaths.push(relative);
    }
  }
  await walk(root);
  const expected = new Set([
    ...release.files.map((f) => f.path),
    "__ngrk_probe.json",
  ]);
  assert(
    actualPaths.length === expected.size &&
      actualPaths.every((p) => expected.has(p)),
    "ARTIFACT_CHANGED",
    "版本目录文件清单已改变",
  );
  for (const file of release.files) {
    const data = await fs.readFile(path.join(root, file.path));
    assert(
      hash(data) === file.sha256,
      "ARTIFACT_CHANGED",
      `版本文件被修改：${file.path}`,
    );
  }
  const probe = JSON.parse(
    await fs.readFile(path.join(root, "__ngrk_probe.json"), "utf8"),
  );
  assert(
    probe.releaseId === release.id &&
      probe.artifactHash === release.artifactHash,
    "ARTIFACT_CHANGED",
    "版本探测标记被修改",
  );
}
export async function poolAssets(
  project: Project,
  release: Release,
  onCopied?: (file: FileEntry, destination: string) => void,
) {
  for (const prefix of project.staticPrefixes) {
    const files = release.files.filter((f) => f.path.startsWith(prefix));
    if (!files.length || !files.every((f) => f.immutable)) continue;
    for (const file of files) {
      const destination = path.join(
        project.storageRoot,
        "projects",
        project.id,
        "shared",
        "www",
        project.mountPath.slice(1),
        file.path,
      );
      await safeDirectory(path.dirname(destination), true);
      const existing = await fs.lstat(destination).catch((error) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      assert(
        !existing || (existing.isFile() && !existing.isSymbolicLink()),
        "PATH_OUTSIDE_ROOT",
        "资源池文件不能为链接或特殊文件",
      );
      if (!existing)
        await atomicWrite(
          destination,
          await fs.readFile(path.join(webDirectory(release), file.path)),
          0o644,
        );
      assert(
        hash(await fs.readFile(destination)) === file.sha256,
        "ASSET_URL_COLLISION",
        `不可变资源 URL 内容冲突：${file.path}`,
      );
      onCopied?.(file, destination);
    }
  }
}
