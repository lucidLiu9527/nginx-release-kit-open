import { NextResponse } from "next/server";
import { authenticated, getCredentials, requestAllowed } from "@/lib/security";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
async function proxy(
  request: Request,
  context: { params: Promise<{ segments: string[] }> },
) {
  if (
    !requestAllowed(request, request.method !== "GET") ||
    !(await authenticated())
  )
    return NextResponse.json(
      { code: "UNAUTHORIZED", message: "请先配对本机 Worker" },
      { status: 401 },
    );
  const { segments } = await context.params;
  if (segments[0] !== "v1" || segments.some((s) => !/^[a-zA-Z0-9_-]+$/.test(s)))
    return NextResponse.json({ message: "无效路径" }, { status: 400 });
  try {
    const credentials = await getCredentials(),
      url = new URL(request.url),
      body = ["GET", "HEAD"].includes(request.method)
        ? undefined
        : await request.text();
    const response = await fetch(
      `http://127.0.0.1:${credentials.port}/${segments.join("/")}${url.search}`,
      {
        method: request.method,
        headers: {
          Authorization: `Bearer ${credentials.token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...(request.headers.get("idempotency-key")
            ? { "Idempotency-Key": request.headers.get("idempotency-key")! }
            : {}),
          ...(request.headers.get("last-event-id")
            ? { "Last-Event-ID": request.headers.get("last-event-id")! }
            : {}),
        },
        body: body || undefined,
        cache: "no-store",
        signal: request.signal,
      },
    );
    return new Response(response.body, {
      status: response.status,
      headers: {
        "Content-Type":
          response.headers.get("content-type") ?? "application/json",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      },
    });
  } catch {
    return NextResponse.json(
      {
        code: "WORKER_OFFLINE",
        message: "无法连接 Worker，请检查终端或运行 pnpm dev",
      },
      { status: 503 },
    );
  }
}
export const GET = proxy,
  POST = proxy,
  DELETE = proxy;
