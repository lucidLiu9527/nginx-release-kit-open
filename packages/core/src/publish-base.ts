import { promises as fs } from "node:fs";
import path from "node:path";
import { inferOutputDir, type OutputKind } from "./output-dir.js";

const markerName = ".ngrk-publish-base.json";

type Marker = {
  created: string[];
  renamed: { from: string; to: string }[];
  patched?: { file: string; backup: string }[];
};

async function exists(file: string) {
  return fs
    .stat(file)
    .then(() => true)
    .catch(() => false);
}

export function publishBase(mountPath: string) {
  const trimmed = mountPath.trim();
  if (!trimmed || trimmed === "/") return "";
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
}

export function nextBasePath(mountPath: string) {
  const base = publishBase(mountPath);
  return base.endsWith("/") ? base.slice(0, -1) : base;
}

/** Subpath publishes use a relative base so links are not the bare mount path. */
export function toolBase(mountPath: string) {
  return publishBase(mountPath) ? "./" : "/";
}

async function readMarker(projectRoot: string): Promise<Marker | undefined> {
  const text = await fs
    .readFile(path.join(projectRoot, markerName), "utf8")
    .catch(() => "");
  if (!text) return undefined;
  return JSON.parse(text) as Marker;
}

export async function restorePublishBase(projectRoot: string) {
  const marker = await readMarker(projectRoot);
  if (!marker) return;
  for (const item of marker.patched ?? []) {
    const backup = path.join(projectRoot, item.backup);
    if (await exists(backup))
      await fs.copyFile(backup, path.join(projectRoot, item.file));
    await fs.rm(backup, { force: true });
  }
  for (const file of marker.created)
    await fs.rm(path.join(projectRoot, file), { force: true });
  for (const item of [...marker.renamed].reverse()) {
    const from = path.join(projectRoot, item.to);
    const to = path.join(projectRoot, item.from);
    if (await exists(from)) await fs.rename(from, to);
  }
  await fs.rm(path.join(projectRoot, markerName), { force: true });
}

async function writeMarker(projectRoot: string, marker: Marker) {
  await fs.writeFile(
    path.join(projectRoot, markerName),
    JSON.stringify(marker),
    "utf8",
  );
}

function chooseToolBase(current: string) {
  return `const desired = process.env.NGRK_TOOL_BASE || "./";
const mount = process.env.NGRK_PUBLISH_BASE || "";
const current = ${current};
const replace = !current || current === "/" || current === "./" || current === "." || current === mount || (mount.endsWith("/") && current === mount.slice(0, -1));
`;
}

function viteWrapper(originalImport: string) {
  return `const loaded = await import(${JSON.stringify(originalImport)});
const raw = await (loaded.default ?? loaded);
const user = typeof raw === "function" ? await raw({ command: "build", mode: "production" }) : raw;
${chooseToolBase("user?.base ?? \"\"")}
export default { ...user, base: replace ? desired : current };
`;
}

function vueWrapper(esm: boolean, originalImport: string) {
  const assign = `${chooseToolBase("user.publicPath ?? \"\"")}
user.publicPath = replace ? desired : current;
`;
  if (!esm)
    return `const loaded = require(${JSON.stringify(originalImport)});
const user = loaded.default || loaded;
${assign}module.exports = user;
`;
  return `import loaded from ${JSON.stringify(originalImport)};
const user = loaded.default ?? loaded;
${assign}export default user;
`;
}

function nextWrapper(originalImport: string | undefined, basePath: string) {
  const load = originalImport
    ? `const loaded = await import(${JSON.stringify(originalImport)});
const raw = await (loaded.default ?? loaded ?? {});
const user = typeof raw === "function" ? await raw("phase-production-build", { defaultConfig: {} }) : raw;`
    : "const user = {};";
  return `${load}
const basePath = ${JSON.stringify(basePath)};
export default {
  ...user,
  output: user.output ?? "export",
  trailingSlash: true,
  images: { ...(user.images ?? {}), unoptimized: true },
  ...(user.basePath || !basePath ? {} : { basePath, assetPrefix: user.assetPrefix || basePath }),
};
`;
}

async function prepare(
  projectRoot: string,
  kind: OutputKind,
  mountPath: string,
) {
  await restorePublishBase(projectRoot);
  const base = publishBase(mountPath);
  const marker: Marker = { created: [], renamed: [] };
  if (kind === "vite" && base) {
    const names = [
      "vite.config.js",
      "vite.config.mjs",
      "vite.config.ts",
      "vite.config.cjs",
      "vite.config.mts",
      "vite.config.cts",
    ];
    let winner = "";
    for (const name of names)
      if (await exists(path.join(projectRoot, name))) {
        winner = name;
        break;
      }
    let originalImport = "./vite.config.ts";
    if (winner === "vite.config.js" || winner === "vite.config.mjs") {
      const renamed = `ngrk-vite-config.original${path.extname(winner)}`;
      await fs.rename(
        path.join(projectRoot, winner),
        path.join(projectRoot, renamed),
      );
      marker.renamed.push({ from: winner, to: renamed });
      originalImport = `./${renamed}`;
    } else if (winner) originalImport = `./${winner}`;
    else originalImport = "";
    const body = originalImport
      ? viteWrapper(originalImport)
      : `export default { base: process.env.NGRK_TOOL_BASE || "./" };\n`;
    await fs.writeFile(path.join(projectRoot, "vite.config.mjs"), body, "utf8");
    marker.created.push("vite.config.mjs");
  }
  if (kind === "vue-cli" && base) {
    const names = [
      "vue.config.js",
      "vue.config.cjs",
      "vue.config.mjs",
      "vue.config.ts",
    ];
    let winner = "";
    for (const name of names)
      if (await exists(path.join(projectRoot, name))) {
        winner = name;
        break;
      }
    const packageJson = JSON.parse(
      (await fs.readFile(path.join(projectRoot, "package.json"), "utf8").catch(
        () => "{}",
      )) || "{}",
    ) as { type?: string };
    const esm = packageJson.type === "module";
    let originalImport = "";
    if (winner) {
      const renamed = `ngrk-vue-config.original${path.extname(winner)}`;
      await fs.rename(
        path.join(projectRoot, winner),
        path.join(projectRoot, renamed),
      );
      marker.renamed.push({ from: winner, to: renamed });
      originalImport = `./${renamed}`;
    }
    const body = originalImport
      ? vueWrapper(esm, originalImport)
      : esm
        ? `export default { publicPath: process.env.NGRK_TOOL_BASE || "./" };\n`
        : `module.exports = { publicPath: process.env.NGRK_TOOL_BASE || "./" };\n`;
    await fs.writeFile(path.join(projectRoot, "vue.config.js"), body, "utf8");
    marker.created.push("vue.config.js");
  }
  if (kind === "next") {
    const names = [
      "next.config.js",
      "next.config.mjs",
      "next.config.ts",
      "next.config.mts",
      "next.config.cjs",
    ];
    let winner = "";
    for (const name of names)
      if (await exists(path.join(projectRoot, name))) {
        winner = name;
        break;
      }
    let originalImport: string | undefined;
    if (winner === "next.config.js" || winner === "next.config.mjs") {
      const renamed = `ngrk-next-config.original${path.extname(winner)}`;
      await fs.rename(
        path.join(projectRoot, winner),
        path.join(projectRoot, renamed),
      );
      marker.renamed.push({ from: winner, to: renamed });
      originalImport = `./${renamed}`;
    } else if (winner) {
      const renamed = `ngrk-next-config.original${path.extname(winner)}`;
      await fs.rename(
        path.join(projectRoot, winner),
        path.join(projectRoot, renamed),
      );
      marker.renamed.push({ from: winner, to: renamed });
    }
    await fs.writeFile(
      path.join(projectRoot, "next.config.mjs"),
      nextWrapper(originalImport, nextBasePath(mountPath)),
      "utf8",
    );
    marker.created.push("next.config.mjs");
    await pinNextStaticRoutes(projectRoot, marker);
  }
  await coverOtherBaseConfigs(projectRoot, marker);
  if (marker.created.length || marker.renamed.length || marker.patched?.length)
    await writeMarker(projectRoot, marker);
  return marker.created.length + marker.renamed.length > 0;
}

async function firstConfig(projectRoot: string, names: string[]) {
  for (const name of names)
    if (await exists(path.join(projectRoot, name))) return name;
  return "";
}

function baseAssign(read: string, write: string) {
  return `${chooseToolBase(read)}
${write}
`;
}

function esmBaseConfig(importPath: string, read: string, write: string) {
  return `const loaded = await import(${JSON.stringify(importPath)});
const raw = await (loaded.default ?? loaded);
const user = typeof raw === "function" ? await raw({ command: "build", mode: "production" }, { mode: "production" }) : raw;
${baseAssign(read, write)}export default user;
`;
}

function cjsBaseConfig(importPath: string, read: string, write: string) {
  return `const loaded = require(${JSON.stringify(importPath)});
const user = loaded.default || loaded;
${baseAssign(read, write)}module.exports = user;
`;
}

async function coverConfig(
  projectRoot: string,
  marker: Marker,
  names: string[],
  read: string,
  write: string,
) {
  const winner = await firstConfig(projectRoot, names);
  if (!winner) return;
  const renamed = `ngrk-${winner.replace(/\./g, "-")}.original${path.extname(winner)}`;
  await fs.rename(
    path.join(projectRoot, winner),
    path.join(projectRoot, renamed),
  );
  marker.renamed.push({ from: winner, to: renamed });
  const packageJson = JSON.parse(
    (await fs
      .readFile(path.join(projectRoot, "package.json"), "utf8")
      .catch(() => "{}")) || "{}",
  ) as { type?: string };
  const esm =
    winner.endsWith(".mjs") ||
    winner.endsWith(".mts") ||
    winner.endsWith(".ts") ||
    (winner.endsWith(".js") && packageJson.type === "module");
  await fs.writeFile(
    path.join(projectRoot, winner),
    esm
      ? esmBaseConfig(`./${renamed}`, read, write)
      : cjsBaseConfig(`./${renamed}`, read, write),
  );
  marker.created.push(winner);
}

async function coverOtherBaseConfigs(projectRoot: string, marker: Marker) {
  await coverConfig(
    projectRoot,
    marker,
    [
      "astro.config.mjs",
      "astro.config.js",
      "astro.config.ts",
      "astro.config.mts",
      "astro.config.cts",
    ],
    'user?.base ?? ""',
    "user.base = replace ? desired : current;",
  );
  await coverConfig(
    projectRoot,
    marker,
    ["nuxt.config.ts", "nuxt.config.js", "nuxt.config.mjs", "nuxt.config.cjs"],
    'user?.app?.baseURL ?? ""',
    "user.app = { ...(user.app || {}), baseURL: replace ? desired : current };",
  );
  await coverConfig(
    projectRoot,
    marker,
    [
      "rsbuild.config.ts",
      "rsbuild.config.mjs",
      "rsbuild.config.js",
      "rsbuild.config.mts",
      "rsbuild.config.cjs",
    ],
    'user?.output?.assetPrefix ?? ""',
    "user.output = { ...(user.output || {}), assetPrefix: replace ? desired : current };",
  );
  await coverConfig(
    projectRoot,
    marker,
    [
      "webpack.config.js",
      "webpack.config.mjs",
      "webpack.config.cjs",
      "webpack.config.ts",
    ],
    'user?.output?.publicPath ?? ""',
    "user.output = { ...(user.output || {}), publicPath: replace ? desired : current };",
  );
}

const metadataRouteFile =
  /^(?:sitemap|robots|manifest)\.(?:ts|tsx|js|jsx|mjs|cjs)$/;

async function pinNextStaticRoutes(projectRoot: string, marker: Marker) {
  const roots = ["app", path.join("src", "app")];
  for (const root of roots) {
    const directory = path.join(projectRoot, root);
    if (!(await exists(directory))) continue;
    const stack = [directory];
    while (stack.length) {
      const current = stack.pop()!;
      for (const entry of await fs.readdir(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === ".next") continue;
          stack.push(full);
          continue;
        }
        if (!metadataRouteFile.test(entry.name)) continue;
        const text = await fs.readFile(full, "utf8");
        if (
          /\bexport\s+(?:const|let|function)\s+(?:dynamic|revalidate)\b/.test(
            text,
          ) ||
          /\bexport\s*\{[^}]*\b(?:dynamic|revalidate)\b/.test(text)
        )
          continue;
        const relative = path.relative(projectRoot, full).replace(/\\/g, "/");
        const backup = path.posix.join(".ngrk-static-routes", relative);
        await fs.mkdir(path.dirname(path.join(projectRoot, backup)), {
          recursive: true,
        });
        await fs.writeFile(path.join(projectRoot, backup), text);
        await fs.writeFile(
          full,
          `${text.trimEnd()}\n\nexport const dynamic = "force-static";\n`,
        );
        marker.patched ??= [];
        marker.patched.push({ file: relative, backup });
      }
    }
  }
}

const assetPattern =
  /(['"])\/(?!\/)([^'"]+?\.(?:png|jpe?g|gif|webp|svg|avif|ico|bmp|woff2?|ttf|otf|mp3|mp4|webm|wav|pdf))(\?[^'"]*)?\1/g;

export function prefixRootAssetText(text: string, mountPath: string) {
  const base = publishBase(mountPath);
  if (!base) return text;
  const rooted = base.slice(1);
  const quoted = text.replace(
    assetPattern,
    (full, quote, assetPath, query = "") => {
      if (assetPath.startsWith(rooted) || assetPath.startsWith("_next/"))
        return full;
      return `${quote}${base}${assetPath}${query}${quote}`;
    },
  );
  return quoted.replace(
    /url\(\s*\/(?!\/)([^)'"\s]+?\.(?:png|jpe?g|gif|webp|svg|avif|ico|bmp|woff2?|ttf|otf|mp3|mp4|webm|wav|pdf))(\?[^)'"\s]*)?\s*\)/g,
    (full, assetPath, query = "") => {
      if (assetPath.startsWith(rooted) || assetPath.startsWith("_next/"))
        return full;
      return `url(${base}${assetPath}${query})`;
    },
  );
}

export async function prefixBuiltAssets(directory: string, mountPath: string) {
  if (!publishBase(mountPath)) return;
  const stack = [directory];
  while (stack.length) {
    const current = stack.pop()!;
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        stack.push(full);
        continue;
      }
      if (!/\.(?:html?|css|js|mjs|cjs|json|txt)$/i.test(entry.name)) continue;
      const text = await fs.readFile(full, "utf8").catch(() => "");
      const next = prefixRootAssetText(text, mountPath);
      if (next !== text) await fs.writeFile(full, next);
    }
  }
}

export async function withPublishBase<T>(
  projectRoot: string,
  mountPath: string,
  script: string,
  run: (extraEnv: Record<string, string>) => Promise<T>,
): Promise<{ result: T; outputDir: string; kind: OutputKind; note?: string }> {
  const inferred = await inferOutputDir(projectRoot, script);
  const base = publishBase(mountPath);
  const desired = toolBase(mountPath);
  const extraEnv: Record<string, string> = { NGRK_TOOL_BASE: desired };
  if (base) extraEnv.NGRK_PUBLISH_BASE = base;
  if (inferred.kind === "cra" && desired) {
    const pkg = JSON.parse(
      (await fs
        .readFile(path.join(projectRoot, "package.json"), "utf8")
        .catch(() => "{}")) || "{}",
    ) as { homepage?: string };
    const homepage = pkg.homepage?.trim() ?? "";
    if (!homepage || homepage === "/")
      extraEnv.PUBLIC_URL = desired === "./" ? "." : "/";
  }
  let changed = false;
  try {
    changed = await prepare(projectRoot, inferred.kind, mountPath);
    const result = await run(extraEnv);
    const note =
      inferred.kind === "next"
        ? "Next.js 已按静态站点构建，产物在 out/，链接带上末尾斜杠，原 next.config 已恢复"
        : changed
          ? `已把构建 base 临时设为 ${desired}，原配置已恢复`
          : undefined;
    return { result, outputDir: inferred.outputDir, kind: inferred.kind, note };
  } finally {
    await restorePublishBase(projectRoot);
  }
}
