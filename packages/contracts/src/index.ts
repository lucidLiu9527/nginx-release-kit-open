import { z } from "zod";

export const identifier = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{1,63}$/, "使用 2–64 位小写字母、数字和连字符");
export const mountPath = z
  .string()
  .refine(
    (v) => v === "/" || /^\/(?:[a-zA-Z0-9_-]+\/)+$/.test(v),
    "路径须为 / 或 /shop/ 这样的安全前缀",
  );
export const instanceInput = z.object({
  name: z.string().min(1).max(80),
  binary: z.string().min(1),
  storageRoot: z.string().min(1),
  listenAddress: z.enum(["127.0.0.1", "0.0.0.0"]).default("0.0.0.0"),
  port: z.number().int().min(1024).max(65535).default(8080),
  serverName: z
    .string()
    .regex(/^(?:_|localhost|[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?)$/)
    .default("localhost"),
});
export const projectInput = z
  .object({
    id: identifier,
    name: z.string().min(1).max(80),
    projectRoot: z.string().min(1),
    storageRoot: z.string().min(1),
    instanceId: z.string().min(1),
    outputDir: z.string().min(1).default("dist"),
    script: z
      .string()
      .regex(/^[a-zA-Z0-9:_-]+$/)
      .default("build"),
    packageManager: z.enum(["npm", "pnpm", "yarn"]).default("pnpm"),
    mountPath: mountPath.default("/"),
    assetBase: mountPath.default("/"),
    routerBase: mountPath.default("/"),
    routerMode: z.enum(["history", "hash", "static"]).default("history"),
    navigationPaths: z.array(z.string().max(300)).max(20).default([]),
    staticPrefixes: z
      .array(z.string().regex(/^[a-zA-Z0-9_-]+\/$/))
      .max(10)
      .default(["assets/"]),
    keepLast: z.number().int().min(2).max(100).default(5),
    minAgeDays: z.number().int().min(1).max(365).default(7),
  })
  .superRefine((p, ctx) => {
    if (p.mountPath !== p.assetBase || p.mountPath !== p.routerBase)
      ctx.addIssue({
        code: "custom",
        message: "mountPath、assetBase、routerBase 必须一致",
        path: ["assetBase"],
      });
    for (const route of p.navigationPaths)
      if (!route.startsWith(p.mountPath) || /[?#\\\r\n]/.test(route))
        ctx.addIssue({
          code: "custom",
          message: "检查路径必须位于项目挂载路径内",
          path: ["navigationPaths"],
        });
  });
export type ProjectInput = z.infer<typeof projectInput>;
export type InstanceInput = z.infer<typeof instanceInput>;
export type Base = { id: string; createdAt: string };
export type Instance = InstanceInput &
  Base & {
    prefix: string;
    revision: number;
    generation: string;
    configHash: string;
    state: "ready" | "recovery_required";
  };
export type Project = ProjectInput &
  Base & { revision: number; activeReleaseId?: string; paused: boolean };
export type FileEntry = {
  path: string;
  size: number;
  sha256: string;
  immutable: boolean;
};
export type Release = Base & {
  pinned?: boolean;
  trashedAt?: string;
  lastServedAt?: string;
  projectId: string;
  buildId: string;
  directory: string;
  artifactHash: string;
  files: FileEntry[];
  bytes: number;
  projectRevision: number;
  mountPath: string;
  source: "build" | "import";
};
export type Preview = Base & {
  name?: string;
  projectId: string;
  releaseId: string;
  prefix: string;
  port: number;
  address: string;
  pid?: number;
  expiresAt: string;
  state: "active" | "stopped" | "failed";
  urls: string[];
};
export type PlanOperation = "publish" | "rollback" | "pause" | "resume";
export type PooledAsset = Base & {
  projectId: string;
  file: string;
  sha256: string;
  relativePath: string;
  lastReferencedAt: string;
};
export type Plan = Base & {
  projectId: string;
  releaseId: string;
  instanceId: string;
  operation: PlanOperation;
  baseRevision: number;
  projectRevision: number;
  generation: string;
  config: string;
  baseline: string;
  diff: string;
  hash: string;
  artifactHash: string;
  paused: boolean;
  expiresAt: string;
  affectedProjects: string[];
  topology: Topology;
  startIfStopped: boolean;
};
export type Confirmation = Base & {
  planId: string;
  planHash: string;
  expiresAt: string;
  consumedBy?: string;
};
export type JobState =
  | "queued"
  | "building"
  | "collecting"
  | "preflight"
  | "staging"
  | "testing"
  | "reloading"
  | "verifying"
  | "restoring"
  | "ready"
  | "succeeded"
  | "failed"
  | "restored"
  | "recovery_required"
  | "cancelled";
export type Job = Base & {
  kind: "build" | "import" | "deployment" | "service" | "cleanup" | "quick";
  projectId?: string;
  instanceId?: string;
  releaseId?: string;
  planId?: string;
  operation?: string;
  state: JobState;
  finishedAt?: string;
  error?: { code: string; message: string };
  result?: unknown;
  idempotencyKey?: string;
  inputHash?: string;
};
export type TaskEvent = {
  id: number;
  jobId: string;
  time: string;
  step: string;
  message: string;
  data?: unknown;
};
export type Journal = Base & {
  jobId: string;
  instanceId: string;
  planId: string;
  oldConfig: string;
  oldInstance: Instance;
  oldProjects: Project[];
  wasRunning: boolean;
  stage:
    | "prepared"
    | "applied"
    | "reloaded"
    | "committed"
    | "restored"
    | "recovery_required";
  configHash: string;
};
export type CommandResult = {
  args: string[];
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
};
export type Probe = {
  url: string;
  status: number;
  ok: boolean;
  detail: string;
  time: string;
};
export type Topology = {
  nodes: {
    id: string;
    label: string;
    detail: string;
    kind: string;
    line?: number;
  }[];
  edges: { id: string; source: string; target: string; label?: string }[];
};
export const quickDeployInput = z.object({
  projectRoot: z.string().trim().min(1).max(1000),
  targetRoot: z.string().trim().min(1).max(1000),
  name: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "站点名使用小写字母、数字和连字符")
    .default("company"),
  port: z.number().int().min(1).max(65535).default(80),
  autoPort: z.boolean().default(false),
  listenAddress: z.enum(["127.0.0.1", "0.0.0.0"]).default("0.0.0.0"),
  serveMode: z.enum(["auto", "system", "managed"]).default("auto"),
  lanIp: z.string().trim().max(100).optional(),
  outputDir: z.string().trim().min(1).max(200).optional(),
  buildScript: z
    .string()
    .regex(/^[a-zA-Z0-9:_-]+$/)
    .default("build"),
  packageManager: z.enum(["npm", "pnpm", "yarn"]).optional(),
  saveBuildLog: z.boolean().default(false),
  buildLogDir: z.string().trim().max(1000).optional(),
});
export const quickRemoveInput = z.object({
  name: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "站点名不合法")
    .default("company"),
  mode: z.enum(["trash", "delete"]).default("trash"),
});
export type QuickRemoveInput = z.infer<typeof quickRemoveInput>;
export const quickTrashSettingsInput = z.object({
  directory: z.string().trim().min(1).max(1000),
});
export type QuickTrashSettingsInput = z.infer<typeof quickTrashSettingsInput>;
export type QuickTrashEntry = {
  id: string;
  name: string;
  path: string;
  createdAt: string;
  targetRoot?: string;
  serveMode?: "managed" | "system";
};
export type QuickTrashState = {
  directory: string;
  entries: QuickTrashEntry[];
};
export type QuickDeployInput = z.infer<typeof quickDeployInput>;
export type QuickDetection = {
  projectRoot: string;
  name: string;
  framework: string;
  mode: "build" | "static";
  packageManager: "npm" | "pnpm" | "yarn";
  buildScript: string;
  outputDir: string;
  defaultTarget: string;
  mountPath: string;
  port: number;
};
export type QuickDefaults = {
  platform: string;
  defaultTarget: string;
  mountPath: string;
  port: number;
  lanIp: string;
  addresses: { name: string; address: string }[];
  nginxCandidates: string[];
  buildLogDir: string;
  detection?: QuickDetection;
};
export type QuickConfig = {
  path: string;
  activePath: string;
  config: string;
  active: string;
};
export type QuickPortOptions = {
  recommended: number;
  available: number[];
  occupied: number[];
  http: { port: number; available: boolean };
};
export type QuickSiteHealth = {
  project: boolean;
  target: boolean;
  nginx: boolean;
  config: boolean;
};

export type QuickSite = Base & {
  name: string;
  projectRoot: string;
  targetRoot: string;
  mountPath: string;
  port: number;
  listenAddress: "127.0.0.1" | "0.0.0.0";
  lanIp: string;
  nginxBinary: string;
  prefix: string;
  configPath?: string;
  activeConfigPath?: string;
  url: string;
  serveMode?: "managed" | "system";
  state: "ready" | "stopped" | "failed";
  health?: QuickSiteHealth;
  lastBuildLog?: string;
  lastJobId?: string;
  updatedAt: string;
};
export type Snapshot = {
  projects: Project[];
  instances: Instance[];
  releases: Release[];
  previews: Preview[];
  plans: Plan[];
  jobs: Job[];
  platform: string;
};
export const terminalStates = new Set<JobState>([
  "ready",
  "succeeded",
  "failed",
  "restored",
  "recovery_required",
  "cancelled",
]);

export class AppError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 422,
  ) {
    super(message);
    this.name = "AppError";
  }
}
export type WorkerEnvelope<T> = {
  code: number;
  msg: string;
  data: T;
};
export function isWorkerEnvelope(
  value: unknown,
): value is WorkerEnvelope<unknown> {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof (value as { code?: unknown }).code === "number" &&
      "msg" in value &&
      "data" in value,
  );
}
export function readWorkerJson<T>(payload: unknown): T {
  return isWorkerEnvelope(payload) ? (payload.data as T) : (payload as T);
}
export function workerErrorMessage(payload: unknown, fallback = "请求失败") {
  if (isWorkerEnvelope(payload)) return payload.msg || fallback;
  if (
    payload &&
    typeof payload === "object" &&
    typeof (payload as { message?: unknown }).message === "string"
  )
    return (payload as { message: string }).message || fallback;
  return fallback;
}
export function assert(
  condition: unknown,
  code: string,
  message: string,
  status = 422,
): asserts condition {
  if (!condition) throw new AppError(code, message, status);
}
