"use client";
import {
  AlertTriangle,
  Box,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileText,
  FolderOpen,
  Globe2,
  GripHorizontal,
  GripVertical,
  Loader2,
  Play,
  QrCode,
  RefreshCw,
  Rocket,
  Server,
  Settings2,
  Square,
  Terminal,
  Trash2,
  Wifi,
  Wrench,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import qrcode from "qrcode-generator";
import type {
  Job,
  QuickConfig,
  QuickDefaults,
  QuickDetection,
  QuickPortOptions,
  QuickSite,
  QuickTrashState,
  TaskEvent,
} from "@nginx-release-kit/contracts";
import {
  readWorkerJson,
  workerErrorMessage,
} from "@nginx-release-kit/contracts";

const terminal = new Set(["succeeded", "failed", "restored", "cancelled"]);
const stateText: Record<string, string> = {
  queued: "排队中",
  installing: "正在安装依赖",
  installed: "依赖安装完成",
  "install-failed": "依赖安装失败",
  building: "正在构建项目",
  staging: "正在复制文件",
  testing: "正在检查 Nginx 配置",
  reloading: "正在启动 Nginx",
  verifying: "正在验证访问",
  succeeded: "已上线",
  restored: "失败，已恢复旧版本",
  failed: "部署失败",
  cancelled: "已取消",
};
const stepNames = ["准备", "构建", "复制文件", "检查配置", "启动 Nginx", "验证访问"];
const stepByState: Record<string, number> = {
  queued: 0,
  installing: 1,
  installed: 1,
  building: 1,
  built: 1,
  staging: 2,
  testing: 3,
  reloading: 4,
  verifying: 5,
  succeeded: 6,
};
const progressByStep: Record<string, number> = {
  queued: 4,
  installing: 14,
  installed: 22,
  building: 42,
  built: 54,
  staging: 64,
  testing: 74,
  reloading: 84,
  verifying: 93,
  succeeded: 100,
  failed: 100,
  restored: 100,
  cancelled: 100,
};

type QuickStatus = {
  running: boolean;
  identityVerified: boolean;
  health: { project: boolean; target: boolean; nginx: boolean; config: boolean };
};
type SystemNginxState = {
  available: boolean;
  running: boolean;
  port: number;
  configPath?: string;
  message?: string;
};

async function api<T>(path: string, body?: unknown, method?: string) {
  const response = await fetch(`/api/worker/v1${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers:
      body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(workerErrorMessage(data));
  return readWorkerJson<T>(data);
}
const isName = (value: string) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));
function readRailSize() {
  const fallback = { width: 352, height: 0 };
  if (typeof window === "undefined") return fallback;
  try {
    const saved = JSON.parse(
      localStorage.getItem("ngrk-rail-size") ?? "null",
    ) as { width?: number; height?: number } | null;
    if (!saved) return fallback;
    return {
      width: clamp(saved.width ?? 352, 300, 560),
      height: saved.height
        ? clamp(saved.height, 300, window.innerHeight - 110)
        : 0,
    };
  } catch {
    return fallback;
  }
}
function retargetForName(current: string, nextName: string) {
  const trimmed = current.replace(/[\\/]+$/, ""),
    separator = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  if (separator <= 0) return current;
  return `${trimmed.slice(0, separator)}${
    trimmed.includes("\\") ? "\\" : "/"
  }${nextName}`;
}
const urlFor = (port: number, lan: boolean, lanIp: string, name: string) => {
  const host = lan && lanIp ? lanIp : "127.0.0.1";
  return `http://${host}${port === 80 ? "" : `:${port}`}/${name}/`;
};

function SiteStatus({ status }: { status?: QuickStatus }) {
  if (!status) return <span className="wiz-pill">检查中</span>;
  if (!status.health.project)
    return <span className="wiz-pill warn">源目录丢失</span>;
  if (!status.health.target)
    return <span className="wiz-pill warn">需要重新部署</span>;
  if (!status.health.nginx)
    return <span className="wiz-pill warn">Nginx 不可用</span>;
  if (status.running)
    return (
      <span className="wiz-pill live">
        <span className="status-dot" /> 运行中
      </span>
    );
  return <span className="wiz-pill">已停止</span>;
}

function AccessQr({ url }: { url: string }) {
  const image = useMemo(() => {
    try {
      const code = qrcode(0, "M");
      code.addData(url);
      code.make();
      return code.createDataURL(4, 4);
    } catch {
      return "";
    }
  }, [url]);
  if (!image) return null;
  return (
    <figure className="wiz-qr">
      <img width={148} height={148} src={image} alt={`访问 ${url} 的二维码`} />
      <figcaption>手机连同一局域网后扫码打开</figcaption>
    </figure>
  );
}

export default function QuickWorkspace({
  directory,
  system = null,
}: {
  directory?: string;
  system?: {
    platform?: string;
    nginxCandidates?: string[];
    addresses?: { name: string; address: string }[];
    containerized?: boolean;
    issues?: { kind: string; id: string; message: string; path?: string }[];
  } | null;
}) {
  const [sites, setSites] = useState<QuickSite[]>([]);
  const [statuses, setStatuses] = useState<Record<string, QuickStatus>>({});
  const [defaults, setDefaults] = useState<QuickDefaults | null>(null);
  const [ports, setPorts] = useState<QuickPortOptions | null>(null);
  const [serveMode, setServeMode] = useState<"system" | "managed">("managed");
  const [portMode, setPortMode] = useState<"auto" | "custom">("auto");
  const [sitesOpen, setSitesOpen] = useState(false);
  const [systemNginx, setSystemNginx] = useState<SystemNginxState | null>(null);
  const [systemNginxBusy, setSystemNginxBusy] = useState("");
  const [projectRoot, setProjectRoot] = useState(
    () => directory?.trim() ?? "",
  );
  const [targetRoot, setTargetRoot] = useState("");
  const [outputDir, setOutputDir] = useState("");
  const [name, setName] = useState("");
  const [port, setPort] = useState(80);
  const [lan, setLan] = useState(true);
  const [lanIp, setLanIp] = useState("");
  const [detection, setDetection] = useState<QuickDetection | null>(null);
  const [detectState, setDetectState] = useState<
    "idle" | "loading" | "ok" | "error"
  >("idle");
  const [detectError, setDetectError] = useState("");
  const [targetTouched, setTargetTouched] = useState(false);
  const [job, setJob] = useState<Job | null>(null);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [activeSite, setActiveSite] = useState<QuickSite | null>(null);
  const [deployed, setDeployed] = useState<{
    name: string;
    url: string;
    targetRoot: string;
    buildLog?: string;
  } | null>(null);
  const [configView, setConfigView] = useState<QuickConfig | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const [qrSite, setQrSite] = useState("");
  const [busy, setBusy] = useState("");
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saveBuildLog, setSaveBuildLog] = useState(false);
  const [buildLogDir, setBuildLogDir] = useState("");
  const [elapsed, setElapsed] = useState(0);
  const [railSize, setRailSize] = useState({ width: 352, height: 0 });
  useLayoutEffect(() => {
    setRailSize(readRailSize());
  }, []);
  const [removeSite, setRemoveSite] = useState<QuickSite | null>(null);
  const [removing, setRemoving] = useState(false);
  const [trash, setTrash] = useState<QuickTrashState | null>(null);
  const [trashDir, setTrashDir] = useState("");
  const [trashBusy, setTrashBusy] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [logView, setLogView] = useState<{
    name: string;
    path: string;
    content: string;
  } | null>(null);
  const initialised = useRef(false);
  const detectSequence = useRef(0);
  const nameTouched = useRef(false);
  const outputTouched = useRef(false);
  const projectInput = useRef<HTMLInputElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const advancedRef = useRef<HTMLDialogElement>(null);
  const trashRef = useRef<HTMLDialogElement>(null);
  const removeRef = useRef<HTMLDialogElement>(null);
  const logRef = useRef<HTMLDialogElement>(null);
  const logEndRef = useRef<HTMLDivElement>(null);
  const runRef = useRef<HTMLDialogElement>(null);
  const [runOpen, setRunOpen] = useState(false);
  const [runKind, setRunKind] = useState<"deploy" | "repair" | "nginx">(
    "deploy",
  );

  const notify = useCallback((message: string) => {
    setNotice(message);
    window.setTimeout(() => setNotice(""), 4000);
  }, []);

  const loadPorts = useCallback(async () => {
    const next = await api<QuickPortOptions>("/quick/ports");
    setPorts(next);
    return next;
  }, []);

  const loadSystemNginx = useCallback(async () => {
    try {
      const state = await api<SystemNginxState>("/system/nginx");
      setSystemNginx(state);
      return state;
    } catch {
      return null;
    }
  }, []);

  const startSystemNginx = async () => {
    setRunKind("nginx");
    setRunOpen(true);
    setBusy("system-nginx");
    setError("");
    try {
      const state = await api<SystemNginxState>("/system/nginx/actions", {
        action: "start",
      });
      setSystemNginx(state);
      notify("系统 Nginx 已启动，快速部署站点现在可以访问。");
      await loadSites();
      await loadSystemNginx();
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setBusy("");
    }
  };

  const loadStatuses = useCallback(async (list: QuickSite[]) => {
    const entries = await Promise.all(
      list.map(async (site) => {
        try {
          return [
            site.name,
            await api<QuickStatus>(
              `/quick/status?name=${encodeURIComponent(site.name)}`,
            ),
          ] as const;
        } catch {
          return null;
        }
      }),
    );
    setStatuses(
      Object.fromEntries(entries.filter((entry): entry is readonly [string, QuickStatus] => Boolean(entry))),
    );
  }, []);

  const loadSites = useCallback(async () => {
    const list = await api<QuickSite[]>("/quick/sites");
    setSites(list);
    void loadStatuses(list);
    return { list };
  }, [loadStatuses]);

  const detect = useCallback(
    async (
      root = projectRoot,
      wantedName = name,
      forceTarget = false,
      autoName = false,
    ) => {
      if (!root.trim()) return;
      const sequence = ++detectSequence.current;
      setDetectState("loading");
      setDetectError("");
      try {
        const requestedName = autoName ? "" : wantedName;
        const next = await api<QuickDefaults>(
          `/quick/defaults?projectRoot=${encodeURIComponent(root.trim())}${
            requestedName
              ? `&name=${encodeURIComponent(requestedName)}`
              : ""
          }`,
        );
        if (sequence !== detectSequence.current) return;
        setDefaults(next);
        if (!next.detection) {
          setDetection(null);
          setDetectState("error");
          setDetectError("没有识别到前端项目");
          return;
        }
        setDetection(next.detection);
        setDetectState("ok");
        if (autoName) {
          const nextName = next.detection.name;
          setName(nextName);
          if (!sites.some((site) => site.name === nextName)) {
            setPortMode("auto");
            if (ports?.recommended) setPort(ports.recommended);
          }
        }
        setTargetRoot((value) =>
          forceTarget || (!targetTouched && !value)
            ? next.defaultTarget
            : value,
        );
        setPort(next.port);
        setOutputDir((value) =>
          outputTouched.current ? value : next.detection!.outputDir,
        );
        if (!lanIp) setLanIp(next.lanIp);
      } catch (evaluation) {
        if (sequence !== detectSequence.current) return;
        setDetection(null);
        setDetectState("error");
        setDetectError((evaluation as Error).message);
      }
    },
    [lanIp, name, projectRoot, targetTouched, sites, ports],
  );

  useEffect(() => {
    setProjectRoot(directory?.trim() ?? "");
  }, [directory]);

  useEffect(() => {
    if (initialised.current) return;
    initialised.current = true;
    void (async () => {
      try {
        const [nextDefaults, { list }] = await Promise.all([
          api<QuickDefaults>("/quick/defaults"),
          loadSites(),
        ]);
        setDefaults(nextDefaults);
        setBuildLogDir(nextDefaults.buildLogDir);
        try {
          const savedLog = JSON.parse(
            localStorage.getItem("ngrk-build-log") ?? "null",
          ) as { save?: boolean; directory?: string } | null;
          if (savedLog) {
            setSaveBuildLog(Boolean(savedLog.save));
            if (savedLog.directory) setBuildLogDir(savedLog.directory);
          }
        } catch {
          /* ignore malformed preferences */
        }
        const pinned = directory?.trim() ?? "",
          primary = pinned
            ? list.find((site) => site.projectRoot === pinned)
            : undefined,
          primaryIsSystem = primary?.serveMode === "system";
        setServeMode(primary && !primaryIsSystem ? "managed" : "system");
        setPortMode(
          primary && !primaryIsSystem && primary.port !== 80 ? "custom" : "auto",
        );
        const root = pinned;
        setName(primary?.name || "");
        setTargetRoot(primary?.targetRoot || nextDefaults.defaultTarget);
        setTargetTouched(Boolean(primary));
        setPort(primaryIsSystem ? 80 : primary?.port || nextDefaults.port || 80);
        setLanIp(primary?.lanIp || nextDefaults.lanIp);
        setLan(primary ? primary.listenAddress === "0.0.0.0" : true);
        setActiveSite(primary ?? null);
        nameTouched.current = Boolean(primary);
        if (root)
          void detect(root, primary?.name || "", !primary, !primary);
      } catch (evaluation) {
        setError((evaluation as Error).message);
      }
    })();
  }, [detect, directory, loadSites]);

  useEffect(() => {
    if (!job || terminal.has(job.state)) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const [next, nextEvents] = await Promise.all([
          api<Job>(`/jobs/${job.id}`),
          api<TaskEvent[]>(`/jobs/${job.id}/logs`),
        ]);
        if (disposed) return;
        setJob(next);
        setEvents(nextEvents);
        if (!terminal.has(next.state)) timer = setTimeout(tick, 700);
        else {
          const { list } = await loadSites();
          const current = list.find((item) => item.name === name) ?? null;
          setActiveSite(current);
          if (next.state === "succeeded") {
            const result = next.result as
              | { url: string; targetRoot: string; buildLog?: string }
              | undefined;
            setDeployed({
              name,
              url: result?.url ?? urlFor(port, lan, lanIp, name),
              targetRoot: result?.targetRoot ?? targetRoot,
              buildLog: result?.buildLog,
            });
            setQrSite("");
            notify("上线完成，可以打开地址访问了");
          } else {
            setError(next.error?.message ?? "部署没有完成");
            setShowLogs(true);
          }
        }
      } catch (evaluation) {
        if (!disposed) setError((evaluation as Error).message);
      }
    };
    void tick();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [job?.id, job?.state, name, lan, lanIp, port, targetRoot, loadSites, notify]);

  useEffect(() => {
    if (!sites.length) return;
    const timer = window.setInterval(() => void loadStatuses(sites), 60_000);
    return () => window.clearInterval(timer);
  }, [sites, loadStatuses]);
  useEffect(() => {
    if (!job) {
      setElapsed(0);
      return;
    }
    const started = Date.parse(job.createdAt);
    const current = () =>
      Math.max(
        0,
        Math.round(
          ((job.finishedAt ? Date.parse(job.finishedAt) : Date.now()) -
            started) /
            1000,
        ),
      );
    setElapsed(current());
    if (terminal.has(job.state)) return;
    const timer = window.setInterval(() => setElapsed(current()), 500);
    return () => window.clearInterval(timer);
  }, [job?.id, job?.state, job?.finishedAt]);

  useEffect(() => {
    if (showLogs) logEndRef.current?.scrollIntoView({ block: "nearest" });
  }, [events, showLogs]);

  async function browse() {
    setPicking(true);
    setError("");
    try {
      const result = await api<{ path: string }>("/system/pick-folder", {
        initial: projectRoot || undefined,
      });
      setProjectRoot(result.path);
      setTargetTouched(false);
      nameTouched.current = false;
      await detect(result.path, name, true, true);
    } catch (evaluation) {
      const message = (evaluation as Error).message;
      if (!/取消/.test(message)) setError(message);
    } finally {
      setPicking(false);
    }
  }

  async function deploy() {
    if (!projectRoot.trim()) {
      setError("请先选择项目目录");
      projectInput.current?.focus();
      return;
    }
    if (!targetRoot.trim()) {
      setError("发布目录不能为空");
      return;
    }
    if (!isName(name)) {
      setError("站点名只能使用小写字母、数字和连字符，例如 company");
      return;
    }
    setRunKind("deploy");
    setRunOpen(true);
    setBusy("deploy");
    setError("");
    setNotice("");
    setJob(null);
    setEvents([]);
    setDeployed(null);
    setConfigView(null);
    setShowLogs(true);
    try {
      const nextPorts = await loadPorts();
      if (serveMode === "system") {
        const nginx = await loadSystemNginx();
        if (!nextPorts.http.available && !nginx?.running) {
          setError("没有检测到正在运行的现有 Nginx，请改用独立端口");
          return;
        }
      }
      const deployPort =
        serveMode === "system"
          ? 80
          : portMode === "auto"
            ? nextPorts.recommended || port
            : port;
      if (
        serveMode === "managed" &&
        portMode === "custom" &&
        nextPorts.occupied.includes(deployPort) &&
        !editingSiteOwnsPort
      ) {
        setError(`端口 ${deployPort} 已被占用，请选择其他端口`);
        return;
      }
      const created = await api<Job>("/quick/deploy", {
        projectRoot: projectRoot.trim(),
        targetRoot: targetRoot.trim(),
        name,
        port: deployPort,
        autoPort: serveMode === "managed" && portMode === "auto",
        serveMode,
        listenAddress:
          serveMode === "system" || lan ? "0.0.0.0" : "127.0.0.1",
        lanIp: lan || serveMode === "system" ? lanIp || undefined : undefined,
        packageManager: detection?.packageManager,
        buildScript: detection?.buildScript,
        outputDir: outputTouched.current
          ? outputDir.trim() || undefined
          : undefined,
        saveBuildLog,
        buildLogDir: saveBuildLog ? buildLogDir.trim() || undefined : undefined,
      });
      localStorage.setItem(
        "ngrk-build-log",
        JSON.stringify({ save: saveBuildLog, directory: buildLogDir.trim() }),
      );
      setJob(created);
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function cancelDeploy() {
    if (!job || terminal.has(job.state)) return;
    setBusy("cancel");
    try {
      await api(`/jobs/${job.id}/cancel`, {});
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function stopSite(siteName: string) {
    setBusy(`stop:${siteName}`);
    setError("");
    try {
      await api<QuickSite>("/quick/stop", { name: siteName });
      await loadSites();
      notify("站点已停止");
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function showConfig(siteName: string) {
    setBusy(`config:${siteName}`);
    setError("");
    try {
      setConfigView(
        await api<QuickConfig>(
          `/quick/config?name=${encodeURIComponent(siteName)}`,
        ),
      );
      window.setTimeout(
        () =>
          document
            .getElementById("site-config")
            ?.scrollIntoView({ behavior: "smooth", block: "start" }),
        50,
      );
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function repair() {
    setRunKind("repair");
    setRunOpen(true);
    setBusy("repair");
    setError("");
    try {
      await api("/system/repair", {});
      await loadSites();
      notify("已完成环境检查与路径修复");
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setBusy("");
    }
  }

  function openAdvanced() {
    setBuildLogDir((value) => value || defaults?.buildLogDir || "");
    advancedRef.current?.showModal();
  }
  async function showSiteLog(siteName: string) {
    setBusy(`log:${siteName}`);
    setError("");
    try {
      const value = await api<{ path: string; content: string }>(
        `/quick/log?name=${encodeURIComponent(siteName)}`,
      );
      setLogView({ name: siteName, ...value });
      logRef.current?.showModal();
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setBusy("");
    }
  }
  async function openTrash() {
    setConfirmClear(false);
    trashRef.current?.showModal();
    setTrashBusy("load");
    try {
      const state = await api<QuickTrashState>("/quick/trash");
      setTrash(state);
      setTrashDir(state.directory);
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setTrashBusy("");
    }
  }
  async function saveTrashDir() {
    if (!trashDir.trim()) return;
    setTrashBusy("save");
    setError("");
    try {
      const state = await api<QuickTrashState>("/quick/trash/settings", {
        directory: trashDir.trim(),
      });
      setTrash(state);
      setTrashDir(state.directory);
      notify("回收站目录已保存");
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setTrashBusy("");
    }
  }
  async function restoreTrashEntry(id: string) {
    setTrashBusy(id);
    setError("");
    try {
      await api(`/quick/trash/${id}/restore`, {});
      setTrash(await api<QuickTrashState>("/quick/trash"));
      notify("发布目录已恢复。站点需要重新部署后才会再次对外访问。");
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setTrashBusy("");
    }
  }
  async function purgeTrashEntry(id: string) {
    setTrashBusy(id);
    setError("");
    try {
      await api(`/quick/trash/${id}`, undefined, "DELETE");
      setTrash(await api<QuickTrashState>("/quick/trash"));
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setTrashBusy("");
    }
  }
  async function clearTrash() {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setTrashBusy("clear");
    setError("");
    try {
      const result = await api<{ cleared: number }>(
        "/quick/trash/clear",
        {},
      );
      setConfirmClear(false);
      setTrash(await api<QuickTrashState>("/quick/trash"));
      notify(`已清空回收站中的 ${result.cleared} 项`);
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setTrashBusy("");
    }
  }
  function askRemove(site: QuickSite) {
    setRemoveSite(site);
    removeRef.current?.showModal();
  }
  async function doRemove(mode: "trash" | "delete") {
    if (!removeSite) return;
    setRemoving(true);
    setError("");
    try {
      await api("/quick/remove", { name: removeSite.name, mode });
      const removedName = removeSite.name;
      removeRef.current?.close();
      setRemoveSite(null);
      const { list } = await loadSites();
      if (activeSite?.name === removedName) setActiveSite(list[0] ?? null);
      if (name === removedName) {
        setDeployed(null);
        setQrSite("");
      }
      notify(
        mode === "trash"
          ? `已将 ${removedName} 移入回收站`
          : `已永久删除 ${removedName}`,
      );
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setRemoving(false);
    }
  }
  function startRailResize(
    axis: "width" | "height",
    event: React.PointerEvent<HTMLElement>,
  ) {
    event.preventDefault();
    const startX = event.clientX,
      startY = event.clientY,
      rect = railRef.current?.getBoundingClientRect(),
      startWidth = railSize.width || rect?.width || 352,
      startHeight = railSize.height || rect?.height || 480,
      minWidth = 300,
      maxWidth = 560,
      minHeight = 300,
      maxHeight = () => Math.max(340, window.innerHeight - 110);
    let active = true;
    document.body.classList.add("wiz-resizing");
    function cleanup() {
      if (!active) return;
      active = false;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", cleanup);
      document.body.classList.remove("wiz-resizing");
      setRailSize((value) => {
        localStorage.setItem("ngrk-rail-size", JSON.stringify(value));
        return value;
      });
    }
    function move(pointer: PointerEvent) {
      if (axis === "width") {
        const raw = startWidth - (pointer.clientX - startX);
        if (raw < minWidth - 36) {
          setSitesOpen(false);
          cleanup();
          return;
        }
        setRailSize((value) => ({
          ...value,
          width: clamp(raw, minWidth, maxWidth),
        }));
      } else {
        const raw = startHeight + (pointer.clientY - startY);
        if (raw < minHeight - 36) {
          setSitesOpen(false);
          cleanup();
          return;
        }
        setRailSize((value) => ({
          ...value,
          height: clamp(raw, minHeight, maxHeight()),
        }));
      }
    }
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", cleanup);
  }
  function reuse(site: QuickSite) {
    setActiveSite(site);
    nameTouched.current = true;
    setProjectRoot(site.projectRoot);
    setName(site.name);
    setTargetRoot(site.targetRoot);
    setServeMode(site.serveMode === "system" ? "system" : "managed");
    setPortMode(
      site.serveMode === "system" || site.port === 80 ? "auto" : "custom",
    );
    setPort(site.serveMode === "system" ? 80 : site.port);
    setLan(site.listenAddress === "0.0.0.0");
    setLanIp(site.lanIp);
    setTargetTouched(true);
    setDetection(null);
    setOutputDir("");
    outputTouched.current = false;
    setDeployed(null);
    document
      .getElementById("deploy-form")
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
    if (site.health?.project)
      void detect(site.projectRoot, site.name, false, false);
    else window.setTimeout(() => projectInput.current?.focus(), 400);
  }

  async function copyUrl(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      notify("地址已复制");
    } catch {
      setError("复制失败，请手动选中地址");
    }
  }

  const running = Boolean(job && !terminal.has(job.state));
  const deployLocked =
    runKind === "deploy"
      ? running || busy === "deploy"
      : runKind === "repair"
        ? busy === "repair"
        : busy === "system-nginx";
  useEffect(() => {
    const dialog = runRef.current;
    if (!dialog) return;
    if (runOpen && !dialog.open) dialog.showModal();
    if (!runOpen && dialog.open) dialog.close();
  }, [runOpen]);
  const progress = useMemo(() => {
    let value = 0;
    for (const event of events)
      value = Math.max(value, progressByStep[event.step] ?? 0);
    if (job) value = Math.max(value, progressByStep[job.state] ?? 0);
    if (job?.state === "succeeded") value = 100;
    return value;
  }, [events, job]);
  const eventBuildLog = useMemo(() => {
    for (let index = events.length - 1; index >= 0; index--) {
      const data = events[index].data as
        | { buildLog?: string; path?: string }
        | undefined;
      if (data?.buildLog) return data.buildLog;
      if (events[index].step === "log-saved" && data?.path) return data.path;
    }
    return undefined;
  }, [events]);
  const buildLogPath =
    (job?.result as { buildLog?: string } | undefined)?.buildLog ??
    eventBuildLog ??
    (job && !terminal.has(job.state) ? undefined : activeSite?.lastBuildLog) ??
    deployed?.buildLog;
  const editingSite = sites.find((site) => site.name === name);
  const editingSiteOwnsPort = Boolean(
    editingSite &&
      editingSite.port === port &&
      editingSite.serveMode !== "system" &&
      statuses[editingSite.name]?.running,
  );
  const effectivePort =
    serveMode === "system"
      ? 80
      : portMode === "auto"
        ? ports?.recommended || port
        : port;
  const addressPreview = urlFor(
    effectivePort,
    serveMode === "system" ? true : lan,
    lanIp,
    name || "site",
  );
  const issues = system?.issues ?? [];
  const firstSite = sites[0] ?? null;
  const displaySite = activeSite ?? firstSite ?? null;
  const currentStep = events.reduce(
    (furthest, event) => Math.max(furthest, stepByState[event.step] ?? 0),
    0,
  );

  return (
    <div className="wiz-shell">
      <header className="wiz-head">
        <div className="wiz-head-copy">
          <p className="wiz-kicker">部署控制台</p>
          <h1>把网站发布上线</h1>
          <p className="wiz-lead">
            选择项目目录，点一次「构建并上线」。工具会自动构建、复制文件、生成
            Nginx 配置并验证访问。
          </p>
        </div>
        <div className="wiz-env">
          <span className="wiz-env-chip">
            <Server size={14} />
            {system?.platform === "win32" ? "Windows" : "Linux"}
          </span>
          {system?.containerized ? (
            <span className="wiz-env-chip">
              <Box size={14} />
              Docker 容器
            </span>
          ) : null}
          <span
            className={`wiz-env-chip ${system?.nginxCandidates?.length ? "" : "warn"}`}
          >
            <Wifi size={14} />
            {system
              ? system.nginxCandidates?.length
                ? "Nginx 已就绪"
                : "未找到 Nginx"
              : "正在检查环境"}
          </span>
          <span className="wiz-env-chip">
            <Globe2 size={14} />
            {system?.addresses?.length ?? 0} 个局域网地址
          </span>
        </div>
      </header>

      {error ? (
        <div role="alert" className="wiz-alert error">
          <AlertTriangle size={18} />
          <span>{error}</span>
          <button aria-label="关闭错误" onClick={() => setError("")}>
            ×
          </button>
        </div>
      ) : null}
      {notice ? (
        <div role="status" className="wiz-alert success">
          <CheckCircle2 size={18} />
          <span>{notice}</span>
          <button aria-label="关闭提示" onClick={() => setNotice("")}>
            ×
          </button>
        </div>
      ) : null}

      {issues.length ? (
        <div className="wiz-alert warn wiz-issues">
          <AlertTriangle size={18} />
          <div>
            <strong>环境需要处理</strong>
            <ul>
              {issues.slice(0, 4).map((issue) => (
                <li key={`${issue.kind}:${issue.id}`}>
                  {issue.message}
                  {issue.path ? <code>{issue.path}</code> : null}
                </li>
              ))}
            </ul>
          </div>
          <button
            className="wiz-inline-button"
            disabled={busy === "repair"}
            onClick={() => void repair()}
          >
            {busy === "repair" ? (
              <Loader2 className="spin" size={14} />
            ) : (
              <Wrench size={14} />
            )}
            检查并修复
          </button>
        </div>
      ) : null}

      {sites.some((site) => site.serveMode === "system") &&
      systemNginx &&
      !systemNginx.running ? (
        <div className="wiz-alert warn wiz-system-warning">
          <AlertTriangle size={18} />
          <div>
            <strong>系统 Nginx 未运行</strong>
            <p>
              快速部署站点依赖系统 Nginx，当前地址会无法访问。
              {systemNginx.available
                ? `配置：${systemNginx.configPath ?? "现有 nginx.conf"}`
                : "没有找到可用的系统 Nginx 安装。"}
            </p>
          </div>
          <button
            className="wiz-inline-button"
            disabled={busy === "system-nginx" || !systemNginx.available}
            onClick={() => void startSystemNginx()}
          >
            {busy === "system-nginx" ? (
              <Loader2 className="spin" size={14} />
            ) : (
              <Play size={14} />
            )}
            启动系统 Nginx
          </button>
        </div>
      ) : null}

      {deployed ? (
        <section className="wiz-success slim" aria-live="polite">
          <span className="wiz-success-badge">
            <Check size={15} /> 已上线
          </span>
          <div className="wiz-success-copy">
            <strong>{deployed.name}</strong>
            <a
              className="wiz-success-url"
              href={deployed.url}
              target="_blank"
              rel="noreferrer"
            >
              {deployed.url}
            </a>
          </div>
          <span className="wiz-hint">
            在右侧站点栏打开、复制或显示二维码
          </span>
          {deployed.buildLog ? (
            <button
              className="wiz-text-button"
              type="button"
              onClick={() => void showSiteLog(deployed.name)}
            >
              <FileText size={13} /> 构建日志
            </button>
          ) : null}
        </section>
      ) : null}

      {sites.length ? (
        <>
          <aside
            id="sites-rail"
            ref={railRef}
            className={`sites-rail ${sitesOpen ? "open" : ""}`}
            aria-label="已部署站点"
            style={{
              width: railSize.width,
              height: railSize.height || undefined,
            }}
          >
            <span
              className="rail-resize rail-resize-x"
              role="separator"
              aria-label="拖动调整侧栏宽度"
              onPointerDown={(event) => startRailResize("width", event)}
            >
              <GripVertical size={12} />
            </span>
            <span
              className="rail-resize rail-resize-y"
              role="separator"
              aria-label="拖动调整侧栏高度"
              onPointerDown={(event) => startRailResize("height", event)}
            >
              <GripHorizontal size={12} />
            </span>
            <div className="sites-rail-head">
              <div>
                <h2>已部署站点</h2>
                <span>{sites.length} 个</span>
              </div>
              <div className="sites-rail-tools">
                <button
                  type="button"
                  className="sites-rail-icon"
                  title="回收站"
                  aria-label="打开回收站"
                  onClick={() => void openTrash()}
                >
                  <Trash2 size={15} />
                </button>
                <button
                  type="button"
                  className="sites-rail-close"
                  aria-label="收起站点列表"
                  onClick={() => setSitesOpen(false)}
                >
                  ×
                </button>
              </div>
            </div>
            <div className="sites-rail-body">
              {sites.map((site) => {
                const status = statuses[site.name];
                return (
                  <article className="wiz-site" key={site.name}>
                    <div className="wiz-site-top">
                      <div>
                        <h3>{site.name}</h3>
                        <a
                          href={site.url}
                          target="_blank"
                          rel="noreferrer"
                          className="wiz-site-url"
                          title={site.url}
                        >
                          {site.url}
                        </a>
                      </div>
                      <SiteStatus status={status} />
                    </div>
                    <p className="wiz-site-meta">
                      {site.serveMode === "system"
                        ? "现有 Nginx · 无端口"
                        : `端口 ${site.port}`}{" "}
                      · {site.targetRoot}
                    </p>
                    {status && !status.health.project ? (
                      <p className="wiz-site-warn">
                        源项目已移动或删除，请重新选择项目目录后再部署。
                      </p>
                    ) : null}
                    {status && !status.health.target ? (
                      <p className="wiz-site-warn">
                        发布目录不存在，点击「重新部署」即可恢复。
                      </p>
                    ) : null}
                    <div className="wiz-site-actions">
                      <a
                        className="wiz-button compact primary"
                        href={site.url}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <ExternalLink size={13} /> 打开
                      </a>
                      <button
                        className="wiz-button compact"
                        onClick={() => void copyUrl(site.url)}
                      >
                        <Copy size={13} /> 复制
                      </button>
                      <button
                        className="wiz-button compact"
                        onClick={() =>
                          setQrSite((value) =>
                            value === site.name ? "" : site.name,
                          )
                        }
                      >
                        <QrCode size={13} /> 二维码
                      </button>
                      <button
                        className="wiz-button compact"
                        onClick={() => reuse(site)}
                      >
                        <RefreshCw size={13} /> 重新部署
                      </button>
                      {site.serveMode !== "system" ? (
                        <button
                          className="wiz-button compact"
                          onClick={() => void showConfig(site.name)}
                        >
                          <Terminal size={13} /> 配置
                        </button>
                      ) : null}
                      {site.lastBuildLog ? (
                        <button
                          className="wiz-button compact"
                          disabled={busy === `log:${site.name}`}
                          onClick={() => void showSiteLog(site.name)}
                        >
                          {busy === `log:${site.name}` ? (
                            <Loader2 className="spin" size={13} />
                          ) : (
                            <FileText size={13} />
                          )}
                          日志
                        </button>
                      ) : null}
                      <button
                        className="wiz-button compact danger"
                        onClick={() => askRemove(site)}
                      >
                        <Trash2 size={13} /> 删除
                      </button>
                      {status?.running && site.serveMode !== "system" ? (
                        <button
                          className="wiz-button compact danger"
                          disabled={busy === `stop:${site.name}`}
                          onClick={() => void stopSite(site.name)}
                        >
                          {busy === `stop:${site.name}` ? (
                            <Loader2 className="spin" size={13} />
                          ) : (
                            <Square size={13} />
                          )}
                          停止
                        </button>
                      ) : null}
                    </div>
                    {qrSite === site.name ? <AccessQr url={site.url} /> : null}
                  </article>
                );
              })}
            </div>
          </aside>
          <button
            type="button"
            className={`sites-tab ${sitesOpen ? "hidden" : ""}`}
            aria-expanded={sitesOpen}
            aria-controls="sites-rail"
            onClick={() => setSitesOpen(true)}
          >
            <Server size={15} /> 站点 <span>{sites.length}</span>
          </button>
        </>
      ) : null}

      <section className="wiz-panel" id="deploy-form">
        <div className="wiz-panel-head">
          <div>
            <h2>
              {displaySite ? "部署或更新站点" : "开始第一次部署"}
            </h2>
            <p>
              不知道填什么？只需要选项目目录，其余内容会自动识别并填好。
            </p>
          </div>
          {detection ? (
            <span className="wiz-detect-chip">
              <CheckCircle2 size={14} />
              {detection.framework} · {detection.packageManager} ·{" "}
              {detection.outputDir}/
            </span>
          ) : null}
        </div>

        <ol className="wiz-steps">
          <li className={`wiz-step ${detectState === "ok" ? "done" : ""}`}>
            <span className="wiz-step-index">1</span>
            <div className="wiz-step-body">
              <label className="wiz-label" htmlFor="project-root">
                项目目录
              </label>
              <div className="wiz-input-row">
                <FolderOpen size={17} className="wiz-input-icon" />
                <input
                  id="project-root"
                  ref={projectInput}
                  className="wiz-input"
                  value={projectRoot}
                  onChange={(event) => {
                    setProjectRoot(event.target.value);
                    setDetectState("idle");
                    setDetection(null);
                    setTargetTouched(false);
                    nameTouched.current = false;
                    if (!outputTouched.current) setOutputDir("");
                  }}
                  onBlur={() =>
                    void detect(
                      undefined,
                      undefined,
                      !targetTouched,
                      !nameTouched.current,
                    )
                  }
                  placeholder="例如 E:\projects\company"
                  spellCheck={false}
                  autoComplete="off"
                />
                <button
                  className="wiz-browse"
                  type="button"
                  disabled={picking}
                  onClick={() => void browse()}
                >
                  {picking ? (
                    <Loader2 className="spin" size={15} />
                  ) : (
                    <FolderOpen size={15} />
                  )}
                  {picking ? "请在弹窗中选择" : "浏览…"}
                </button>
              </div>
              <p className="wiz-hint">
                支持 Vite、Vue、React、Next 静态导出，也支持只有 index.html 的纯静态目录。
              </p>
              {detectState === "loading" ? (
                <p className="wiz-detect-line">
                  <Loader2 className="spin" size={14} /> 正在识别项目…
                </p>
              ) : null}
              {detectState === "error" ? (
                <p className="wiz-detect-line error">
                  <AlertTriangle size={14} /> {detectError}
                </p>
              ) : null}
            </div>
          </li>

          <li
            className={`wiz-step ${
              detectState === "ok" && isName(name) ? "done" : "active"
            }`}
          >
            <span className="wiz-step-index">2</span>
            <div className="wiz-step-body">
              <label className="wiz-label" htmlFor="site-name">
                访问地址
              </label>
              <div className="wiz-url-preview">
                <span className="wiz-url-label">上线后访问</span>
                <strong>{addressPreview}</strong>
              </div>
              <div className="wiz-mode-row">
                <span className="wiz-label">访问方式</span>
                <div className="wiz-segmented">
                  <button
                    type="button"
                    className={serveMode === "system" ? "active" : ""}
                    onClick={() => {
                      setServeMode("system");
                      setLan(true);
                    }}
                  >
                    现有 Nginx · 无端口
                  </button>
                  <button
                    type="button"
                    className={serveMode === "managed" ? "active" : ""}
                    onClick={() => {
                      setServeMode("managed");
                      if (ports && !ports.available.includes(port))
                        setPort(ports.recommended || port);
                    }}
                  >
                    独立端口
                  </button>
                </div>
                <p className="wiz-hint">
                  {serveMode === "system"
                    ? "发布到现有 Nginx 的网站根目录（例如 C:\\inetpub\\wwwroot），通过 IP + 站点名访问，不占用新端口。构建时才会检查 Nginx 是否在运行。"
                    : ports
                      ? `可用端口：${ports.available.join("、") || "无"}${
                          ports.occupied.includes(80)
                            ? "。80 已被其他程序占用，不能直接使用"
                            : ""
                        }`
                      : "构建时会检查可用端口。"}
                </p>
              </div>
              <div className="wiz-inline-fields">
                <label className="wiz-field">
                  <span>站点名</span>
                  <input
                    id="site-name"
                    className="wiz-input plain"
                    value={name}
                    onChange={(event) => {
                      const nextName = event.target.value.toLowerCase();
                      nameTouched.current = true;
                      setName(nextName);
                      if (!targetTouched && isName(nextName))
                        setTargetRoot((value) =>
                          retargetForName(value, nextName),
                        );
                      setDeployed(null);
                    }}
                    spellCheck={false}
                  />
                </label>
                <label className="wiz-field">
                  <span>局域网 IP</span>
                  <select
                    className="wiz-input plain"
                    value={lanIp}
                    disabled={!lan || !(system?.addresses?.length ?? 0)}
                    onChange={(event) => setLanIp(event.target.value)}
                  >
                    {(system?.addresses ?? []).map((item) => (
                      <option key={item.address} value={item.address}>
                        {item.address} · {item.name}
                      </option>
                    ))}
                    {!system?.addresses?.length ? (
                      <option value="">没有检测到局域网地址</option>
                    ) : null}
                  </select>
                </label>
              </div>
              <label className="wiz-toggle">
                <input
                  type="checkbox"
                  checked={serveMode === "system" ? true : lan}
                  disabled={
                    serveMode === "system" ||
                    !(system?.addresses?.length ?? 0)
                  }
                  onChange={(event) => setLan(event.target.checked)}
                />
                {serveMode === "system"
                  ? "现有 Nginx 已对局域网开放（由它的配置决定）"
                  : "允许同一局域网的其他电脑和手机访问"}
              </label>
              {!isName(name) ? (
                <p className="wiz-detect-line error">
                  站点名只能使用小写字母、数字和连字符。
                </p>
              ) : null}
            </div>
          </li>

          <li
            className={`wiz-step ${
              job || (projectRoot.trim() && targetRoot.trim()) ? "active" : ""
            }`}
          >
            <span className="wiz-step-index">3</span>
            <div className="wiz-step-body">
              <span className="wiz-label">开始部署</span>
              <p className="wiz-step-note">
                {detection?.mode === "static"
                  ? "这是静态目录，会直接复制文件，不执行构建。"
                  : "会先执行项目的 build 脚本，再部署产物。"}
                通常需要 10–60 秒。
              </p>
              <div className="wiz-actions">
                <button
                  className="wiz-button primary large"
                  type="button"
                  disabled={
                    busy === "deploy" ||
                    running ||
                    !projectRoot.trim() ||
                    !targetRoot.trim() ||
                    !isName(name)
                  }
                  onClick={() => void deploy()}
                >
                  {running || busy === "deploy" ? (
                    <Loader2 className="spin" size={18} />
                  ) : (
                    <Rocket size={18} />
                  )}
                  {running
                    ? stateText[job?.state ?? "queued"]
                    : displaySite
                      ? "构建并更新站点"
                      : "构建并上线"}
                </button>
                <button
                  className="wiz-text-button"
                  type="button"
                  onClick={openAdvanced}
                >
                  <Settings2 size={15} />
                  高级设置
                </button>
              </div>
            </div>
          </li>
        </ol>
      </section>

      <dialog
        ref={runRef}
        className="wiz-modal"
        aria-labelledby="quick-run-title"
        onCancel={(event) => {
          if (deployLocked) event.preventDefault();
        }}
        onClose={() => setRunOpen(false)}
      >
        <div className="wiz-modal-card">
          <header className="wiz-modal-head">
            <div>
              <h2 id="quick-run-title">
                {runKind === "repair"
                  ? deployLocked
                    ? "正在检查环境"
                    : "检查结束"
                  : runKind === "nginx"
                    ? deployLocked
                      ? "正在启动 Nginx"
                      : "操作结束"
                    : deployLocked
                      ? displaySite
                        ? "正在构建并更新站点"
                        : "正在构建并上线"
                      : job?.state === "succeeded"
                        ? "已上线"
                        : job?.state === "cancelled"
                          ? "已停止"
                          : job
                            ? "部署结束"
                            : "没能开始"}
              </h2>
              <p>
                {deployLocked
                  ? runKind === "deploy"
                    ? "进行中不能改目录或再点一次部署。需要中断时点停止。"
                    : "进行中不能改目录或开始别的操作。"
                  : "可以关闭这个窗口，再继续操作。"}
              </p>
            </div>
          </header>
          <div className="wiz-modal-body">
            {runKind === "deploy" && job ? (
              <>
          <div className="wiz-progress-head">
            <div>
              <p>{stateText[job.state] ?? job.state}</p>
            </div>
            <div className="wiz-progress-meta">
              <strong>{progress}%</strong>
              <span>{elapsed}s</span>
            </div>
          </div>
          <div
            className={`wiz-progressbar ${
              job.state === "failed" || job.state === "restored"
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
          <div className="wiz-track" aria-hidden="true">
            {stepNames.map((step, index) => (
              <span
                key={step}
                className={`wiz-track-item ${
                  job.state === "failed" || job.state === "restored"
                    ? index < currentStep
                      ? "done"
                      : index === currentStep
                        ? "failed"
                        : ""
                    : index < currentStep
                      ? "done"
                      : index === currentStep
                        ? "active"
                        : ""
                }`}
              >
                <i>{index < currentStep ? "✓" : index + 1}</i>
                {step}
              </span>
            ))}
          </div>
          {job.error ? (
            <div className="wiz-alert error">
              <AlertTriangle size={18} />
              <span>{job.error.message}</span>
            </div>
          ) : null}
          {buildLogPath ? (
            <p className="wiz-log-path">
              <FileText size={13} />
              构建日志已保存：
              <code>{buildLogPath}</code>
              {activeSite?.name ? (
                <button
                  type="button"
                  className="wiz-text-button"
                  onClick={() => void showSiteLog(activeSite.name)}
                >
                  查看
                </button>
              ) : null}
            </p>
          ) : null}
          {showLogs ? (
            <div className="wiz-log">
              {events.length ? (
                events.map((event) => (
                  <div className="wiz-log-line" key={event.id}>
                    <span className="wiz-log-time">
                      {event.time.slice(11, 19)}
                    </span>
                    <span>{event.message}</span>
                  </div>
                ))
              ) : (
                <p className="wiz-hint">等待部署输出…</p>
              )}
              <div ref={logEndRef} />
            </div>
          ) : null}
          {job.result ? (
            <details className="wiz-details">
              <summary>技术详情</summary>
              <pre>{JSON.stringify(job.result, null, 2)}</pre>
            </details>
          ) : null}
              </>
            ) : error ? (
              <div className="wiz-alert error">
                <AlertTriangle size={18} />
                <span>{error}</span>
              </div>
            ) : (
              <p className="wiz-hint">正在开始，请稍等。</p>
            )}
          </div>
          <footer className="wiz-modal-foot">
            {runKind === "deploy" && job && !terminal.has(job.state) ? (
              <button
                type="button"
                className="wiz-button danger"
                disabled={busy === "cancel"}
                onClick={() => void cancelDeploy()}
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
                {deployLocked
                  ? runKind === "deploy"
                    ? "任务开始后可以停止"
                    : "请等待结束"
                  : "已结束"}
              </span>
            )}
            <button
              type="button"
              className="wiz-button"
              disabled={deployLocked}
              onClick={() => setRunOpen(false)}
            >
              关闭
            </button>
          </footer>
        </div>
      </dialog>

      {configView ? (
        <section className="wiz-config" id="site-config">
          <div className="wiz-section-head">
            <h2>Nginx 配置</h2>
            <button
              className="wiz-text-button"
              onClick={() => setConfigView(null)}
            >
              关闭
            </button>
          </div>
          <p className="wiz-hint">
            主配置：<code>{configView.path}</code>
            <br />
            站点配置：<code>{configView.activePath}</code>
          </p>
          <pre className="wiz-code">{configView.active}</pre>
        </section>
      ) : null}

      <dialog ref={advancedRef} className="wiz-modal">
        <form method="dialog" className="wiz-modal-card">
          <header className="wiz-modal-head">
            <div>
              <h2>高级设置</h2>
              <p>普通使用不需要修改这些选项</p>
            </div>
            <button
              type="submit"
              className="wiz-modal-close"
              aria-label="关闭高级设置"
            >
              ×
            </button>
          </header>
          <div className="wiz-modal-body">
            <label className="wiz-field">
              <span>发布目录</span>
              <input
                className="wiz-input plain"
                value={targetRoot}
                onChange={(event) => {
                  setTargetRoot(event.target.value);
                  setTargetTouched(true);
                }}
                spellCheck={false}
              />
              <small>网站文件最终复制到这里，目录会自动创建。</small>
            </label>
            <label className="wiz-field">
              <span>产物目录</span>
              <input
                className="wiz-input plain"
                value={outputDir}
                placeholder={detection?.outputDir ?? "按项目自动识别"}
                onChange={(event) => {
                  outputTouched.current = true;
                  setOutputDir(event.target.value);
                }}
                spellCheck={false}
              />
            </label>
            {serveMode === "managed" ? (
              <div className="wiz-port-settings">
                <span className="wiz-field-caption">端口策略</span>
                <div className="wiz-radio-row">
                  <label>
                    <input
                      type="radio"
                      checked={portMode === "auto"}
                      onChange={() => {
                        setPortMode("auto");
                        if (ports?.recommended) setPort(ports.recommended);
                      }}
                    />
                    自动分配（推荐）
                  </label>
                  <label>
                    <input
                      type="radio"
                      checked={portMode === "custom"}
                      onChange={() => setPortMode("custom")}
                    />
                    指定端口
                  </label>
                </div>
                {portMode === "auto" ? (
                  <p className="wiz-hint">
                    将使用端口 {ports?.recommended ?? port}
                    ，占用时会自动跳过并选择下一个可用端口。
                  </p>
                ) : (
                  <select
                    className="wiz-input plain"
                    value={port}
                    onChange={(event) => setPort(Number(event.target.value))}
                  >
                    {editingSiteOwnsPort &&
                    !(ports?.available ?? []).includes(port) ? (
                      <option value={port}>{port}（当前站点）</option>
                    ) : null}
                    {(ports?.available ?? []).map((item) => (
                      <option key={item} value={item}>
                        {item}（可用）
                      </option>
                    ))}
                    {(ports?.occupied ?? [])
                      .filter(
                        (item) => !(editingSiteOwnsPort && item === port),
                      )
                      .map((item) => (
                        <option key={item} value={item} disabled>
                          {item}（已被占用，不能选择）
                        </option>
                      ))}
                    {!ports ? <option value={port}>{port}</option> : null}
                  </select>
                )}
                <button
                  type="button"
                  className="wiz-text-button"
                  onClick={() => void loadPorts()}
                >
                  <RefreshCw size={13} /> 重新检测端口
                </button>
              </div>
            ) : (
              <p className="wiz-hint">
                使用现有 Nginx：不需要端口。发布目录需要位于现有 Nginx
                的网站根目录下。
              </p>
            )}
            <fieldset className="wiz-log-setting">
              <legend>构建日志</legend>
              <label className="wiz-toggle">
                <input
                  type="checkbox"
                  checked={saveBuildLog}
                  onChange={(event) => setSaveBuildLog(event.target.checked)}
                />
                保存每次构建日志
              </label>
              {saveBuildLog ? (
                <label className="wiz-field">
                  <span>日志目录</span>
                  <input
                    className="wiz-input plain"
                    value={buildLogDir}
                    placeholder={defaults?.buildLogDir}
                    onChange={(event) => setBuildLogDir(event.target.value)}
                    spellCheck={false}
                  />
                  <small>
                    默认 {defaults?.buildLogDir}；只写本次部署的文件。
                  </small>
                </label>
              ) : (
                <p className="wiz-hint">关闭时只保留任务日志，不写入文件。</p>
              )}
            </fieldset>
          </div>
          <footer className="wiz-modal-foot">
            <span className="wiz-hint">修改会立即生效</span>
            <button type="submit" className="wiz-button primary">
              完成
            </button>
          </footer>
        </form>
      </dialog>

      <dialog
        ref={trashRef}
        className="wiz-modal"
        onClose={() => setConfirmClear(false)}
      >
        <form method="dialog" className="wiz-modal-card">
          <header className="wiz-modal-head">
            <div>
              <h2>回收站</h2>
              <p>删除站点时可以选择把发布目录移到这里</p>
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
            <label className="wiz-field">
              <span>回收站目录</span>
              <div className="wiz-inline-control">
                <input
                  className="wiz-input plain"
                  value={trashDir}
                  onChange={(event) => setTrashDir(event.target.value)}
                  spellCheck={false}
                />
                <button
                  type="button"
                  className="wiz-button"
                  disabled={trashBusy === "save" || !trashDir.trim()}
                  onClick={() => void saveTrashDir()}
                >
                  {trashBusy === "save" ? (
                    <Loader2 className="spin" size={14} />
                  ) : null}
                  保存
                </button>
              </div>
            </label>
            <div className="wiz-trash-list">
              {trashBusy === "load" ? (
                <p className="wiz-hint">正在读取回收站…</p>
              ) : trash?.entries.length ? (
                trash.entries.map((entry) => (
                  <div className="wiz-trash-item" key={entry.id}>
                    <div>
                      <strong>{entry.name}</strong>
                      <span>
                        {new Date(entry.createdAt).toLocaleString("zh-CN")}
                      </span>
                    </div>
                    <code title={entry.path}>{entry.path}</code>
                    <div className="trash-actions">
                      <button
                        type="button"
                        className="wiz-button compact"
                        disabled={!!trashBusy}
                        onClick={() => void restoreTrashEntry(entry.id)}
                      >
                        恢复
                      </button>
                      <button
                        type="button"
                        className="wiz-button compact danger"
                        disabled={!!trashBusy}
                        onClick={() => void purgeTrashEntry(entry.id)}
                      >
                        彻底删除
                      </button>
                    </div>
                  </div>
                ))
              ) : (
                <p className="wiz-hint">回收站是空的。</p>
              )}
            </div>
          </div>
          <footer className="wiz-modal-foot">
            <button
              type="button"
              className="wiz-button danger"
              disabled={trashBusy === "clear" || !trash?.entries.length}
              onClick={() => void clearTrash()}
            >
              {confirmClear ? "确认清空全部" : "清空回收站"}
            </button>
            <span />
            <button type="submit" className="wiz-button primary">
              关闭
            </button>
          </footer>
        </form>
      </dialog>

      <dialog
        ref={removeRef}
        className="wiz-modal"
        onClose={() => setRemoveSite(null)}
      >
        <form method="dialog" className="wiz-modal-card narrow">
          <header className="wiz-modal-head">
            <div>
              <h2>删除站点</h2>
              <p>发布目录会被移除，操作前请确认</p>
            </div>
            <button
              type="submit"
              className="wiz-modal-close"
              aria-label="取消删除"
            >
              ×
            </button>
          </header>
          <div className="wiz-modal-body">
            <p>
              即将删除 <strong>{removeSite?.name}</strong> 的发布目录：
            </p>
            <code className="wiz-path-box">{removeSite?.targetRoot}</code>
            <p className="wiz-hint">
              “移到回收站”后，可在左下角回收站恢复或彻底删除；
              “永久删除”不可恢复。
            </p>
          </div>
          <footer className="wiz-modal-foot">
            <button
              type="button"
              className="wiz-button"
              disabled={removing}
              onClick={() => void doRemove("trash")}
            >
              {removing ? (
                <Loader2 className="spin" size={14} />
              ) : (
                <Trash2 size={14} />
              )}
              移到回收站
            </button>
            <button
              type="button"
              className="wiz-button danger"
              disabled={removing}
              onClick={() => void doRemove("delete")}
            >
              永久删除
            </button>
            <button type="submit" className="wiz-button">
              取消
            </button>
          </footer>
        </form>
      </dialog>

      <dialog ref={logRef} className="wiz-modal wide">
        <form method="dialog" className="wiz-modal-card">
          <header className="wiz-modal-head">
            <div>
              <h2>构建日志 · {logView?.name}</h2>
              <p>{logView?.path}</p>
            </div>
            <button
              type="submit"
              className="wiz-modal-close"
              aria-label="关闭日志"
            >
              ×
            </button>
          </header>
          <div className="wiz-modal-body">
            <pre className="wiz-log-full">{logView?.content}</pre>
          </div>
          <footer className="wiz-modal-foot">
            <span />
            <button type="submit" className="wiz-button primary">
              关闭
            </button>
          </footer>
        </form>
      </dialog>
    </div>
  );
}
