import { parentPort, workerData } from "node:worker_threads";
import { synchronize } from "./engine";
import type { SyncConfig } from "./transport";
const { config, path, busy, epoch }: {
  config: SyncConfig;
  path: string;
  busy: string[];
  epoch: Int32Array;
} = workerData;
const protectedIds = new Set<string>(busy);
synchronize(
  config,
  path,
  (id) => protectedIds.has(id) || Atomics.load(epoch, 0) !== 0,
)
  .then((stats) => parentPort!.postMessage({ stats }))
  .catch((err: unknown) => {
    // Never forward data from remote responses, provider errors, or decrypted histories.
    const message = err instanceof Error ? err.message : "";
    parentPort!.postMessage({
      error: /^Snow Sync HTTP \d+$/.test(message)
        ? message
        : "Sync failed. Check connection, passphrase and local history.",
    });
  });
