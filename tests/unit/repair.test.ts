import { afterEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "@nginx-release-kit/db";
import { repairStoredPaths } from "@nginx-release-kit/core";
import type {
  Instance,
  Preview,
  Project,
  QuickSite,
} from "@nginx-release-kit/contracts";

const roots: string[] = [];
async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ngrk-repair-"));
  roots.push(root);
  const workspaceRoot = path.join(root, "workspace"),
    runtimeRoot = path.join(workspaceRoot, ".runtime");
  await fs.mkdir(path.join(runtimeRoot, "state"), { recursive: true });
  return {
    root,
    workspaceRoot,
    runtimeRoot,
    store: new Store(path.join(runtimeRoot, "state")),
  };
}
afterEach(async () => {
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

describe("repairStoredPaths", () => {
  it("rebases every generated path after the workspace moves", async () => {
    const { root, workspaceRoot, runtimeRoot, store } = await setup();
    const oldWorkspace = path.join(root, "old", "nginx-release-kit"),
      oldRuntime = path.join(oldWorkspace, ".runtime");
    const site: QuickSite = {
      id: "company",
      createdAt: new Date().toISOString(),
      name: "company",
      projectRoot: path.join(oldWorkspace, "examples", "company"),
      targetRoot: path.join(root, "publish"),
      mountPath: "/company/",
      port: 80,
      listenAddress: "0.0.0.0",
      lanIp: "127.0.0.1",
      nginxBinary: path.join(oldWorkspace, ".tools", "nginx", "nginx.exe"),
      prefix: path.join(oldRuntime, "quick", "nginx", "company"),
      configPath: path.join(oldRuntime, "quick", "nginx", "company", "nginx.conf"),
      activeConfigPath: path.join(
        oldRuntime,
        "quick",
        "nginx",
        "company",
        "active.conf",
      ),
      url: "http://127.0.0.1/company/",
      state: "ready",
      updatedAt: new Date().toISOString(),
    };
    store.put("quickSite", site);

    const instance: Instance = {
      id: "nginx-test",
      createdAt: new Date().toISOString(),
      name: "test",
      binary: path.join(oldWorkspace, ".tools", "nginx", "nginx.exe"),
      storageRoot: path.join(oldRuntime, "storage"),
      listenAddress: "127.0.0.1",
      port: 8080,
      serverName: "localhost",
      prefix: path.join(oldRuntime, "nginx", "nginx-test"),
      revision: 0,
      generation: "initial",
      configHash: "hash",
      state: "ready",
    };
    store.put("instance", instance);

    const project: Project = {
      id: "web",
      createdAt: new Date().toISOString(),
      name: "Web",
      projectRoot: path.join(oldWorkspace, "examples", "web"),
      storageRoot: path.join(oldRuntime, "storage"),
      instanceId: "nginx-test",
      outputDir: "dist",
      script: "build",
      packageManager: "pnpm",
      mountPath: "/web/",
      assetBase: "/web/",
      routerBase: "/web/",
      routerMode: "history",
      navigationPaths: [],
      staticPrefixes: ["assets/"],
      keepLast: 5,
      minAgeDays: 7,
      revision: 1,
      paused: false,
    };
    store.put("project", project);

    const preview: Preview = {
      id: "preview-1",
      createdAt: new Date().toISOString(),
      projectId: "web",
      releaseId: "rel-1",
      prefix: path.join(oldRuntime, "previews", "preview-1"),
      port: 9000,
      address: "127.0.0.1",
      expiresAt: new Date().toISOString(),
      state: "active",
      urls: ["http://127.0.0.1:9000/web/"],
    };
    store.put("preview", preview);

    try {
      const report = repairStoredPaths(store, workspaceRoot, runtimeRoot);
      expect(report.movedFrom).toContain(path.resolve(oldWorkspace));
      expect(report.rewritten).toBeGreaterThanOrEqual(10);

      const repairedSite = store.get<QuickSite>("quickSite", "company")!;
      expect(repairedSite.prefix).toBe(
        path.join(runtimeRoot, "quick", "nginx", "company"),
      );
      expect(repairedSite.projectRoot).toBe(
        path.join(workspaceRoot, "examples", "company"),
      );
      expect(repairedSite.nginxBinary).toBe(
        path.join(workspaceRoot, ".tools", "nginx", "nginx.exe"),
      );

      expect(store.get<Instance>("instance", "nginx-test")!.prefix).toBe(
        path.join(runtimeRoot, "nginx", "nginx-test"),
      );
      expect(store.get<Project>("project", "web")!.projectRoot).toBe(
        path.join(workspaceRoot, "examples", "web"),
      );
      expect(store.get<Preview>("preview", "preview-1")!.state).toBe(
        "stopped",
      );
    } finally {
      store.close();
    }
  });

  it("leaves paths that already point at the current workspace alone", async () => {
    const { workspaceRoot, runtimeRoot, store } = await setup();
    const instance: Instance = {
      id: "nginx-here",
      createdAt: new Date().toISOString(),
      name: "here",
      binary: process.execPath,
      storageRoot: path.join(runtimeRoot, "storage"),
      listenAddress: "127.0.0.1",
      port: 8080,
      serverName: "localhost",
      prefix: path.join(runtimeRoot, "nginx", "nginx-here"),
      revision: 0,
      generation: "initial",
      configHash: "hash",
      state: "ready",
    };
    store.put("instance", instance);
    try {
      const report = repairStoredPaths(store, workspaceRoot, runtimeRoot);
      expect(report.rewritten).toBe(0);
      expect(store.get<Instance>("instance", "nginx-here")!.prefix).toBe(
        instance.prefix,
      );
    } finally {
      store.close();
    }
  });
});
