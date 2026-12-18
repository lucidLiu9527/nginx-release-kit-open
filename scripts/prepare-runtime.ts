import path from "node:path";
import { promises as fs } from "node:fs";
const root = process.cwd(),
  app = path.join(root, "apps/console"),
  standalone = path.join(app, ".next/standalone/apps/console");
await fs.access(path.join(standalone, "server.js"));
await fs.cp(
  path.join(app, ".next/static"),
  path.join(standalone, ".next/static"),
  { recursive: true },
);
if (
  await fs
    .stat(path.join(app, "public"))
    .then((s) => s.isDirectory())
    .catch(() => false)
)
  await fs.cp(path.join(app, "public"), path.join(standalone, "public"), {
    recursive: true,
  });
console.log(
  "已准备 Next.js standalone 静态文件；运行 pnpm start 启动生产构建。",
);
