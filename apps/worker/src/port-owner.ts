import { readText, run } from "@nginx-release-kit/platform";

export type PortOwner = {
  pid: number;
  name: string;
  command: string;
  exe?: string;
};

export async function portOwner(
  port: number,
): Promise<PortOwner | undefined> {
  if (process.platform === "win32") {
    const result = await run(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$conn = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($conn) { $p = Get-CimInstance Win32_Process -Filter "ProcessId = $($conn.OwningProcess)"; if ($p) { @{pid=$p.ProcessId;name=$p.Name;command=$p.CommandLine;exe=$p.ExecutablePath} | ConvertTo-Json -Compress } }`,
      ],
      { timeout: 15000 },
    ).catch(() => undefined);
    const text = result?.stdout.trim();
    if (!text) return undefined;
    try {
      return JSON.parse(text) as PortOwner & { exe?: string };
    } catch {
      return undefined;
    }
  }
  const result = await run(
    "lsof",
    ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpcn"],
    { timeout: 8000 },
  ).catch(() => undefined);
  if (!result || result.code !== 0) return undefined;
  let pid = 0,
    name = "";
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (line.startsWith("c")) name = line.slice(1);
  }
  if (!pid) return undefined;
  const command = await readText(`/proc/${pid}/cmdline`, "").catch(() => "");
  return { pid, name, command };
}
