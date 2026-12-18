import { afterEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  inferOutputDir,
  prefixRootAssetText,
  toolBase,
  withPublishBase,
} from "@nginx-release-kit/core";
import { QuickDeployer } from "../../apps/worker/src/quick";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

async function temp() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ngrk-out-"));
  roots.push(root);
  return root;
}

describe("产物目录识别", () => {
  it("Vite 读取 build.outDir，不使用旁边的 dist", async () => {
    const root = await temp();
    await fs.mkdir(path.join(root, "dist"), { recursive: true });
    await fs.writeFile(path.join(root, "dist", "index.html"), "<html></html>");
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { build: "vite build" } }),
    );
    await fs.writeFile(
      path.join(root, "vite.config.ts"),
      "export default { build: { outDir: 'site' }, plugins: [] }",
    );
    await expect(inferOutputDir(root)).resolves.toMatchObject({
      outputDir: "site",
      kind: "vite",
      confident: true,
    });
  });

  it("Vue CLI 读取 outputDir，即使 dist 里已有 index.html", async () => {
    const root = await temp();
    await fs.mkdir(path.join(root, "dist"), { recursive: true });
    await fs.writeFile(path.join(root, "dist", "index.html"), "<html></html>");
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { build: "vue-cli-service build" } }),
    );
    await fs.writeFile(
      path.join(root, "vue.config.js"),
      "module.exports = { outputDir: 'www' }",
    );
    await expect(inferOutputDir(root)).resolves.toMatchObject({
      outputDir: "www",
      kind: "vue-cli",
    });
  });

  it("Create React App 使用 build，即使存在 dist", async () => {
    const root = await temp();
    await fs.mkdir(path.join(root, "dist"), { recursive: true });
    await fs.writeFile(path.join(root, "dist", "index.html"), "<html></html>");
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        scripts: { build: "react-scripts build" },
        dependencies: { "react-scripts": "5.0.0" },
      }),
    );
    await expect(inferOutputDir(root)).resolves.toMatchObject({
      outputDir: "build",
      kind: "cra",
    });
  });

  it("Next.js 在构建前就使用 out，而不是 dist", async () => {
    const root = await temp();
    await fs.mkdir(path.join(root, "dist"), { recursive: true });
    await fs.writeFile(path.join(root, "dist", "index.html"), "<html></html>");
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        scripts: { build: "next build" },
        dependencies: { next: "16.0.0" },
      }),
    );
    await expect(inferOutputDir(root)).resolves.toMatchObject({
      outputDir: "out",
      kind: "next",
    });
    const deployer = new QuickDeployer(
      { store: { get: () => undefined }, runtimeRoot: root } as never,
      root,
    );
    await expect(deployer.detect(root, "story", "dist")).resolves.toMatchObject(
      { outputDir: "out", framework: "Next.js" },
    );
  });
});

describe("构建配置临时补丁", () => {
  it("子路径使用相对 base，根路径使用 /", () => {
    expect(toolBase("/flower-website")).toBe("./");
    expect(toolBase("/flower-website/")).toBe("./");
    expect(toolBase("/")).toBe("/");
  });

  it("改写 webpack.config.js 的 publicPath 后恢复原文件", async () => {
    const root = await temp();
    const source = "module.exports = { output: { filename: 'app.js' } };\n";
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { build: "webpack" } }),
    );
    await fs.writeFile(path.join(root, "webpack.config.js"), source);
    let during = "";
    await withPublishBase(root, "/flower-website", "build", async () => {
      during = await fs.readFile(path.join(root, "webpack.config.js"), "utf8");
      return 1;
    });
    expect(during).toContain("publicPath");
    expect(during).toContain("NGRK_TOOL_BASE");
    expect(await fs.readFile(path.join(root, "webpack.config.js"), "utf8")).toBe(
      source,
    );
  });

  it("给 Vite 补 base 时保留原配置，构建后恢复", async () => {
    const root = await temp();
    const original =
      "export default { plugins: ['keep'], server: { port: 9 }, base: '/' }";
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { build: "vite build" } }),
    );
    await fs.writeFile(path.join(root, "vite.config.js"), original);
    let wrapper = "";
    await withPublishBase(root, "/love-story", "build", async () => {
      wrapper = await fs.readFile(path.join(root, "vite.config.mjs"), "utf8");
      return 1;
    });
    expect(wrapper).toContain("...user");
    expect(wrapper).toContain("NGRK_TOOL_BASE");
    expect(wrapper).toContain("ngrk-vite-config.original.js");
    expect(await fs.readFile(path.join(root, "vite.config.js"), "utf8")).toBe(
      original,
    );
    await expect(
      fs.stat(path.join(root, "vite.config.mjs")),
    ).rejects.toThrow();
  });

  it("Next 静态导出临时标明 sitemap 可静态生成，结束后恢复原文件", async () => {
    const root = await temp();
    const source = "export default function sitemap() {\n  return [];\n}\n";
    const robots = 'export const dynamic = "force-static";\nexport default function robots() {\n  return {};\n}\n';
    await fs.mkdir(path.join(root, "app"), { recursive: true });
    await fs.writeFile(path.join(root, "app", "sitemap.ts"), source);
    await fs.writeFile(path.join(root, "app", "robots.ts"), robots);
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        scripts: { build: "next build" },
        dependencies: { next: "16.0.0" },
      }),
    );
    let during = "";
    await withPublishBase(root, "/flower-website", "build", async () => {
      during = await fs.readFile(path.join(root, "app", "sitemap.ts"), "utf8");
      return 1;
    });
    expect(during).toContain('export const dynamic = "force-static"');
    expect(await fs.readFile(path.join(root, "app", "sitemap.ts"), "utf8")).toBe(
      source,
    );
    expect(await fs.readFile(path.join(root, "app", "robots.ts"), "utf8")).toBe(
      robots,
    );
    await expect(fs.stat(path.join(root, "next.config.mjs"))).rejects.toThrow();
  });

  it("根路径静态资源补到挂载路径下，已带前缀和协议相对地址保持不变", () => {
    const source = [
      '<img src="/assets/hero-book.png">',
      "url(/assets/bg.png)",
      '"/love-story/assets/hero-book.png"',
      '"//cdn.example/a.png"',
      '"/_next/image?url=%2Fassets%2Fa.png"',
    ].join("\n");
    const text = prefixRootAssetText(source, "/love-story");
    expect(text).toContain('src="/love-story/assets/hero-book.png"');
    expect(text).toContain("url(/love-story/assets/bg.png)");
    expect(text).toContain('"//cdn.example/a.png"');
    expect(text).not.toContain("/love-story/love-story/");
    expect(text).toContain('"/_next/image?url=');
  });
});
