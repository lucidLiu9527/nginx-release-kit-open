import path from "node:path";
import { promises as fs } from "node:fs";
import { run } from "@nginx-release-kit/platform";
const root = process.cwd(),
  out = path.join(root, "dist", "packages"),
  pnpm = process.env.npm_execpath;
if (!pnpm?.endsWith(".cjs") && !pnpm?.endsWith(".js"))
  throw new Error("请通过 pnpm package:plugins 执行");
await fs.mkdir(out, { recursive: true });
for (const folder of ["cli", "vite-plugin"]) {
  const result = await run(
    process.execPath,
    [
      pnpm!,
      "--dir",
      path.join(root, "packages", folder),
      "pack",
      "--pack-destination",
      out,
    ],
    { cwd: root, timeout: 60000 },
  );
  if (result.code !== 0) throw new Error(result.stderr || result.stdout);
  console.log(result.stdout);
}
