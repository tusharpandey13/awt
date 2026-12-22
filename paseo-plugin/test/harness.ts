import { mkdtempSync, realpathSync, rmSync, readFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import type { PaseoApi } from "@getpaseo/client";
import { registerHooks } from "../server/hooks.js";

export const AWT = resolve(import.meta.dirname, "..", "..", "awt");

type Handler = (payload: any, ctx: any) => Promise<any>;

export interface Rig {
  tmp: string;
  root: string;
  /** The store the pipe writes to (AWT_STORE). The pipe is off in a rig unless it is given `AWT_PIPE: "1"`. */
  store: string;
  /** The model Paseo reports for an agent (`runtimeInfo.model`); an agent not in it reports none. */
  models: Map<string, string | null>;
  /** Resolves when every pipe batch sent so far has finished. */
  idle(): Promise<void>;
  /** The temp file the plugin reads as Paseo's projects.json (AWT_PASEO_PROJECTS). Absent until `writeProjects`. */
  projectsFile: string;
  /** Writes projects.json rows in Paseo's shape (`projectId`, `displayName`, `customName`, `rootPath`, `archivedAt`). */
  writeProjects(rows: Record<string, unknown>[]): void;
  logs: string[];
  sent: { id: string; text: string }[];
  /** What the fake daemon's timeline returns for an agent: its assistant messages, oldest first. */
  said: Map<string, string[]>;
  /** A raw timeline page for an agent, returned by `refetch` instead of the `said` messages (for compaction items and the like). */
  pages: Map<string, unknown>;
  /** Tool-call and other raw items the fake timeline returns after the messages, per agent (what a real turn leaves behind). */
  items: Map<string, unknown[]>;
  answered: { id: string; requestId: string; behavior: string }[];
  /** Plugin timeline rows appended through `agents.ref(id).timeline.append`. Set `failAppend` to make the append throw. */
  appended: { id: string; item: { type: string; id?: string; kind: string; version: number; data: any } }[];
  failAppend: { on: boolean };
  /** Options of every `timeline.refetch` call. `failRefetch.n` makes that many calls throw. */
  refetchOpts: Record<string, unknown>[];
  failRefetch: { n: number };
  /** What `send` does: succeed, throw, or never return. */
  sendMode: { mode: "ok" | "fail" | "hang" };
  /** While on, `respondToPermission` throws. */
  failRespond: { on: boolean };
  /** What the fake daemon reports as an agent's resolved model (`runtimeInfo.model`). Absent: the provider default, unknown to Paseo. Set to null: no snapshot. */
  runtime: Map<string, string | null>;
  /** The environment the plugin was started with; edit it, then `restart()`, to change the plugin's config. */
  env: Record<string, string | undefined>;
  /** `settleMs` bounds the wait for the detached work (default: the plugin's own, `detachMs * 2`). */
  call(name: string, payload: unknown, settleMs?: number): Promise<any>;
  /** The hook alone: returns when the hook does, with any detached work still running. */
  callNow(name: string, payload: unknown): Promise<any>;
  /** Resolves when all detached hook work handed in so far is done. */
  settled(maxMs?: number): Promise<void>;
  /** While on, `projects.list` never returns (a hung Paseo SDK call). */
  hangProjects: { on: boolean };
  hooks: Map<string, Handler>;
  /** A new plugin process on the same tree: empty caches. */
  restart(): void;
  awt(dir: string, ...args: string[]): string;
  nodes(): any[];
  rows(node: string, type?: string): any[];
  cleanup(): void;
}

export function rig(extraEnv: Record<string, string | undefined> = {}, workspaces: Record<string, { name: string; directory: string; projectId: string }> = {}): Rig {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "awtplug-")));
  const root = join(tmp, "root");
  const projectsFile = join(tmp, "projects.json");
  const env: Record<string, string | undefined> = { ...process.env, AWT_DIR: undefined, HOME: tmp, AWT_BIN: AWT, AWT_ROOT: root, AWT_TIMEOUT_MS: "60000", AWT_HOOK_MS: extraEnv.AWT_TIMEOUT_MS ?? "60000", AWT_PASEO_PROJECTS: projectsFile, GIT_CONFIG_GLOBAL: "/dev/null", AWT_STORE: join(tmp, "store"), AWT_PASEO_HOME: join(tmp, "paseo-home"), AWT_PIPE: "0", AWT_PIPE_DELAY_MS: "20", ...extraEnv };
  for (const k of ["AWT_DIR", ...Object.keys(extraEnv)]) if (env[k] === undefined) delete env[k]; // undefined means truly unset
  const hooks = new Map<string, Handler>();
  const logs: string[] = [];
  const sent: { id: string; text: string }[] = [];
  const said = new Map<string, string[]>();
  const pages = new Map<string, unknown>();
  const answered: { id: string; requestId: string; behavior: string }[] = [];
  const appended: Rig["appended"] = [];
  const failAppend = { on: false };
  const refetchOpts: Record<string, unknown>[] = [];
  const failRefetch = { n: 0 };
  const sendMode: { mode: "ok" | "fail" | "hang" } = { mode: "ok" };
  const items = new Map<string, unknown[]>();
  const failRespond = { on: false };
  const runtime = new Map<string, string | null>();
  const hangProjects = { on: false };
  let stop: { idle: () => Promise<void>; settled: (maxMs?: number) => Promise<void> } = { idle: async () => {}, settled: async () => {} };
  const start = () => (stop = registerHooks({ addHook: (name: string, fn: Handler) => (hooks.set(name, fn), () => hooks.delete(name)) } as any, env, (m) => logs.push(m)));
  start();
  // Typed against the SDK, so a mock cannot drift from the real shapes.
  const project: Awaited<ReturnType<PaseoApi["projects"]["list"]>>["projects"][number] = { projectId: "prj_1", projectDisplayName: "parsekit", projectRootPath: "/tmp/parsekit", projectKind: "git" };
  const paseo = {
    workspaces: {
      // Only the members the plugin reads; the cast is confined to the handle's extra members.
      ref: (id: string) => {
        const h: Pick<ReturnType<PaseoApi["workspaces"]["ref"]>, "name" | "directory" | "projectId" | "refresh"> = {
          name: workspaces[id]?.name ?? null,
          directory: workspaces[id]?.directory ?? null,
          projectId: workspaces[id]?.projectId ?? null,
          refresh: async () => null,
        };
        return h as ReturnType<PaseoApi["workspaces"]["ref"]>;
      },
    },
    projects: { list: async () => (hangProjects.on ? new Promise<never>(() => {}) : { requestId: "r1", projects: [project] }) },
    agents: { ref: (id: string) => ({ runtimeInfo: null as unknown, refresh: async function (this: { runtimeInfo: unknown }) { const m = runtime.get(id); this.runtimeInfo = m ? { provider: "claude", sessionId: null, model: m } : null; return null; }, timeline: { append: async (item: Rig["appended"][number]["item"]) => { if (failAppend.on) throw new Error("append refused"); appended.push({ id, item }); return { ok: true }; }, refetch: async (o: Record<string, unknown> = {}) => { refetchOpts.push(o); if (failRefetch.n > 0) { failRefetch.n--; throw new Error("timeline unavailable"); } return pages.get(id) ?? ({ entries: [...(said.get(id) ?? []).map((text) => ({ item: { type: "assistant_message", text } })), ...(items.get(id) ?? []).map((item) => ({ item }))] }); } }, send: async (text: string) => { if (sendMode.mode === "hang") return new Promise<void>(() => {}); if (sendMode.mode === "fail") throw new Error("send refused"); sent.push({ id, text }); }, respondToPermission: async (o: { requestId: string; response: { behavior: string } }) => { if (failRespond.on) throw new Error("respond refused"); answered.push({ id, requestId: o.requestId, behavior: o.response.behavior }); } }) as unknown as ReturnType<PaseoApi["agents"]["ref"]> },
  } satisfies Partial<{ [K in keyof PaseoApi]: Partial<PaseoApi[K]> }>;
  const ctx = { paseo, signal: new AbortController().signal };
  const run = (dir: string, args: string[]) => execFileSync(AWT, ["--dir", dir, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return {
    env, tmp, root, store: join(tmp, "store"), runtime, models: runtime, idle: () => stop.idle(), projectsFile, writeProjects: (rows) => writeFileSync(projectsFile, JSON.stringify(rows)), logs, sent, said, pages, items, answered, appended, failAppend, failRespond, refetchOpts, failRefetch, sendMode, hooks,
    restart: () => (hooks.clear(), void start()),
    // The after-hooks return at once and run their awt work detached; `call` waits for that work too, so a test sees the finished effect.
    call: async (name, payload, settleMs) => {
      const h = hooks.get(name);
      if (!h) throw new Error("no hook " + name);
      const out = await h(payload, ctx);
      await stop.settled(settleMs);
      return out;
    },
    callNow: async (name, payload) => {
      const h = hooks.get(name);
      if (!h) throw new Error("no hook " + name);
      return h(payload, ctx);
    },
    settled: (maxMs) => stop.settled(maxMs),
    hangProjects,
    awt: (dir, ...args) => run(dir, args),
    nodes: () => (existsSync(join(root, ".awt")) ? JSON.parse(run(root, ["list", "nodes", "--all", "--json"])) : []),
    rows: (node, type) => readFileSync(join(node, ".awt", "events.jsonl"), "utf8").split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).filter((r) => !type || r.type === type),
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  };
}

export const openReq = (agentId: string, over: Record<string, unknown> = {}) => ({
  request: { agentId, workspaceId: "wks_1", provider: "claude", cwd: "/tmp/parsekit", reason: "create", purpose: "interactive", title: `Chat ${agentId}`, labels: {}, tools: [], env: { KEEP: "1" }, mcpServers: {}, ...over },
});

export const agentPayload = (id: string, over: Record<string, unknown> = {}) => ({
  id, workspaceId: "wks_1", parentAgentId: null, provider: "claude", cwd: "/tmp/parsekit", title: `Chat ${id}`, ...over,
});

export const exists = existsSync;
export const ls = readdirSync;
