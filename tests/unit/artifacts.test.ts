import { describe, it, expect, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { collectArtifact, verifyArtifact } from "@nginx-release-kit/core";
import type { Project } from "@nginx-release-kit/contracts";
const roots: string[] = [];
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ngrk-artifact-"));
  roots.push(root);
  const projectRoot = path.join(root, "source"),
    dist = path.join(projectRoot, "dist"),
    storageRoot = path.join(root, "storage");
  await fs.mkdir(dist, { recursive: true });
  await fs.mkdir(storageRoot);
  const project = {
    id: "test-web",
    projectRoot,
    storageRoot,
    outputDir: "dist",
    mountPath: "/app/",
    revision: 1,
  } as Project;
  await fs.writeFile(
    path.join(dist, "index.html"),
    "<html><h1>one</h1></html>",
  );
  return { root, dist, project };
}
afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (!path.basename(root).startsWith("ngrk-artifact-"))
      throw new Error("unsafe cleanup");
    await fs.rm(root, { recursive: true, force: true });
  }
});
describe("不可变产物边界", () => {
  it("收集的是独立副本，原 dist 变化不影响 Release", async () => {
    const { dist, project } = await fixture();
    const release = await collectArtifact(project, "build-one", "import");
    await fs.writeFile(path.join(dist, "index.html"), "new source");
    await expect(verifyArtifact(release)).resolves.toBeUndefined();
  });
  it("修改或额外加入版本文件会被检测", async () => {
    const { project } = await fixture();
    const release = await collectArtifact(project, "build-one", "import");
    await fs.writeFile(
      path.join(release.directory, "www/app/unexpected.txt"),
      "unexpected",
    );
    await expect(verifyArtifact(release)).rejects.toThrow("清单");
  });
  it("阻止 .env 与私钥文件进入 Web root", async () => {
    const { dist, project } = await fixture();
    await fs.writeFile(path.join(dist, ".env.production"), "SECRET=private");
    await expect(
      collectArtifact(project, "sensitive", "import"),
    ).rejects.toThrow("敏感");
  });
  it("阻止构建产物跳出项目目录", async () => {
    const { project } = await fixture();
    await expect(
      collectArtifact({ ...project, outputDir: "../" }, "escape", "import"),
    ).rejects.toThrow("输出目录");
  });
  it("绝对资源前缀与挂载路径不符时要求重建", async () => {
    const { dist, project } = await fixture();
    await fs.writeFile(
      path.join(dist, "index.html"),
      '<script src="/assets/main.js"></script>',
    );
    await expect(
      collectArtifact(project, "bad-base", "import"),
    ).rejects.toThrow("修正构建 base");
  });
  it("文件名大小写冲突在兼容大小写敏感系统时被拒绝", async () => {
    const { dist, project } = await fixture();
    await fs.writeFile(path.join(dist, "NAME.txt"), "one");
    if (process.platform !== "win32") {
      await fs.writeFile(path.join(dist, "name.txt"), "two");
      await expect(collectArtifact(project, "case", "import")).rejects.toThrow(
        "大小写",
      );
    } else {
      await expect(
        collectArtifact(project, "case", "import"),
      ).resolves.toBeTruthy();
    }
  });
  it("拒绝经过 junction 或符号链接的产物目录", async () => {
    const { dist, project, root } = await fixture();
    const linked = path.join(project.projectRoot, "linked");
    await fs.symlink(
      dist,
      linked,
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(
      collectArtifact({ ...project, outputDir: "linked" }, "linked", "import"),
    ).rejects.toThrow("链接");
  });
});
