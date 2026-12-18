"use client";
import { useState } from "react";
import {
  readWorkerJson,
  workerErrorMessage,
} from "@nginx-release-kit/contracts";
export default function PathTrace({
  planId,
  mountPath,
}: {
  planId: string;
  mountPath: string;
}) {
  const [path, setPath] = useState(mountPath),
    [result, setResult] = useState<{
      kind: string;
      detail: string;
      file?: string;
    } | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  async function trace(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/worker/v1/plans/${planId}/trace`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(workerErrorMessage(data));
      setResult(
        readWorkerJson<{ kind: string; detail: string; file?: string }>(data),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="path-trace" onSubmit={trace}>
      <label className="field">
        <span>推演一个访问路径</span>
        <input
          aria-label="推演访问路径"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder={`${mountPath}orders/42`}
          required
        />
      </label>
      <button className="button compact" disabled={busy}>
        {busy ? "推演中…" : "查看映射"}
      </button>
      <p className="small muted">
        基于当前审查计划的规则推演；真实访问仍由发布后的 HTTP 检查验证。
      </p>
      {error ? (
        <p className="error-text" role="alert">
          {error}
        </p>
      ) : null}
      {result ? (
        <output>
          <strong>{result.kind}</strong>
          <span>{result.detail}</span>
          {result.file ? <code>{result.file}</code> : null}
        </output>
      ) : null}
    </form>
  );
}
