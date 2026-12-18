import { afterEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { QuickDeployer } from "../../apps/worker/src/quick";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

describe("快速部署识别", () => {
  it("识别 Vue + Vite、pnpm 和 dist，并给出平台目标目录", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ngrk-quick-"));
    roots.push(root);
    await fs.mkdir(path.join(root, "dist"), { recursive: true });
    await fs.writeFile(path.join(root, "dist", "index.html"), "<html></html>");
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "company",
        scripts: { build: "vite build" },
        dependencies: { vue: "^3.5.0" },
        devDependencies: { vite: "^8.0.0" },
      }),
    );
    await fs.writeFile(path.join(root, "vite.config.js"), "export default {};");
    await fs.writeFile(
      path.join(root, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'",
    );
    const deployer = new QuickDeployer(
        {
          store: { get: () => undefined },
          runtimeRoot: path.join(root, "runtime"),
        } as never,
        root,
      ),
      detection = await deployer.detect(root, "company");
    expect(detection).toMatchObject({
      name: "company",
      framework: "Vue + Vite",
      packageManager: "pnpm",
      buildScript: "build",
      outputDir: "dist",
    });
    expect(path.isAbsolute(detection.defaultTarget)).toBe(true);
    expect(detection.defaultTarget.endsWith("company")).toBe(true);
    expect(detection.port).toBeGreaterThanOrEqual(80);
    const defaults = await deployer.defaults(root, "company");
    expect(defaults.detection?.projectRoot).toBe(root);
    expect(defaults.defaultTarget).toBe(detection.defaultTarget);
  }, 20000);
});
