import path from "node:path";
import { constants as fsConstants, promises as fs } from "node:fs";
import type { Store } from "@nginx-release-kit/db";
import type {
  Instance,
  Journal,
  Preview,
  Project,
  QuickSite,
  Release,
} from "@nginx-release-kit/contracts";
import { discoverNginx } from "@nginx-release-kit/platform";

export type RepairIssue = {
  kind: string;
  id: string;
  message: string;
  path?: string;
};

export type PathRepairReport = {
  workspaceRoot: string;
  runtimeRoot: string;
  rewritten: number;
  movedFrom: string[];
  issues: RepairIssue[];
};

const windows = process.platform === "win32";
const normalize = (value: string) => {
  const resolved = path.resolve(value);
  return windows ? resolved.toLowerCase() : resolved;
};
const same = (a: string, b: string) => normalize(a) === normalize(b);
const under = (root: string, candidate: string) => {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    rel === "" ||
    (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel))
  );
};
async function exists(file: string) {
  return fs
    .stat(file)
    .then((stat) => stat.isFile())
    .catch(() => false);
}
async function directoryExists(file: string) {
  return fs
    .stat(file)
    .then((stat) => stat.isDirectory())
    .catch(() => false);
}
async function writable(file: string) {
  return fs
    .access(file, fsConstants.W_OK)
    .then(() => true)
    .catch(() => false);
}

/**
 * Repairs absolute paths that were stored while the workspace lived in a
 * different folder. A moved checkout keeps its state database, so every
 * generated Nginx prefix, release directory and registered project still
 * points at the old location. This rebases those paths in place.
 */
export function repairStoredPaths(
  store: Store,
  workspaceRoot: string,
  runtimeRoot: string,
): PathRepairReport {
  const currentWorkspace = path.resolve(workspaceRoot);
  const currentRuntime = path.resolve(runtimeRoot);
  let rewritten = 0;
  const movedFrom = new Set<string>();
  const movedRoots = new Set<string>();
  const issues: RepairIssue[] = [];

  const noteMoved = (oldRoot: string) => {
    const value = path.resolve(oldRoot);
    if (!same(value, currentWorkspace) && !same(value, currentRuntime)) {
      movedFrom.add(value);
      movedRoots.add(value);
    }
  };

  // A folder can be renamed as well as moved, so the current folder name is
  // not a reliable marker. Collect old workspace roots from any stored
  // `.runtime` path first, then rebase every path that lives under them.
  const collectRoots = (value: unknown) => {
    if (typeof value === "string") {
      if (!path.isAbsolute(value)) return;
      const parts = path.resolve(value).split(/[\\/]+/),
        runtimeIndex = parts.findIndex(
          (part) => part.toLowerCase() === ".runtime",
        );
      if (runtimeIndex > 0) {
        const oldRuntime = parts.slice(0, runtimeIndex + 1).join(path.sep);
        noteMoved(path.dirname(oldRuntime));
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) collectRoots(item);
      return;
    }
    if (value && typeof value === "object")
      for (const item of Object.values(value)) collectRoots(item);
  };
  for (const kind of [
    "instance",
    "project",
    "release",
    "preview",
    "journal",
    "quickSite",
  ])
    collectRoots(store.list(kind));

  const rebase = (value: string | undefined): string | undefined => {
    if (!value || !path.isAbsolute(value)) return value;
    const resolved = path.resolve(value);
    const parts = resolved.split(/[\\/]+/);
    const runtimeIndex = parts.findIndex(
      (part) => part.toLowerCase() === ".runtime",
    );
    if (runtimeIndex > 0) {
      const oldRuntime = parts.slice(0, runtimeIndex + 1).join(path.sep);
      const oldWorkspace = path.dirname(oldRuntime);
      noteMoved(oldWorkspace);
      if (!same(oldRuntime, currentRuntime)) {
        const rest = parts.slice(runtimeIndex + 1);
        rewritten++;
        return path.join(currentRuntime, ...rest);
      }
      return resolved;
    }
    for (const oldRoot of movedRoots) {
      if (!under(oldRoot, resolved)) continue;
      rewritten++;
      return path.join(currentWorkspace, path.relative(oldRoot, resolved));
    }
    const base = path.basename(currentWorkspace);
    const baseIndex = parts.findIndex(
      (part) => part.toLowerCase() === base.toLowerCase(),
    );
    if (baseIndex > 0) {
      const oldWorkspace = parts.slice(0, baseIndex + 1).join(path.sep);
      const candidate = path.join(
        currentWorkspace,
        ...parts.slice(baseIndex + 1),
      );
      noteMoved(oldWorkspace);
      if (!same(oldWorkspace, currentWorkspace)) {
        rewritten++;
        return candidate;
      }
    }
    return resolved;
  };

  const repairInstanceValue = (instance: Instance) => {
    instance.prefix = rebase(instance.prefix) ?? instance.prefix;
    instance.storageRoot = rebase(instance.storageRoot) ?? instance.storageRoot;
    instance.binary = rebase(instance.binary) ?? instance.binary;
  };
  const repairInstance = (instance: Instance) => {
    repairInstanceValue(instance);
    store.put("instance", instance);
  };

  const instances = store.list<Instance>("instance");
  for (const instance of instances) repairInstance(instance);

  for (const project of store.list<Project>("project")) {
    project.projectRoot = rebase(project.projectRoot) ?? project.projectRoot;
    project.storageRoot = rebase(project.storageRoot) ?? project.storageRoot;
    store.put("project", project);
  }

  for (const release of store.list<Release>("release")) {
    release.directory = rebase(release.directory) ?? release.directory;
    store.put("release", release);
  }

  const previews = store.list<Preview>("preview");
  for (const preview of previews) {
    const previous = preview.prefix;
    preview.prefix = rebase(preview.prefix) ?? preview.prefix;
    if (!same(previous, preview.prefix) && preview.state === "active")
      preview.state = "stopped";
    store.put("preview", preview);
  }

  for (const journal of store.list<Journal>("journal")) {
    if (journal.oldInstance) repairInstanceValue(journal.oldInstance);
    for (const project of journal.oldProjects ?? [])
      project.projectRoot = rebase(project.projectRoot) ?? project.projectRoot;
    store.put("journal", journal);
  }

  for (const site of store.list<QuickSite>("quickSite")) {
    site.prefix = rebase(site.prefix) ?? site.prefix;
    site.projectRoot = rebase(site.projectRoot) ?? site.projectRoot;
    site.targetRoot = rebase(site.targetRoot) ?? site.targetRoot;
    site.nginxBinary = rebase(site.nginxBinary) ?? site.nginxBinary;
    site.configPath = rebase(site.configPath);
    site.activeConfigPath = rebase(site.activeConfigPath);
    store.put("quickSite", site);
  }

  return {
    workspaceRoot: currentWorkspace,
    runtimeRoot: currentRuntime,
    rewritten,
    movedFrom: [...movedFrom],
    issues,
  };
}

/** Re-discovers the Nginx binary and records missing source/target folders. */
export async function repairInstances(
  store: Store,
  workspaceRoot: string,
): Promise<RepairIssue[]> {
  const issues: RepairIssue[] = [];
  const candidates = await discoverNginx(workspaceRoot);
  for (const instance of store.list<Instance>("instance")) {
    if (await exists(instance.binary)) continue;
    const replacement = candidates[0];
    if (replacement) {
      instance.binary = replacement;
      store.put("instance", instance);
    } else {
      issues.push({
        kind: "instance",
        id: instance.id,
        message: "找不到 Nginx 可执行文件",
        path: instance.binary,
      });
    }
  }
  for (const project of store.list<Project>("project")) {
    if (!(await directoryExists(project.projectRoot))) {
      issues.push({
        kind: "project",
        id: project.id,
        message: "项目目录不存在，请重新登记或移动项目",
        path: project.projectRoot,
      });
    } else {
      const storage = await fs
          .stat(project.storageRoot)
          .then(() => project.storageRoot)
          .catch(() => path.dirname(project.storageRoot)),
        canWrite = await writable(storage);
      if (!canWrite)
        issues.push({
          kind: "project",
          id: project.id,
          message: "发布存储目录不可写",
          path: project.storageRoot,
        });
    }
  }
  for (const preview of store.list<Preview>("preview")) {
    if (preview.state === "active" && !(await directoryExists(preview.prefix))) {
      preview.state = "stopped";
      store.put("preview", preview);
    }
  }
  for (const site of store.list<QuickSite>("quickSite")) {
    const project = await fs
      .stat(site.projectRoot)
      .then((stat) => stat.isDirectory())
      .catch(() => false);
    const target = await fs
      .stat(site.targetRoot)
      .then((stat) => stat.isDirectory())
      .catch(() => false);
    if (!project)
      issues.push({
        kind: "quickSite",
        id: site.name,
        message: "站点源项目目录不存在，请重新选择项目",
        path: site.projectRoot,
      });
    if (!target && site.state === "ready")
      issues.push({
        kind: "quickSite",
        id: site.name,
        message: "站点发布目录不存在，需要重新部署",
        path: site.targetRoot,
      });
  }
  return issues;
}
