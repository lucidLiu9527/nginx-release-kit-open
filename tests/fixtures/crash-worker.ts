import { Engine } from "@nginx-release-kit/core";
import { createServer } from "../../apps/worker/src/server";
const engine = new Engine(process.env.NGRK_CRASH_RUNTIME!, {
  checkpoint: async (point) => {
    if (point === process.env.NGRK_CRASH_POINT) process.exit(86);
  },
});
await engine.recover();
const app = await createServer(
  engine,
  {
    token: "crash-test-token",
    pairingCode: "crash-test-pair",
    port: Number(process.env.NGRK_CRASH_PORT),
    createdAt: new Date().toISOString(),
  },
  process.cwd(),
);
await app.listen({
  host: "127.0.0.1",
  port: Number(process.env.NGRK_CRASH_PORT),
});
process.on(
  "SIGTERM",
  () =>
    void app
      .close()
      .then(() => engine.close())
      .then(() => process.exit(0)),
);
