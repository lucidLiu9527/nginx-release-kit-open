import { test, expect, type Page } from "@playwright/test";
import { readFile, mkdir, writeFile, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import { createHash } from "node:crypto";
import {
  readWorkerJson,
  type Instance,
  type Job,
  type Plan,
} from "@nginx-release-kit/contracts";
async function closeRunModal(page: Page, timeout = 90000) {
  const modal = page.locator("dialog.wiz-modal[open]");
  const close = modal.getByRole("button", { name: "关闭", exact: true });
  await expect(close).toBeEnabled({ timeout });
  await close.click();
  await expect(modal).toHaveCount(0);
}
test.afterAll(async () => {
  const root = process.env.NGRK_E2E_RUNTIME_ROOT;
  if (!root) return;
  try {
    const auth = JSON.parse(
      await readFile(path.join(root, "credentials.json"), "utf8"),
    );
    const authHeaders = { Authorization: `Bearer ${auth.token}` };
    const headers = { ...authHeaders, "Content-Type": "application/json" };
    const origin = `http://127.0.0.1:${auth.port}/v1`;
    const state = readWorkerJson<{
      previews: { id: string; state: string }[];
      instances: { id: string; revision: number }[];
    }>(await fetch(`${origin}/state`, { headers }).then((r) => r.json()));
    for (const preview of state.previews.filter(
      (p: { state: string }) => p.state === "active",
    )) {
      const response = await fetch(`${origin}/previews/${preview.id}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      if (!response.ok)
        console.warn(
          `preview cleanup failed: ${response.status} ${await response.text()}`,
        );
    }
    for (const instance of state.instances) {
      const job = await fetch(`${origin}/instances/${instance.id}/actions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: "quit",
          expectedRevision: instance.revision,
        }),
      }).then(async (r) => readWorkerJson<{ id: string }>(await r.json()));
      for (let i = 0; i < 50; i++) {
        const current = await fetch(`${origin}/jobs/${job.id}`, {
          headers,
        }).then(async (r) =>
          readWorkerJson<{ state: string }>(await r.json()),
        );
        if (["succeeded", "failed"].includes(current.state)) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  } catch {
    /* Server teardown is best effort after a failed test. */
  }
});
test("浏览器接入、构建、真实预览、配置审查和发布", async ({
  page,
  context,
}, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const credentials = JSON.parse(
    await readFile(
      path.join(process.env.NGRK_E2E_RUNTIME_ROOT!, "credentials.json"),
      "utf8",
    ),
  );
  await expect
    .poll(async () => {
      try {
        return (await fetch("http://127.0.0.1:4318/health")).status;
      } catch {
        return 0;
      }
    })
    .toBe(200);
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "连接本机部署服务" }),
  ).toBeVisible();
  await page.getByLabel("本机配对码").fill(credentials.pairingCode);
  await page.getByRole("button", { name: "用配对码连接" }).click();
  await expect(
    page.getByRole("heading", { name: "还没有选择目录" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Nginx 实例", exact: false }).click();
  await page
    .getByRole("button", { name: "登记实例", exact: true })
    .click();
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  await page.getByLabel("监听端口").fill(String(port));
  await page.getByRole("button", { name: "校验并登记实例" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.locator(".sidebar .directory-add").click();
  await expect(
    page.getByRole("heading", { name: "接入业务项目" }),
  ).toBeVisible();
  await page
    .getByLabel("项目根目录", { exact: true })
    .fill(path.resolve("examples/react-vite"));
  await page.getByRole("button", { name: "识别", exact: true }).click();
  await expect(page.locator(".detected-chip")).toBeVisible();
  await page.getByLabel("项目名称", { exact: true }).fill("React 验证项目");
  await page.getByLabel("项目 ID", { exact: true }).fill("react-e2e");
  await page.getByLabel("挂载路径", { exact: true }).fill("/react/");
  await page
    .locator(".project-connect-form select")
    .first()
    .selectOption({ index: 1 });
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "接入项目", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "React 验证项目" }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "开始构建第一个版本", exact: true })
    .click();
  await closeRunModal(page);
  await expect(page.locator(".soft-toast")).toContainText("任务完成", {
    timeout: 10000,
  });
  await page.getByRole("tab", { name: "任务记录" }).click();
  await expect(
    page
      .getByRole("log")
      .getByText("产物已就绪，可以预览或生成发布计划", { exact: false }),
  ).toBeVisible({ timeout: 60000 });
  await page.getByRole("tab", { name: "接入项目" }).click();
  await page.getByRole("tab", { name: "发布概览" }).click();
  await page.getByRole("button", { name: "预览新版本", exact: true }).click();
  await closeRunModal(page);
  await expect(page.getByText("预览已启动：", { exact: false })).toBeVisible({
    timeout: 30000,
  });
  const previewUrl = await page
    .locator(".preview-item a")
    .first()
    .getAttribute("href");
  await page.getByRole("button", { name: "显示访问二维码" }).click();
  await expect(page.locator(".qr-area img")).toHaveAttribute(
    "src",
    /^data:image\//,
  );
  const preview = await context.newPage();
  await preview.goto(previewUrl!);
  await expect(
    preview.getByRole("heading", { name: "React 应用已就绪" }),
  ).toBeVisible();
  await preview.getByRole("button", { name: "加载独立页面模块" }).click();
  await expect(preview.locator("output")).toHaveText(
    "React 懒加载模块访问成功",
  );
  await preview.getByRole("link", { name: "验证深层路由刷新" }).click();
  await preview.reload();
  await expect(
    preview.getByRole("heading", { name: "React 应用已就绪" }),
  ).toBeVisible();
  await preview.close();
  await page.getByRole("button", { name: "生成发布计划", exact: true }).click();
  await closeRunModal(page);
  await expect(
    page.getByRole("heading", { name: "确认发布", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".flow-canvas .react-flow__node")).toHaveCount(5);
  await page.getByLabel("推演访问路径").fill("/react/orders/42");
  await page.getByRole("button", { name: "查看映射", exact: true }).click();
  await expect(page.locator(".path-trace output")).toContainText("fallback");
  await Promise.all([
    page.waitForResponse(
      (r) => r.url().endsWith("/plans") && r.request().method() === "POST",
    ),
    page.getByLabel("生成计划时，允许启动已停止的目标实例").check(),
  ]);
  await closeRunModal(page);
  await expect(
    page.getByText("此计划已授权在实例停止时启动它。"),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("release-review.png"),
    fullPage: true,
  });
  await page.getByLabel("我已核对版本、访问路径和配置变更").check();
  await page.getByRole("button", { name: "确认发布", exact: true }).click();
  await closeRunModal(page);
  await expect(page.locator(".soft-toast")).toContainText("任务完成", {
    timeout: 10000,
  });
  await page.getByRole("tab", { name: "任务记录" }).click();
  await expect(
    page
      .getByRole("log")
      .getByText("发布完成，访问证据已记录", { exact: false }),
  ).toBeVisible({ timeout: 45000 });
  const publishedJob = await page.locator(".jobs-detail-head code").textContent();
  await page.reload();
  await page
    .locator(".project-shortcut")
    .filter({ hasText: "React 验证项目" })
    .click();
  await page.getByRole("tab", { name: "任务记录" }).click();
  await page.getByLabel("选择任务").selectOption(publishedJob!);
  await expect(
    page
      .getByRole("log")
      .getByText("发布完成，访问证据已记录", { exact: false }),
  ).toHaveCount(1);
  await page.getByRole("tab", { name: "接入项目" }).click();
  await page.getByRole("tab", { name: "发布概览" }).click();
  await expect(page.locator(".site-url")).toBeVisible();
  const live = await context.newPage();
  await live.goto(`http://127.0.0.1:${port}/react/`);
  await expect(
    live.getByRole("heading", { name: "React 应用已就绪" }),
  ).toBeVisible();
  await live.close();
  await page.screenshot({
    path: testInfo.outputPath("console-desktop.png"),
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    page.getByRole("heading", { name: "React 验证项目" }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("console-mobile.png"),
    fullPage: true,
  });
  const illegal = await page.request.post("/api/worker/v1/deployments", {
    headers: { Origin: "https://evil.example" },
    data: {},
  });
  expect(illegal.status()).toBe(401);
  expect(errors).toEqual([]);
});

test("Hash 页面刷新及旧页面发布后首次懒加载使用保留的哈希资源", async ({
  page,
}, testInfo) => {
  const credentials = JSON.parse(
    await readFile(
      path.join(process.env.NGRK_E2E_RUNTIME_ROOT!, "credentials.json"),
      "utf8",
    ),
  );
  async function api<T>(route: string, body?: unknown): Promise<T> {
    const response = await fetch(
      `http://127.0.0.1:${credentials.port}/v1${route}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${credentials.token}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    );
    const data = await response.json();
    expect(response.ok, JSON.stringify(data)).toBe(true);
    return readWorkerJson<T>(data);
  }
  async function wait(job: Job) {
    for (let i = 0; i < 150; i++) {
      const current = await api<Job>(`/jobs/${job.id}`);
      if (
        [
          "ready",
          "succeeded",
          "failed",
          "restored",
          "recovery_required",
        ].includes(current.state)
      )
        return current;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("test job timeout");
  }
  const system = await api<{ nginxCandidates: string[] }>("/system"),
    testRoot = testInfo.outputPath("hash-app"),
    projectRoot = path.join(testRoot, "source"),
    assets = path.join(projectRoot, "dist", "assets");
  await mkdir(assets, { recursive: true });
  const port = await new Promise<number>((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const value = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(value));
    });
  });
  const instance = await api<Instance>("/instances", {
      name: "Hash browser evidence",
      binary: system.nginxCandidates[0],
      storageRoot: path.join(testRoot, "storage"),
      port,
    }),
    project = await api<{ id: string }>("/projects", {
      id: "hash-browser",
      name: "Hash browser",
      projectRoot,
      storageRoot: instance.storageRoot,
      instanceId: instance.id,
      mountPath: "/hash/",
      assetBase: "/hash/",
      routerBase: "/hash/",
      routerMode: "hash",
    });
  async function activate(
    releaseId: string,
    operation: "publish" | "rollback" = "publish",
  ) {
    const plan = await api<Plan>(`/releases/${releaseId}/plans`, {
        projectId: project.id,
        operation,
        startIfStopped: true,
      }),
      confirmation = await api<{ id: string }>(
        `/plans/${plan.id}/confirmations`,
        { expectedHash: plan.hash },
      ),
      deployed = await wait(
        await api<Job>("/deployments", {
          planId: plan.id,
          confirmationId: confirmation.id,
        }),
      );
    expect(deployed.state, JSON.stringify(deployed.error)).toBe("succeeded");
  }
  async function publish(version: string) {
    for (const file of await readdir(assets))
      await unlink(path.join(assets, file));
    const digest = (value: string) =>
        createHash("sha256").update(value).digest("hex").slice(0, 10),
      lazy = `export const message = ${JSON.stringify(version)};`,
      lazyName = `lazy-${digest(lazy)}.js`,
      main = `document.querySelector('button').onclick = async () => { const m = await import('./${lazyName}'); document.querySelector('output').textContent = m.message; }; document.querySelector('#route').textContent = location.hash;`,
      mainName = `main-${digest(main)}.js`;
    await writeFile(path.join(assets, lazyName), lazy);
    await writeFile(path.join(assets, mainName), main);
    await writeFile(
      path.join(projectRoot, "dist", "index.html"),
      `<!doctype html><html><body><h1>${version}</h1><p id="route"></p><button>Load old module</button><output></output><script type="module" src="/hash/assets/${mainName}"></script></body></html>`,
    );
    const built = await wait(
      await api<Job>(`/projects/${project.id}/imports`, {}),
    );
    expect(built.state).toBe("ready");
    await activate(built.releaseId!);
    return { lazyName, releaseId: built.releaseId! };
  }
  const first = await publish("one"),
    oldLazy = first.lazyName,
    url = `http://127.0.0.1:${port}/hash/#/orders/42`,
    browserErrors: string[] = [];
  page.on("pageerror", (error) => browserErrors.push(error.message));
  await page.goto(url);
  await page.reload();
  await expect(page.locator("#route")).toHaveText("#/orders/42");
  await expect(page.locator("h1")).toHaveText("one");
  expect(await readdir(assets)).toContain(oldLazy);
  const newLazy = (await publish("two")).lazyName;
  expect(newLazy).not.toBe(oldLazy);
  expect(await readdir(assets)).not.toContain(oldLazy);
  const lazyResponse = page.waitForResponse((response) =>
    response.url().endsWith(oldLazy),
  );
  await page.getByRole("button", { name: "Load old module" }).click();
  expect((await lazyResponse).status()).toBe(200);
  await expect(page.locator("output")).toHaveText("one");
  // The browser may still hold a connection to the previous worker for a
  // short window on Linux. Wait for the new document, then retry the reload.
  await expect
    .poll(
      () =>
        fetch(`http://127.0.0.1:${port}/hash/index.html`, {
          headers: { Connection: "close" },
        }).then((response) => response.text()),
      { timeout: 15000 },
    )
    .toContain("<h1>two</h1>");
  await expect(async () => {
    await page.reload();
    await expect(page.locator("h1")).toHaveText("two");
  }).toPass({ timeout: 15000 });
  // Keep the second page open, roll back, then request its lazy chunk for the first time.
  await activate(first.releaseId, "rollback");
  const newerResponse = page.waitForResponse((response) =>
    response.url().endsWith(newLazy),
  );
  await page.getByRole("button", { name: "Load old module" }).click();
  expect((await newerResponse).status()).toBe(200);
  await expect(page.locator("output")).toHaveText("two");
  await expect
    .poll(
      () =>
        fetch(`http://127.0.0.1:${port}/hash/index.html`, {
          headers: { Connection: "close" },
        }).then((response) => response.text()),
      { timeout: 15000 },
    )
    .toContain("<h1>one</h1>");
  await expect(async () => {
    await page.reload();
    await expect(page.locator("h1")).toHaveText("one");
  }).toPass({ timeout: 15000 });
  expect(browserErrors).toEqual([]);
});
