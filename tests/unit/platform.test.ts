import { afterEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  discoverNginx,
  packageManagerCommand,
} from "@nginx-release-kit/platform";

const originalPath = process.env.PATH;
const originalExecPath = process.env.npm_execpath;
const originalNginxBinary = process.env.NGRK_NGINX_BINARY;
const temporary: string[] = [];
async function temp() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ngrk-platform-"));
  temporary.push(directory);
  return directory;
}
afterEach(async () => {
  process.env.PATH = originalPath;
  if (originalExecPath === undefined) delete process.env.npm_execpath;
  else process.env.npm_execpath = originalExecPath;
  if (originalNginxBinary === undefined) delete process.env.NGRK_NGINX_BINARY;
  else process.env.NGRK_NGINX_BINARY = originalNginxBinary;
  await Promise.all(
    temporary
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("跨平台命令与二进制发现", () => {
  it("npm 请求不会把 pnpm 的入口误当成 npm", async () => {
    const directory = await temp(),
      fakePnpm = path.join(directory, "pnpm.cjs");
    await fs.writeFile(fakePnpm, "// fake pnpm entry");
    process.env.npm_execpath = fakePnpm;
    process.env.PATH = directory;
    const result = await packageManagerCommand(directory, "npm", "build");
    expect(result.args[0]).not.toBe(fakePnpm);
    expect(path.basename(result.args[0])).toBe("npm-cli.js");
  });
  it("显式的 pnpm 入口仍会被使用", async () => {
    const directory = await temp(),
      fakePnpm = path.join(directory, "pnpm.cjs");
    await fs.writeFile(fakePnpm, "// fake pnpm entry");
    process.env.npm_execpath = fakePnpm;
    process.env.PATH = directory;
    const result = await packageManagerCommand(directory, "pnpm", "build");
    expect(result.args[0]).toBe(fakePnpm);
  });
  it("不可执行的 nginx 候选不会被发现", async () => {
    const directory = await temp(),
      binary = path.join(directory, ".tools", "nginx-test", "sbin", "nginx");
    await fs.mkdir(path.dirname(binary), { recursive: true });
    await fs.writeFile(binary, "not executable");
    process.env.NGRK_NGINX_BINARY = "";
    process.env.PATH = directory;
    expect(await discoverNginx(directory)).not.toContain(binary);
  });
});
