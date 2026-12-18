import "server-only";
import { cookies } from "next/headers";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

export type WorkerCredentials = {
  token: string;
  pairingCode: string;
  port: number;
};
export async function getCredentials(): Promise<WorkerCredentials> {
  const runtimeRoot =
    process.env.NGRK_RUNTIME_ROOT ??
    path.resolve(process.cwd(), "../../.runtime");
  return JSON.parse(
    await readFile(path.join(runtimeRoot, "credentials.json"), "utf8"),
  );
}
export function constantTime(a: string, b: string) {
  const aa = Buffer.from(a),
    bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
const sign = (payload: string, secret: string) =>
  createHmac("sha256", secret).update(payload).digest("hex");
export function makeSession(secret: string) {
  const payload = `${Date.now()}.${randomBytes(16).toString("hex")}`;
  return `${payload}.${sign(payload, secret)}`;
}
export async function authenticated() {
  try {
    const raw = (await cookies()).get("ngrk-session")?.value;
    if (!raw) return false;
    const [stamp, nonce, signature] = raw.split(".");
    const age = Date.now() - Number(stamp);
    if (
      !nonce ||
      !signature ||
      !Number.isFinite(age) ||
      age < 0 ||
      age > 86400000
    )
      return false;
    return constantTime(
      sign(`${stamp}.${nonce}`, (await getCredentials()).token),
      signature,
    );
  } catch {
    return false;
  }
}
export function requestAllowed(request: Request, write: boolean) {
  const host = request.headers.get("host") ?? "";
  if (!/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(host)) return false;
  if (write) {
    const origin = request.headers.get("origin");
    if (origin !== `http://${host}` && origin !== `https://${host}`)
      return false;
  }
  return true;
}
