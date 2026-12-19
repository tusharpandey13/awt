import { execFile } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import type { AwtConfig } from "./config.js";

/** The abort signal of the hook that is running. Every awt call made inside `withSignal` is killed when it aborts. */
const current = new AsyncLocalStorage<AbortSignal>();
export const withSignal = <T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> => current.run(signal, fn);
/** Runs `fn` outside any hook's signal: for work several hooks share, which one hook giving up must not kill. */
export const detached = <T>(fn: () => Promise<T>): Promise<T> => current.exit(fn);

/** The model of the agent a hook is working for. Every awt call made inside `withModel` records it (`--model`). */
const modelStore = new AsyncLocalStorage<string>();
export const withModel = <T>(model: string, fn: () => Promise<T>): Promise<T> => modelStore.run(model, fn);

export interface AwtResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** At most this many awt children run at once. A burst of hooks (a hundred agents reopened together) otherwise starts a hundred Python processes at the same time and can exhaust the host's memory. */
const MAX_CHILDREN = 8;
let running = 0;
const waiting: (() => void)[] = [];
async function slot(signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return false;
  if (running < MAX_CHILDREN) return running++, true;
  return new Promise<boolean>((go) => {
    const turn = () => (signal?.removeEventListener("abort", cancel), go(true)); // the slot is handed over: `running` is not lowered by release()
    const cancel = () => (waiting.splice(waiting.indexOf(turn), 1), go(false));
    signal?.addEventListener("abort", cancel, { once: true });
    waiting.push(turn);
  });
}
function release() {
  const next = waiting.shift();
  if (next) next();
  else running--;
}

/** Runs awt against one node. Never rejects: a missing binary, a timeout or a crash is a nonzero code. */
export async function awt(cfg: AwtConfig, dir: string, args: string[], by = "paseo-plugin", input?: string): Promise<AwtResult> {
  const childEnv: NodeJS.ProcessEnv = { ...cfg.env };
  delete childEnv.AWT_DIR;
  if (!(await slot(current.getStore()))) return { code: -1, stdout: "", stderr: "cancelled" };
  return new Promise((resolve) => {
    try {
      const child = execFile(
        cfg.bin,
        ["--dir", dir, "--by", by, ...(modelStore.getStore() ? ["--model", modelStore.getStore() as string] : []), ...args],
        { timeout: cfg.timeoutMs, maxBuffer: 16 * 1024 * 1024, env: childEnv, signal: current.getStore() },
        (err, stdout, stderr) => {
          const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? ((err as { code: number }).code) : -1) : 0;
          release();
          resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? err?.message ?? "") });
        },
      );
      if (input !== undefined) child.stdin?.on("error", () => {}).end(input);
    } catch (error) {
      release();
      resolve({ code: -1, stdout: "", stderr: String(error) });
    }
  });
}

export function parseJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}
