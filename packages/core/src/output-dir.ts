import { promises as fs } from "node:fs";
import path from "node:path";

export type OutputKind =
  | "next"
  | "nuxt"
  | "vite"
  | "vue-cli"
  | "cra"
  | "generic";

export type InferredOutput = {
  outputDir: string;
  kind: OutputKind;
  /** True when the directory comes from the framework or its config, not a leftover dist. */
  confident: boolean;
};

const viteConfigNames = [
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.ts",
  "vite.config.cjs",
  "vite.config.mts",
  "vite.config.cts",
];
const vueConfigNames = [
  "vue.config.js",
  "vue.config.cjs",
  "vue.config.mjs",
  "vue.config.ts",
];

async function exists(file: string) {
  return fs
    .stat(file)
    .then(() => true)
    .catch(() => false);
}

async function readIfPresent(file: string) {
  return fs.readFile(file, "utf8").catch(() => "");
}

function quotedValue(source: string, key: string) {
  const match = source.match(
    new RegExp(`\\b${key}\\s*:\\s*['"\`]([^'"\`]+)['"\`]`),
  );
  return match?.[1]?.trim();
}

function normalizeRelative(dir: string) {
  const trimmed = dir.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!trimmed || trimmed === "." || path.isAbsolute(dir)) return "";
  return trimmed.replace(/\/$/, "");
}

async function viteOutDir(projectRoot: string) {
  for (const name of viteConfigNames) {
    const file = path.join(projectRoot, name);
    if (!(await exists(file))) continue;
    const dir = normalizeRelative(quotedValue(await readIfPresent(file), "outDir") ?? "");
    return dir || "dist";
  }
  return "";
}

async function vueCliOutDir(projectRoot: string) {
  for (const name of vueConfigNames) {
    const file = path.join(projectRoot, name);
    if (!(await exists(file))) continue;
    const dir = normalizeRelative(
      quotedValue(await readIfPresent(file), "outputDir") ?? "",
    );
    return dir || "dist";
  }
  return "dist";
}

export async function inferOutputDir(
  projectRoot: string,
  script = "build",
): Promise<InferredOutput> {
  const packagePath = path.join(projectRoot, "package.json");
  const packageJson = JSON.parse(
    (await readIfPresent(packagePath)) || "{}",
  ) as Record<string, unknown>;
  const dependencies = {
    ...(packageJson.dependencies as Record<string, string> | undefined),
    ...(packageJson.devDependencies as Record<string, string> | undefined),
  };
  const command = String(
    ((packageJson.scripts ?? {}) as Record<string, string>)[script] ?? "",
  );
  const nextProject =
    Boolean(dependencies.next) || /\bnext\s+(build|export)\b/.test(command);
  if (nextProject) return { outputDir: "out", kind: "next", confident: true };
  if (dependencies.nuxt || /\bnuxt\s+(build|generate)\b/.test(command))
    return { outputDir: ".output/public", kind: "nuxt", confident: true };
  if (/\bvue-cli-service\b/.test(command))
    return {
      outputDir: await vueCliOutDir(projectRoot),
      kind: "vue-cli",
      confident: true,
    };
  if (
    dependencies["react-scripts"] ||
    /\breact-scripts\b/.test(command)
  )
    return { outputDir: "build", kind: "cra", confident: true };
  const viteConfigured = await viteOutDir(projectRoot);
  if (viteConfigured || /\bvite\b/.test(command))
    return {
      outputDir: viteConfigured || "dist",
      kind: "vite",
      confident: true,
    };
  for (const candidate of ["out", "build", "dist", ".output/public"])
    if (await exists(path.join(projectRoot, candidate, "index.html")))
      return { outputDir: candidate, kind: "generic", confident: false };
  return { outputDir: "dist", kind: "generic", confident: false };
}

/** Prefer a framework directory over a caller default of dist. */
export function chooseOutputDir(
  requested: string | undefined,
  inferred: InferredOutput,
) {
  const value = requested?.trim();
  if (!value) return inferred.outputDir;
  if (
    value === "dist" &&
    inferred.confident &&
    inferred.outputDir !== "dist"
  )
    return inferred.outputDir;
  return value;
}
