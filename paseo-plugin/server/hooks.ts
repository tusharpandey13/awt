import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { defineAgentTool } from "@getpaseo/plugin/server";
import type { PluginHookAgent, PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { awt, detached, parseJson, withModel, withSignal } from "./awt.js";
import type { AwtConfig } from "./config.js";
import { readConfig } from "./config.js";
import { COMPACTED_MARK, NUDGE, afterCompaction, withBlock } from "./prompt.js";
import { SECRET_RX, Tree, clean, cut, type RoleNode } from "./tree.js";
import { readProjects } from "./projects.js";
import { readReceipt } from "./receipt.js";
import { Pipe } from "./pipe.js";
import { RECEIPT_KIND, RECEIPT_VERSION } from "../shared/receipt.js";
import { RESEND_KIND, RESEND_VERSION } from "../shared/resend.js";
import { callEvents, permissionEvent, resendReason, type DetectEvent } from "./detect.js";

/** The text of the last assistant message in a timeline page, wherever the page keeps its items. */
export function lastAssistantText(page: unknown): string | null {
  const found: { text: string; id?: string }[] = [];
  const walk = (v: unknown, depth: number): void => {
    if (depth > 6 || v === null || typeof v !== "object") return;
    if (Array.isArray(v)) return void v.forEach((x) => walk(x, depth + 1));
    const o = v as Record<string, unknown>;
    if (o.type === "assistant_message" && typeof o.text === "string" && (o.text.trim() || typeof o.messageId === "string")) found.push({ text: o.text, id: typeof o.messageId === "string" ? o.messageId : undefined });
    else Object.values(o).forEach((x) => walk(x, depth + 1));
  };
  walk(page, 0);
  const last = found[found.length - 1];
  if (!last) return null;
  // A streamed reply can arrive as several items with one messageId: join them.
  const text = last.id === undefined ? last.text : found.filter((f) => f.id === last.id).map((f) => f.text).join("");
  return text.trim() ? text : null;
}

/** What the plugin reads off a timeline page (a tail of it, in order). */
export interface TimelineScan {
  /** The newest completed compaction (highest `seq` when the entries carry one, else the last in page order). */
  compaction: {
    /** The entry's `seqEnd` (Paseo 0.15.4) or `seq`; null when the page has none. */
    seq: number | null;
    /** No user message comes after it: it happened during, or as, the turn that just ended. */
    inLastTurn: boolean;
    /** A user message that starts with COMPACTED_MARK (our own brief) comes after it. */
    ownBriefAfter: boolean;
    /** An error row (an `error` item or an `[Error]` message) follows it: the compaction was refused (pi: "Nothing to compact"). */
    errorAfter: boolean;
  } | null;
  /** The last user message on the page is the plugin's own brief: that turn is not the agent's work. */
  lastUserOwn: boolean;
}

export function scanTimeline(page: unknown): TimelineScan {
  const items: { type: string; text: string; status: unknown; seq: number | null }[] = [];
  const walk = (v: unknown, depth: number, seq: number | null): void => {
    if (depth > 6 || v === null || typeof v !== "object") return;
    if (Array.isArray(v)) return void v.forEach((x) => walk(x, depth + 1, seq));
    const o = v as Record<string, unknown>;
    const here = typeof o.seqEnd === "number" ? o.seqEnd : typeof o.seq === "number" ? o.seq : seq;
    if (typeof o.type === "string" && ["user_message", "assistant_message", "compaction", "error"].includes(o.type)) items.push({ type: o.type, text: typeof o.text === "string" ? o.text : "", status: o.status, seq: here });
    else Object.values(o).forEach((x) => walk(x, depth + 1, here));
  };
  walk(page, 0, null);
  const own = (i: { text: string }) => i.text.startsWith(COMPACTED_MARK);
  let best = -1;
  items.forEach((i, n) => {
    if (i.type !== "compaction" || i.status !== "completed") return;
    if (best < 0 || i.seq === null || items[best].seq === null || i.seq >= (items[best].seq as number)) best = n;
  });
  const lastUser = [...items].reverse().find((i) => i.type === "user_message");
  const lastUserOwn = !!lastUser && own(lastUser);
  if (best < 0) return { compaction: null, lastUserOwn };
  // The rows of this compaction start at its `loading` item, when it has one right before it (an error can sit between the two).
  let start = best;
  for (let n = best - 1; n >= 0 && items[n].type !== "user_message"; n--) if (items[n].type === "compaction") { if (items[n].status !== "completed") start = n; break; }
  const after = items.slice(best + 1);
  const rows = items.slice(start);
  return {
    compaction: {
      seq: items[best].seq,
      inLastTurn: !after.some((i) => i.type === "user_message"),
      ownBriefAfter: after.some((i) => i.type === "user_message" && own(i)),
      errorAfter: rows.some((i) => i.type === "error" || (i.type === "assistant_message" && /^\s*\[Error\]/.test(i.text))),
    },
    lastUserOwn,
  };
}

/** The newest completed compaction on a page (see TimelineScan). */
export const lastCompaction = (page: unknown): TimelineScan["compaction"] => scanTimeline(page).compaction;

/** Timeline rows read at the end of a turn. Wide, because Claude Code autocompacts mid-turn and keeps working. */
const TAIL = 500;

type Log = (message: string) => void;

/** Paseo records a subagent's parent only as this label in 0.15.4; `parentAgentId` is absent there. */
const PARENT_LABEL = "paseo.parent-agent-id";
/** The seat's role (ens), and the optional id of the agent a new one replaces. */
/** True when the node's newest status row is the plugin's done or paused and no agent ref came after it (a takeover writes its ref first). Reads the node's own rows; no process. */
function diskGone(node: string): boolean {
  try {
    let status: { status?: string; by?: string } | null = null;
    let refAfter = false;
    for (const line of readFileSync(join(node, ".awt", "events.jsonl"), "utf8").split("\n")) {
      if (!line.startsWith("{")) continue;
      const r = JSON.parse(line) as { type?: string; status?: string; by?: string; target?: string };
      if (r.type === "status") (status = r, (refAfter = false));
      else if (r.type === "ref" && typeof r.target === "string" && r.target.startsWith("paseo:agent/")) refAfter = true;
    }
    return !!status && (status.status === "done" || status.status === "paused") && status.by === "paseo-plugin" && !refAfter;
  } catch {
    return false;
  }
}

/** Sent into the chat when an agent was opened without AWT_DIR and its node is ready: the path to export for awt commands. */
const DIR_NOTE = "awt: your shell had no AWT_DIR when this session opened. Your awt node is ready; run `export AWT_DIR=<path>` (or pass --dir <path>) for awt commands. awt_resume and awt_find already work. Path:";
const ROLE_LABEL = "ens.role";
const REPLACES_LABEL = "ens.replaces";
/** Enrolment (`ens.state=awt`) and the seat lineage label: both are needed for a seat (SPEC 4.1, 11.4). */
const STATE_LABEL = "ens.state";
const LINEAGE_LABEL = "ens/lineage";
/** A seat role is `kind:name`, such as `backend:G3` or `leader:platform`; a bare `backend`, `worker` or `lead` is not one. */
const SEAT_ROLE = /^[a-z][a-z0-9-]*:[^\s:][^\s]*$/i;
const parentFromLabels = (labels?: Readonly<Record<string, string>> | null): string | null => labels?.[PARENT_LABEL] || null;

/** Resolve a path through symlinks even when its tail does not exist yet (a file about to be written). */
function realish(p: string): string {
  let head = resolve(p);
  const tail: string[] = [];
  while (!existsSync(head) && dirname(head) !== head) {
    tail.unshift(basename(head));
    head = dirname(head);
  }
  return join(realpathSync(head), ...tail);
}

/** The paths a permission request wants, or null when it is not a kind we understand (then it is left alone). */
/** The plugin's own read-only tools, by the exact name each provider gives them. opencode is never offered them, so no opencode request is ours. */
const OWN_TOOL: Record<string, string[]> = { claude: ["mcp__paseo__awt_resume", "mcp__paseo__awt_find"], pi: ["awt_resume", "awt_find"] };
export const isOwnTool = (req: { kind?: string; provider?: string; name: string }): boolean =>
  req.kind === "tool" && typeof req.provider === "string" && Object.hasOwn(OWN_TOOL, req.provider) && OWN_TOOL[req.provider].includes(req.name);

export function permissionTargets(req: { name: string; input?: Record<string, unknown>; detail?: { type?: string; filePath?: string } }): string[] | null {
  const detail = req.detail;
  if (detail && (detail.type === "write" || detail.type === "edit" || detail.type === "read") && typeof detail.filePath === "string") return [detail.filePath];
  if (req.name !== "external_directory") return null;
  const patterns = req.input?.patterns;
  if (!Array.isArray(patterns) || patterns.length === 0 || !patterns.every((x) => typeof x === "string")) return null;
  // opencode asks for a directory glob such as `<dir>/*`; only that trailing glob is understood.
  const dirs = (patterns as string[]).map((x) => x.replace(/\/\*{1,2}$/, ""));
  return dirs.every((d) => isAbsolute(d) && !/[*?[\]{}]/.test(d)) ? dirs : null;
}

/** True only when every target resolves, symlinks included, to the node dir itself or something inside it. */
export function insideNode(node: string, targets: string[]): boolean {
  let base: string;
  try {
    base = realpathSync(node);
  } catch {
    return false;
  }
  return targets.every((t) => {
    if (!isAbsolute(t)) return false;
    try {
      const r = realish(t);
      return r === base || r.startsWith(base + sep);
    } catch {
      return false;
    }
  });
}

const UNASSIGNED = "unassigned";
const short = (id: string) => id.replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "agent";
/** An archive's takeover claim: `by` = `archive:<id>`, `ts` = ms since epoch. It is held across two awt calls (each bounded by `detachMs`, 30 s by default), so older than 2 minutes means a dead archive. */
const ARCHIVE_CLAIM = "archive:";
const ARCHIVE_CLAIM_STALE_MS = 120_000;
/** How long a takeover waits for a live archive's claim to clear (bounded again by `cfg.timeoutMs`). */
const ARCHIVE_CLAIM_WAIT_MS = 1000; // R5-2: only a cross-instance fallback; this instance's own archive is awaited before the lane (`archiving`)
/** Age of a claim: its `ts` file, else the directory's mtime; Infinity-safe (0 when unreadable, so an unreadable claim is never stale). */
const claimAge = (claim: string): number => {
  try {
    const ts = Number(readFileSync(join(claim, "ts"), "utf8"));
    if (Number.isFinite(ts) && ts > 0) return Date.now() - ts;
  } catch {
    /* fall through to the directory time */
  }
  try {
    return Date.now() - statSync(claim).mtimeMs;
  } catch {
    return 0;
  }
};
const sha = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 16);

/** Every hook is wrapped: a failure is logged and the agent carries on without awt. */
async function safe<T>(log: Log, what: string, fallback: T, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    log(`awt plugin: ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    return fallback;
  }
}

/**
 * One deadline for a whole waiting hook (`ms`, default `cfg.timeoutMs`; the hooks the daemon waits for pass `cfg.hookMs`; not per awt call). On expiry, or when the daemon cancels the hook,
 * the hook's own running awt children are killed and the request goes through unchanged at once. Work shared with other hooks (the tree scan) runs on.
 */
async function within<T>(cfg: AwtConfig, signal: AbortSignal | undefined, log: Log, what: string, fallback: T, fn: () => Promise<T>, ms: number = cfg.timeoutMs, onTimeout?: () => T): Promise<T> {
  const ac = new AbortController();
  const cancel = () => ac.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      log(`awt plugin: ${what} exceeded ${ms} ms; continuing without awt`);
      // `onTimeout` builds the answer from what the work had found when time ran out (#73: the agent keeps its environment).
      // It runs before `cancel()`, whose abort event resolves the plain fallback first.
      let answer = fallback;
      try {
        if (onTimeout) answer = onTimeout();
      } catch {
        /* the unchanged request */
      }
      resolve(answer);
      cancel();
    }, ms);
    // A cancelled hook returns at once, also while it waits on work shared with other hooks (which is not killed).
    ac.signal.addEventListener("abort", () => resolve(fallback), { once: true });
  });
  try {
    return await Promise.race([safe(log, what, fallback, () => withSignal(ac.signal, fn)), late]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

const REFRESH_MS = 1500;
/** The snapshot read inside a hook the daemon waits for gets at most this long; the model then falls back to the last one seen. */
const OPEN_REFRESH_MS = 400;

/**
 * Model tracking. Paseo hands plugins no model on the agent (`PluginHookAgent`, `PluginSessionOpenRequest`) and none when an agent is
 * created except the configured `config.model` in `agent.create.before`, which has no agent id yet. The resolved model is
 * `runtimeInfo.model` of the agent snapshot (`agents.ref(id).refresh()`), which exists only once the session is open. So, in order:
 * the resolved model, the configured one (held from create.before by provider, cwd and title), the last one seen, `<provider>:default`.
 */
function modelTracker() {
  const seen = new Map<string, string>();
  const hints = new Map<string, string>();
  const key = (provider: string, cwd: string, title: string | null | undefined) => `${provider}\0${cwd}\0${title ?? ""}`;
  return {
    hint: (config: { provider: string; cwd: string; title?: string | null; model?: string }) => {
      const m = config.model?.trim();
      if (m) hints.set(key(config.provider, config.cwd, config.title), m);
    },
    /** `refresh` false: skip the daemon round trip (a session that is still opening has no snapshot). */
    async of(agent: { id: string; provider: string; cwd: string; title?: string | null }, ctx: PluginHookContext, refresh = true, refreshMs = REFRESH_MS): Promise<string> {
      const k = key(agent.provider, agent.cwd, agent.title);
      let resolved: string | undefined;
      if (refresh) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const handle = ctx.paseo.agents.ref(agent.id);
          await Promise.race([handle.refresh(), new Promise((r) => (timer = setTimeout(r, refreshMs)))]);
          resolved = handle.runtimeInfo?.model?.trim() || undefined;
        } catch {
          // no snapshot: fall through to the configured model
        } finally {
          clearTimeout(timer);
        }
      }
      const hint = hints.get(k);
      hints.delete(k);
      const model = resolved || hint || seen.get(agent.id) || `${agent.provider}:default`;
      seen.set(agent.id, model);
      return model;
    },
  };
}

/** What a permission request touches: a file path or a command, as Paseo shows it. */
function permissionTarget(request: unknown): string | undefined {
  const d = (request as { detail?: Record<string, unknown> }).detail;
  const v = d && (d.filePath ?? d.command);
  return typeof v === "string" ? v : Array.isArray(v) ? v.join(" ") : undefined;
}

export function registerHooks(server: Pick<PluginServerContext, "addHook">, env: NodeJS.ProcessEnv = process.env, log: Log = (m) => console.error(m)): (() => void) & { idle: () => Promise<void>; settled: (maxMs?: number) => Promise<void> } {
  const cfg = readConfig(env);
  const models = modelTracker();
  const asked = new Map<string, DetectEvent>(); // permission requests awt recorded, until they are answered
  const tree = new Tree(cfg, log);
  void tree.warm(); // root and tree scan at plugin start, so the first open does not pay for them
  if (cfg.receiptBad) log(`awt plugin: AWT_RECEIPT=${env.AWT_RECEIPT} is not 0, off, changes, all or on; showing receipts`);
  const turnStart = new Map<string, number>();
  const pipe = new Pipe(cfg, log);
  const answeredByPlugin = new Set<string>();
  /** Tool call ids already sent to `awt ingest --event`, per agent (the last 500). awt ignores a repeat anyway; this saves the process. */
  const calls = new Map<string, Set<string>>();
  /** Agents whose last open.before answer carried no AWT_DIR. At the end of their next turn they are told the node's path. */
  const noDir = new Set<string>();
  /** Agents whose last open.before gave them an AWT_DIR. Only these are nudged. */
  const withDir = new Set<string>();
  /** When each agent was last nudged. It is nudged again only after it has recorded state since. */
  const nudgedAt = new Map<string, number>();
  /** The `seq` of the compaction each agent last got its brief back for (never twice for one). */
  const compacted = new Map<string, number>();
  /** Parent of each agent seen in open.before, whose request carries labels (the later hooks' agent payload may not). */
  const parents = new Map<string, string>();
  /**
   * Detached work. The daemon does not wait for an after-hook, but a host such as paseo-pipeline times every hook of the plugin (8000 ms)
   * and switches the plugin off after repeated timeouts. So an after-hook does only its synchronous bookkeeping and hands the awt work
   * to `defer`: the hook returns at once, however loaded the host is. Jobs of one lane (an agent, a workspace) run one after the other
   * in the order they were handed in, so a turn's stand-in handoff, ingest and receipt stay in order and a later turn's work waits for
   * the earlier one. Each job has its own deadline (`cfg.detachMs`); when it runs out its awt children are killed, a line is logged
   * and the next job starts, so one stuck job never stalls the lane. Jobs get a context whose signal is their own: the hook's signal
   * belongs to a hook that has already returned.
   */
  const lanes = new Map<string, Promise<void>>();
  /** The detect job of each permission request still waiting for its answer hook, so `permission.after` can run behind it. */
  const detects = new Map<string, Promise<void>>();
  /** R5-2: the deferred archive job of each agent still running. A seat that replaces one awaits it before it joins the workspace lane. */
  const archiving = new Map<string, Promise<void>>();
  const defer = (lane: string, what: string, ctx: PluginHookContext, job: (live: PluginHookContext) => Promise<void>): Promise<void> => {
    // The job's signal is aborted when the job ends, by its deadline or not: a nested `within` in it then stops with the job, and an awt call it
    // still starts is refused, so a dropped job leaves no late side effect (a compaction brief) behind.
    const ac = new AbortController();
    const live: PluginHookContext = { ...ctx, signal: ac.signal };
    const tail = (lanes.get(lane) ?? Promise.resolve()).then(() => within<void>(cfg, ac.signal, log, what, undefined, () => job(live), cfg.detachMs)).finally(() => ac.abort());
    lanes.set(lane, tail);
    void tail.then(() => { if (lanes.get(lane) === tail) lanes.delete(lane); });
    return tail;
  };
  /** Resolves when every detached job handed in so far (and any handed in meanwhile) has finished. */
  const settled = async (maxMs: number = cfg.detachMs * 2): Promise<void> => {
    // Queued node creations (#73) count too: they outlive the hook that asked for them.
    // C30 bound: a Paseo SDK call that never returns (workspaces.refresh, projects.list) must not hang the caller; on the deadline it rejects.
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`awt plugin: settled() timed out after ${maxMs} ms with ${lanes.size} lane(s) and ${creating.size} node creation(s) still pending`)), maxMs);
    });
    try {
      await Promise.race([
        (async () => {
          while (lanes.size || creating.size) await Promise.all([...lanes.values(), ...[...creating.values()].map((p) => p.catch(() => {}))]);
        })(),
        deadline,
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  /** After a reload withDir is empty; an agent that already has a node is still tracked. */
  const tracked = async (id: string): Promise<boolean> => {
    if (withDir.has(id)) return true;
    if (!(await tree.find(`paseo:agent/${id}`))) return false;
    withDir.add(id);
    return true;
  };
  const parentOf = (a: { id: string; parentAgentId?: string | null; labels?: Readonly<Record<string, string>> | null }): string | null =>
    a.parentAgentId ?? parentFromLabels(a.labels) ?? parents.get(a.id) ?? null;

  const taskFor = async (workspaceNode: string, workspaceKeyPart: string): Promise<string> => {
    const pointer = parseJson<{ scope?: string; now?: string }[]>((await awt(cfg, workspaceNode, ["list", "state", "--json"])).stdout, []).find((s) => s.scope === "current-task");
    if (pointer?.now) {
      const found = await tree.find(pointer.now.trim());
      if (found) return found;
    }
    return tree.ensure(workspaceNode, "task", "main", `paseo:task/${workspaceKeyPart}/main`, { goal: "Work in this workspace", done: "ongoing" });
  };

  /** The project's display name and root path as the SDK lists them; projects.json, when it has the row, wins over both. */
  const sdkProject = async (ctx: PluginHookContext | undefined, projectId: string | null): Promise<{ name: string | null; rootPath: string | null }> => {
    try {
      const p = projectId ? (await ctx?.paseo.projects.list())?.projects.find((x) => x.projectId === projectId) : undefined;
      return { name: p?.projectDisplayName ?? null, rootPath: p?.projectRootPath ?? null };
    } catch {
      return { name: null, rootPath: null }; // best effort
    }
  };

  /** The `paseo:project/<id>` node under the root (`unassigned` when there is no project), found or created, with its refs. */
  const projectNode = async (root: string, projectId: string | null, hint: { name?: string | null; rootPath?: string | null } = {}): Promise<string> => {
    const id = projectId || UNASSIGNED;
    const key = `paseo:project/${id}`;
    const row = projectId ? readProjects(cfg.projectsFile).get(projectId) : undefined;
    const name = projectId ? row?.name ?? hint.name ?? projectId : UNASSIGNED;
    const rootPath = projectId ? row?.rootPath ?? hint.rootPath ?? null : null;
    const existing = await tree.find(key);
    if (existing) return existing; // refs were written when it was made; migrate-paseo repairs a project killed before them
    const node = await tree.ensure(root, "project", name, key, { goal: name, done: "ongoing", fallback: `project-${short(id)}` });
    await tree.ensureRefs(node, [...(rootPath ? [{ target: rootPath, title: "root path" }] : []), ...(projectId ? [{ target: key, title: name }] : [])]);
    return node;
  };

  /** The project node, or the root when the project cannot be made: a workspace directly under the root is still readable, and the agent keeps awt. */
  const underProject = async (root: string, projectId: string | null, hint: { name?: string | null; rootPath?: string | null } = {}): Promise<string> => {
    try {
      return await projectNode(root, projectId, hint);
    } catch (error) {
      log(`awt plugin: project node failed, placing the workspace under the root: ${error instanceof Error ? error.message : String(error)}`);
      return root;
    }
  };

  const workspaceNode = async (workspaceId: string | null, cwd: string, ctx?: PluginHookContext): Promise<{ node: string; part: string }> => {
    const root = await tree.root();
    if (workspaceId) {
      const key = `paseo:workspace/${workspaceId}`;
      const existing = await tree.find(key);
      if (existing) return { node: existing, part: workspaceId };
      let name: string | null = null;
      let dir = cwd;
      let projectId: string | null = null;
      try {
        const h = ctx?.paseo.workspaces.ref(workspaceId);
        await h?.refresh();
        name = h?.name ?? null;
        dir = h?.directory ?? cwd;
        projectId = h?.projectId ?? null;
      } catch {
        /* best effort */
      }
      const p = await sdkProject(ctx, projectId);
      return { node: await createWorkspace(root, workspaceId, name, dir, projectId, p.name, p.rootPath), part: workspaceId };
    }
    const key = `paseo:unassigned/${sha(cwd)}`;
    const node = await tree.ensure(await underProject(root, null), "workspace", `unassigned--${basename(cwd) || "root"}`, key, { goal: `unassigned--${basename(cwd) || "root"}`, done: "ongoing", fallback: "unassigned" });
    return { node, part: `unassigned-${sha(cwd)}` };
  };

  const createWorkspace = async (root: string, id: string, name: string | null, cwd: string, projectId: string | null, sdkName: string | null, sdkRoot: string | null): Promise<string> => {
    const projectName = (projectId ? readProjects(cfg.projectsFile).get(projectId)?.name : null) ?? sdkName;
    const label = `${projectName ?? (basename(cwd) || "workspace")}--${name ?? id}`;
    const project = await underProject(root, projectId, { name: sdkName, rootPath: sdkRoot });
    const node = await tree.ensure(project, "workspace", label, `paseo:workspace/${id}`, { goal: label, done: "ongoing", fallback: `workspace-${short(id)}` });
    await tree.ensureRefs(node, [
      ...(cwd ? [{ target: cwd, title: "working directory" }] : []),
      ...(projectId ? [{ target: `paseo:project/${projectId}`, title: projectName ?? "project" }] : []),
      { target: `paseo:workspace/${id}`, title: name ?? id },
    ]);
    return node;
  };

  type AgentInfo = { id: string; workspaceId: string | null; cwd: string; title: string | null; provider?: string; parentAgentId?: string | null; labels?: Readonly<Record<string, string>> | null };
  /** Node creations in flight, by agent id; and the last one queued per workspace (#73). */
  const creating = new Map<string, Promise<string>>();
  const lane = new Map<string, Promise<unknown>>();
  /** The last open.before work per agent, finished or not. */
  const opening = new Map<string, Promise<void>>();
  /** Waits for an open and a creation in flight, for at most `cfg.timeoutMs`; after that the caller carries on and reports what it finds. */
  const settledOpen = async (id: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([(async () => { await opening.get(id); await creating.get(id)?.catch(() => {}); })(), new Promise((r) => (timer = setTimeout(r, cfg.timeoutMs)))]);
    } finally {
      clearTimeout(timer);
    }
  };
  /**
   * One creation per agent, one at a time per workspace, and it is not tied to the hook that asked: a hook that runs out of time
   * leaves the node to finish in the background (create.after or a later call joins it), instead of killing it half made.
   */
  const agentNode = (agent: AgentInfo, ctx?: PluginHookContext): Promise<string> => {
    const running = creating.get(agent.id);
    if (running) return running;
    const laneKey = agent.workspaceId ?? `cwd:${agent.cwd}`;
    // R5-2b: a seat that replaces an agent whose archive is still in flight here waits for that archive (bounded) BEFORE it joins the lane,
    // so the takeover sees `status done` at once and agents opening in the same workspace are not held behind the wait.
    const replaced = agent.labels?.[REPLACES_LABEL]?.trim();
    const pending = replaced && seatRole(agent.labels) ? archiving.get(replaced) : undefined;
    // The caller's model (withModel) travels with the `.then` callback.
    const joinLane = (): Promise<string> => {
      const run = (lane.get(laneKey) ?? Promise.resolve()).catch(() => {}).then(() => detached(() => makeAgentNode(agent, ctx)));
      const inLane: Promise<string> = run.finally(() => {
        if (lane.get(laneKey) === inLane) lane.delete(laneKey);
      });
      lane.set(laneKey, inLane);
      return inLane;
    };
    const waitArchive = (p: Promise<void>): Promise<void> => {
      let timer: NodeJS.Timeout | undefined;
      return Promise.race([p.catch(() => {}), new Promise<void>((r) => { timer = setTimeout(r, cfg.timeoutMs); })]).finally(() => clearTimeout(timer));
    };
    // R6-1: the archive scanned before it wrote `status done`; that scan (under 250 ms old when the write is fast) must not serve the takeover.
    const mine: Promise<string> = (pending ? waitArchive(pending).then(() => tree.invalidate()).then(joinLane) : joinLane()).finally(() => {
      if (creating.get(agent.id) === mine) creating.delete(agent.id);
    });
    creating.set(agent.id, mine);
    mine.catch(() => {}); // a failure reaches the callers; an abandoned creation must not be an unhandled rejection
    return mine;
  };

  /** Agents whose last turn failed (kept outside the deferred job). Only ever consulted for the node's CURRENT holder, and only when `ens.replaces` names it. */
  const failed = new Set<string>();
  const holderId = (n: RoleNode): string | null => (n.holder ?? n.key)?.replace(/^paseo:agent\//, "") ?? null;
  /**
   * Is the node's current holder gone? Archived: the plugin's own archive hook set the node done or paused (the row's `status_by` is
   * `paseo-plugin`; an agent that ran `awt status done` on itself is not gone). In error: only the holder's last turn counts, and only
   * when a lead asked for this node by name (`explicit`), never a stale mark on an earlier holder.
   */
  const isGone = (n: RoleNode, explicit: boolean): boolean => {
    const h = holderId(n);
    // The status must be newer than the holder's ref: a takeover writes the new holder's ref first, so a half-finished one is not gone either.
    if ((n.status === "done" || n.status === "paused") && n.status_by === "paseo-plugin" && (n.status_ts ?? "") >= (n.holder_ts ?? "")) return true;
    return explicit && !!h && failed.has(h);
  };

  /**
   * A seat is an agent that is enrolled (`ens.state=awt`), has a seat lineage and holds a seat role (`backend:G3`, `leader:<name>`).
   * Only a seat gets a role on its node and may replace onto one (SPEC 3.1, 4.3, 11.4). Any other label set, such as the bare
   * `ens.role=backend` or `worker` of today, is not a seat and behaves as it did before roles existed (SPEC E9).
   */
  const seatRole = (labels?: Readonly<Record<string, string>> | null): string | null => {
    const role = labels?.[ROLE_LABEL]?.trim();
    return role && SEAT_ROLE.test(role) && labels?.[STATE_LABEL]?.trim() === "awt" && !!labels?.[LINEAGE_LABEL]?.trim() ? role : null;
  };

  /**
   * Replace-onto-node (awt #54, SPEC 3.1, 11.4). A new seat whose role equals the role of a node whose current holder is gone is opened
   * onto that node, so the state outlives the agent id. `ens.replaces=<old agent id>` names the node explicitly. One awt scan, already
   * made by the caller's lookup, supplies every candidate (the holder is computed by awt in that pass). Only one agent can take a node:
   * the takeover is a claim, an exclusive mkdir named for the holder being replaced. Returns the node, or null when the agent gets a
   * node of its own.
   */
  const adoptByRole = async (agent: { id: string; labels?: Readonly<Record<string, string>> | null }, key: string, tries = 0): Promise<string | null> => {
    const role = seatRole(agent.labels);
    if (!role) return null;
    const replaces = agent.labels?.[REPLACES_LABEL]?.trim();
    const nodes = await tree.roleNodes(tries > 0 ? 0 : 5000);
    let held: RoleNode | undefined;
    if (replaces) {
      held = nodes.find((n) => n.holders.includes(`paseo:agent/${replaces}`));
      if (!held || held.role !== role) {
        log(`awt plugin: agent ${agent.id} (ens.role ${role}) may not take over the node of ${replaces}; its role is ${held?.role ?? "none"}; opening a node of its own`);
        return null;
      }
      if (holderId(held) !== replaces) {
        log(`awt plugin: agent ${agent.id} asked to replace ${replaces}, which no longer holds ${held.abs}; opening a node of its own`);
        return null;
      }
    } else {
      held = nodes.filter((n) => n.role === role && isGone(n, false)).sort((a, b) => (b.state_ts ?? "").localeCompare(a.state_ts ?? ""))[0];
    }
    if (!held) return null;
    if (!isGone(held, !!replaces)) {
      // The scan may be a few seconds old (an archive can have landed since): an explicit replacement looks once more on a fresh scan before it refuses.
      // R5-2c: skipped when the scan is only just made (the open's own lookup): it cannot be stale.
      if (replaces && tries === 0 && tree.scanAgeMs() > 250) return adoptByRole(agent, key, 1);
      log(`awt plugin: agent ${agent.id} asked for ${held.abs} but its holder is still live; opening a node of its own`);
      return null;
    }
    const claim = join(held.abs, ".awt", "claims", `takeover-${sha(holderId(held) ?? "none")}`);
    try {
      mkdirSync(dirname(claim), { recursive: true });
      mkdirSync(claim);
      writeFileSync(join(claim, "by"), agent.id);
    } catch (error) {
      let mine = false;
      try {
        mine = readFileSync(join(claim, "by"), "utf8") === agent.id; // this agent's own earlier attempt that did not finish
      } catch {
        /* unreadable: not mine */
      }
      // R4-1/R4-2: an archive's claim (or one whose owner is not written yet) is short-lived: wait for it to clear, re-scan, retry once.
      // A claim older than ARCHIVE_CLAIM_STALE_MS (a dead archive's) is stale: remove it and take the node.
      let owner = "";
      try {
        owner = readFileSync(join(claim, "by"), "utf8");
      } catch {
        /* no owner written (yet) */
      }
      if (!mine && (owner === "" || owner.startsWith(ARCHIVE_CLAIM))) {
        // R5-3: the bound follows the job deadline (two awt calls, each bounded by detachMs), so a live archive is never called stale.
        if (claimAge(claim) > Math.max(ARCHIVE_CLAIM_STALE_MS, 2 * cfg.detachMs + 10_000)) {
          log(`awt plugin: agent ${agent.id}: the archive claim on ${held.abs} is stale; removing it`);
          rmSync(claim, { recursive: true, force: true });
          return tries < 3 ? adoptByRole(agent, key, tries + 1) : null;
        }
        if (tries < 2) {
          const until = Date.now() + Math.min(ARCHIVE_CLAIM_WAIT_MS, cfg.timeoutMs);
          while (existsSync(claim) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
          if (!existsSync(claim)) return adoptByRole(agent, key, tries + 1);
        }
      }
      if (!mine) {
        log(`awt plugin: agent ${agent.id} lost the takeover of ${held.abs} (${error instanceof Error ? error.message : String(error)}); opening a node of its own`);
        return null;
      }
    }
    const ref = await awt(cfg, held.abs, ["ref", key, "--title", cut(`${role} (replacement)`, 120)]);
    if (ref.code !== 0) {
      log(`awt plugin: takeover of ${held.abs} by ${agent.id} failed at the ref (${ref.stderr.trim().slice(0, 160)}); opening a node of its own`);
      rmSync(claim, { recursive: true, force: true });
      return null;
    }
    tree.alias(key, held.abs);
    tree.setSeat(held.abs, { role, holder: agent.id });
    for (const args of [["status", "active"], ["note", `replaced onto this node by agent ${agent.id} (role ${held.role}; before: ${holderId(held) ?? "unknown"})`]]) {
      const r = await awt(cfg, held.abs, args, args[0] === "status" ? agent.id : "paseo-plugin");
      if (r.code !== 0) log(`awt plugin: takeover of ${held.abs}: awt ${args[0]} failed (${r.stderr.trim().slice(0, 160)})`);
    }
    return held.abs;
  };

  /**
   * The open hook's own adoptByRole: the node comes from the plugin's role index (`tree.seatEntries`), with no scan and no awt process. The
   * same exclusive claim as the slow takeover decides who gets the node. The refs and the status are written by awt afterwards (`creating`).
   * Null when the index cannot settle it (unknown node, live holder, claim taken): the slow path then decides.
   */
  const fastAdopt = (agent: { id: string; labels?: Readonly<Record<string, string>> | null }, key: string, model: string): string | null => {
    const role = seatRole(agent.labels);
    if (!role) return null;
    const replaces = agent.labels?.[REPLACES_LABEL]?.trim();
    const free = tree.seatEntries().filter(([node, e]) => e.role === role && existsSync(join(node, ".awt")));
    // Gone, as the disk shows it: the archive's status is the newest row, no later takeover ref (a cut-short takeover), or the archive is still in flight here.
    const goneOnDisk = (node: string, holder: string): boolean => archiving.has(holder) || diskGone(node);
    const goneNodes = free.filter(([n, e]) => e.gone !== undefined && goneOnDisk(n, e.holder));
    // Several nodes of one role are free: which one has the newest state is for the scan to say (slow path).
    const pick = replaces
      ? free.find(([n, e]) => e.holder === replaces && (failed.has(replaces) || goneNodes.some(([g]) => g === n)))
      : goneNodes.length === 1 ? goneNodes[0] : undefined;
    if (!pick) return null;
    const [node, entry] = pick;
    const claim = join(node, ".awt", "claims", `takeover-${sha(entry.holder)}`);
    try {
      mkdirSync(dirname(claim), { recursive: true });
      mkdirSync(claim);
      writeFileSync(join(claim, "by"), agent.id);
    } catch {
      return null;
    }
    tree.alias(key, node);
    tree.setSeat(node, { role, holder: agent.id });
    const mine: Promise<string> = detached(async () => {
      await withModel(model, async () => {
        const ref = await awt(cfg, node, ["ref", key, "--title", cut(`${role} (replacement)`, 120)]);
        if (ref.code !== 0) log(`awt plugin: takeover of a node by ${agent.id}: the ref failed (${ref.stderr.trim().slice(0, 160)})`);
        for (const args of [["status", "active"], ["note", `replaced onto this node by agent ${agent.id} (role ${role}; before: ${entry.holder})`]]) {
          const r = await awt(cfg, node, args, args[0] === "status" ? agent.id : "paseo-plugin");
          if (r.code !== 0) log(`awt plugin: takeover of a node: awt ${args[0]} failed (${r.stderr.trim().slice(0, 160)})`);
        }
      });
      return node;
    }).finally(() => {
      if (creating.get(agent.id) === mine) creating.delete(agent.id);
    });
    creating.set(agent.id, mine);
    mine.catch(() => {});
    return node;
  };

  /** Whether each agent seen at open is a seat (the archive hook's payload may carry no labels). */
  const seatKind = new Map<string, boolean>();
  const makeAgentNode = async (agent: AgentInfo, ctx?: PluginHookContext): Promise<string> => {
    const key = `paseo:agent/${agent.id}`;
    if (agent.labels) seatKind.set(agent.id, !!seatRole(agent.labels));
    const existing = await tree.find(key, 5000); // the open hook's lookup just scanned: no second scan
    if (existing) return existing;
    if (tree.isDuplicate(key)) throw new Error(`key ${key} is carried by more than one node`);
    const adopted = await adoptByRole(agent, key);
    if (adopted) return adopted;
    const ws = await workspaceNode(agent.workspaceId, agent.cwd, ctx);
    const parentId = parentOf(agent);
    let parent: string | null = parentId ? await tree.find(`paseo:agent/${parentId}`) : null;
    parent ??= await taskFor(ws.node, ws.part);
    if (agent.workspaceId && !parentId) tree.setPlace(agent.workspaceId, parent, ws.node); // where the open hook's fast path puts the next plain agent of this workspace
    const title = (agent.title ?? "").trim() || `agent-${short(agent.id)}`;
    const role = seatRole(agent.labels); // a bare ens.role (backend, worker) is not a seat: its node is made as before
    const node = await tree.ensure(parent, "agent", title, key, { goal: title, done: "agent work recorded", fallback: `agent-${short(agent.id)}`, ...(role ? { role } : {}), ...(role && parentId ? { parent: `paseo:agent/${parentId}` } : {}) });
    await tree.ensureRefs(node, [{ target: key, title, why: agent.provider }]);
    if (role) tree.setSeat(node, { role, holder: agent.id });
    return node;
  };

  /** Agents with a brief being sent right now; set before the first await so two turn ends cannot both send. */
  const briefing = new Set<string>();
  /**
   * Paseo gives a plugin no hook at compaction and no way to put text into the next prompt. What it does show is the
   * `compaction` item, so when a turn ends with a compaction the agent has not had its brief back for, the plugin sends the brief
   * into the chat. A compaction that came before the turn's own user message (pi's `/compact` runs outside any turn) is caught
   * here too, one turn late. "Once" is decided from the timeline (our own `COMPACTED_MARK` message after the compaction), so it
   * holds across a plugin reload and a daemon restart; `compacted` only covers the window before that message shows up.
   * No brief when an error row follows the compaction (it was refused). True when it sent the brief; never throws.
   */
  const briefAfterCompaction = async (id: string, scan: TimelineScan | null, ctx: PluginHookContext): Promise<boolean> => {
    const c = scan?.compaction;
    if (!cfg.compactBrief || !c || c.ownBriefAfter || c.errorAfter || briefing.has(id)) return false;
    const seen = compacted.get(id);
    // Without a seq (not expected) only a compaction inside this turn counts. The map is advisory: an equal seq only.
    if (c.seq === null ? !c.inLastTurn : seen === c.seq) return false;
    briefing.add(id);
    try {
      return await within(cfg, ctx.signal, log, "compaction brief", false, async () => {
        const r = await tree.onNode(`paseo:agent/${id}`, (node) => awt(cfg, node, ["resume"], id));
        if (!r || r.code !== 0 || !r.stdout.trim() || ctx.signal.aborted) return false; // a job that ran out of time sends no late brief
        if (c.seq !== null) compacted.set(id, c.seq);
        try {
          await ctx.paseo.agents.ref(id).send(afterCompaction(r.stdout));
        } catch (error) {
          if (c.seq !== null && compacted.get(id) === c.seq) seen === undefined ? compacted.delete(id) : compacted.set(id, seen);
          throw error;
        }
        return true;
      });
    } finally {
      briefing.delete(id);
    }
  };

  const awtResume = defineAgentTool({
    name: "awt_resume",
    title: "awt resume",
    description: "Print the awt brief for this agent's node: goal, lineage, rules, state, open questions. Call it first.",
    input: z.object({}),
    async execute(_input, context) {
      await settledOpen(context.agent.id); // an open that timed out is still making the node
      const r = await tree.onNode(`paseo:agent/${context.agent.id}`, (node) => awt(cfg, node, ["resume"], context.agent.id));
      if (!r) return { text: "No awt node for this agent yet (it may still be being made: call again in a moment).", isError: true };
      return r.code === 0 ? { text: r.stdout } : { text: r.stderr || "awt resume failed", isError: true };
    },
  });

  // `--like=QUERY` keeps the query one value: a separate element such as `--dir=X` or `--by=X` would be taken by awt's global flag scan.
  const awtFind = defineAgentTool({
    name: "awt_find",
    title: "awt find",
    description: "Search every awt workspace for earlier decisions, answers, notes and states about the work. Pass the task as a sentence, not one word. Use it before researching past work by hand or asking the person something that may already be answered.",
    input: z.object({ query: z.string().min(1), limit: z.number().int().positive().optional() }),
    async execute(input, context) {
      const fail = (m: string) => ({ text: `awt find failed: ${m.trim().split("\n")[0] || "no output"}`.slice(0, 300), isError: true });
      await settledOpen(context.agent.id);
      const r = await tree.onNode(`paseo:agent/${context.agent.id}`, (node) =>
        awt(cfg, node, ["find", `--like=${input.query}`, ...(input.limit ? ["--limit", String(input.limit)] : [])], context.agent.id));
      if (!r) return fail("no awt node for this agent yet");
      return r.code === 0 ? { text: r.stdout.trim() || "No related records." } : fail(r.stderr || `exit ${r.code}`);
    },
  });

  const removers: (() => void)[] = [];
  const add = (r: () => void) => removers.push(r);

  add(server.addHook("workspace.create.after", async ({ workspace }, ctx) => {
    defer(`workspace:${workspace.id}`, "workspace.create.after", ctx, (live) => safe(log, "workspace.create.after", undefined, async () => {
      const p = await sdkProject(live, workspace.projectId);
      const node = await createWorkspace(await tree.root(), workspace.id, workspace.name, workspace.cwd, workspace.projectId, p.name, p.rootPath);
      const task = await taskFor(node, workspace.id);
      tree.setPlace(workspace.id, task, node);
    }));
  }));

  add(server.addHook("agent.create.before", async ({ request }, ctx) => {
    // The block tells the agent to use awt, so it goes in only when awt works.
    return within(cfg, ctx.signal, log, "agent.create.before", request, async () => {
      await tree.root();
      models.hint(request.config);
      const model = request.config.model?.trim();
      return { ...request, ...(model ? { env: { ...request.env, AWT_MODEL: model } } : {}), config: { ...request.config, systemPrompt: withBlock(request.config.systemPrompt) } };
    }, cfg.hookMs);
  }));

  add(server.addHook("agent.open.before", async ({ request }, ctx) => {
    if (request.purpose !== "interactive") return request;
    withDir.delete(request.agentId);
    seatKind.set(request.agentId, !!seatRole(request.labels)); // R5-4: every open knows its kind, new or reopened; the archive reads it
    const labelled = parentFromLabels(request.labels);
    if (labelled) parents.set(request.agentId, labelled);
    const key = `paseo:agent/${request.agentId}`;
    let modelNow = `${request.provider}:default`;
    let lateNoDir = false; // the answer after a timeout had no AWT_DIR: the agent is not nudged to record state, its shell has no node
    const envFor = (node: string | null, model: string) => ({ ...request.env, ...(node ? { AWT_DIR: node } : {}), AWT_BY: request.agentId, AWT_MODEL: model, ...(cfg.related ? { AWT_RELATED: cfg.related } : {}), ...(cfg.recall ? { AWT_RECALL: cfg.recall } : {}), ...(cfg.recallScope ? { AWT_RECALL_SCOPE: cfg.recallScope } : {}) });
    const toolsFor = () => [...request.tools.filter((t) => t.name !== "awt_resume" && t.name !== "awt_find"), awtResume, awtFind];
    // #73: out of time, the agent still gets AWT_BY, AWT_MODEL, the node's path when it exists by now, and the awt tools (which find the node
    // when they run). The node is finished in the background (agentNode is not tied to this hook), so it exists for the first awt call.
    const t0 = Date.now();
    const steps: string[] = [];
    let lastMark = t0;
    /** Step names and milliseconds only: where the time of this open went. */
    const mark = (name: string): void => {
      const now = Date.now();
      steps.push(`${name} ${now - lastMark}ms`);
      lastMark = now;
    };
    const late = () => {
      const node = tree.known(key);
      if (!node) lateNoDir = true;
      log(`awt plugin: agent.open.before ${request.agentId} timed out; ${node ? "node known" : "node not known yet, no AWT_DIR"}; steps after ${Date.now() - t0} ms: ${steps.join(", ") || "none finished"}`);
      return { ...request, env: envFor(node, modelNow), tools: toolsFor() };
    };
    // The work starts at once and is registered, so an awt tool called after a timeout waits for it (it is not killed by the hook's deadline).
    const body = async () => {
      // The node lookup (cached after the first, so no awt call on a reopen) and the snapshot read run side by side. A session that is
      // still being created has no snapshot to read; reopening one does, for at most OPEN_REFRESH_MS.
      // Fast path: a brand-new plain agent in a workspace this plugin already placed an agent in gets its node made in-process (no awt spawn,
      // no tree scan), so AWT_DIR is in the answer however loaded the host is. awt runs over it in the background (brief, refs).
      const agentInfo = { id: request.agentId, provider: request.provider, cwd: request.cwd, title: request.title };
      // A known node (this process's cache, or the path an earlier run saved) needs no lookup at all: no root init, no tree scan.
      const known = tree.known(key);
      mark("known");
      if (known) {
        modelNow = await models.of(agentInfo, ctx, request.reason !== "create", OPEN_REFRESH_MS);
        mark("model");
        withDir.add(request.agentId);
        return { ...request, env: envFor(known, modelNow), tools: toolsFor() };
      }
      const role = seatRole(request.labels);
      const under = request.workspaceId ? (labelled ? tree.known(`paseo:agent/${labelled}`) : null) ?? tree.place(request.workspaceId) : undefined;
      if (request.reason === "create" && !tree.seen(key) && (under || role)) {
        const model = await models.of(agentInfo, ctx, false, OPEN_REFRESH_MS);
        modelNow = model;
        mark("model");
        const adopted = fastAdopt({ id: request.agentId, labels: request.labels }, key, model);
        mark("adopt");
        if (adopted) {
          withDir.add(request.agentId);
          return { ...request, env: envFor(adopted, model), tools: toolsFor() };
        }
        const fallback = `agent-${short(request.agentId)}`;
        const title = (request.title ?? "").trim() || fallback;
        const named = cut(clean(title) || fallback, 60);
        const name = SECRET_RX.some((rx) => rx.test(named)) ? fallback : named; // awt would refuse such a name and use the fallback
        const parentKey = labelled ? `paseo:agent/${labelled}` : undefined;
        const node = under && (!role || (!request.labels?.[REPLACES_LABEL]?.trim() && !tree.seatEntries().some(([n, e]) => e.role === role && e.gone !== undefined && existsSync(join(n, ".awt")))))
          ? tree.makeFast(under, name, key, name, "agent work recorded", model, "paseo-plugin", { ...(role ? { role } : {}), ...(role && parentKey ? { parent: parentKey } : {}) })
          : null;
        mark("make");
        if (node && under) {
          const mine: Promise<string> = detached(async () => {
            await withModel(model, async () => {
              await awt(cfg, under, ["init", "--kind", "agent", "--name", name, "--key", key, "--goal", name, "--done", "agent work recorded", ...(role ? ["--role", role] : []), ...(role && parentKey ? ["--parent", parentKey] : [])]);
              await tree.ensureRefs(node, [{ target: key, title, why: request.provider }]);
            });
            return node;
          }).finally(() => {
            if (creating.get(request.agentId) === mine) creating.delete(request.agentId);
          });
          creating.set(request.agentId, mine);
          mine.catch(() => {});
          if (role) tree.setSeat(node, { role, holder: request.agentId });
          withDir.add(request.agentId);
          return { ...request, env: envFor(node, model), tools: toolsFor() };
        }
      }
      const [model, found] = await Promise.all([
        models.of(agentInfo, ctx, request.reason !== "create", OPEN_REFRESH_MS),
        tree.find(key).catch(() => null),
      ]);
      mark("lookup");
      modelNow = model;
      const node = found ?? (await withModel(model, () => agentNode({ id: request.agentId, workspaceId: request.workspaceId, cwd: request.cwd, title: request.title, provider: request.provider, labels: request.labels }, ctx)));
      if (!lateNoDir) withDir.add(request.agentId);
      return { ...request, env: envFor(node, model), tools: toolsFor() };
    };
    const work = body();
    const done = work.then(() => {}, () => {});
    opening.set(request.agentId, done);
    void done.then(() => opening.get(request.agentId) === done && opening.delete(request.agentId));
    const answer = await within(cfg, ctx.signal, log, `agent.open.before ${request.agentId}`, request, () => work, cfg.hookMs, late);
    mark("end");
    if (Date.now() - t0 > cfg.hookMs / 2) log(`awt plugin: agent.open.before took ${Date.now() - t0} ms; steps: ${steps.join(", ")}`);
    // Backstop: an answer without AWT_DIR (timed out, failed, cancelled) is made good at the agent's next turn end (see agent.turn.after).
    if (answer.env?.AWT_DIR) noDir.delete(request.agentId);
    else noDir.add(request.agentId);
    return answer;
  }));

  add(server.addHook("agent.create.after", async ({ agent }, ctx) => {
    defer(`agent:${agent.id}`, "agent.create.after", ctx, async (live) => {
    const model = await models.of(agent, live);
    await safe(log, "agent.create.after", undefined, () => withModel(model, async () => {
      const node = await agentNode(agent, live);
      const parentId = parentOf(agent);
      if (parentId) {
        const parent = await tree.find(`paseo:agent/${parentId}`);
        if (!parent) {
          await awt(cfg, node, ["note", `started by agent ${parentId}; it has no node, so this node is under the task`], "paseo-plugin");
        } else if (!node.startsWith(parent + "/")) {
          await awt(cfg, node, ["note", `started by agent ${parentId}; its node is ${parent}`], "paseo-plugin");
          await awt(cfg, node, ["ref", parent, "--title", "parent agent", "--kind", "node"], "paseo-plugin");
        }
      }
    }));
    });
  }));

  add(server.addHook("agent.turn.before", async ({ agent }) => {
    turnStart.set(agent.id, Date.now());
  }));

  add(server.addHook("agent.turn.after", async ({ agent, outcome, turnId }, hookCtx) => {
    const started = turnStart.get(agent.id);
    turnStart.delete(agent.id);
    const endedMs = Date.now(); // the turn's end, not the time its job gets to run
    if (outcome.kind === "failed") failed.add(agent.id); // synchronous bookkeeping, outside the deferred job
    else failed.delete(agent.id);
    // Returns at once; the work below runs detached, in order per agent (see `defer`).
    defer(`agent:${agent.id}`, "agent.turn.after", hookCtx, async (ctx) => {
    const model = await models.of(agent, ctx); // re-read every turn: a model switch shows in the writes that follow
    // The Paseo pipe: this turn's outcome and model, for the store. Detached: it never delays or fails the turn.
    if (pipe.on) {
      const ev = { event: "turn" as const, eid: `turn:${agent.id}:${turnId ?? started ?? endedMs}`, agentId: agent.id, turnId: turnId ?? undefined, provider: agent.provider, model,
        startedAt: started === undefined ? undefined : new Date(started).toISOString(), endedAt: new Date(endedMs).toISOString(), outcome: outcome.kind,
        code: outcome.kind === "failed" ? outcome.error.code : undefined };
      pipe.add(ev, true);
    }
    let lastMain = 0;
    // Backstop (c): this agent opened without AWT_DIR. Its node is looked up now (the creation went on in the background) and its path is sent into the chat.
    await safe(log, "agent.turn.after dir", undefined, async () => {
      if (!noDir.has(agent.id)) return;
      await settledOpen(agent.id);
      const node = await tree.find(`paseo:agent/${agent.id}`);
      if (!node) return;
      noDir.delete(agent.id);
      withDir.add(agent.id);
      await ctx.paseo.agents.ref(agent.id).send(`${DIR_NOTE} ${node}`);
    });
    await safe(log, "agent.turn.after", undefined, () => withModel(model, async () => {
      if (outcome.kind !== "completed" || parentOf(agent) || !(await tracked(agent.id))) return;
      const ref = ctx.paseo.agents.ref(agent.id);
      // One wide tail read serves the compaction rule and the stand-in. A turn can run long after an early autocompaction.
      const page = await within(cfg, ctx.signal, log, "timeline tail", null as unknown, () => ref.timeline.refetch({ direction: "tail", limit: TAIL }));
      const scan = page ? scanTimeline(page) : null;
      if (scan?.lastUserOwn) return; // the plugin's own brief turn: no handoff of "ok", no nudge

      let unrecorded = false;
      if (started !== undefined && (cfg.nudge || cfg.autoHandoff)) {
        const r = await tree.onNode(`paseo:agent/${agent.id}`, (node) => awt(cfg, node, ["list", "state", "--all", "--json"], agent.id));
        if (r) {
          const rows = parseJson<{ ts?: string; scope?: string }[]>(r.stdout, []);
          const newest = (pick: (s: { scope?: string }) => boolean) =>
            rows.filter(pick).map((s) => Date.parse(s.ts ?? "")).filter(Number.isFinite).sort((x, y) => y - x)[0] ?? 0;
          lastMain = newest((s) => s.scope === "main" || s.scope === undefined);
          unrecorded = lastMain < started; // else the agent recorded its own handoff this turn
        }
      }

      if (unrecorded && cfg.autoHandoff && !cfg.nudge) {
        // No message is sent into the chat. The agent's last reply stands in for the handoff, in a scope of its own,
        // so it never replaces a handoff the agent wrote and `resume` shows it next to one. It runs before the brief.
        await safe(log, "agent.turn.after auto handoff", undefined, async () => {
          const text = lastAssistantText(page ?? (await ref.timeline.refetch({ direction: "tail", limit: 20 })));
          if (!text) return;
          await tree.onNode(`paseo:agent/${agent.id}`, (node) =>
            awt(cfg, node, ["state", "--scope", "auto", "--now", "[auto] " + cut(clean(text), 240), "--next", "not recorded: the agent ended its turn without a handoff"], "paseo-plugin"));
        });
      }

      if (await briefAfterCompaction(agent.id, scan, ctx)) return; // the brief replaces the nudge for this turn
      if (!unrecorded || !cfg.nudge) return;

      const before = nudgedAt.get(agent.id);
      if (before !== undefined && lastMain < before) return; // nudged already, and nothing recorded since
      nudgedAt.set(agent.id, Date.now());
      try {
        await ref.send(NUDGE);
      } catch (error) {
        if (before === undefined) nudgedAt.delete(agent.id);
        else nudgedAt.set(agent.id, before);
        throw error;
      }
    }));
    // Detected effects, after the fact: every finished shell or MCP call of the turn, including auto-allowed ones that raised no request. awt pairs them with what the permission hook recorded and ignores a call it already settled.
    await safe(log, "agent.turn.after detect", undefined, () => withModel(model, async () => {
      if (started === undefined || !(await tracked(agent.id))) return;
      const node = await tree.find(`paseo:agent/${agent.id}`);
      if (!node) return;
      const fresh = callEvents(await ctx.paseo.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: 200 }), agent).filter((e) => !(calls.get(agent.id)?.has(e.id!)));
      if (!fresh.length) return;
      const r = await awt(cfg, node, ["ingest", "--event", "--hook"], agent.id, JSON.stringify(fresh));
      if (r.code !== 0) return;
      const seen = calls.get(agent.id) ?? new Set<string>();
      fresh.forEach((e) => seen.add(e.id!));
      calls.set(agent.id, new Set([...seen].slice(-500)));
    }));
    // After the stand-in handoff, so the receipt counts it. Any outcome, subagents included; a failure here never touches the turn.
    await safe(log, "agent.turn.after receipt", undefined, () => withModel(model, async () => {
      if (cfg.receipt === "off" || started === undefined || !(await tracked(agent.id))) return;
      const node = await tree.find(`paseo:agent/${agent.id}`);
      const data = node ? await readReceipt(cfg, node, new Date(started), agent.id) : null;
      if (!data || (!data.recalled?.length && (data.empty || (cfg.receipt !== "all" && data.auto && data.counts.state === 1 && Object.keys(data.counts).length === 1)))) return; // a turn that stored nothing shows no row, whatever AWT_RECEIPT says; one whose only row is the stand-in handoff shows none unless AWT_RECEIPT=all
      await ctx.paseo.agents.ref(agent.id).timeline.append({ type: "plugin", id: `${RECEIPT_KIND}.${turnId ?? started}`, kind: RECEIPT_KIND, version: RECEIPT_VERSION, data });
    }));
    });
  }));

  add(server.addHook("agent.archive.after", async ({ agent }, ctx) => {
    tree.markGone(agent.id); // synchronous: a seat that replaces this one can take the node at once (see fastAdopt)
    const job = defer(`agent:${agent.id}`, "agent.archive.after", ctx, async (live) => {
      const model = await models.of(agent, live);
      await safe(log, "agent.archive.after", undefined, () => withModel(model, async () => {
        // N1: a role node is closed only by its CURRENT holder's archive. A former holder (replaced seat) that is archived leaves the live replacement's node alone.
        // The archive hook's agent payload carries no labels: use what the open saw. An agent not known to be a non-seat (e.g. after a restart) counts as a seat.
        const isSeat = seatKind.get(agent.id) ?? true;
        seatKind.delete(agent.id); // R5-4/R6-4b: read and dropped before the scan, so a throwing scan cannot leave a stale entry
        const { rows, ok } = await tree.roleScan(0);
        if (!ok && isSeat) {
          // F1/R4-3: only a seat can have been replaced. Its holder cannot be read, so the node cannot be proven closable; leave it alone
          // rather than close a live replacement's node. Any other agent's node is closed through the cached key as before.
          log(`awt plugin: agent ${agent.id} archived; the node scan failed, so its holder is unknown and the node is left as it is`);
          return;
        }
        const held = rows.find((n) => n.holders.includes(`paseo:agent/${agent.id}`));
        if (held && holderId(held) !== agent.id) {
          log(`awt plugin: agent ${agent.id} archived; it is a former holder of ${held.abs} (now ${holderId(held)}), so the node is left as it is`);
          return;
        }
        if (!held) {
          await tree.onNode(`paseo:agent/${agent.id}`, (node) => tree.setStatusDoneOrPaused(node));
          return;
        }
        // F1: the holder check and the status write are one step against a takeover: take the same exclusive claim a takeover takes.
        const claim = join(held.abs, ".awt", "claims", `takeover-${sha(agent.id)}`);
        try {
          mkdirSync(dirname(claim), { recursive: true });
          mkdirSync(claim);
          writeFileSync(join(claim, "by"), `${ARCHIVE_CLAIM}${agent.id}`); // R4-1: a takeover that meets this claim waits for it to clear
          writeFileSync(join(claim, "ts"), String(Date.now())); // R4-2: a claim older than ARCHIVE_CLAIM_STALE_MS is a dead archive's
        } catch (error) {
          log(`awt plugin: agent ${agent.id} archived; a takeover holds or held the claim on ${held.abs} (${error instanceof Error ? error.message : String(error)}), so the node is left as it is`);
          return;
        }
        try {
          await tree.onNode(`paseo:agent/${agent.id}`, (node) => tree.setStatusDoneOrPaused(node));
        } finally {
          rmSync(claim, { recursive: true, force: true }); // so a later explicit replacement of this holder still works
        }
      }));
    });
    // R5-2a: a seat that replaces this agent awaits the job (see agentNode).
    archiving.set(agent.id, job);
    const clean = (): void => {
      if (archiving.get(agent.id) === job) archiving.delete(agent.id);
    };
    void job.then(clean, clean); // R6-4a: no unhandled rejection if the job ever rejects
  }));

  add(server.addHook("workspace.archive.after", async ({ workspace }, ctx) => {
    defer(`workspace:${workspace.id}`, "workspace.archive.after", ctx, async () => {
      await safe(log, "workspace.archive.after", undefined, async () => {
        await tree.onNode(`paseo:workspace/${workspace.id}`, (node) => tree.setStatusDoneOrPaused(node));
      });
      // The SDK has no project archive hook and `projects.list` has no `archivedAt`: projects.json is the only source.
      await safe(log, "workspace.archive.after project", undefined, async () => {
        const id = workspace.projectId;
        if (!id || !readProjects(cfg.projectsFile).get(id)?.archived) return;
        await tree.onNode(`paseo:project/${id}`, (node) => tree.setStatusDoneOrPaused(node));
      });
    });
  }));

  add(server.addHook("agent.permission.after", async ({ agent, requestId, resolution }, ctx) => {
    const mine = answeredByPlugin.delete(`${agent.id}:${requestId}`);
    pipe.add({ event: "permission_resolved", eid: `permres:${agent.id}:${requestId}`, agentId: agent.id, requestId, decision: resolution.behavior, decidedBy: mine ? "plugin" : "person", ts: new Date().toISOString() });
    // A person denied a request awt recorded as begun: that call never ran, so the effect goes back to not-sent (awt: phase "denied"). A restart forgets the pending requests, and such an effect stays begun for `effect mark`.
    // `asked` is read inside the job, after the detect job of this very request (`permission.before`) has finished.
    const detectKey = `${agent.id}:${requestId}`;
    const detected = detects.get(detectKey);
    detects.delete(detectKey);
    defer(`agent:${agent.id}`, "agent.permission.after", ctx, async (live) => {
      await detected;
      const ev = asked.get(requestId);
      asked.delete(requestId);
      if (!ev || resolution?.behavior !== "deny") return;
      await safe(log, "agent.permission.after detect", undefined, async () => withModel(await models.of(agent, live), async () => {
        const node = await tree.find(`paseo:agent/${agent.id}`);
        if (node) await awt(cfg, node, ["ingest", "--event", "--hook"], agent.id, JSON.stringify({ ...ev, phase: "denied" }));
      }));
    });
  }));

  // The permissions the plugin answers: its own awt_resume and awt_find tools (they only read), and an agent touching its own
  // node dir, which is always outside its cwd. Anything else (another node, AWT_ROOT, a symlink out, `..`, shell) is left for the person.
  add(server.addHook("agent.permission.before", async ({ agent, request }, ctx) => {
    pipe.add({ event: "permission", eid: `perm:${agent.id}:${request.id}`, agentId: agent.id, requestId: request.id, provider: agent.provider, tool: request.name, target: permissionTarget(request), ts: new Date().toISOString() });
    // Detected effects: a shell or MCP request that awt labels as outbound is recorded; a resend is left for the person with a note. Never denies.
    // Detached, in a lane of its own: the resend note must not wait behind the agent's earlier jobs (a turn's work can take minutes under load), or
    // the person approves a resend before the warning lands. Handed in before the answer is awaited, so `permission.after` (which waits for it) cannot get ahead.
    detects.set(`${agent.id}:${request.id}`, defer(`detect:${agent.id}`, "agent.permission.before detect", ctx, async (live) => {
      await safe(log, "agent.permission.before detect", undefined, async () => withModel(await models.of(agent, live), async () => {
        const ev = permissionEvent(agent, request);
        if (!ev) return;
        const node = await tree.find(`paseo:agent/${agent.id}`);
        if (!node) return;
        const r = await awt(cfg, node, ["ingest", "--event", "--hook"], agent.id, JSON.stringify(ev));
        if (r.code === 0) {
          asked.set(request.id, ev);
          if (asked.size > 200) asked.delete(asked.keys().next().value!);
        }
        const reason = r.code === 0 ? resendReason(r.stdout) : null;
        if (reason) await live.paseo.agents.ref(agent.id).timeline.append({ type: "plugin", id: `${RESEND_KIND}.${request.id}`, kind: RESEND_KIND, version: RESEND_VERSION, data: { reason: cut(clean(reason), 600) } });
      }));
    }));
    if (detects.size > 200) detects.delete(detects.keys().next().value!);
    // The answer comes first and under the short hook deadline (`cfg.hookMs`): an agent waits on it, and it needs no awt call when the node is known. On expiry the request is left for the person.
    await within(cfg, ctx.signal, log, "agent.permission.before", undefined, async () => {
      if (isOwnTool(request)) {
        await ctx.paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response: { behavior: "allow" } });
        return;
      }
      const targets = permissionTargets(request as Parameters<typeof permissionTargets>[0]);
      if (!targets) return;
      const node = await tree.find(`paseo:agent/${agent.id}`);
      if (!node || !insideNode(node, targets)) return;
      answeredByPlugin.add(`${agent.id}:${request.id}`);
      try {
        await ctx.paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response: { behavior: "allow" } });
      } catch (error) {
        answeredByPlugin.delete(`${agent.id}:${request.id}`); // not answered: the person's later answer is the person's
        throw error;
      }
    }, cfg.hookMs);
  }));
  return Object.assign(() => (pipe.flush(), removers.forEach((r) => r())), { settled, idle: async () => { await settled(); await pipe.idle(); await settled(); } });
}

export type { PluginHookAgent };
