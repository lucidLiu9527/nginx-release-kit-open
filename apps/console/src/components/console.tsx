"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import {
  Activity,
  ArrowDownToLine,
  ArrowRight,
  Box,
  Check,
  CheckCircle2,
  Clock3,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FolderGit2,
  GitBranch,
  History,
  Layers3,
  Loader2,
  Network,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  RotateCcw,
  Server,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  X,
  AlertCircle,
  LogOut,
} from "lucide-react";
import {
  readWorkerJson,
  terminalStates,
  workerErrorMessage,
  type Instance,
  type Job,
  type Plan,
  type Preview,
  type Project,
  type QuickDefaults,
  type QuickSite,
  type QuickTrashState,
  type Release,
  type Snapshot,
  type TaskEvent,
} from "@nginx-release-kit/contracts";
import PreviewCode from "./preview-code";
import PathTrace from "./path-trace";
import QuickWorkspace from "./quick";
const TopologyView = dynamic(() => import("./topology"), {
  ssr: false,
  loading: () => <div className="canvas-loading">正在载入路径图…</div>,
});
const JobFlow = dynamic(() => import("./job-flow"), { ssr: false });
type NginxVersion = {
  id: string;
  version: string;
  binary: string;
  directory: string;
  source: "managed" | "system";
};
type NginxVersionsState = {
  directory: string;
  versions: NginxVersion[];
};
type SystemNginxState = {
  available: boolean;
  running: boolean;
  port: number;
  binary?: string;
  defaultBinary?: string;
  selectedBinary?: string;
  prefix?: string;
  configPath?: string;
  version?: string;
  pid?: number;
  message?: string;
};
type SystemInfo = {
  platform: string;
  node: string;
  nginxCandidates: string[];
  addresses: { name: string; address: string }[];
  runtimeRoot: string;
  containerized?: boolean;
};
type ProjectDraft = {
  projectRoot: string;
  name: string;
  id: string;
  mountPath: string;
  storageRoot: string;
  instanceId: string;
  outputDir: string;
  script: string;
  packageManager: "npm" | "pnpm" | "yarn";
  routerMode: "history" | "hash" | "static";
};
const projectSlug = (value: string) => {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  return slug.length >= 2 ? slug : "app";
};
const stateLabels: Record<string, string> = {
  queued: "排队中",
  building: "构建中",
  collecting: "收集产物",
  ready: "待发布",
  preflight: "发布检查",
  staging: "准备配置",
  testing: "校验配置",
  reloading: "加载配置",
  verifying: "访问核验",
  succeeded: "已完成",
  failed: "失败",
  restoring: "恢复中",
  restored: "失败 · 已恢复",
  recovery_required: "需要人工恢复",
  cancelled: "已取消",
  paused: "已暂停",
  archived: "历史版本",
};
async function api<T>(
  path: string,
  body?: unknown,
  method?: string,
): Promise<T> {
  const response = await fetch(`/api/worker/v1${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers:
      body === undefined
        ? undefined
        : {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  const data = await response.json();
  if (!response.ok) throw new Error(workerErrorMessage(data));
  return readWorkerJson<T>(data);
}
const jobProgressByStep: Record<string, number> = {
  queued: 4,
  building: 38,
  collecting: 52,
  ready: 100,
  preflight: 66,
  staging: 72,
  testing: 80,
  reloading: 88,
  verifying: 94,
  succeeded: 100,
  failed: 100,
  restored: 100,
  recovery_required: 100,
  cancelled: 100,
};
function progressForJob(job?: Job, events: TaskEvent[] = []) {
  if (!job) return 0;
  let value = jobProgressByStep[job.state] ?? 0;
  for (const event of events)
    value = Math.max(value, jobProgressByStep[event.step] ?? 0);
  return Math.min(100, value);
}
const date = (value: string) =>
  new Date(value).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
const size = (value: number) =>
  value > 1e6
    ? `${(value / 1e6).toFixed(2)} MB`
    : `${(value / 1000).toFixed(1)} KB`;
function Status({ state }: { state: string }) {
  return (
    <span
      className={`status ${["succeeded", "ready"].includes(state) ? "good" : ["failed", "recovery_required"].includes(state) ? "bad" : ["restored", "restoring", "paused"].includes(state) ? "warning" : "neutral"}`}
    >
      <span className="status-dot" />
      {stateLabels[state] ?? state}
    </span>
  );
}
const siteTints = [
  ["oklch(0.90 0.045 158)", "oklch(0.36 0.08 158)"],
  ["oklch(0.92 0.05 85)", "oklch(0.40 0.08 70)"],
  ["oklch(0.90 0.04 205)", "oklch(0.36 0.07 210)"],
  ["oklch(0.91 0.048 35)", "oklch(0.42 0.09 32)"],
  ["oklch(0.90 0.05 130)", "oklch(0.36 0.08 135)"],
  ["oklch(0.91 0.04 255)", "oklch(0.38 0.07 255)"],
] as const;
function siteTint(name: string) {
  let hash = 0;
  for (const char of name) hash = (hash + char.charCodeAt(0) * 17) % siteTints.length;
  return siteTints[hash] ?? siteTints[0];
}
function samePath(left: string, right: string) {
  const normalize = (value: string) =>
    value.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();
  return normalize(left) === normalize(right);
}
function DirectoryPrompt({ onAdd }: { onAdd: () => void }) {
  return (
    <section className="directory-prompt" aria-labelledby="directory-prompt-title">
      <div className="directory-prompt-mark" aria-hidden="true">
        <span />
        <FolderGit2 size={28} />
      </div>
      <h1 id="directory-prompt-title">还没有选择目录</h1>
      <p>在左侧选择一个目录，或添加项目，就可以上线或接管。</p>
      <button type="button" className="wiz-button primary large" onClick={onAdd}>
        <Plus size={16} />
        添加项目
      </button>
    </section>
  );
}
function HomeSites({
  projects,
  onOpen,
  onAdd,
}: {
  projects: Project[];
  onOpen: (project: Project) => void;
  onAdd: () => void;
}) {
  const [sites, setSites] = useState<QuickSite[] | null>(null);
  const [statuses, setStatuses] = useState<
    Record<string, { running: boolean; health: { target: boolean; nginx: boolean } }>
  >({});
  useEffect(() => {
    let gone = false;
    void api<QuickSite[]>("/quick/sites")
      .then(async (list) => {
        if (gone) return;
        setSites(list);
        const entries = await Promise.all(
          list.map(async (site) => {
            try {
              const status = await api<{
                running: boolean;
                health: { target: boolean; nginx: boolean };
              }>(`/quick/status?name=${encodeURIComponent(site.name)}`);
              return [site.name, status] as const;
            } catch {
              return null;
            }
          }),
        );
        if (gone) return;
        setStatuses(
          Object.fromEntries(
            entries.filter((entry): entry is readonly [string, { running: boolean; health: { target: boolean; nginx: boolean } }] => Boolean(entry)),
          ),
        );
      })
      .catch(() => {
        if (!gone) setSites([]);
      });
    return () => {
      gone = true;
    };
  }, []);
  if (!sites) return <p className="live-sites-loading">正在读取已上线的站点…</p>;
  if (!sites.length) return <DirectoryPrompt onAdd={onAdd} />;
  return (
    <section className="live-sites" aria-labelledby="live-sites-title">
      <header>
        <h1 id="live-sites-title">已上线的站点</h1>
        <p>还没有选择目录。卡片上是站点画面，点开即可访问；点「更新」回到这个目录继续上线。</p>
      </header>
      <div className="live-site-grid">
        {sites.map((site) => {
          const tint = siteTint(site.name);
          const status = statuses[site.name];
          const project = projects.find((item) =>
            samePath(item.projectRoot, site.projectRoot),
          );
          const tone = !status
            ? "pending"
            : !status.health.target || !status.health.nginx
              ? "bad"
              : status.running
                ? "good"
                : "muted";
          const label = !status
            ? "检查中"
            : !status.health.target
              ? "目录丢失"
              : !status.health.nginx
                ? "Nginx 未就绪"
                : status.running
                  ? "运行中"
                  : "已停止";
          return (
            <article
              key={site.name}
              className="live-card"
              style={{ ["--card-bg" as string]: tint[0], ["--card-fg" as string]: tint[1] }}
            >
              <a
                className="live-card-preview"
                href={site.url}
                target="_blank"
                rel="noreferrer"
                aria-label={`打开 ${site.name}`}
              >
                <iframe
                  src={site.url}
                  title=""
                  tabIndex={-1}
                  loading="lazy"
                  aria-hidden="true"
                />
              </a>
              <div className="live-card-body">
                <h2>
                  <a href={site.url} target="_blank" rel="noreferrer">
                    {site.name}
                  </a>
                </h2>
                <p className={`live-card-state ${tone}`}>
                  {label}
                  <span>
                    · {new Date(site.updatedAt).toLocaleDateString("zh-CN")}
                  </span>
                </p>
                {project ? (
                  <button type="button" onClick={() => onOpen(project)}>
                    更新
                  </button>
                ) : null}
              </div>
            </article>
          );
        })}
      </div>
      <div className="live-sites-add">
        <button type="button" className="wiz-button" onClick={onAdd}>
          <Plus size={16} />
          添加项目
        </button>
      </div>
    </section>
  );
}
function Empty({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="empty-state">
      <Box size={30} />
      <h3>{title}</h3>
      <div className="empty-description">{children}</div>
    </div>
  );
}
function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: React.ReactNode;
  hint?: string;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint ? <small>{hint}</small> : null}
    </label>
  );
}

export default function Console() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null),
    [system, setSystem] = useState<SystemInfo | null>(null),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState("");
  const [view, setView] = useState("directory"),
    [pane, setPane] = useState<"quick" | "project" | "activity" | "releases">(
      "quick",
    ),
    [projectId, setProjectId] = useState(""),
    [tab, setTab] = useState("overview"),
    [showForm, setShowForm] = useState<"project" | "instance" | null>(null),
    [projectDraft, setProjectDraft] = useState<ProjectDraft>({
      projectRoot: "",
      name: "",
      id: "",
      mountPath: "/app/",
      storageRoot: "",
      instanceId: "",
      outputDir: "dist",
      script: "build",
      packageManager: "pnpm",
      routerMode: "history",
    }),
    [projectPicking, setProjectPicking] = useState(false),
    [projectDetected, setProjectDetected] = useState(""),
    [plan, setPlan] = useState<Plan | null>(null),
    [jobId, setJobId] = useState(""),
    [events, setEvents] = useState<TaskEvent[]>([]),
    [configView, setConfigView] = useState<"diff" | "full">("diff"),
    [selectedLine, setSelectedLine] = useState(0),
    [allowStart, setAllowStart] = useState(false),
    [confirmed, setConfirmed] = useState(false),
    [lan, setLan] = useState(false);
  const [confirmService, setConfirmService] = useState<{
    instance: Instance;
    action: string;
    label: string;
  } | null>(null);
  const serviceConfirmRef = useRef<HTMLDialogElement>(null);
  const [deleteJobTargets, setDeleteJobTargets] = useState<Job[]>([]);
  const deleteJobRef = useRef<HTMLDialogElement>(null);
  const [quickTrash, setQuickTrash] = useState<QuickTrashState | null>(null);
  const [trashBusy, setTrashBusy] = useState("");
  const [releaseTrashTarget, setReleaseTrashTarget] = useState<Release | null>(
    null,
  );
  const trashRef = useRef<HTMLDialogElement>(null);
  const releaseTrashRef = useRef<HTMLDialogElement>(null);
  const runLockRef = useRef<HTMLDialogElement>(null);
  const lockStartedJob = useRef("");
  const lockBusyWas = useRef(false);
  const [runLock, setRunLock] = useState(false);
  const [lockLabel, setLockLabel] = useState("");
  const [portCleanupTarget, setPortCleanupTarget] =
    useState<Instance | null>(null);
  const portCleanupRef = useRef<HTMLDialogElement>(null);
  const [instanceStatus, setInstanceStatus] = useState<
    Record<
      string,
      { running: boolean; identityVerified: boolean; pid?: number }
    >
  >({});
  const [nginxVersions, setNginxVersions] =
    useState<NginxVersionsState | null>(null);
  const [nginxVersionDir, setNginxVersionDir] = useState("");
  const [nginxVersionBusy, setNginxVersionBusy] = useState("");
  const [binaryDrafts, setBinaryDrafts] = useState<Record<string, string>>({});
  const [remoteVersions, setRemoteVersions] = useState<{
    platform: string;
    versions: string[];
  } | null>(null);
  const [remoteVersionBusy, setRemoteVersionBusy] = useState("");
  const remoteVersionRef = useRef<HTMLDialogElement>(null);
  const [servicePending, setServicePending] = useState<Record<string, string>>(
    {},
  );
  const [networkTarget, setNetworkTarget] = useState<Instance | null>(null);
  const [networkDraft, setNetworkDraft] = useState<{
    listenAddress: "127.0.0.1" | "0.0.0.0";
    port: number;
  }>({ listenAddress: "0.0.0.0", port: 8080 });
  const [networkBusy, setNetworkBusy] = useState(false);
  const networkRef = useRef<HTMLDialogElement>(null);
  const [systemNginx, setSystemNginx] = useState<SystemNginxState | null>(null);
  const [systemNginxBusy, setSystemNginxBusy] = useState("");
  const [systemBinaryDraft, setSystemBinaryDraft] = useState("");
  const [systemConfigEditor, setSystemConfigEditor] = useState<{
    path: string;
    content: string;
  } | null>(null);
  const [systemConfigBusy, setSystemConfigBusy] = useState("");
  const systemConfigRef = useRef<HTMLDialogElement>(null);
  const [confirmSystemNginx, setConfirmSystemNginx] = useState<
    "stop" | "reload" | null
  >(null);
  const systemNginxConfirmRef = useRef<HTMLDialogElement>(null);
  const configRef = useRef<HTMLPreElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const projectInspected = useRef("");
  const projectNameTouched = useRef(false);
  const projectIdTouched = useRef(false);
  const notifiedJob = useRef("");
  const trackedJobs = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!showForm) return;
    const previous = document.activeElement as HTMLElement | null;
    const backgrounds = [
      ...document.querySelectorAll<HTMLElement>(".main-area, .sidebar"),
    ];
    for (const background of backgrounds) background.inert = true;
    const focusable = () => [
      ...(drawerRef.current?.querySelectorAll<HTMLElement>(
        "button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href]",
      ) ?? []),
    ];
    focusable()[0]?.focus();
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setShowForm(null);
      }
      if (event.key !== "Tab") return;
      const elements = focusable(),
        first = elements[0],
        last = elements.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", keyboard);
    return () => {
      document.removeEventListener("keydown", keyboard);
      for (const background of backgrounds) background.inert = false;
      previous?.focus();
    };
  }, [showForm]);
  const refresh = useCallback(async () => {
    try {
      const [state, info] = await Promise.all([
        api<Snapshot>("/state"),
        api<SystemInfo>("/system"),
      ]);
      setSnapshot(state);
      setSystem(info);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void refresh();
    void api<QuickTrashState>("/quick/trash")
      .then(setQuickTrash)
      .catch(() => undefined);
    const timer = setInterval(() => void refresh(), 60_000);
    return () => clearInterval(timer);
  }, [refresh]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 6000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (systemNginx?.binary)
      setSystemBinaryDraft((current) => current || systemNginx.binary!);
  }, [systemNginx?.binary]);
  useEffect(() => {
    if (showForm !== "project") return;
    setProjectDraft((current) => {
      let changed = false;
      const next = { ...current };
      if (!next.instanceId && snapshot?.instances[0]) {
        next.instanceId = snapshot.instances[0].id;
        changed = true;
      }
      if (!next.storageRoot && system) {
        next.storageRoot = `${system.runtimeRoot}/storage`;
        changed = true;
      }
      return changed ? next : current;
    });
  }, [showForm, snapshot?.instances, system]);
  useEffect(() => {
    if (view !== "nginx") return;
    void loadNginxVersions();
    void loadSystemNginx();
    const timer = window.setInterval(() => void loadSystemNginx(), 60_000);
    return () => window.clearInterval(timer);
  }, [view]);
  useEffect(() => {
    if (view !== "nginx") return;
    void refreshInstanceStatus().catch(() => undefined);
    const timer = window.setInterval(
      () => void refreshInstanceStatus().catch(() => undefined),
      60_000,
    );
    return () => window.clearInterval(timer);
  }, [view, snapshot?.instances]);
  useEffect(() => {
    setBinaryDrafts((current) => {
      let changed = false;
      const next = { ...current };
      for (const instanceItem of snapshot?.instances ?? [])
        if (!next[instanceItem.id]) {
          next[instanceItem.id] = instanceItem.binary;
          changed = true;
        }
      return changed ? next : current;
    });
  }, [snapshot?.instances]);
  useEffect(() => {
    const job = snapshot?.jobs.find((item) => item.id === jobId);
    if (!job || !terminalStates.has(job.state)) return;
    if (!trackedJobs.current.has(job.id)) return;
    const key = `${job.id}:${job.state}`;
    if (notifiedJob.current === key) return;
    notifiedJob.current = key;
    trackedJobs.current.delete(job.id);
    setNotice(
      job.state === "succeeded" || job.state === "ready"
        ? `任务完成：${job.operation ?? job.kind}`
        : `任务结束：${stateLabels[job.state] ?? job.state}`,
    );
  }, [snapshot?.jobs, jobId]);
  useEffect(() => {
    if (!jobId) return;
    let disposed = false;
    setEvents([]);
    void api<TaskEvent[]>(`/jobs/${jobId}/logs`)
      .then((e) => {
        if (!disposed)
          setEvents((current) =>
            [...new Map([...e, ...current].map((v) => [v.id, v])).values()].sort(
              (a, b) => a.id - b.id,
            ),
          );
      })
      .catch(() => {
        if (!disposed) setEvents([]);
      });
    const source = new EventSource(`/api/worker/v1/jobs/${jobId}/events`);
    // The job may finish before the event stream connects; refresh on open so
    // fast jobs still update their state instead of waiting for the next poll.
    source.onopen = () => void refresh();
    source.onmessage = (event) => {
      const entry = JSON.parse(event.data) as TaskEvent;
      setEvents((current) =>
        current.some((e) => e.id === entry.id)
          ? current
          : [...current, entry].slice(-1000),
      );
      if (entry.step === "finished") {
        void refresh();
        source.close();
      }
    };
    return () => {
      disposed = true;
      source.close();
    };
  }, [jobId, refresh]);
  useEffect(() => {
    if (!jobId || !snapshot) return;
    if (snapshot.jobs.some((item) => item.id === jobId)) return;
    // A freshly submitted job is added to the snapshot by the next refresh;
    // only clear the selection when a known job was removed.
    if (trackedJobs.current.has(jobId)) return;
    setJobId("");
  }, [snapshot, jobId]);
  const project = snapshot?.projects.find((p) => p.id === projectId);
  const instance = snapshot?.instances.find(
    (i) => i.id === project?.instanceId,
  );
  const releases =
    snapshot?.releases.filter(
      (r) => r.projectId === project?.id && !r.trashedAt,
    ) ?? [];
  const trashedReleases = snapshot?.releases.filter((r) => r.trashedAt) ?? [];
  const jobs = snapshot?.jobs.filter((j) => j.projectId === project?.id) ?? [];
  const currentJob = snapshot?.jobs.find((j) => j.id === jobId);
  const previews =
    snapshot?.previews.filter(
      (p) => p.projectId === project?.id && p.state === "active",
    ) ?? [];
  const activeRelease = releases.find((r) => r.id === project?.activeReleaseId);
  const latestRelease = releases[0];
  const projectBusy = jobs.some((j) => !terminalStates.has(j.state));
  const lockKey = /^(build|deploy|preview|plan|recover|cleanup|doctor|service-)/.test(
    busy,
  )
    ? busy
    : "";
  const lockBusy = Boolean(lockKey);
  const lockJob =
    runLock && currentJob && jobId !== lockStartedJob.current
      ? currentJob
      : undefined;
  const lockRunning = Boolean(
    lockBusy || (lockJob && !terminalStates.has(lockJob.state)),
  );
  useEffect(() => {
    if (lockBusy && !lockBusyWas.current) {
      setLockLabel(lockKey);
      setRunLock(true);
    }
    lockBusyWas.current = lockBusy;
  }, [lockBusy, lockKey]);
  useEffect(() => {
    const dialog = runLockRef.current;
    if (!dialog) return;
    if (runLock && !dialog.open) dialog.showModal();
    if (!runLock && dialog.open) dialog.close();
  }, [runLock]);
  async function stopLockedJob() {
    if (!lockJob || terminalStates.has(lockJob.state)) return;
    setBusy("cancel");
    try {
      await api(`/jobs/${lockJob.id}/cancel`, {});
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  async function action(key: string, fn: () => Promise<void>) {
    // Capture the currently selected job before starting so the run-lock modal
    // attaches to the job this action creates, even if state updates batch.
    if (/^(build|deploy|preview|plan|recover|cleanup|doctor|service-)/.test(key))
      lockStartedJob.current = jobId;
    setBusy(key);
    setError("");
    setNotice("");
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  async function build(importOnly = false) {
    if (!project) return;
    await action("build", async () => {
      const job = await api<Job>(
        `/projects/${project.id}/${importOnly ? "imports" : "builds"}`,
        {},
      );
      trackedJobs.current.add(job.id);
      setJobId(job.id);
      setNotice("构建任务已提交，结果会显示在底部提示和任务记录中。");
    });
  }
  async function makePlan(
    release: Release,
    operation: Plan["operation"] = "publish",
  ) {
    setProjectId(release.projectId);
    await action("plan", async () => {
      const next = await api<Plan>(`/releases/${release.id}/plans`, {
        projectId: release.projectId,
        operation,
        startIfStopped: allowStart,
      });
      setPlan(next);
      setConfirmed(false);
      setTab("review");
    });
  }
  async function deploy() {
    if (!plan || !confirmed) return;
    await action("deploy", async () => {
      const confirmation = await api<{ id: string }>(
        `/plans/${plan.id}/confirmations`,
        { expectedHash: plan.hash },
      );
      const job = await api<Job>("/deployments", {
        planId: plan.id,
        confirmationId: confirmation.id,
      });
      trackedJobs.current.add(job.id);
      setJobId(job.id);
      setPlan(null);
      setNotice("发布任务已提交，完成后会在底部提示并刷新版本状态。");
    });
  }
  async function preview(release: Release) {
    await action("preview", async () => {
      const result = await api<Preview>(`/releases/${release.id}/previews`, {
        address: lan ? "0.0.0.0" : "127.0.0.1",
        ttlMinutes: 60,
      });
      setNotice(
        `预览已启动：${result.urls[0]}。${lan ? "局域网地址请从下方选择，并使用另一台设备核验。" : "当前仅本机可访问。"}`,
      );
    });
  }
  async function pin(release: Release) {
    await action("pin", async () => {
      await api(`/releases/${release.id}/pin`, { pinned: !release.pinned });
    });
  }
  async function service(i: Instance, operation: string) {
    setServicePending((current) => ({ ...current, [i.id]: operation }));
    try {
      await action(`service-${i.id}`, async () => {
        const job = await api<Job>(`/instances/${i.id}/actions`, {
          action: operation,
          expectedRevision: i.revision,
        });
        trackedJobs.current.add(job.id);
        setJobId(job.id);
        setNotice(
          `${operation} 任务已提交。实例状态会自动刷新，也可以稍后在任务记录查看。`,
        );
      });
    } finally {
      if (["start", "stop", "restart"].includes(operation))
        await waitForInstanceRunning(i.id, operation !== "stop");
      setServicePending((current) => {
        const next = { ...current };
        delete next[i.id];
        return next;
      });
    }
  }
  function openNetwork(instanceItem: Instance) {
    setNetworkTarget(instanceItem);
    setNetworkDraft({
      listenAddress: instanceItem.listenAddress,
      port: instanceItem.port,
    });
    networkRef.current?.showModal();
  }
  async function saveNetwork() {
    const target = networkTarget;
    if (!target) return;
    setNetworkBusy(true);
    setError("");
    try {
      await api(`/instances/${target.id}/network`, networkDraft);
      networkRef.current?.close();
      setNetworkTarget(null);
      await refresh();
      await refreshInstanceStatus();
      setNotice(
        "网络设置已更新。实例原本运行中时会自动重启；现在可以用局域网 IP + 端口访问。",
      );
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setNetworkBusy(false);
    }
  }
  function downloadJson(name: string, value: unknown) {
    const blob = new Blob([JSON.stringify(value, null, 2)], {
        type: "application/json;charset=utf-8",
      }),
      url = URL.createObjectURL(blob),
      anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }
  async function exportJob(job: Job) {
    try {
      const logs = await api<TaskEvent[]>(`/jobs/${job.id}/logs`);
      downloadJson(`ngrk-${job.id}.json`, {
        exportedAt: new Date().toISOString(),
        job,
        events: logs,
      });
      setNotice("任务记录已导出");
    } catch (evaluation) {
      setError((evaluation as Error).message);
    }
  }
  async function exportManyJobs(list: Job[]) {
    if (!list.length) return;
    setBusy("export-jobs");
    setError("");
    try {
      const entries = await Promise.all(
        list.map(async (job) => ({
          job,
          events: await api<TaskEvent[]>(`/jobs/${job.id}/logs`),
        })),
      );
      downloadJson(`ngrk-jobs-${Date.now()}.json`, {
        exportedAt: new Date().toISOString(),
        jobs: entries,
      });
      setNotice(`已导出 ${list.length} 条任务记录及其日志`);
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setBusy("");
    }
  }
  function askDeleteJob(job: Job) {
    askDeleteJobs([job]);
  }
  function askDeleteJobs(jobs: Job[]) {
    if (!jobs.length) return;
    setDeleteJobTargets(jobs);
    deleteJobRef.current?.showModal();
  }
  async function deleteJob() {
    const targets = deleteJobTargets;
    if (!targets.length) return;
    setBusy("delete-job");
    setError("");
    try {
      if (targets.length === 1)
        await api(`/jobs/${targets[0].id}`, undefined, "DELETE");
      else
        await api("/jobs/delete-batch", {
          ids: targets.map((job) => job.id),
        });
      deleteJobRef.current?.close();
      setDeleteJobTargets([]);
      if (targets.some((job) => job.id === jobId)) setJobId("");
      await refresh();
      setNotice(`已删除 ${targets.length} 条任务记录`);
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setBusy("");
    }
  }
  async function refreshInstanceStatus() {
    const entries = await Promise.all(
      (snapshot?.instances ?? []).map(
        async (instanceItem) =>
          [
            instanceItem.id,
            await api<{
              running: boolean;
              identityVerified: boolean;
              pid?: number;
            }>(`/instances/${instanceItem.id}/status`),
          ] as const,
      ),
    );
    setInstanceStatus(Object.fromEntries(entries));
  }
  async function cleanupPort() {
    const target = portCleanupTarget;
    if (!target) return;
    setBusy("cleanup-port");
    setError("");
    try {
      const result = await api<{ killed: boolean; message: string }>(
        `/instances/${target.id}/cleanup-port`,
        {},
      );
      portCleanupRef.current?.close();
      setPortCleanupTarget(null);
      setNotice(result.message);
      await refreshInstanceStatus();
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setBusy("");
    }
  }
  async function waitForInstanceRunning(
    instanceId: string,
    expected: boolean,
  ) {
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise((resolve) => window.setTimeout(resolve, 400));
      try {
        const status = await api<{
          running: boolean;
          identityVerified: boolean;
          pid?: number;
        }>(`/instances/${instanceId}/status`);
        setInstanceStatus((current) => ({
          ...current,
          [instanceId]: status,
        }));
        if (status.running === expected) return;
      } catch {
        /* keep polling */
      }
    }
  }
  async function checkInstances() {
    await action("status", async () => {
      await refreshInstanceStatus();
      setNotice("实例状态已更新");
    });
  }
  async function loadNginxVersions() {
    try {
      const state = await api<NginxVersionsState>("/nginx/versions");
      setNginxVersions(state);
      setNginxVersionDir((current) => current || state.directory);
    } catch (evaluation) {
      setError((evaluation as Error).message);
    }
  }
  async function loadSystemNginx() {
    try {
      setSystemNginx(await api<SystemNginxState>("/system/nginx"));
    } catch (evaluation) {
      setError((evaluation as Error).message);
    }
  }
  async function systemNginxAction(
    action: "test" | "start" | "stop" | "reload",
  ) {
    setSystemNginxBusy(action);
    setError("");
    try {
      const result = await api<SystemNginxState | { code: number; output: string }>(
        "/system/nginx/actions",
        { action },
      );
      if ("running" in result) setSystemNginx(result);
      else setNotice(result.output.trim() || "系统 Nginx 配置校验通过");
      if (action === "start")
        setNotice("系统 Nginx 已启动，快速部署站点现在可以访问。");
      if (action === "stop")
        setNotice("系统 Nginx 已停止；快速部署站点将无法访问。");
      if (action === "reload") {
        setNotice("系统 Nginx 已平滑重载。");
        await loadSystemNginx();
      }
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setSystemNginxBusy("");
    }
  }
  async function applySystemBinary() {
    if (!systemBinaryDraft) return;
    setSystemNginxBusy("binary");
    setError("");
    try {
      const state = await api<SystemNginxState>("/system/nginx/binary", {
        binary: systemBinaryDraft,
      });
      setSystemNginx(state);
      setSystemBinaryDraft(state.binary ?? systemBinaryDraft);
      setNotice(
        `系统 Nginx 已切换到 ${state.version ?? "所选版本"}；运行中的实例会自动重启。`,
      );
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setSystemNginxBusy("");
    }
  }
  async function openSystemConfig() {
    setError("");
    try {
      const config = await api<{ path: string; content: string }>(
        "/system/nginx/config",
      );
      setSystemConfigEditor(config);
      systemConfigRef.current?.showModal();
    } catch (evaluation) {
      setError((evaluation as Error).message);
    }
  }
  async function saveSystemConfig() {
    if (!systemConfigEditor) return;
    setSystemConfigBusy("save");
    setError("");
    try {
      const result = await api<{
        path: string;
        content: string;
        reloaded: boolean;
      }>("/system/nginx/config", {
        content: systemConfigEditor.content,
      });
      setSystemConfigEditor({ path: result.path, content: result.content });
      systemConfigRef.current?.close();
      setSystemConfigEditor(null);
      setNotice(
        result.reloaded
          ? "nginx.conf 已保存、校验通过并平滑重载。"
          : "nginx.conf 已保存并通过校验；Nginx 当前未运行。",
      );
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setSystemConfigBusy("");
    }
  }
  function askSystemNginx(action: "stop" | "reload") {
    setConfirmSystemNginx(action);
    systemNginxConfirmRef.current?.showModal();
  }
  async function openRemoteVersions() {
    remoteVersionRef.current?.showModal();
    setRemoteVersionBusy("load");
    setError("");
    try {
      setRemoteVersions(
        await api<{ platform: string; versions: string[] }>(
          "/nginx/versions/remote",
        ),
      );
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setRemoteVersionBusy("");
    }
  }
  async function downloadOfficialVersion(version: string) {
    setRemoteVersionBusy(`download-${version}`);
    setError("");
    try {
      const entry = await api<NginxVersion>("/nginx/versions/download", {
        version,
      });
      await loadNginxVersions();
      setNotice(`已下载并导入 Nginx ${entry.version}`);
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setRemoteVersionBusy("");
    }
  }
  async function importNginxVersion() {
    setNginxVersionBusy("import");
    setError("");
    try {
      const result = await api<{ path: string }>("/system/pick-folder", {
        initial: nginxVersionDir || undefined,
      });
      const version = await api<NginxVersion>("/nginx/versions/import", {
        source: result.path,
      });
      await loadNginxVersions();
      setNotice(`已导入 Nginx ${version.version}，可在实例卡片中切换。`);
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setNginxVersionBusy("");
    }
  }
  async function saveNginxVersionDir() {
    if (!nginxVersionDir.trim()) return;
    setNginxVersionBusy("directory");
    try {
      const state = await api<NginxVersionsState>("/nginx/versions/settings", {
        directory: nginxVersionDir.trim(),
      });
      setNginxVersions(state);
      setNginxVersionDir(state.directory);
      setNotice("Nginx 版本目录已保存");
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setNginxVersionBusy("");
    }
  }
  async function applyInstanceBinary(instanceId: string) {
    const binary = binaryDrafts[instanceId];
    if (!binary) return;
    setNginxVersionBusy(`apply-${instanceId}`);
    setError("");
    try {
      await api(`/instances/${instanceId}/binary`, { binary });
      await refresh();
      await loadNginxVersions();
      setNotice("版本已切换；如果实例正在运行，请重启后生效。");
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setNginxVersionBusy("");
    }
  }
  async function submitInstance(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    await action("create-instance", async () => {
      await api("/instances", {
        name: data.get("name"),
        binary: data.get("binary"),
        storageRoot: data.get("storageRoot"),
        port: Number(data.get("port")),
        listenAddress: data.get("listenAddress"),
        serverName: data.get("serverName"),
      });
      setShowForm(null);
      setNotice("实例已登记，nginx -t 通过。");
    });
  }
  function openProjectForm() {
    setProjectDraft({
      projectRoot: "",
      name: "",
      id: "",
      mountPath: "/app/",
      storageRoot: system ? `${system.runtimeRoot}/storage` : "",
      instanceId: snapshot?.instances[0]?.id ?? "",
      outputDir: "dist",
      script: "build",
      packageManager: "pnpm",
      routerMode: "history",
    });
    setProjectDetected("");
    projectInspected.current = "";
    projectNameTouched.current = false;
    projectIdTouched.current = false;
    setShowForm("project");
  }
  async function inspectProjectPath(input: string, forceAuto = false) {
    const pathValue = input.trim();
    if (!pathValue) return;
    setProjectPicking(true);
    setError("");
    try {
      const defaults = await api<QuickDefaults>(
          `/quick/defaults?projectRoot=${encodeURIComponent(pathValue)}`,
        ),
        detected = defaults.detection,
        folderName = pathValue.split(/[\\/]/).filter(Boolean).pop() ?? "app",
        detectedId = projectSlug(detected?.name ?? folderName),
        detectedName = detected?.name ?? folderName;
      setProjectDraft((current) => {
        const useAutoName = forceAuto || !projectNameTouched.current,
          useAutoId = forceAuto || !projectIdTouched.current,
          nextId = useAutoId ? detectedId : current.id;
        return {
          ...current,
          projectRoot: pathValue,
          name: useAutoName ? detectedName : current.name,
          id: nextId,
          mountPath: useAutoId ? `/${nextId}/` : current.mountPath,
          outputDir: detected?.outputDir ?? "dist",
          packageManager: detected?.packageManager ?? "pnpm",
        };
      });
      if (forceAuto) {
        projectNameTouched.current = false;
        projectIdTouched.current = false;
      }
      projectInspected.current = pathValue;
      setProjectDetected(
        detected
          ? `${detected.framework} · ${detected.packageManager} · ${detected.outputDir}/`
          : "静态目录 · 直接接入",
      );
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setProjectPicking(false);
    }
  }
  async function pickProjectFolder() {
    try {
      const result = await api<{ path: string }>("/system/pick-folder", {
        initial: projectDraft.projectRoot || undefined,
      });
      await inspectProjectPath(result.path, true);
    } catch (evaluation) {
      setError((evaluation as Error).message);
    }
  }
  async function submitProject(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const storageRoot =
      projectDraft.storageRoot.trim() ||
      (system ? `${system.runtimeRoot}/storage` : "");
    if (!storageRoot) {
      setError("无法确定统一版本存储目录，请在高级设置中填写。");
      return;
    }
    await action("create-project", async () => {
      const mount = projectDraft.mountPath.endsWith("/")
        ? projectDraft.mountPath
        : `${projectDraft.mountPath}/`;
      const result = await api<Project>("/projects", {
        ...projectDraft,
        storageRoot,
        mountPath: mount,
        assetBase: mount,
        routerBase: mount,
        navigationPaths: [],
      });
      setProjectId(result.id);
      setShowForm(null);
      setView("directory");
      setPane("project");
      setPlan(null);
      setTab("overview");
      setNotice(
        "项目已接入。下一步构建新版本，构建完成后可以预览并发布。",
      );
    });
  }
  function updateProject(patch: Partial<ProjectDraft>) {
    setProjectDraft((current) => ({ ...current, ...patch }));
  }
  async function savePreviewName(id: string, name: string) {
    await action("preview-name", async () => {
      await api(`/previews/${id}/name`, { name });
    });
  }
  async function openTrash() {
    trashRef.current?.showModal();
    setTrashBusy("load");
    try {
      setQuickTrash(await api<QuickTrashState>("/quick/trash"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setTrashBusy("");
    }
  }
  async function restoreQuick(id: string) {
    setTrashBusy(id);
    setError("");
    try {
      await api(`/quick/trash/${id}/restore`, {});
      setQuickTrash(await api<QuickTrashState>("/quick/trash"));
      setNotice("发布目录已恢复。站点需要重新部署后才会再次对外访问。");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setTrashBusy("");
    }
  }
  async function purgeQuick(id: string) {
    setTrashBusy(id);
    setError("");
    try {
      await api(`/quick/trash/${id}`, undefined, "DELETE");
      setQuickTrash(await api<QuickTrashState>("/quick/trash"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setTrashBusy("");
    }
  }
  async function restoreRelease(id: string) {
    setTrashBusy(id);
    setError("");
    try {
      await api(`/releases/${id}/restore`, {});
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setTrashBusy("");
    }
  }
  async function purgeRelease(id: string) {
    setTrashBusy(id);
    setError("");
    try {
      await api(`/releases/${id}`, undefined, "DELETE");
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setTrashBusy("");
    }
  }
  function askTrashRelease(release: Release) {
    setReleaseTrashTarget(release);
    releaseTrashRef.current?.showModal();
  }
  async function confirmTrashRelease() {
    if (!releaseTrashTarget) return;
    const id = releaseTrashTarget.id;
    releaseTrashRef.current?.close();
    await action("trash-release", async () => {
      await api(`/releases/${id}/trash`, {});
      setNotice("版本已移入回收站，可在左下角恢复或彻底删除。");
    });
  }
  function chooseProject(p: Project) {
    setProjectId(p.id);
    setView("directory");
    setPlan(null);
    setJobId("");
  }
  const directoryPanes = [
    ["quick", "一键上线", Rocket],
    ["project", "接入项目", FolderGit2],
    ["activity", "任务记录", Activity],
    ["releases", "版本仓库", History],
  ] as const;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="/">
          <span className="brand-mark">
            <Layers3 size={23} />
          </span>
          <span>
            Release Kit<small>NGINX WORKSPACE</small>
          </span>
        </a>
        <div className="workspace-label">
          <span className="workspace-avatar">本</span>
          <span>
            本机工作空间
            <small>
              {system?.platform === "win32"
                ? "Windows"
                : system?.platform === "linux"
                  ? "Linux"
                  : "正在连接"}
            </small>
          </span>
        </div>
        <nav aria-label="主导航">
          <button
            className={`nav-item ${view === "nginx" ? "selected" : ""}`}
            onClick={() => setView("nginx")}
          >
            <Server size={18} />
            Nginx 实例
            <span className="nav-count">{snapshot?.instances.length ?? 0}</span>
          </button>
        </nav>
        <div className="sidebar-projects">
          <div className="sidebar-heading">
            目录
            <button
              className="directory-add"
              aria-label="添加项目"
              onClick={() => {
                setView("directory");
                openProjectForm();
              }}
            >
              <Plus size={14} />
              添加项目
            </button>
          </div>
          <div className="sidebar-project-scroll">
            {snapshot?.projects.length ? (
              snapshot.projects.map((p) => (
                <button
                  key={p.id}
                  className={`project-shortcut ${
                    view === "directory" && project?.id === p.id ? "current" : ""
                  }`}
                  onClick={() => chooseProject(p)}
                >
                  <span
                    className={`project-dot ${p.activeReleaseId && !p.paused ? "live" : ""}`}
                  />
                  <span className="project-shortcut-copy">
                    <strong>{p.name}</strong>
                    <small>{p.mountPath}</small>
                  </span>
                </button>
              ))
            ) : (
              <p className="sidebar-project-empty">还没有目录。点「添加项目」接入。</p>
            )}
          </div>
        </div>
        <div className="sidebar-bottom">
          <button
            type="button"
            className="trash-entry"
            onClick={() => void openTrash()}
          >
            <Trash2 size={15} />
            回收站
            <span className="nav-count">
              {(trashedReleases.length ?? 0) + (quickTrash?.entries.length ?? 0)}
            </span>
          </button>
          <div className="local-indicator">
            <span className="status-dot" />
            本机管理 · 独立受管实例
          </div>
          <p>每一个上线版本，都有可核验的来源。</p>
          <button
            className="logout"
            onClick={() =>
              void fetch("/api/auth", { method: "DELETE" }).then(() =>
                window.location.reload(),
              )
            }
          >
            <LogOut size={14} />
            断开此浏览器
          </button>
        </div>
      </aside>
      <main className="main-area">
        <header className="topbar">
          <div className="breadcrumbs">
            工作空间<span>/</span>
            <strong>
              {view === "nginx"
                ? "Nginx 实例"
                : project
                    ? `${project.name} / ${
                        directoryPanes.find((item) => item[0] === pane)?.[1]
                      }`
                    : "目录"}
            </strong>
          </div>
          <div className="topbar-meta">
            <span className="connection-pill">
              <span className="status-dot" />
              {snapshot ? "Worker 已连接" : "连接中"}
            </span>
            <button
              className="icon-button"
              aria-label="刷新数据"
              onClick={() => void refresh()}
            >
              <RefreshCw size={16} />
            </button>
          </div>
        </header>
        <div
          className={`page-content ${
            view === "directory" && pane === "activity"
              ? "page-content-jobs"
              : ""
          }`}
        >
          {!snapshot ? (
            <div className="page-skeleton">
              <div />
              <div />
              <div />
            </div>
          ) : null}
          {view === "directory" && !project && snapshot ? (
            <HomeSites
              projects={snapshot.projects}
              onOpen={chooseProject}
              onAdd={openProjectForm}
            />
          ) : null}
          {view === "directory" && project ? (
            <div className="directory-bar">
              <div>
                <h1>{project?.name ?? "选择一个目录"}</h1>
                <p className="muted">
                  {project
                    ? project.projectRoot
                    : "在左侧添加项目。点开目录后，在这里切换上线、接入、任务和版本。"}
                </p>
              </div>
              <div className="directory-switch" role="tablist" aria-label="目录操作">
                {directoryPanes.map(([key, label, Icon]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={pane === key}
                    disabled={!project && key !== "quick"}
                    onClick={() => setPane(key)}
                  >
                    <Icon size={15} />
                    {label}
                    {key === "releases" && project ? (
                      <span>{releases.length}</span>
                    ) : null}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {view === "directory" && pane === "quick" && project ? (
            <QuickWorkspace
              key={project.id}
              directory={project.projectRoot}
              system={system}
            />
          ) : null}
          {view === "directory" && pane === "activity" && project ? (
            <JobPanel
              job={currentJob}
              jobs={jobs}
              events={events}
              onSelect={setJobId}
              selectedId={jobId}
              onExport={(target) => void exportJob(target)}
              onDelete={askDeleteJob}
              onExportMany={exportManyJobs}
              onDeleteMany={askDeleteJobs}
            />
          ) : null}
          {view === "directory" && pane === "releases" && project ? (
            <VersionTable
              releases={releases}
              project={project}
              busy={!!busy}
              onPreview={preview}
              onPlan={makePlan}
              onPin={pin}
              onTrash={askTrashRelease}
            />
          ) : null}
          {view === "directory" && pane === "project" ? (
            <>
              {project ? (
                <>
                  <div className="project-next">
                    <span className="project-next-label">下一步</span>
                    <div>
                      <strong>
                        {!latestRelease
                          ? "构建第一个版本"
                          : latestRelease.id !== project.activeReleaseId
                            ? "预览新版本，然后确认发布"
                            : "当前版本已上线，可以继续更新"}
                      </strong>
                      <p>
                        {!latestRelease
                          ? "点击构建后，工具会运行项目 build 脚本并收集不可变产物。"
                          : latestRelease.id !== project.activeReleaseId
                            ? "先打开预览确认访问效果，再生成发布计划并确认上线。"
                            : "线上访问正常。修改代码后可再次构建并发布新版本。"}
                      </p>
                    </div>
                    <div className="project-next-actions">
                      {!latestRelease ? (
                        <button
                          className="button primary"
                          disabled={!!busy || projectBusy}
                          onClick={() => void build()}
                        >
                          <Play size={15} /> 开始构建第一个版本
                        </button>
                      ) : latestRelease.id !== project.activeReleaseId ? (
                        <>
                          <button
                            className="button"
                            disabled={!!busy}
                            onClick={() => void preview(latestRelease)}
                          >
                            <ExternalLink size={15} /> 预览新版本
                          </button>
                          <button
                            className="button primary"
                            disabled={!!busy}
                            onClick={() => void makePlan(latestRelease)}
                          >
                            生成发布计划 <ArrowRight size={15} />
                          </button>
                        </>
                      ) : (
                        <button
                          className="button primary"
                          disabled={!!busy || projectBusy}
                          onClick={() => void build()}
                        >
                          <Play size={15} /> 发布新版本
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="project-meta">
                    <span>挂载 {project.mountPath}</span>
                    <span>{project.routerMode}</span>
                    <span>{project.packageManager}</span>
                    <span>产物 {project.outputDir}/</span>
                  </div>
                  <div className="tabs" role="tablist" aria-label="项目视图">
                    {[
                      ["overview", "发布概览"],
                      ["review", "配置审查"],
                    ].map(([key, label]) => (
                      <button
                        role="tab"
                        aria-selected={tab === key}
                        key={key}
                        className={tab === key ? "active" : ""}
                        onClick={() => setTab(key)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  {tab === "overview" ? (
                    <>
                      <section className="release-summary">
                        <div className="release-summary-main">
                          <div className="section-title">
                            <span className="muted">当前线上版本</span>
                            <Status
                              state={
                                project.paused
                                  ? "paused"
                                  : activeRelease
                                    ? "succeeded"
                                    : "queued"
                              }
                            />
                          </div>
                          <h2>
                            {project.paused
                              ? "项目已暂停"
                              : activeRelease
                                ? activeRelease.id
                                : "还没有发布版本"}
                          </h2>
                          <p className="muted">
                            {activeRelease
                              ? `构建于 ${date(activeRelease.createdAt)} · ${activeRelease.files.length} 个文件 · ${size(activeRelease.bytes)}`
                              : "先构建一个版本，然后在预览中确认访问效果。"}
                          </p>
                          {instance && activeRelease ? (
                            <a
                              className="site-url"
                              href={`http://${instance.listenAddress === "0.0.0.0" ? "127.0.0.1" : instance.listenAddress}:${instance.port}${project.mountPath}`}
                              target="_blank"
                              rel="noreferrer"
                            >
                              <ExternalLink size={15} />
                              {`http://${instance.listenAddress === "0.0.0.0" ? "127.0.0.1" : instance.listenAddress}:${instance.port}${project.mountPath}`}
                            </a>
                          ) : null}
                          <div className="inline-actions">
                            {activeRelease ? (
                              <button
                                className="text-button"
                                disabled={!!busy}
                                onClick={() =>
                                  void makePlan(
                                    activeRelease,
                                    project.paused ? "resume" : "pause",
                                  )
                                }
                              >
                                {project.paused ? (
                                  <Play size={14} />
                                ) : (
                                  <Pause size={14} />
                                )}
                                {project.paused ? "恢复访问" : "暂停此项目"}
                              </button>
                            ) : null}
                            <button
                              className="text-button"
                              disabled={!!busy}
                              onClick={() =>
                                void action("doctor", async () => {
                                  const result = await api<{
                                    tests: {
                                      name: string;
                                      ok: boolean;
                                      detail: string;
                                    }[];
                                  }>(`/projects/${project.id}/doctor`, {});
                                  setNotice(
                                    result.tests
                                      .map(
                                        (t) =>
                                          `${t.ok ? "通过" : "未通过"}：${t.name}（${t.detail}）`,
                                      )
                                      .join("；"),
                                  );
                                })
                              }
                            >
                              <ShieldCheck size={14} />
                              环境检查
                            </button>
                          </div>
                        </div>
                        <div className="path-summary">
                          <span className="small muted">发布路径</span>
                          <div>
                            <Box size={16} />
                            <span>构建输出</span>
                            <code>{project.outputDir}/</code>
                          </div>
                          <ArrowDownToLine size={16} />
                          <div>
                            <FolderGit2 size={16} />
                            <span>统一版本目录</span>
                          </div>
                          <code className="path-value">
                            {project.storageRoot}
                          </code>
                          <ArrowDownToLine size={16} />
                          <div>
                            <Network size={16} />
                            <span>Nginx 挂载路径</span>
                            <code>{project.mountPath}</code>
                          </div>
                        </div>
                      </section>
                      <div className="overview-columns">
                        <section className="panel">
                          <div className="panel-heading">
                            <h3>局域网预览</h3>
                            <span className="muted small">
                              同一份不可变产物
                            </span>
                          </div>
                          <label className="checkbox-row">
                            <input
                              type="checkbox"
                              checked={lan}
                              onChange={(e) => setLan(e.target.checked)}
                            />
                            允许局域网设备访问预览
                          </label>
                          <p className="small muted">
                            局域网地址需要另一台设备实际核验；本机探测不代表防火墙已放行。
                          </p>
                          {previews.length ? (
                            previews.map((p) => (
                              <div className="preview-item" key={p.id}>
                                <div>
                                  <strong>{p.name || "未命名预览"}</strong>
                                  <span className="small muted">
                                    {p.releaseId} · 到期 {date(p.expiresAt)}
                                  </span>
                                </div>
                                <PreviewName
                                  preview={p}
                                  busy={!!busy}
                                  onSave={savePreviewName}
                                />
                                {p.urls.map((url) => (
                                  <a
                                    key={url}
                                    href={url}
                                    target="_blank"
                                    rel="noreferrer"
                                  >
                                    {url}
                                    <ExternalLink size={12} />
                                  </a>
                                ))}
                                <button
                                  className="text-button danger"
                                  data-preview-action="stop"
                                  disabled={!!busy}
                                  onClick={() =>
                                    void action("stop-preview", async () => {
                                      await api(
                                        `/previews/${p.id}`,
                                        undefined,
                                        "DELETE",
                                      );
                                    })
                                  }
                                >
                                  停止预览
                                </button>
                                <PreviewCode urls={p.urls} />
                              </div>
                            ))
                          ) : (
                            <div className="quiet-empty">
                              构建完成后，点「预览新版本」会启动一个独立的 Nginx
                              预览。预览出现后可以给它起名字。
                            </div>
                          )}
                        </section>
                        <section className="panel">
                          <div className="panel-heading">
                            <h3>最近任务</h3>
                            <button
                              className="text-button"
                              onClick={() => setPane("activity")}
                            >
                              查看日志
                              <ArrowRight size={13} />
                            </button>
                          </div>
                          {jobs.length ? (
                            jobs.slice(0, 5).map((j) => (
                              <button
                                className="job-row"
                                key={j.id}
                                onClick={() => {
                                  setJobId(j.id);
                                  setPane("activity");
                                }}
                              >
                                <span className="job-icon">
                                  {j.kind === "build" ? (
                                    <Terminal size={16} />
                                  ) : (
                                    <GitBranch size={16} />
                                  )}
                                </span>
                                <span>
                                  <strong>
                                    {j.kind === "build"
                                      ? "构建"
                                      : (j.operation ?? j.kind)}
                                  </strong>
                                  <small>{date(j.createdAt)}</small>
                                </span>
                                <Status state={j.state} />
                              </button>
                            ))
                          ) : (
                            <div className="quiet-empty">
                              你的构建和发布记录将在这里保留。
                            </div>
                          )}
                        </section>
                      </div>
                    </>
                  ) : null}
                  {tab === "versions" ? (
                    <VersionTable
                      releases={releases}
                      project={project}
                      busy={!!busy}
                      onPreview={preview}
                      onPlan={makePlan}
                      onPin={pin}
                      onTrash={askTrashRelease}
                    />
                  ) : null}
                  {tab === "review" ? (
                    <section className="review-layout">
                      {plan ? (
                        <>
                          <div className="review-heading">
                            <div>
                              <h2>
                                {
                                  {
                                    publish: "确认发布",
                                    rollback: "历史版本回退",
                                    pause: "暂停项目",
                                    resume: "恢复项目",
                                  }[plan.operation]
                                }
                              </h2>
                              <p className="muted">
                                {plan.releaseId} · 影响{" "}
                                {plan.affectedProjects.length} 个受管项目 ·
                                配置基线 r{plan.baseRevision}
                              </p>
                            </div>
                            <span className="hash-label">
                              计划 {plan.hash.slice(0, 12)}
                            </span>
                          </div>
                          <PathTrace
                            key={plan.id}
                            planId={plan.id}
                            mountPath={project.mountPath}
                          />
                          <TopologyView
                            topology={plan.topology}
                            onSelect={(line) => {
                              setSelectedLine(line);
                              setConfigView("full");
                              configRef.current?.scrollIntoView({
                                behavior: "smooth",
                                block: "center",
                              });
                            }}
                          />
                          <div className="config-header">
                            <div>
                              <Code2 size={16} />
                              <strong>managed-sites.conf</strong>
                            </div>
                            <div className="segmented">
                              <button
                                className={
                                  configView === "diff" ? "active" : ""
                                }
                                onClick={() => setConfigView("diff")}
                              >
                                变更差异
                              </button>
                              <button
                                className={
                                  configView === "full" ? "active" : ""
                                }
                                onClick={() => setConfigView("full")}
                              >
                                完整配置
                              </button>
                              <button
                                aria-label="复制配置"
                                onClick={() =>
                                  void navigator.clipboard
                                    .writeText(plan.config)
                                    .then(() => setNotice("配置已复制"))
                                }
                              >
                                <Copy size={14} />
                              </button>
                            </div>
                          </div>
                          <pre ref={configRef} className="config-code">
                            {(configView === "diff" ? plan.diff : plan.config)
                              .split("\n")
                              .map((line, index) => (
                                <div
                                  key={index}
                                  className={`${configView === "diff" ? (line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : "") : ""} ${configView === "full" && index + 1 === selectedLine ? "highlight-line" : ""}`}
                                >
                                  <span className="line-number">
                                    {index + 1}
                                  </span>
                                  {line || " "}
                                </div>
                              ))}
                          </pre>
                          <div className="review-confirm">
                            <div>
                              <label className="checkbox-row">
                                <input
                                  type="checkbox"
                                  checked={confirmed}
                                  onChange={(e) =>
                                    setConfirmed(e.target.checked)
                                  }
                                />
                                我已核对版本、访问路径和配置变更
                              </label>
                              <p className="small muted">
                                将执行真实 nginx
                                -t、平滑加载和访问核验；失败时尝试恢复事务前状态。
                              </p>
                              {plan.startIfStopped ? (
                                <span className="small">
                                  此计划已授权在实例停止时启动它。
                                </span>
                              ) : null}
                            </div>
                            <button
                              className="button primary"
                              disabled={!confirmed || !!busy || projectBusy}
                              onClick={() => void deploy()}
                            >
                              {busy === "deploy" ? (
                                <Loader2 className="spin" size={16} />
                              ) : (
                                <Check size={16} />
                              )}
                              确认
                              {plan.operation === "pause"
                                ? "暂停"
                                : plan.operation === "resume"
                                  ? "恢复"
                                  : plan.operation === "rollback"
                                    ? "回退"
                                    : "发布"}
                            </button>
                          </div>
                        </>
                      ) : (
                        <Empty title="先选择一个版本">
                          在历史版本或待发布产物中点击“审查发布”，查看真实路径图和配置差异。
                        </Empty>
                      )}
                      <label className="checkbox-row allow-start">
                        <input
                          type="checkbox"
                          checked={allowStart}
                          onChange={(e) => {
                            const enabled = e.target.checked;
                            setAllowStart(enabled);
                            setConfirmed(false);
                            if (plan)
                              void action("plan", async () => {
                                const next = await api<Plan>(
                                  `/releases/${plan.releaseId}/plans`,
                                  {
                                    projectId: plan.projectId,
                                    operation: plan.operation,
                                    startIfStopped: enabled,
                                  },
                                );
                                setPlan(next);
                              });
                          }}
                        />
                        生成计划时，允许启动已停止的目标实例
                      </label>
                    </section>
                  ) : null}
                  {tab === "logs" ? (
                    <JobPanel
                      job={currentJob}
                      jobs={jobs}
                      events={events}
                      onSelect={setJobId}
                      selectedId={jobId}
                      onExport={(target) => void exportJob(target)}
                      onDelete={askDeleteJob}
                      onExportMany={exportManyJobs}
                      onDeleteMany={askDeleteJobs}
                    />
                  ) : null}
                  <div className="project-footer">
                    <span>
                      <ShieldCheck size={14} />
                      配置与访问检查由本机 Worker 执行
                    </span>
                    <button
                      className="text-button"
                      disabled={!!busy}
                      onClick={() => void build(true)}
                    >
                      导入已有 dist
                    </button>
                    <button
                      className="text-button"
                      disabled={!!busy}
                      onClick={() =>
                        void action("cleanup", async () => {
                          const job = await api<Job>(
                            `/projects/${project.id}/cleanup`,
                            {},
                          );
                          trackedJobs.current.add(job.id);
                          setJobId(job.id);
                          setNotice("清理任务已提交，可在任务记录查看结果。");
                        })
                      }
                    >
                      清理过期版本
                    </button>
                  </div>
                </>
              ) : null}
            </>
          ) : null}
          {view === "nginx" ? (
            <>
              <div className="page-heading">
                <div>
                  <p className="context-label">服务管理</p>
                  <h1>Nginx 实例</h1>
                  <p className="muted">
                    管理独立 prefix、PID 与配置，明确每次操作的影响范围。
                  </p>
                </div>
                <div className="heading-actions">
                  <button
                    className="button"
                    onClick={() => void checkInstances()}
                    disabled={!!busy}
                  >
                    <RefreshCw size={15} />
                    检测状态
                  </button>
                  <button
                    className="button primary"
                    onClick={() => setShowForm("instance")}
                  >
                    <Plus size={16} />
                    登记实例
                  </button>
                </div>
              </div>
              <section
                className={`panel system-nginx-panel ${
                  systemNginx?.running ? "running" : "stopped"
                }`}
              >
                <div className="panel-heading">
                  <div>
                    <h3>
                      系统 Nginx
                      <span
                        className={`status ${
                          systemNginx?.running ? "good" : "warning"
                        }`}
                      >
                        {systemNginx === null
                          ? "检测中"
                          : systemNginx.running
                            ? "运行中"
                            : "未运行"}
                      </span>
                    </h3>
                    <p className="small muted">
                      快速部署站点由这个 Nginx 提供访问。可在这里启动/停止、
                      切换版本并编辑 nginx.conf；保存前会自动校验。
                    </p>
                  </div>
                  <div className="system-nginx-actions">
                    <button
                      className={`button ${
                        systemNginx?.running ? "danger" : "primary"
                      }`}
                      disabled={!!systemNginxBusy || !systemNginx?.available}
                      onClick={() => {
                        if (systemNginx?.running) askSystemNginx("stop");
                        else void systemNginxAction("start");
                      }}
                    >
                      {systemNginxBusy === "start" ||
                      systemNginxBusy === "stop" ? (
                        <Loader2 className="spin" size={14} />
                      ) : systemNginx?.running ? (
                        <Square size={14} />
                      ) : (
                        <Play size={14} />
                      )}
                      {systemNginxBusy === "start"
                        ? "正在启动…"
                        : systemNginxBusy === "stop"
                          ? "正在停止…"
                          : systemNginx?.running
                            ? "停止"
                            : "启动"}
                    </button>
                    <button
                      className="button"
                      disabled={!!systemNginxBusy || !systemNginx?.available}
                      onClick={() => void systemNginxAction("test")}
                    >
                      {systemNginxBusy === "test" ? (
                        <Loader2 className="spin" size={14} />
                      ) : (
                        <ShieldCheck size={14} />
                      )}
                      校验
                    </button>
                    <button
                      className="button"
                      disabled={
                        !!systemNginxBusy || !systemNginx?.running
                      }
                      onClick={() => askSystemNginx("reload")}
                    >
                      <RefreshCw size={14} />
                      重载
                    </button>
                    <button
                      className="button"
                      onClick={() => void openSystemConfig()}
                    >
                      <Terminal size={14} />
                      编辑 nginx.conf
                    </button>
                  </div>
                </div>
                {systemNginx?.available ? (
                  <>
                    <dl className="system-nginx-details">
                      <div>
                        <dt>版本</dt>
                        <dd>Nginx {systemNginx.version ?? "未知"}</dd>
                      </div>
                      <div>
                        <dt>二进制</dt>
                        <dd>{systemNginx.binary}</dd>
                      </div>
                      <div>
                        <dt>配置文件</dt>
                        <dd>{systemNginx.configPath}</dd>
                      </div>
                      <div>
                        <dt>监听</dt>
                        <dd>0.0.0.0:{systemNginx.port}</dd>
                      </div>
                    </dl>
                    <div className="system-nginx-version">
                      <span>运行版本</span>
                      <select
                        value={systemBinaryDraft}
                        onChange={(event) =>
                          setSystemBinaryDraft(event.target.value)
                        }
                      >
                        {(nginxVersions?.versions ?? []).map((versionItem) => (
                          <option
                            key={`${versionItem.source}-${versionItem.binary}`}
                            value={versionItem.binary}
                          >
                            Nginx {versionItem.version} ·{" "}
                            {versionItem.source === "managed"
                              ? "版本库"
                              : "系统安装"}
                          </option>
                        ))}
                        {systemBinaryDraft &&
                        !(nginxVersions?.versions ?? []).some(
                          (versionItem) =>
                            versionItem.binary === systemBinaryDraft,
                        ) ? (
                          <option value={systemBinaryDraft}>
                            当前：{systemNginx.version ?? "未知"}
                          </option>
                        ) : null}
                      </select>
                      <button
                        type="button"
                        className="button compact"
                        disabled={
                          !!systemNginxBusy ||
                          !systemBinaryDraft ||
                          systemBinaryDraft === systemNginx.binary
                        }
                        onClick={() => void applySystemBinary()}
                      >
                        {systemNginxBusy === "binary" ? (
                          <Loader2 className="spin" size={13} />
                        ) : null}
                        应用版本
                      </button>
                      <span className="small muted">
                        切换只替换二进制，继续使用当前 nginx.conf
                      </span>
                    </div>
                    {systemNginx.running ? (
                      <p className="system-nginx-note ok">
                        快速部署站点可正常访问。地址见「一键上线」右侧站点栏。
                      </p>
                    ) : (
                      <p className="system-nginx-note warn">
                        系统 Nginx 未运行，快速部署站点当前无法访问。点击「启动」恢复。
                      </p>
                    )}
                  </>
                ) : (
                  <p className="system-nginx-note warn">
                    {systemNginx?.message ??
                      "没有找到系统 Nginx 安装。可在一键上线使用独立端口模式，或先安装 Nginx。"}
                  </p>
                )}
              </section>
              {snapshot ? (
                <div className="instance-summary">
                  <span>
                    <Server size={13} />
                    <strong>{snapshot.instances.length}</strong> 个实例
                  </span>
                  <span>
                    <Activity size={13} />
                    <strong>
                      {
                        Object.values(instanceStatus).filter(
                          (item) => item.running,
                        ).length
                      }
                    </strong>{" "}
                    运行中
                  </span>
                  <span>
                    <FolderGit2 size={13} />
                    <strong>{snapshot.projects.length}</strong> 个受管项目
                  </span>
                </div>
              ) : null}
              <div className="banner info">
                <ShieldCheck size={17} />
                <span>
                  {system?.containerized
                    ? "当前运行在 Docker 容器中：实例和站点通过映射端口访问，宿主机不需要安装 Node 或 Nginx。"
                    : "当前支持普通用户运行的独立受管实例。已有系统服务接管、提权 helper 和复杂配置合并尚未启用。"}
                </span>
              </div>
              <section className="panel nginx-versions-panel">
                <div className="panel-heading">
                  <div>
                    <h3>Nginx 版本</h3>
                    <p className="small muted">
                      多版本可以并存；启动或重启任一实例时，只会保留一个
                      Nginx 在运行。
                    </p>
                  </div>
                  <div className="nginx-version-actions">
                    <button
                      className="button"
                      onClick={() => void openRemoteVersions()}
                    >
                      <Download size={15} />
                      下载官方版本
                    </button>
                    <button
                      className="button"
                      disabled={!!nginxVersionBusy}
                      onClick={() => void importNginxVersion()}
                    >
                      {nginxVersionBusy === "import" ? (
                        <Loader2 className="spin" size={15} />
                      ) : (
                        <Plus size={15} />
                      )}
                      导入版本
                    </button>
                  </div>
                </div>
                <label className="field">
                  <span>统一版本目录</span>
                  <div className="input-with-action">
                    <input
                      value={nginxVersionDir}
                      onChange={(event) =>
                        setNginxVersionDir(event.target.value)
                      }
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className="button"
                      disabled={
                        !!nginxVersionBusy || !nginxVersionDir.trim()
                      }
                      onClick={() => void saveNginxVersionDir()}
                    >
                      {nginxVersionBusy === "directory" ? (
                        <Loader2 className="spin" size={14} />
                      ) : null}
                      保存
                    </button>
                  </div>
                  <small>
                    导入时会把整个 Nginx 安装目录复制到这里，并按版本号命名。
                  </small>
                </label>
                <div className="nginx-version-list">
                  {nginxVersions?.versions.length ? (
                    nginxVersions.versions.map((versionItem) => (
                      <div
                        className="nginx-version-item"
                        key={`${versionItem.source}-${versionItem.binary}`}
                      >
                        <div>
                          <strong>Nginx {versionItem.version}</strong>
                          <span>
                            {versionItem.source === "managed"
                              ? "统一目录"
                              : "系统安装"}
                          </span>
                        </div>
                        <code title={versionItem.binary}>
                          {versionItem.binary}
                        </code>
                      </div>
                    ))
                  ) : (
                    <p className="quiet-empty">
                      还没有可用的 Nginx 版本。点击「导入版本」选择一个 Nginx
                      安装目录。
                    </p>
                  )}
                </div>
              </section>
              <details className="managed-instances">
                <summary>
                  独立发布实例（项目工作台，可选）
                  <span>
                    {snapshot?.instances.length ?? 0} 个实例 · 使用独立
                    prefix，不修改系统 nginx.conf
                  </span>
                </summary>
                <div className="workspace-subhead">
                  <div>
                    <h3>受管实例</h3>
                    <p className="small muted">
                      项目工作台构建和发布使用独立 prefix
                      的受管实例，与系统 Nginx 分开管理。
                    </p>
                  </div>
                </div>
                <div className="instance-grid">
                {snapshot?.instances.map((i) => {
                  const running = instanceStatus[i.id]?.running,
                    pending = servicePending[i.id];
                  return (
                  <section className="panel instance-panel" key={i.id}>
                  <div className="panel-heading">
                    <div className="instance-title">
                      <span className="icon-tile">
                        <Server size={22} />
                      </span>
                      <div>
                        <h3>{i.name}</h3>
                        <p className="muted small">
                          Nginx{" "}
                          {nginxVersions?.versions.find(
                            (versionItem) => versionItem.binary === i.binary,
                          )?.version ?? "未知"}{" "}
                          · {i.listenAddress}:{i.port} · 配置版本 r
                          {i.revision}
                        </p>
                      </div>
                    </div>
                    <span className="status neutral">
                      {i.state === "recovery_required"
                        ? "需要人工恢复"
                        : instanceStatus[i.id]
                          ? instanceStatus[i.id].running
                            ? instanceStatus[i.id].identityVerified
                              ? "运行中 · 身份已核验"
                              : "运行中 · 身份未核验"
                            : "已停止"
                          : "尚未检测"}
                    </span>
                  </div>
                  <dl className="instance-details">
                    <div>
                      <dt>二进制</dt>
                      <dd>{i.binary}</dd>
                    </div>
                    <div>
                      <dt>配置目录</dt>
                      <dd>{i.prefix}</dd>
                    </div>
                    <div>
                      <dt>承载项目</dt>
                      <dd>
                        {snapshot.projects
                          .filter((p) => p.instanceId === i.id)
                          .map((p) => p.name)
                          .join("、") || "暂无项目"}
                      </dd>
                    </div>
                    <div>
                      <dt>访问入口</dt>
                      <dd>
                        {i.listenAddress === "0.0.0.0"
                          ? `http://${system?.addresses[0]?.address ?? "本机IP"}:${i.port}/`
                          : `http://127.0.0.1:${i.port}/`}
                      </dd>
                    </div>
                  </dl>
                  <div className="instance-version">
                    <span>切换 Nginx 版本</span>
                    <select
                      value={binaryDrafts[i.id] ?? i.binary}
                      onChange={(event) =>
                        setBinaryDrafts((current) => ({
                          ...current,
                          [i.id]: event.target.value,
                        }))
                      }
                    >
                      {(nginxVersions?.versions ?? []).map((versionItem) => (
                        <option
                          key={`${versionItem.source}-${versionItem.binary}`}
                          value={versionItem.binary}
                        >
                          {versionItem.version} ·{" "}
                          {versionItem.source === "managed"
                            ? "统一目录"
                            : "系统安装"}
                        </option>
                      ))}
                      {!(nginxVersions?.versions ?? []).some(
                        (versionItem) => versionItem.binary === i.binary,
                      ) ? (
                        <option value={i.binary}>当前使用的版本</option>
                      ) : null}
                    </select>
                    <button
                      type="button"
                      className="button compact"
                      disabled={
                        !!nginxVersionBusy ||
                        !binaryDrafts[i.id] ||
                        binaryDrafts[i.id] === i.binary
                      }
                      onClick={() => void applyInstanceBinary(i.id)}
                    >
                      {nginxVersionBusy === `apply-${i.id}` ? (
                        <Loader2 className="spin" size={13} />
                      ) : null}
                      应用
                    </button>
                    <span className="small muted">重启实例后生效</span>
                  </div>
                  <div className="instance-actions">
                    {i.state === "recovery_required" ? (
                      <button
                        className="button primary"
                        disabled={!!busy}
                        onClick={() =>
                          void action("recover", async () => {
                            const job = await api<Job>(
                              `/instances/${i.id}/recover`,
                              {},
                            );
                            trackedJobs.current.add(job.id);
                            setJobId(job.id);
                            setNotice("恢复任务已提交，实例状态会自动刷新。");
                          })
                        }
                      >
                        <RotateCcw size={14} />
                        重试恢复
                      </button>
                    ) : null}
                    <button
                      className={`button ${running ? "danger" : "primary"}`}
                      disabled={!!busy || !!pending || running === undefined}
                      onClick={() => {
                        if (running === undefined) {
                          void checkInstances();
                          return;
                        }
                        if (running) {
                          setConfirmService({
                            instance: i,
                            action: "stop",
                            label: "停止 Nginx",
                          });
                          serviceConfirmRef.current?.showModal();
                          return;
                        }
                        void service(i, "start");
                      }}
                    >
                      {pending ? (
                        <Loader2 className="spin" size={14} />
                      ) : running ? (
                        <Square size={14} />
                      ) : (
                        <Play size={14} />
                      )}
                      {pending
                        ? pending === "stop"
                          ? "正在停止…"
                          : "正在启动…"
                        : running === undefined
                          ? "检测中…"
                          : running
                            ? "停止"
                            : "启动"}
                    </button>
                    {[
                      ["test", "校验配置", ShieldCheck],
                      ["reload", "平滑重载", RefreshCw],
                      ["restart", "重启实例", RotateCcw],
                    ].map(([actionName, label, Icon]) => {
                      const ActionIcon = Icon as typeof Play;
                      return (
                        <button
                          key={String(actionName)}
                          className="button"
                          disabled={
                            !!busy ||
                            !!pending ||
                            (actionName !== "test" && !running)
                          }
                          onClick={() => {
                            if (actionName === "restart") {
                              setConfirmService({
                                instance: i,
                                action: String(actionName),
                                label: String(label),
                              });
                              serviceConfirmRef.current?.showModal();
                              return;
                            }
                            void service(i, String(actionName));
                          }}
                        >
                          <ActionIcon size={14} />
                          {String(label)}
                        </button>
                      );
                    })}
                    <button
                      className="button"
                      disabled={!!busy}
                      onClick={() => openNetwork(i)}
                    >
                      <Network size={14} />
                      网络设置
                    </button>
                    <button
                      className="button"
                      disabled={!!busy}
                      onClick={() => {
                        setPortCleanupTarget(i);
                        portCleanupRef.current?.showModal();
                      }}
                    >
                      <RefreshCw size={14} />
                      清理端口
                    </button>
                  </div>
                </section>
                  );
                })}
                </div>
              </details>
            </>
          ) : null}
        </div>
        <footer className="app-footer">
          <span>
            NGINX RELEASE KIT <span>v0.1.0</span>
          </span>
          <span>本机静态应用发布 · Windows / Linux 适配</span>
        </footer>
      </main>
      {showForm ? (
        <div className="drawer-backdrop" onClick={() => setShowForm(null)}>
          <section
            ref={drawerRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="drawer-title"
            className="drawer"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="drawer-heading">
              <div>
                <p className="small muted">配置接入</p>
                <h2 id="drawer-title">
                  {showForm === "instance" ? "登记 Nginx 实例" : "接入业务项目"}
                </h2>
              </div>
              <button
                aria-label="关闭配置"
                className="icon-button"
                onClick={() => setShowForm(null)}
              >
                <X size={20} />
              </button>
            </div>
            {showForm === "instance" ? (
              <form onSubmit={submitInstance}>
                <p className="muted">
                  选择已有 Nginx
                  二进制。工具会创建独立配置，不接管已有系统实例。
                </p>
                <Field label="实例名称">
                  <input name="name" defaultValue="本机网页服务" required />
                </Field>
                <Field label="Nginx 二进制绝对路径">
                  <input
                    name="binary"
                    defaultValue={system?.nginxCandidates[0] ?? ""}
                    placeholder={
                      system?.platform === "win32"
                        ? "D:\nginx\nginx.exe"
                        : "/usr/sbin/nginx"
                    }
                    required
                  />
                </Field>
                <Field label="统一存储根目录">
                  <input
                    name="storageRoot"
                    defaultValue={system ? `${system.runtimeRoot}/storage` : ""}
                    required
                  />
                </Field>
                <div className="form-row">
                  <Field label="监听端口">
                    <input
                      name="port"
                      type="number"
                      min="1024"
                      max="65535"
                      defaultValue="8080"
                      required
                    />
                  </Field>
                  <Field label="监听地址">
                    <select name="listenAddress">
                      <option value="0.0.0.0">
                        局域网 0.0.0.0（推荐）
                      </option>
                      <option value="127.0.0.1">仅本机 127.0.0.1</option>
                    </select>
                  </Field>
                </div>
                <Field label="server_name">
                  <input name="serverName" defaultValue="localhost" required />
                </Field>
                <p className="small muted">
                  保存时执行真实 nginx -t；不自动启动实例。
                </p>
                <button className="button primary full" disabled={!!busy}>
                  {busy ? "正在校验…" : "校验并登记实例"}
                </button>
              </form>
            ) : (
              <form onSubmit={submitProject} className="project-connect-form">
                <p className="muted">
                  选择一次项目目录即可。项目名、ID、挂载路径和构建产物会自动填好，
                  接入后按「构建 → 预览 → 发布」继续。
                </p>
                {!snapshot?.instances.length ? (
                  <div className="banner info">
                    <span>接入项目需要一个 Nginx 实例。</span>
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => setShowForm("instance")}
                    >
                      去登记
                      <ArrowRight size={14} />
                    </button>
                  </div>
                ) : null}
                <div className="connect-step">
                  <span className="connect-step-index">1</span>
                  <div className="connect-step-body">
                    <strong>选择项目目录</strong>
                    <p className="small muted">
                      点「浏览…」选择前端项目；也可以直接粘贴路径后点「识别」。
                    </p>
                    <div className="input-with-action">
                      <input
                        aria-label="项目根目录"
                        value={projectDraft.projectRoot}
                        onChange={(event) =>
                          updateProject({ projectRoot: event.target.value })
                        }
                        onBlur={() => {
                          if (
                            projectDraft.projectRoot.trim() &&
                            projectDraft.projectRoot.trim() !==
                              projectInspected.current
                          )
                            void inspectProjectPath(projectDraft.projectRoot);
                        }}
                        placeholder={
                          system?.platform === "win32"
                            ? "E:\\apps\\shop"
                            : "/home/user/apps/shop"
                        }
                        required
                      />
                      <button
                        type="button"
                        className="button"
                        disabled={projectPicking}
                        onClick={() => void pickProjectFolder()}
                      >
                        {projectPicking ? (
                          <Loader2 className="spin" size={15} />
                        ) : (
                          <FolderGit2 size={15} />
                        )}
                        浏览…
                      </button>
                      <button
                        type="button"
                        className="text-button"
                        disabled={projectPicking || !projectDraft.projectRoot}
                        onClick={() =>
                          void inspectProjectPath(projectDraft.projectRoot)
                        }
                      >
                        识别
                      </button>
                    </div>
                    {projectDetected ? (
                      <span className="detected-chip">
                        <CheckCircle2 size={13} />
                        {projectDetected}
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className="connect-step">
                  <span className="connect-step-index">2</span>
                  <div className="connect-step-body">
                    <strong>确认名称与访问路径</strong>
                    <div className="form-row">
                      <Field label="项目名称">
                        <input
                          value={projectDraft.name}
                          onChange={(event) => {
                            projectNameTouched.current = true;
                            updateProject({ name: event.target.value });
                          }}
                          placeholder="商城网页"
                          required
                        />
                      </Field>
                      <Field label="项目 ID">
                        <input
                          value={projectDraft.id}
                          onChange={(event) => {
                            projectIdTouched.current = true;
                            const id = projectSlug(event.target.value);
                            updateProject({
                              id,
                              mountPath: `/${id}/`,
                            });
                          }}
                          placeholder="shop-web"
                          pattern="[a-z0-9][a-z0-9-]{1,63}"
                          required
                        />
                      </Field>
                    </div>
                    <div className="form-row">
                      <Field label="挂载路径">
                        <input
                          value={projectDraft.mountPath}
                          onChange={(event) =>
                            updateProject({ mountPath: event.target.value })
                          }
                          placeholder="/shop/"
                          required
                        />
                      </Field>
                      <Field label="Nginx 实例">
                        <select
                          value={projectDraft.instanceId}
                          onChange={(event) =>
                            updateProject({ instanceId: event.target.value })
                          }
                          required
                        >
                          <option value="">选择实例</option>
                          {snapshot?.instances.map((instanceItem) => (
                            <option
                              value={instanceItem.id}
                              key={instanceItem.id}
                            >
                              {instanceItem.name} · {instanceItem.port}
                            </option>
                          ))}
                        </select>
                      </Field>
                    </div>
                  </div>
                </div>
                <details className="connect-advanced">
                  <summary>高级设置</summary>
                  <Field label="统一版本存储目录">
                    <input
                      value={projectDraft.storageRoot}
                      onChange={(event) =>
                        updateProject({ storageRoot: event.target.value })
                      }
                    />
                  </Field>
                  <div className="form-row">
                    <Field label="构建脚本">
                      <input
                        value={projectDraft.script}
                        onChange={(event) =>
                          updateProject({ script: event.target.value })
                        }
                        required
                      />
                    </Field>
                    <Field label="包管理器">
                      <select
                        value={projectDraft.packageManager}
                        onChange={(event) =>
                          updateProject({
                            packageManager: event.target
                              .value as ProjectDraft["packageManager"],
                          })
                        }
                      >
                        <option value="pnpm">pnpm</option>
                        <option value="npm">npm</option>
                        <option value="yarn">yarn</option>
                      </select>
                    </Field>
                  </div>
                  <div className="form-row">
                    <Field label="产物目录">
                      <input
                        value={projectDraft.outputDir}
                        onChange={(event) =>
                          updateProject({ outputDir: event.target.value })
                        }
                        required
                      />
                    </Field>
                    <Field label="路由模式">
                      <select
                        value={projectDraft.routerMode}
                        onChange={(event) =>
                          updateProject({
                            routerMode: event.target
                              .value as ProjectDraft["routerMode"],
                          })
                        }
                      >
                        <option value="history">
                          History · 深层路径回退
                        </option>
                        <option value="hash">Hash</option>
                        <option value="static">普通静态页面</option>
                      </select>
                    </Field>
                  </div>
                </details>
                <button
                  className="button primary full"
                  disabled={
                    !!busy ||
                    projectPicking ||
                    !snapshot?.instances.length ||
                    !projectDraft.projectRoot.trim() ||
                    !projectDraft.id.trim() ||
                    !projectDraft.instanceId
                  }
                >
                  {busy === "create-project" ? (
                    <Loader2 className="spin" size={16} />
                  ) : (
                    <ArrowRight size={16} />
                  )}
                  接入项目
                </button>
              </form>
            )}
          </section>
        </div>
      ) : null}
      <dialog
        ref={serviceConfirmRef}
        className="wiz-modal"
        onClose={() => setConfirmService(null)}
      >
        <form method="dialog" className="wiz-modal-card narrow">
          <header className="wiz-modal-head">
            <div>
              <h2>{confirmService?.label ?? "服务操作"}</h2>
              <p>这个操作会影响当前实例承载的所有项目</p>
            </div>
            <button
              type="submit"
              className="wiz-modal-close"
              aria-label="取消操作"
            >
              ×
            </button>
          </header>
          <div className="wiz-modal-body">
            <p>
              即将对 <strong>{confirmService?.instance.name}</strong> 执行
              「{confirmService?.label}」。
            </p>
            <p className="wiz-hint">
              受影响项目：
              {snapshot?.projects
                .filter(
                  (projectItem) =>
                    projectItem.instanceId === confirmService?.instance.id,
                )
                .map((projectItem) => projectItem.name)
                .join("、") || "无"}
            </p>
          </div>
          <footer className="wiz-modal-foot">
            <button
              type="button"
              className="wiz-button primary"
              onClick={() => {
                const target = confirmService;
                if (!target) return;
                serviceConfirmRef.current?.close();
                setConfirmService(null);
                void service(target.instance, target.action);
              }}
            >
              确认执行
            </button>
            <button type="submit" className="wiz-button">
              取消
            </button>
          </footer>
        </form>
      </dialog>
      <dialog
        ref={systemConfigRef}
        className="wiz-modal wide"
        onClose={() => setSystemConfigEditor(null)}
      >
        <form method="dialog" className="wiz-modal-card">
          <header className="wiz-modal-head">
            <div>
              <h2>编辑 nginx.conf</h2>
              <p>{systemConfigEditor?.path}</p>
            </div>
            <button
              type="submit"
              className="wiz-modal-close"
              aria-label="关闭配置编辑"
            >
              ×
            </button>
          </header>
          <div className="wiz-modal-body">
            <textarea
              className="system-config-editor"
              value={systemConfigEditor?.content ?? ""}
              onChange={(event) =>
                setSystemConfigEditor((current) =>
                  current
                    ? { ...current, content: event.target.value }
                    : current,
                )
              }
              spellCheck={false}
              aria-label="nginx.conf 内容"
            />
            <p className="wiz-hint">
              保存时会先执行 nginx -t；校验失败会自动恢复原配置。Nginx
              运行中保存成功后会平滑重载。
            </p>
          </div>
          <footer className="wiz-modal-foot">
            <button
              type="button"
              className="wiz-button primary"
              disabled={systemConfigBusy === "save"}
              onClick={() => void saveSystemConfig()}
            >
              {systemConfigBusy === "save" ? (
                <Loader2 className="spin" size={14} />
              ) : (
                <Check size={14} />
              )}
              保存并校验
            </button>
            <button type="submit" className="wiz-button">
              取消
            </button>
          </footer>
        </form>
      </dialog>
      <dialog
        ref={systemNginxConfirmRef}
        className="wiz-modal"
        onClose={() => setConfirmSystemNginx(null)}
      >
        <form method="dialog" className="wiz-modal-card narrow">
          <header className="wiz-modal-head">
            <div>
              <h2>
                {confirmSystemNginx === "stop"
                  ? "停止系统 Nginx"
                  : "重载系统 Nginx"}
              </h2>
              <p>系统 Nginx 承载所有快速部署站点</p>
            </div>
            <button
              type="submit"
              className="wiz-modal-close"
              aria-label="取消操作"
            >
              ×
            </button>
          </header>
          <div className="wiz-modal-body">
            <p>
              {confirmSystemNginx === "stop"
                ? "停止后，daping、eat、tongpeifu 等快速部署站点都会暂时无法访问。"
                : "重载会按现有 nginx.conf 平滑应用配置，短暂瞬间可能有连接切换。"}
            </p>
            <p className="wiz-hint">
              不会修改 {systemNginx?.configPath ?? "现有 nginx.conf"} 的内容。
            </p>
          </div>
          <footer className="wiz-modal-foot">
            <button
              type="button"
              className={`wiz-button ${
                confirmSystemNginx === "stop" ? "danger" : "primary"
              }`}
              disabled={!!systemNginxBusy}
              onClick={() => {
                const action = confirmSystemNginx;
                if (!action) return;
                systemNginxConfirmRef.current?.close();
                setConfirmSystemNginx(null);
                void systemNginxAction(action);
              }}
            >
              确认
              {confirmSystemNginx === "stop" ? "停止" : "重载"}
            </button>
            <button type="submit" className="wiz-button">
              取消
            </button>
          </footer>
        </form>
      </dialog>
      <dialog
        ref={networkRef}
        className="wiz-modal"
        onClose={() => setNetworkTarget(null)}
      >
        <form method="dialog" className="wiz-modal-card narrow">
          <header className="wiz-modal-head">
            <div>
              <h2>网络设置</h2>
              <p>修改监听地址和端口；运行中的实例会自动重启</p>
            </div>
            <button
              type="submit"
              className="wiz-modal-close"
              aria-label="关闭网络设置"
            >
              ×
            </button>
          </header>
          <div className="wiz-modal-body">
            <p className="wiz-hint">
              当前：{networkTarget?.listenAddress}:{networkTarget?.port}
            </p>
            <label className="wiz-field">
              <span>监听地址</span>
              <select
                className="wiz-input plain"
                value={networkDraft.listenAddress}
                onChange={(event) =>
                  setNetworkDraft((current) => ({
                    ...current,
                    listenAddress: event.target.value as
                      | "127.0.0.1"
                      | "0.0.0.0",
                  }))
                }
              >
                <option value="0.0.0.0">
                  0.0.0.0 · 允许局域网 IP 访问（推荐）
                </option>
                <option value="127.0.0.1">127.0.0.1 · 仅本机</option>
              </select>
            </label>
            <label className="wiz-field">
              <span>端口</span>
              <input
                className="wiz-input plain"
                type="number"
                min={1024}
                max={65535}
                value={networkDraft.port}
                onChange={(event) =>
                  setNetworkDraft((current) => ({
                    ...current,
                    port: Number(event.target.value) || 8080,
                  }))
                }
              />
            </label>
            <p className="wiz-hint">
              选了 0.0.0.0 才能用 `http://局域网IP:端口/挂载路径/` 访问。
              如果仍拒绝连接，请确认 Windows 防火墙允许该 Nginx 或端口入站。
            </p>
          </div>
          <footer className="wiz-modal-foot">
            <button
              type="button"
              className="wiz-button primary"
              disabled={networkBusy}
              onClick={() => void saveNetwork()}
            >
              {networkBusy ? (
                <Loader2 className="spin" size={14} />
              ) : (
                <Network size={14} />
              )}
              保存并应用
            </button>
            <button type="submit" className="wiz-button">
              取消
            </button>
          </footer>
        </form>
      </dialog>
      <dialog
        ref={remoteVersionRef}
        className="wiz-modal"
        onClose={() => setRemoteVersions(null)}
      >
        <form method="dialog" className="wiz-modal-card">
          <header className="wiz-modal-head">
            <div>
              <h2>下载官方 Nginx 版本</h2>
              <p>版本来自 nginx.org/download，会保存到统一版本目录</p>
            </div>
            <button
              type="submit"
              className="wiz-modal-close"
              aria-label="关闭版本下载"
            >
              ×
            </button>
          </header>
          <div className="wiz-modal-body">
            <p className="wiz-hint">
              Windows 会下载官方便携 zip 并自动解压到统一版本目录；
              下载完成后可在实例卡片中切换版本。
            </p>
            {remoteVersions && remoteVersions.platform !== "win32" ? (
              <p className="wiz-hint">
                当前系统不是 Windows，官方 tar.gz 是源码包，请使用系统包管理器或自行编译。
              </p>
            ) : null}
            <div className="remote-version-list">
              {remoteVersionBusy === "load" ? (
                <p className="wiz-hint">正在读取 nginx.org 版本列表…</p>
              ) : remoteVersions?.versions.length ? (
                remoteVersions.versions.map((version) => (
                  <div className="remote-version-item" key={version}>
                    <strong>Nginx {version}</strong>
                    <button
                      type="button"
                      className="button compact"
                      disabled={
                        !!remoteVersionBusy ||
                        remoteVersions.platform !== "win32"
                      }
                      onClick={() => void downloadOfficialVersion(version)}
                    >
                      {remoteVersionBusy === `download-${version}` ? (
                        <Loader2 className="spin" size={13} />
                      ) : (
                        <Download size={13} />
                      )}
                      下载
                    </button>
                  </div>
                ))
              ) : (
                <p className="wiz-hint">
                  暂时没有读取到版本列表，请检查网络后重试。
                </p>
              )}
            </div>
          </div>
          <footer className="wiz-modal-foot">
            <span />
            <button type="submit" className="wiz-button primary">
              关闭
            </button>
          </footer>
        </form>
      </dialog>
      <dialog
        ref={portCleanupRef}
        className="wiz-modal"
        onClose={() => setPortCleanupTarget(null)}
      >
        <form method="dialog" className="wiz-modal-card narrow">
          <header className="wiz-modal-head">
            <div>
              <h2>清理端口残留</h2>
              <p>只结束属于本工具工作区或运行目录的占用进程</p>
            </div>
            <button
              type="submit"
              className="wiz-modal-close"
              aria-label="取消端口清理"
            >
              ×
            </button>
          </header>
          <div className="wiz-modal-body">
            <p>
              将检查 <strong>{portCleanupTarget?.name}</strong> 的端口{" "}
              <code>{portCleanupTarget?.port}</code> 是否仍有进程监听。
            </p>
            <p className="wiz-hint">
              如果占用者属于当前工作区或运行目录，会结束它的进程树；
              不属于本工具的进程（例如系统 Nginx 或其他应用）不会被处理。
            </p>
          </div>
          <footer className="wiz-modal-foot">
            <button
              type="button"
              className="wiz-button primary"
              disabled={busy === "cleanup-port"}
              onClick={() => void cleanupPort()}
            >
              {busy === "cleanup-port" ? (
                <Loader2 className="spin" size={14} />
              ) : (
                <RefreshCw size={14} />
              )}
              检查并清理
            </button>
            <button type="submit" className="wiz-button">
              取消
            </button>
          </footer>
        </form>
      </dialog>
      <dialog
        ref={releaseTrashRef}
        className="wiz-modal"
        onClose={() => setReleaseTrashTarget(null)}
      >
        <form method="dialog" className="wiz-modal-card narrow">
          <header className="wiz-modal-head">
            <div>
              <h2>移入回收站</h2>
              <p>版本文件会保留，可在左下角回收站恢复或彻底删除</p>
            </div>
            <button type="submit" className="wiz-modal-close" aria-label="取消">
              ×
            </button>
          </header>
          <div className="wiz-modal-body">
            <p>即将移入回收站：</p>
            <code className="wiz-path-box">{releaseTrashTarget?.id}</code>
            <p className="wiz-hint">
              正在预览的实例会停止。当前线上版本不能移入回收站。
            </p>
          </div>
          <footer className="wiz-modal-foot">
            <button type="submit" className="wiz-button">
              取消
            </button>
            <button
              type="button"
              className="wiz-button danger"
              onClick={() => void confirmTrashRelease()}
            >
              移入回收站
            </button>
          </footer>
        </form>
      </dialog>
      <dialog ref={trashRef} className="wiz-modal">
        <form method="dialog" className="wiz-modal-card">
          <header className="wiz-modal-head">
            <div>
              <h2>回收站</h2>
              <p>已删除的构建版本和一键上线目录可以恢复，或彻底删除</p>
            </div>
            <button
              type="submit"
              className="wiz-modal-close"
              aria-label="关闭回收站"
            >
              ×
            </button>
          </header>
          <div className="wiz-modal-body">
            <h3 className="trash-section-title">构建版本</h3>
            {trashedReleases.length ? (
              trashedReleases.map((release) => (
                <div className="wiz-trash-item" key={release.id}>
                  <div>
                    <strong>{release.id}</strong>
                    <span>{date(release.trashedAt ?? release.createdAt)}</span>
                  </div>
                  <code>
                    {snapshot?.projects.find((item) => item.id === release.projectId)
                      ?.name ?? release.projectId}
                  </code>
                  <div className="trash-actions">
                    <button
                      type="button"
                      className="wiz-button compact"
                      disabled={!!trashBusy}
                      onClick={() => void restoreRelease(release.id)}
                    >
                      恢复
                    </button>
                    <button
                      type="button"
                      className="wiz-button compact danger"
                      disabled={!!trashBusy}
                      onClick={() => void purgeRelease(release.id)}
                    >
                      彻底删除
                    </button>
                  </div>
                </div>
              ))
            ) : (
              <p className="wiz-hint">没有已删除的构建版本。</p>
            )}
            <h3 className="trash-section-title">一键上线目录</h3>
            {trashBusy === "load" ? (
              <p className="wiz-hint">正在读取…</p>
            ) : quickTrash?.entries.length ? (
              quickTrash.entries.map((entry) => (
                <div className="wiz-trash-item" key={entry.id}>
                  <div>
                    <strong>{entry.name}</strong>
                    <span>{date(entry.createdAt)}</span>
                  </div>
                  <code title={entry.path}>{entry.path}</code>
                  <div className="trash-actions">
                    <button
                      type="button"
                      className="wiz-button compact"
                      disabled={!!trashBusy}
                      onClick={() => void restoreQuick(entry.id)}
                    >
                      恢复
                    </button>
                    <button
                      type="button"
                      className="wiz-button compact danger"
                      disabled={!!trashBusy}
                      onClick={() => void purgeQuick(entry.id)}
                    >
                      彻底删除
                    </button>
                  </div>
                </div>
              ))
            ) : (
              <p className="wiz-hint">没有已删除的发布目录。</p>
            )}
            {quickTrash ? (
              <p className="wiz-hint">目录 {quickTrash.directory}</p>
            ) : null}
          </div>
          <footer className="wiz-modal-foot">
            <span />
            <button type="submit" className="wiz-button primary">
              关闭
            </button>
          </footer>
        </form>
      </dialog>
      <dialog
        ref={deleteJobRef}
        className="wiz-modal"
        onClose={() => setDeleteJobTargets([])}
      >
        <form method="dialog" className="wiz-modal-card narrow">
          <header className="wiz-modal-head">
            <div>
              <h2>删除任务记录</h2>
              <p>只删除任务和日志，不影响已构建版本或线上站点</p>
            </div>
            <button
              type="submit"
              className="wiz-modal-close"
              aria-label="取消删除任务"
            >
              ×
            </button>
          </header>
          <div className="wiz-modal-body">
            <p>
              即将删除 <strong>{deleteJobTargets.length}</strong> 条任务记录及其全部日志。
            </p>
            <code className="wiz-path-box">
              {deleteJobTargets.map((job) => job.id).join("\n")}
            </code>
            <p className="wiz-hint">
              如果以后可能还需要排查，建议先点「导出」保存 JSON。
            </p>
          </div>
          <footer className="wiz-modal-foot">
            <button
              type="button"
              className="wiz-button danger"
              disabled={busy === "delete-job"}
              onClick={() => void deleteJob()}
            >
              {busy === "delete-job" ? (
                <Loader2 className="spin" size={14} />
              ) : (
                <Trash2 size={14} />
              )}
              确认删除
            </button>
            <button type="submit" className="wiz-button">
              取消
            </button>
          </footer>
        </form>
      </dialog>
      <dialog
        ref={runLockRef}
        className="wiz-modal"
        aria-labelledby="run-lock-title"
        onCancel={(event) => {
          if (lockRunning) event.preventDefault();
        }}
        onClose={() => setRunLock(false)}
      >
        <div className="wiz-modal-card">
          <header className="wiz-modal-head">
            <div>
              <h2 id="run-lock-title">
                {lockRunning
                  ? (lockKey || lockLabel).startsWith("service-")
                    ? "正在操作 Nginx"
                    : (lockKey || lockLabel) === "preview"
                      ? "正在准备预览"
                      : (lockKey || lockLabel) === "plan"
                        ? "正在生成发布计划"
                        : (lockKey || lockLabel) === "recover"
                          ? "正在恢复"
                          : (lockKey || lockLabel) === "cleanup"
                            ? "正在清理"
                            : (lockKey || lockLabel) === "doctor"
                              ? "正在检查"
                              : "正在构建并发布"
                  : lockJob?.state === "cancelled"
                    ? "已停止"
                    : lockJob?.state === "succeeded" || lockJob?.state === "ready"
                      ? "已完成"
                      : lockJob?.state === "failed" ||
                          lockJob?.state === "restored" ||
                          lockJob?.state === "recovery_required"
                        ? "没有完成"
                        : "操作结束"}
              </h2>
              <p>
                {lockRunning
                  ? "进行中不能切换目录或开始别的操作。需要中断时点停止。"
                  : "可以关闭这个窗口，再继续别的操作。"}
              </p>
            </div>
          </header>
          <div className="wiz-modal-body">
            {lockJob ? (
              <>
                <div
                  className={`wiz-progressbar ${
                    lockJob.state === "failed" ||
                    lockJob.state === "restored" ||
                    lockJob.state === "recovery_required"
                      ? "failed"
                      : lockJob.state === "succeeded" || lockJob.state === "ready"
                        ? "done"
                        : ""
                  }`}
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progressForJob(lockJob, events)}
                >
                  <span
                    style={{ width: `${progressForJob(lockJob, events)}%` }}
                  />
                </div>
                <p className="wiz-hint">
                  {stateLabels[lockJob.state] ?? lockJob.state}
                  {lockJob.operation ? ` · ${lockJob.operation}` : ""}
                </p>
                {lockJob.error ? (
                  <div className="wiz-alert error">
                    <AlertCircle size={18} />
                    <span>{lockJob.error.message}</span>
                  </div>
                ) : null}
                <div className="wiz-log">
                  {events.length ? (
                    events.slice(-12).map((event) => (
                      <div className="wiz-log-line" key={event.id}>
                        <span className="wiz-log-time">
                          {event.time.slice(11, 19)}
                        </span>
                        <span>{event.message}</span>
                      </div>
                    ))
                  ) : (
                    <p className="wiz-hint">等待输出…</p>
                  )}
                </div>
              </>
            ) : error ? (
              <div className="wiz-alert error">
                <AlertCircle size={18} />
                <span>{error}</span>
              </div>
            ) : (
              <p className="wiz-hint">正在开始，请稍等。</p>
            )}
          </div>
          <footer className="wiz-modal-foot">
            {lockJob && !terminalStates.has(lockJob.state) ? (
              <button
                type="button"
                className="wiz-button danger"
                disabled={busy === "cancel"}
                onClick={() => void stopLockedJob()}
              >
                {busy === "cancel" ? (
                  <Loader2 className="spin" size={14} />
                ) : (
                  <Square size={14} />
                )}
                停止
              </button>
            ) : (
              <span className="wiz-hint">
                {lockRunning ? "任务开始后可以停止" : "已结束"}
              </span>
            )}
            <button
              type="button"
              className="wiz-button"
              disabled={lockRunning}
              onClick={() => setRunLock(false)}
            >
              关闭
            </button>
          </footer>
        </div>
      </dialog>
      <div className="soft-toasts" aria-live="polite">
        {error ? (
          <div className="soft-toast error" role="alert">
            <AlertCircle size={17} />
            <span>{error}</span>
            <button
              type="button"
              aria-label="关闭错误提示"
              onClick={() => setError("")}
            >
              <X size={14} />
            </button>
          </div>
        ) : null}
        {notice ? (
          <div className="soft-toast success" role="status">
            <CheckCircle2 size={17} />
            <span>{notice}</span>
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => setNotice("")}
            >
              <X size={14} />
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function PreviewName({
  preview,
  busy,
  onSave,
}: {
  preview: Preview;
  busy: boolean;
  onSave: (id: string, name: string) => Promise<void>;
}) {
  const [value, setValue] = useState(preview.name ?? "");
  useEffect(() => {
    setValue(preview.name ?? "");
  }, [preview.name]);
  return (
    <form
      className="preview-name"
      onSubmit={(event) => {
        event.preventDefault();
        void onSave(preview.id, value);
      }}
    >
      <input
        maxLength={40}
        value={value}
        placeholder="给这个预览起个名字"
        aria-label="预览名称"
        disabled={busy}
        onChange={(event) => setValue(event.target.value)}
      />
      <button
        type="submit"
        className="text-button"
        disabled={busy || value.trim() === (preview.name ?? "")}
      >
        保存名称
      </button>
    </form>
  );
}
function VersionTable({
  releases,
  project,
  busy,
  onPreview,
  onPlan,
  onPin,
  onTrash,
}: {
  releases: Release[];
  project: Project;
  busy: boolean;
  onPreview: (r: Release) => Promise<void>;
  onPlan: (r: Release, op?: Plan["operation"]) => Promise<void>;
  onPin: (r: Release) => Promise<void>;
  onTrash: (r: Release) => void;
}) {
  return releases.length ? (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>构建版本</th>
            <th>产物</th>
            <th>创建时间</th>
            <th>状态</th>
            <th className="align-right">操作</th>
          </tr>
        </thead>
        <tbody>
          {releases.map((r) => (
            <tr key={r.id}>
              <td>
                <strong className="mono">{r.id}</strong>
                <small className="table-sub">
                  SHA256 {r.artifactHash.slice(0, 16)}
                </small>
              </td>
              <td>
                {size(r.bytes)}
                <small className="table-sub">{r.files.length} 个文件</small>
              </td>
              <td>{date(r.createdAt)}</td>
              <td>
                {r.id === project.activeReleaseId ? (
                  <Status state="succeeded" />
                ) : (
                  <Status state={r.lastServedAt ? "archived" : "ready"} />
                )}
              </td>
              <td>
                <div className="table-actions">
                  <button
                    className="text-button"
                    disabled={busy}
                    onClick={() => void onPin(r)}
                  >
                    {r.pinned ? "取消保留" : "保留版本"}
                  </button>
                  <button
                    className="text-button danger"
                    disabled={busy || r.id === project.activeReleaseId}
                    onClick={() => onTrash(r)}
                  >
                    <Trash2 size={12} />
                    移入回收站
                  </button>
                  <button
                    className="text-button"
                    disabled={busy}
                    onClick={() => void onPreview(r)}
                  >
                    预览
                    <ExternalLink size={12} />
                  </button>
                  <button
                    className="button compact"
                    disabled={busy || r.id === project.activeReleaseId}
                    onClick={() =>
                      void onPlan(
                        r,
                        project.activeReleaseId &&
                          Date.parse(r.createdAt) <
                            Date.parse(
                              releases.find(
                                (item) => item.id === project.activeReleaseId,
                              )?.createdAt ?? "",
                            )
                          ? "rollback"
                          : "publish",
                      )
                    }
                  >
                    {project.activeReleaseId &&
                    Date.parse(r.createdAt) <
                      Date.parse(
                        releases.find(
                          (item) => item.id === project.activeReleaseId,
                        )?.createdAt ?? "",
                      )
                      ? "审查回退"
                      : "审查发布"}
                    <ArrowRight size={13} />
                  </button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ) : (
    <Empty title="还没有构建产物">
      构建成功后，文件清单和版本摘要会保存在这里。
    </Empty>
  );
}
function JobPanel({
  job,
  jobs,
  events,
  onSelect,
  selectedId,
  onExport,
  onDelete,
  onExportMany,
  onDeleteMany,
}: {
  job?: Job;
  jobs: Job[];
  events: TaskEvent[];
  onSelect: (id: string) => void;
  selectedId?: string;
  onExport: (job: Job) => void;
  onDelete: (job: Job) => void;
  onExportMany: (jobs: Job[]) => void;
  onDeleteMany: (jobs: Job[]) => void;
}) {
  const [filter, setFilter] = useState<
      "all" | "running" | "failed" | "succeeded"
    >("all"),
    [selectedIds, setSelectedIds] = useState<Set<string>>(new Set()),
    [copied, setCopied] = useState(false),
    [, setClock] = useState(0),
    logRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setSelectedIds((current) => {
      const next = new Set(
        [...current].filter((id) => jobs.some((item) => item.id === id)),
      );
      return next.size === current.size ? current : next;
    });
  }, [jobs]);
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || selectedId || !jobs[0]) return;
    seeded.current = true;
    onSelect(jobs[0].id);
  }, [selectedId, jobs, onSelect]);
  useEffect(() => {
    if (!job || terminalStates.has(job.state)) return;
    const timer = window.setInterval(() => setClock((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [job?.id, job?.state]);
  useEffect(() => {
    const node = logRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [events, job?.id]);
  const filtered = jobs.filter((item) => {
    if (filter === "running") return !terminalStates.has(item.state);
    if (filter === "failed")
      return ["failed", "restored", "recovery_required"].includes(item.state);
    if (filter === "succeeded")
      return ["succeeded", "ready"].includes(item.state);
    return true;
  });
  const selectedJobs = jobs.filter((item) => selectedIds.has(item.id)),
    allSelected =
      filtered.length > 0 &&
      filtered.every((item) => selectedIds.has(item.id));
  function toggleSelected(id: string) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function toggleAll() {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (allSelected)
        for (const item of filtered) next.delete(item.id);
      else for (const item of filtered) next.add(item.id);
      return next;
    });
  }
  async function copyJob() {
    if (!job) return;
    const text = [
      `任务：${job.id}`,
      `类型：${job.operation ?? job.kind}`,
      `状态：${stateLabels[job.state] ?? job.state}`,
      `创建：${date(job.createdAt)}`,
      "",
      ...events.map(
        (event) =>
          `${new Date(event.time).toLocaleTimeString("zh-CN")} ${event.step} ${event.message}`,
      ),
    ].join("\n");
    await navigator.clipboard.writeText(text).catch(() => undefined);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  }
  const progress = progressForJob(job, events),
    elapsed = job
      ? Math.max(
          0,
          Math.round(
            ((job.finishedAt ? Date.parse(job.finishedAt) : Date.now()) -
              Date.parse(job.createdAt)) /
              1000,
          ),
        )
      : 0;
  return (
    <section className="jobs-workspace">
      <aside className="panel jobs-list-panel">
        <div className="panel-heading">
          <h3>任务记录</h3>
          <div className="jobs-list-tools">
            <span className="status info">{jobs.length}</span>
          </div>
        </div>
        <select
          aria-label="选择任务"
          className="jobs-select"
          value={job?.id ?? ""}
          onChange={(event) => onSelect(event.target.value)}
        >
          <option value="">选择任务</option>
          {jobs.map((item) => (
            <option value={item.id} key={item.id}>
              {item.operation ?? item.kind} · {date(item.createdAt)} ·{" "}
              {stateLabels[item.state]}
            </option>
          ))}
        </select>
        <div className="jobs-filters" role="group" aria-label="任务筛选">
          {[
            ["all", "全部"],
            ["running", "运行中"],
            ["failed", "失败"],
            ["succeeded", "成功"],
          ].map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={filter === key ? "active" : ""}
              aria-pressed={filter === key}
              onClick={() =>
                setFilter(
                  key as "all" | "running" | "failed" | "succeeded",
                )
              }
            >
              {label}
            </button>
          ))}
        </div>
        <div className="jobs-batch-bar">
          <label>
            <input
              type="checkbox"
              checked={allSelected}
              onChange={toggleAll}
              aria-label="全选当前筛选任务"
            />
            全选
          </label>
          <span>已选 {selectedJobs.length}</span>
          <button
            type="button"
            disabled={!filtered.length}
            onClick={() =>
              onExportMany(selectedJobs.length ? selectedJobs : filtered)
            }
          >
            导出{selectedJobs.length ? "选中" : "列表"}
          </button>
          {selectedJobs.length ? (
            <button
              type="button"
              className="danger"
              onClick={() => onDeleteMany(selectedJobs)}
            >
              删除选中
            </button>
          ) : null}
        </div>
        <div className="jobs-list">
          {filtered.map((item) => (
            <div
              key={item.id}
              className={`job-list-item ${
                job?.id === item.id ? "active" : ""
              }`}
            >
              <input
                type="checkbox"
                className="job-select-check"
                checked={selectedIds.has(item.id)}
                onChange={() => toggleSelected(item.id)}
                aria-label={`勾选 ${item.id}`}
              />
              <button
                type="button"
                className="job-select-body"
                onClick={() => onSelect(item.id)}
              >
                <span className="job-list-top">
                  <strong>{item.operation ?? item.kind}</strong>
                  <Status state={item.state} />
                </span>
                <code>{item.id}</code>
                <span className="job-list-time">{date(item.createdAt)}</span>
                <span className="mini-progress">
                  <i
                    style={{ width: `${progressForJob(item)}%` }}
                    className={
                      ["failed", "restored", "recovery_required"].includes(
                        item.state,
                      )
                        ? "failed"
                        : ""
                    }
                  />
                </span>
              </button>
            </div>
          ))}
          {!filtered.length ? (
            <p className="quiet-empty">没有符合当前筛选的任务。</p>
          ) : null}
        </div>
      </aside>
      <section className="panel jobs-detail-panel">
        {job ? (
          <>
            <div className="jobs-detail-head">
              <div>
                <h3>{job.operation ?? job.kind} · 执行详情</h3>
                <p>
                  <code>{job.id}</code>
                  <span>{date(job.createdAt)}</span>
                </p>
              </div>
              <div className="jobs-detail-meta">
                <Status state={job.state} />
                <strong>{progress}%</strong>
                <span>{elapsed}s</span>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => void copyJob()}
                >
                  <Copy size={13} /> {copied ? "已复制" : "复制"}
                </button>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => onExport(job)}
                >
                  导出
                </button>
                <button
                  type="button"
                  className="text-button danger"
                  onClick={() => onDelete(job)}
                >
                  删除
                </button>
              </div>
            </div>
            <div
              className={`wiz-progressbar ${
                ["failed", "restored", "recovery_required"].includes(job.state)
                  ? "failed"
                  : job.state === "succeeded"
                    ? "done"
                    : ""
              }`}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progress}
            >
              <span style={{ width: `${progress}%` }} />
            </div>
            {job.kind === "deployment" ? (
              <JobFlow job={job} events={events} />
            ) : null}
            {job.error ? (
              <div className="banner error">
                <AlertCircle size={17} />
                <span>
                  <strong>{job.error.code}</strong> · {job.error.message}
                </span>
              </div>
            ) : null}
            <div
              ref={logRef}
              className="terminal"
              role="log"
              aria-live="polite"
            >
              {events.map((event) => (
                <div key={event.id}>
                  <time>
                    {new Date(event.time).toLocaleTimeString("zh-CN")}
                  </time>
                  <span className="log-step">{event.step}</span>
                  <span>
                    {event.message}
                    {event.data ? (
                      <details>
                        <summary>查看执行证据</summary>
                        <pre>{JSON.stringify(event.data, null, 2)}</pre>
                      </details>
                    ) : null}
                  </span>
                </div>
              ))}
              {!events.length ? <p>等待任务事件…</p> : null}
            </div>
          </>
        ) : (
          <Empty title="持久化任务日志">
            从左侧选择一个任务，查看构建输出、真实命令结果和访问检查证据。
          </Empty>
        )}
      </section>
    </section>
  );
}
