import { NextResponse } from "next/server";
import {
  getCredentials,
  constantTime,
  makeSession,
  requestAllowed,
} from "@/lib/security";
export const runtime = "nodejs";
/**
 * The console and Worker both listen on 127.0.0.1 only. When the browser is
 * already on this machine, letting it enter without transcribing the pairing
 * code removes the most common first-run stumble. Remote access is impossible
 * by construction, and the pairing-code form still works.
 */
export async function GET(request: Request) {
  if (!requestAllowed(request, false))
    return NextResponse.json({ message: "仅允许本机自动进入" }, { status: 403 });
  try {
    const credentials = await getCredentials();
    const response = NextResponse.json({ ok: true });
    response.cookies.set("ngrk-session", makeSession(credentials.token), {
      httpOnly: true,
      sameSite: "strict",
      secure: new URL(request.url).protocol === "https:",
      path: "/",
      maxAge: 86400,
    });
    return response;
  } catch {
    return NextResponse.json(
      { message: "Worker 尚未启动，请先运行 启动.cmd 或 pnpm dev" },
      { status: 503 },
    );
  }
}
export async function POST(request: Request) {
  if (!requestAllowed(request, true))
    return NextResponse.json({ message: "请求来源不被允许" }, { status: 403 });
  try {
    const { code } = await request.json();
    const credentials = await getCredentials();
    if (
      typeof code !== "string" ||
      !constantTime(code.trim(), credentials.pairingCode)
    )
      return NextResponse.json(
        { message: "配对码不正确，请查看 Worker 终端" },
        { status: 401 },
      );
    const response = NextResponse.json({ ok: true });
    response.cookies.set("ngrk-session", makeSession(credentials.token), {
      httpOnly: true,
      sameSite: "strict",
      secure: new URL(request.url).protocol === "https:",
      path: "/",
      maxAge: 86400,
    });
    return response;
  } catch {
    return NextResponse.json(
      { message: "Worker 尚未启动，请先运行 pnpm dev" },
      { status: 503 },
    );
  }
}
export async function DELETE(request: Request) {
  if (!requestAllowed(request, true))
    return NextResponse.json({ message: "来源无效" }, { status: 403 });
  const response = NextResponse.json({ ok: true });
  response.cookies.delete("ngrk-session");
  return response;
}
