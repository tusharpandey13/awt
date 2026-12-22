import { homedir } from "node:os";
import { join } from "node:path";

export interface AwtConfig {
  bin: string;
  root: string;
  timeoutMs: number;
  /** One deadline for each hook the daemon waits for (`agent.create.before`, `agent.open.before`). Kept below the daemon-side host's hook budget (2000 ms in paseo-pipeline); never above `timeoutMs`. */
  hookMs: number;
  /** The deadline of one detached job (the work of an after-hook, which returns at once and runs behind it, one job at a time per agent). On expiry its awt children are killed and the job is dropped with a log line; the next job starts. AWT_DETACH_MS, default 30000. */
  detachMs: number;
  /** Send a follow-up prompt asking for a handoff. Off unless AWT_NUDGE=1. */
  nudge: boolean;
  /** At the end of a turn with no handoff, record the agent's last message as state in scope `auto`. On unless AWT_AUTO_HANDOFF=0. */
  autoHandoff: boolean;
  /** After a turn that shows a completed compaction, send the agent its brief again. Off unless AWT_COMPACT_BRIEF=1: the brief shows in the chat as a user message the owner did not send, and reads to the agent as an instruction to carry on. */
  compactBrief: boolean;
  /** After each turn, a timeline row shows what awt stored: `on` (default: only when the agent or a tool stored something; a turn with nothing stored, or only the stand-in handoff, shows no row), `changes` (same as on), `all` (also the rows whose only content is the stand-in handoff) or `off` (AWT_RECEIPT=0 or off). */
  receipt: "on" | "changes" | "all" | "off";
  /** AWT_RELATED of the daemon, passed on to agents as it is (awt validates it). Empty or unset: not passed. */
  related: string | null;
  /** AWT_RECALL and AWT_RECALL_SCOPE of the daemon, passed on to agents as they are (awt validates them). Empty or unset: not passed. */
  recall: string | null;
  recallScope: string | null;
  /** AWT_RECEIPT held a value other than 0, changes, on or empty. It is treated as on; the plugin logs one warning. */
  receiptBad: boolean;
  /** Paseo's `projects.json`, read only for `archivedAt` (the SDK has no project archive hook and `projects.list` carries no `archivedAt`). AWT_PASEO_PROJECTS overrides it; tests point it at a temp file. */
  projectsFile: string;
  /** The awt store (AWT_STORE, else `awt-store` beside the node tree's data dir): the pipe spools unsent events in its `ingest/` directory. */
  store: string;
  /** Where the plugin keeps which node each agent has (a hint that survives a daemon restart; AWT_NODES_FILE, else a file beside the node tree's root directory). */
  nodesFile: string;
  /** The environment every awt child runs in. */
  env: NodeJS.ProcessEnv;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): AwtConfig {
  const data = env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  const timeout = Number(env.AWT_TIMEOUT_MS);
  const hook = Number(env.AWT_HOOK_MS);
  const detach = Number(env.AWT_DETACH_MS);
  const timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : 5000;
  return {
    bin: env.AWT_BIN || "awt",
    root: env.AWT_ROOT || join(data, "awt"),
    timeoutMs,
    hookMs: Math.min(Number.isFinite(hook) && hook > 0 ? hook : 1200, timeoutMs),
    detachMs: Number.isFinite(detach) && detach > 0 ? detach : 30000,
    nudge: env.AWT_NUDGE === "1",
    autoHandoff: env.AWT_AUTO_HANDOFF !== "0",
    compactBrief: env.AWT_COMPACT_BRIEF === "1",
    receipt: env.AWT_RECEIPT === "0" || env.AWT_RECEIPT === "off" ? "off" : env.AWT_RECEIPT === "changes" ? "changes" : env.AWT_RECEIPT === "all" ? "all" : "on",
    related: env.AWT_RELATED || null,
    recall: env.AWT_RECALL || null,
    recallScope: env.AWT_RECALL_SCOPE || null,
    receiptBad: !["", "0", "off", "1", "on", "changes", "all", undefined].includes(env.AWT_RECEIPT),
    projectsFile: env.AWT_PASEO_PROJECTS || join(env.PASEO_HOME || join(env.HOME || homedir(), ".paseo"), "projects", "projects.json"),
    store: env.AWT_STORE || join(data, "awt-store"),
    nodesFile: env.AWT_NODES_FILE || `${env.AWT_ROOT || join(data, "awt")}.agent-nodes.json`,
    env,
  };
}
