import type { Plugin, ResolvedConfig } from "vite";
import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";

export default function releaseKit(
  options: { projectId?: string; runtimeRoot?: string } = {},
): Plugin {
  let config: ResolvedConfig,
    failed = false,
    written = false,
    started = 0,
    reported = false,
    runId = "";
  return {
    name: "nginx-release-kit",
    apply: "build",
    configResolved(value) {
      config = value;
    },
    buildStart() {
      failed = false;
      written = false;
      reported = false;
      runId = randomUUID();
      started = Date.now();
    },
    buildEnd(error) {
      if (error) failed = true;
    },
    writeBundle() {
      written = true;
    },
    async closeBundle() {
      if (
        failed ||
        !written ||
        reported ||
        config.build.ssr ||
        config.build.watch ||
        process.env.NGRK_MANAGED_BUILD_ID
      )
        return;
      reported = true;
      const saved = JSON.parse(
        await readFile(path.join(config.root, "ngrk.config.json"), "utf8"),
      );
      const local = JSON.parse(
        await readFile(path.join(config.root, "ngrk.local.json"), "utf8").catch(
          () => "{}",
        ),
      );
      const root =
        options.runtimeRoot ??
        process.env.NGRK_RUNTIME_ROOT ??
        local.runtimeRoot;
      if (!root)
        throw new Error("Nginx Release Kit: 缺少运行目录，请先执行 ngrk init");
      const entry = await stat(
        path.resolve(config.root, config.build.outDir, "index.html"),
      );
      if (entry.mtimeMs < started - 2000)
        throw new Error("Nginx Release Kit: 输出入口不是本次构建产物");
      const auth = JSON.parse(
        await readFile(path.join(root, "credentials.json"), "utf8"),
      );
      const response = await fetch(
        `http://127.0.0.1:${auth.port}/v1/projects/${encodeURIComponent(options.projectId ?? saved.projectId)}/imports`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${auth.token}`,
            "Content-Type": "application/json",
            "Idempotency-Key": `vite-${runId}`,
          },
          body: "{}",
        },
      );
      const payload = (await response.json()) as {
        code?: number;
        msg?: string;
        data?: { id: string };
        id?: string;
      };
      if (!response.ok)
        throw new Error(
          `Nginx Release Kit: ${payload.msg || payload.id || response.statusText}`,
        );
      const job =
        typeof payload.code === "number" && payload.data
          ? payload.data
          : payload;
      console.log(
        `\nRelease Kit 已登记产物收集任务 ${job.id}\n管理台：http://127.0.0.1:3210\n不会自动发布。`,
      );
    },
  };
}
