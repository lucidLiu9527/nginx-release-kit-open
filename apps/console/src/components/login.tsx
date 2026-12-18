"use client";
import { useState } from "react";
import {
  ArrowRight,
  CheckCircle2,
  Layers3,
  ShieldCheck,
  Sparkles,
} from "lucide-react";

export default function Login() {
  const [code, setCode] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState("");

  async function localEntry() {
    setBusy("local");
    setError("");
    try {
      const response = await fetch("/api/auth", { method: "GET" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message);
      window.location.reload();
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy("pair");
    setError("");
    try {
      const response = await fetch("/api/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message);
      window.location.reload();
    } catch (evaluation) {
      setError((evaluation as Error).message);
    } finally {
      setBusy("");
    }
  }

  return (
    <main className="login-layout">
      <section className="login-story">
        <div className="brand">
          <Layers3 size={25} />
          <span>Release Kit</span>
        </div>
        <div>
          <p className="subtle-label">本机部署工作台</p>
          <h1>
            选一个目录，
            <br />
            点一次上线。
          </h1>
          <p>
            自动识别 Vite / Vue / React 项目，完成构建、复制、生成 Nginx
            配置和访问验证。不需要记命令。
          </p>
          <ol className="login-steps">
            <li>
              <span>1</span>双击项目里的「启动.cmd」
            </li>
            <li>
              <span>2</span>在本页直接进入
            </li>
            <li>
              <span>3</span>选择项目文件夹并上线
            </li>
          </ol>
        </div>
        <p className="login-foot">Nginx Release Kit / 只在本人电脑上运行</p>
      </section>
      <section className="login-form-area">
        <div className="login-form">
          <span className="icon-tile">
            <ShieldCheck size={23} />
          </span>
          <h2>连接本机部署服务</h2>
          <p className="muted">
            管理台只监听本机。浏览器和启动服务在同一台电脑时，可以直接进入。
          </p>
          <button
            className="button primary login-local"
            type="button"
            disabled={Boolean(busy)}
            onClick={() => void localEntry()}
          >
            {busy === "local" ? (
              "正在连接…"
            ) : (
              <>
                <Sparkles size={17} /> 本机直接进入
              </>
            )}
          </button>
          {error ? (
            <p role="alert" className="error-text">
              {error}
            </p>
          ) : null}
          <div className="login-divider">
            <span>或者使用终端里的配对码</span>
          </div>
          <form onSubmit={submit} className="login-pair">
            <label htmlFor="pair-code">本机配对码</label>
            <input
              id="pair-code"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              placeholder="例如 582e084f9d93"
              required
              autoComplete="off"
              spellCheck={false}
            />
            <button className="button" disabled={Boolean(busy)}>
              {busy === "pair" ? "正在连接…" : "用配对码连接"}
              <ArrowRight size={16} />
            </button>
          </form>
          <p className="small muted login-tip">
            <CheckCircle2 size={13} /> 启动窗口会显示配对码；找不到时，重新运行「启动.cmd」即可。
          </p>
        </div>
      </section>
    </main>
  );
}
