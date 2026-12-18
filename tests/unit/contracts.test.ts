import { describe, it, expect } from "vitest";
import { projectInput, mountPath } from "@nginx-release-kit/contracts";
import { inside, quoteNginx, nginxPath } from "@nginx-release-kit/platform";
import { compileRoutes } from "@nginx-release-kit/nginx";
import type { Instance, Project, Release } from "@nginx-release-kit/contracts";

describe("路径与共享配置契约", () => {
  it("拒绝不安全的 URL 前缀", () => {
    for (const value of [
      "/app",
      "/../",
      "/app/?x=1",
      "/a\\b/",
      "/%2e%2e/",
      "/a;return/",
    ])
      expect(mountPath.safeParse(value).success, value).toBe(false);
    expect(mountPath.parse("/shop/")).toBe("/shop/");
  });
  it("构建资源 base 与路由前缀不一致时失败", () => {
    expect(
      projectInput.safeParse({
        id: "shop-web",
        name: "shop",
        projectRoot: "/apps/shop",
        storageRoot: "/data",
        instanceId: "x",
        mountPath: "/shop/",
        assetBase: "/",
        routerBase: "/shop/",
      }).success,
    ).toBe(false);
  });
  it("文件系统路径不靠简单字符串前缀判定归属", () => {
    expect(inside("/tmp/app", "/tmp/application")).toBe(false);
    expect(inside("/tmp/app", "/tmp/app/../secret")).toBe(false);
    expect(inside("/tmp/app", "/tmp/app/dist")).toBe(true);
  });
  it("按平台处理 conf 路径并拒绝指令插入", () => {
    if (process.platform === "win32") {
      expect(nginxPath("D:\\Web Releases\\site")).toBe("D:/Web Releases/site");
      expect(quoteNginx("D:\\Web Releases\\site")).toBe(
        '"D:/Web Releases/site"',
      );
    } else {
      // POSIX 文件名可以合法包含反斜杠，不能静默改写。
      expect(nginxPath("/tmp/a\\b")).toBe("/tmp/a\\b");
    }
    expect(() => quoteNginx('/tmp/x";return 200;')).toThrow();
    expect(() => quoteNginx("/tmp/$prefix")).toThrow();
  });
  it("同一个 server 聚合多个项目，暂停优先覆盖所有项目资源", () => {
    const instance = {
      id: "i",
      name: "test",
      listenAddress: "127.0.0.1",
      port: 18080,
      serverName: "localhost",
    } as Instance;
    const project = {
      id: "shop",
      mountPath: "/shop/",
      staticPrefixes: ["assets/"],
      routerMode: "history",
      storageRoot: "/data",
    } as Project;
    const release = {
      id: "r1",
      directory: "/data/releases/r1",
      artifactHash: "abc",
      files: [{ path: "assets/main-abcdefgh.js", immutable: true }],
    } as Release;
    const result = compileRoutes(instance, [
      { project, release, paused: false },
      {
        project: { ...project, id: "docs", mountPath: "/docs/" },
        release,
        paused: true,
      },
    ]);
    expect(result.config.match(/server \{/g)).toHaveLength(1);
    expect(result.config).toContain("location ^~ /docs/");
    expect(result.config).toContain("try_files $uri =404;");
    expect(result.config).toContain("/shop/index.html");
    expect(
      result.topology.nodes.find((n) => n.id === "route-shop")?.line,
    ).toBeGreaterThan(0);
  });
});
