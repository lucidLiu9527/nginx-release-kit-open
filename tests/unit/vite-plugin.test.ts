import { it, expect, afterEach, vi } from "vitest";
import path from "node:path";
import os from "node:os";
import { promises as fs } from "node:fs";
import releaseKit from "../../packages/vite-plugin/src/index";
type Hooks = {
  configResolved(v: unknown): void;
  buildStart(): void;
  buildEnd(error?: Error): void;
  writeBundle(): void;
  closeBundle(): Promise<void>;
};
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    if (!path.basename(root).startsWith("ngrk-plugin-"))
      throw new Error("unsafe cleanup");
    await fs.rm(root, { recursive: true, force: true });
  }
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ngrk-plugin-"));
  roots.push(root);
  await fs.mkdir(path.join(root, "dist"));
  await fs.writeFile(path.join(root, "dist/index.html"), "<html/>");
  await fs.writeFile(
    path.join(root, "ngrk.config.json"),
    JSON.stringify({ projectId: "test-web" }),
  );
  await fs.writeFile(
    path.join(root, "credentials.json"),
    JSON.stringify({ token: "private-test-token", port: 4317 }),
  );
  const plugin = releaseKit({ runtimeRoot: root }) as unknown as Hooks;
  plugin.configResolved({
    root,
    build: { outDir: "dist", ssr: false, watch: false },
  });
  plugin.buildStart();
  return plugin;
}
it("成功的客户端构建只登记一次收集任务，不自动发布", async () => {
  const plugin = await fixture(),
    fetcher = vi.fn(async (_input: string, _init?: RequestInit) =>
      Response.json({ id: "job-test" }),
    );
  vi.stubGlobal("fetch", fetcher);
  plugin.buildEnd();
  plugin.writeBundle();
  await plugin.closeBundle();
  await plugin.closeBundle();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0][0]).toContain("/imports");
});
it("构建失败和包装 CLI 管理的构建不重复收集", async () => {
  const plugin = await fixture(),
    fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  plugin.buildEnd(new Error("failed"));
  plugin.writeBundle();
  await plugin.closeBundle();
  expect(fetcher).not.toHaveBeenCalled();
  plugin.buildStart();
  plugin.writeBundle();
  vi.stubEnv("NGRK_MANAGED_BUILD_ID", "job-managed");
  await plugin.closeBundle();
  expect(fetcher).not.toHaveBeenCalled();
});
