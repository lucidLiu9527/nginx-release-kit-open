import { defineConfig } from "@playwright/test";
import path from "node:path";
const e2eRuntime =
  process.env.NGRK_E2E_RUNTIME_ROOT ??
  path.join(
    process.env.NGRK_RUNTIME_ROOT ?? path.resolve(".runtime"),
    `e2e-${Date.now()}`,
  );
process.env.NGRK_E2E_RUNTIME_ROOT = e2eRuntime;
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 120000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: "http://127.0.0.1:3211",
    headless: true,
    channel:
      process.env.NGRK_BROWSER_CHANNEL ??
      (process.platform === "win32" ? "msedge" : undefined),
    viewport: { width: 1440, height: 980 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "pnpm dev",
    url: "http://127.0.0.1:3211",
    reuseExistingServer: false,
    timeout: 120000,
    env: {
      NGRK_RUNTIME_ROOT: e2eRuntime,
      NGRK_WORKER_PORT: "4318",
      NGRK_CONSOLE_PORT: "3211",
    },
  },
});
