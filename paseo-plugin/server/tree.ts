import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { awt, detached, parseJson, type AwtResult } from "./awt.js";
import type { AwtConfig } from "./config.js";

export type Kind = "root" | "project" | "workspace" | "task" | "agent";

export interface NodeRow {
  path: string;
  kind: string;
  name: string;
  key: string | null;
  status: string;
  now: string | null;
  state_ts: string | null;
  role?: string | null;
  parent?: string | null;
  /** Role nodes only, computed by awt in the same pass as the listing: the agents the plugin put on the node (refs it wrote, oldest first), the latest of them, and when. */
  holders?: string[];
  holder?: string | null;
  holder_ts?: string | null;
  /** Who set the node's status and when (the plugin sets done or paused at archive). */
  status_by?: string | null;
  status_ts?: string | null;
}

/** A node that holds a role (awt #54), with its absolute path. */
export type RoleNode = NodeRow & { abs: string; holders: string[] };

export const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
export const cut = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n - 1).trimEnd() + "~");

/** The patterns awt refuses in a node name (its secret scan), so a title that matches one gets the neutral name, as awt's own fallback does. */
export const SECRET_RX = [/AKIA[0-9A-Z]{16}/, /gh[pousr]_[A-Za-z0-9]{36,}/, /github_pat_[A-Za-z0-9_]{20,}/, /xox[abprs]-[A-Za-z0-9-]{10,}/, /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/];

export interface SeatEntry {
  role: string;
  holder: string;
  gone?: number;
}

export class Tree {
  /** True when this key was ever placed on a node (this process or an earlier run), even if the node has since moved: such an agent is looked up, never made again. */
  seen(key: string): boolean {
    return this.persisted.has(key) || this.keys.has(key);
  }

  private readonly keys = new Map<string, string>();
  /** Keys that more than one node carries. They resolve to nothing, so no agent is steered to a node it may not own. */
  private duplicated = new Set<string>();
  private rootReady?: Promise<string>;

  /** Agent key -> node path from the last run (AWT_NODES_FILE). A hint for `known()` only: `find` still checks the tree, so a duplicate or a moved node is never trusted. */
  private persisted = new Map<string, string>();

  /** Workspace id -> the node plain agents of that workspace go under (survives a restart: the first open after one needs no lookup). */
  private places = new Map<string, { task: string; ws: string; ptr: string | null }>();
  /** Role nodes the plugin knows: node path -> role, the agent that holds it now, and when it was archived (ms; absent while the holder lives). A seat respawn resolves from here, with no scan. */
  private seats = new Map<string, SeatEntry>();

  constructor(readonly cfg: AwtConfig, private readonly log: (message: string) => void = () => {}) {
    const load = (file: string): [string, unknown][] => {
      try {
        return Object.entries(JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>);
      } catch {
        return []; // none yet, or unreadable: a hint only
      }
    };
    for (const [k, v] of load(cfg.nodesFile)) if (typeof v === "string") this.persisted.set(k, v);
    for (const [k, v] of load(`${cfg.nodesFile}.places.json`)) {
      const p = v as { task?: unknown; ws?: unknown; ptr?: unknown } | null;
      if (p && typeof p.task === "string" && typeof p.ws === "string") this.places.set(k, { task: p.task, ws: p.ws, ptr: typeof p.ptr === "string" ? p.ptr : null });
    }
    for (const [k, v] of load(`${cfg.nodesFile}.seats.json`)) {
      const e = v as Partial<SeatEntry> | null;
      if (e && typeof e.role === "string" && typeof e.holder === "string") this.seats.set(k, { role: e.role, holder: e.holder, ...(typeof e.gone === "number" ? { gone: e.gone } : {}) });
    }
  }

  private save(file: string, data: unknown): void {
    try {
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(data));
      renameSync(tmp, file);
    } catch (error) {
      this.log(`awt plugin: could not save ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The `current-task` pointer of a workspace node, read from its own rows (no awt process); null when it has none. */
  private pointer(workspaceNode: string): string | null {
    try {
      let now: string | null = null;
      for (const line of readFileSync(join(workspaceNode, ".awt", "events.jsonl"), "utf8").split("\n")) {
        if (!line.includes('"current-task"')) continue;
        const r = JSON.parse(line) as { type?: string; scope?: string; now?: string };
        if (r.type === "state" && r.scope === "current-task") now = r.now?.trim() || null;
      }
      return now;
    } catch {
      return null;
    }
  }

  /** The node plain agents of this workspace go under, when it is still where the last placement put it: the task exists and the workspace's current-task pointer has not moved since. */
  place(workspaceId: string): string | undefined {
    const p = this.places.get(workspaceId);
    if (!p || !existsSync(join(p.task, ".awt")) || this.pointer(p.ws) !== p.ptr) return undefined;
    return p.task;
  }

  setPlace(workspaceId: string, task: string, workspaceNode: string): void {
    const ptr = this.pointer(workspaceNode);
    const old = this.places.get(workspaceId);
    if (old && old.task === task && old.ws === workspaceNode && old.ptr === ptr) return;
    this.places.set(workspaceId, { task, ws: workspaceNode, ptr });
    this.save(`${this.cfg.nodesFile}.places.json`, Object.fromEntries(this.places));
  }

  seatEntries(): [string, SeatEntry][] {
    return [...this.seats];
  }

  setSeat(node: string, entry: SeatEntry): void {
    this.seats.set(node, entry);
    this.save(`${this.cfg.nodesFile}.seats.json`, Object.fromEntries(this.seats));
  }

  /** The agent was archived: if it holds a role node, that node is free for a replacement. */
  markGone(agentId: string): void {
    for (const [node, e] of this.seats) if (e.holder === agentId && e.gone === undefined) return this.setSeat(node, { ...e, gone: Date.now() });
  }

  /** Warm the lookup at plugin start so the first open does not pay for it. Never rejects. */
  async warm(): Promise<void> {
    try {
      await this.root();
      await this.scan();
    } catch {
      /* the first open does it */
    }
  }

  private remember(entries: [string, string][]): void {
    let changed = false;
    for (const [k, v] of entries) if (k.startsWith("paseo:agent/") && this.persisted.get(k) !== v) (this.persisted.set(k, v), (changed = true));
    if (!changed) return;
    try {
      const tmp = `${this.cfg.nodesFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.persisted)));
      renameSync(tmp, this.cfg.nodesFile);
    } catch (error) {
      this.log(`awt plugin: could not save ${this.cfg.nodesFile}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Creates the root once per process. Idempotent on disk. */
  root(): Promise<string> {
    this.rootReady ??= (async () => {
      // A root that is already there needs no `awt init` (a process spawn): the hot path of the first open after a restart.
      if (existsSync(join(this.cfg.root, ".awt", "events.jsonl"))) return this.cfg.root;
      await mkdir(this.cfg.root, { recursive: true });
      const r = await awt(this.cfg, this.cfg.root, ["init", "--kind", "root"]);
      if (r.code !== 0 || r.stdout.trim().split(/\s+/)[0] !== "init") {
        this.rootReady = undefined;
        throw new Error(`awt init --kind root failed: ${r.stderr.trim().slice(0, 160)}`);
      }
      return this.cfg.root;
    })();
    return this.rootReady;
  }

  /** Finds or creates a child by key. A refused name (for example one that matches the secret scan) falls back to `fallback`. */
  async ensure(parent: string, kind: Exclude<Kind, "root">, name: string, key: string, opts: { goal?: string; done?: string; fallback?: string; role?: string; parent?: string } = {}): Promise<string> {
    const cached = this.cached(key);
    if (cached) return cached;
    if (this.duplicated.has(key)) throw new Error(`key ${key} is carried by more than one node`);
    const attempt = async (label: string, goal: string | undefined) => {
      const args = ["init", "--kind", kind, "--name", cut(clean(label) || key, 60), "--key", key];
      if (opts.role) args.push("--role", cut(clean(opts.role), 60));
      if (opts.parent) args.push("--parent", cut(clean(opts.parent), 200));
      const g = goal ?? (kind === "task" ? label : undefined);
      if (g) args.push("--goal", cut(clean(g) || "work", 250), "--done", cut(clean(opts.done ?? "done") || "done", 250));
      return awt(this.cfg, parent, args);
    };
    let r = await attempt(name, opts.goal);
    if (r.code === 2 && (opts.role || opts.parent) && /unrecognized arguments|--role|--parent/.test(r.stderr)) {
      // An awt CLI from before roles (the CLI must be installed BEFORE this plugin): make the node without them, and say so. The seat then has no role to be replaced by.
      this.log(`awt plugin: the awt CLI at ${this.cfg.bin} does not know --role/--parent (too old); install the new CLI first. Making ${key} without a role`);
      opts = { ...opts, role: undefined, parent: undefined };
      r = await attempt(name, opts.goal);
    }
    if (r.code !== 0 && opts.fallback) r = await attempt(opts.fallback, opts.fallback);
    const parts = r.stdout.trim().split(/\s+/);
    if (r.code !== 0 || parts[0] !== "init" || !parts[1]) throw new Error(`awt init ${kind} failed: ${r.stderr.trim().slice(0, 160)}`);
    const path = join(parent, parts[1]);
    this.keys.set(key, path);
    this.remember([[key, path]]);
    return path;
  }

  /** A cached path, dropped when the node is gone from disk. */
  private cached(key: string): string | undefined {
    const path = this.keys.get(key);
    if (path && !existsSync(join(path, ".awt"))) {
      this.keys.delete(key);
      return undefined;
    }
    return path;
  }

  /** The node for `key` when it is already known, without any lookup: this process's cache, else the path saved by an earlier run if it is still on disk. */
  known(key: string): string | null {
    const saved = this.persisted.get(key);
    const hit = this.cached(key);
    if (hit) return hit;
    if (!saved || this.duplicated.has(key) || !existsSync(join(saved, ".awt"))) return null;
    this.keys.set(key, saved); // later lookups of this key (the archive, awt_resume) find it without a scan
    return saved;
  }

  /** Finds a node by key anywhere in the tree. A key carried by more than one node is an error: logged, and null. */
  async find(key: string, freshMs = 0): Promise<string | null> {
    const cached = this.cached(key);
    if (cached) return cached;
    // `freshMs`: a caller that has just missed on this key (the open hook, then node creation) does not scan the whole tree a second time.
    if (!(freshMs > 0 && Date.now() - this.scannedAt <= freshMs)) await this.scan();
    return this.keys.get(key) ?? null;
  }

  private scanning?: Promise<void>;
  private next?: Promise<void>;
  /**
   * One `list nodes` for every caller that misses the cache at the same time. A burst of opens otherwise queues one tree scan
   * per agent behind the cap on awt children and runs past the hook deadline. A caller that arrives while a scan runs waits for
   * the next one (the running one may have read the tree before the caller's node existed); all such callers share it.
   * The shared scan is not tied to any one hook's abort signal: one hook giving up does not empty the lookup for the others.
   */
  private scan(): Promise<void> {
    if (!this.scanning) {
      const run: Promise<void> = (this.scanning = detached(() => this.scanOnce()).finally(() => {
        if (this.scanning === run) this.scanning = undefined;
      }));
      return run;
    }
    this.next ??= this.scanning.catch(() => {}).then(() => {
      this.next = undefined;
      return this.scan();
    });
    return this.next;
  }

  private async scanOnce(): Promise<void> {
    const root = await this.root();
    const r = await awt(this.cfg, root, ["list", "nodes", "--all", "--json"]);
    const seen = new Map<string, string>();
    const dups = new Set<string>();
    const parsed = parseJson<unknown>(r.stdout, null);
    const rows = Array.isArray(parsed) ? (parsed as NodeRow[]) : [];
    this.scanOk = r.code === 0 && Array.isArray(parsed); // R4-3: exit 0 with output that does not parse is a failed scan too; a failed scan leaves `roleRows` empty: no caller may read that as "no node has a holder"
    for (const row of rows) {
      if (!row.key) continue;
      if (seen.has(row.key)) dups.add(row.key);
      else seen.set(row.key, join(root, row.path));
    }
    // A node that holds a role may have been taken over by a replacement agent. awt lists, in this same pass, the agents the PLUGIN put on
    // the node (`holders`; a ref any other writer made does not count, so no agent can be steered onto a node by a ref it did not get from us).
    this.roleRows = rows.filter((x) => x.role).map((x) => ({ ...x, abs: join(root, x.path), holders: Array.isArray(x.holders) ? x.holders.filter((h) => typeof h === "string") : [] }));
    for (const n of this.roleRows) for (const h of n.holders) if (h.startsWith("paseo:agent/") && !seen.has(h)) seen.set(h, n.abs);
    if (this.scanOk) {
      // Role nodes the index does not know yet (made before it existed, or by another instance) are added from disk; known ones stay as they are.
      let added = false;
      for (const n of this.roleRows) {
        if (this.seats.has(n.abs) || !n.role) continue;
        const holder = (n.holder ?? n.key)?.replace(/^paseo:agent\//, "");
        if (!holder) continue;
        const closed = (n.status === "done" || n.status === "paused") && n.status_by === "paseo-plugin";
        this.seats.set(n.abs, { role: n.role, holder, ...(closed ? { gone: Date.parse(n.status_ts ?? "") || Date.now() } : {}) });
        added = true;
      }
      if (added) this.save(`${this.cfg.nodesFile}.seats.json`, Object.fromEntries(this.seats));
    }
    this.scannedAt = Date.now();
    for (const k of dups) if (!this.duplicated.has(k)) this.log(`awt plugin: key ${k} is carried by more than one node; ignoring it`);
    this.duplicated = dups;
    for (const [k, path] of seen) if (!dups.has(k)) this.keys.set(k, path);
    this.remember([...seen].filter(([k]) => !dups.has(k)));
    for (const k of dups) this.keys.delete(k);
  }

  private roleRows: RoleNode[] = [];
  private scannedAt = 0;
  private scanOk = true;
  /** False when the last `list nodes` exited nonzero (timeout, crash): `roleNodes()` is then empty, not authoritative. */
  get lastScanOk(): boolean {
    return this.scanOk;
  }

  /**
   * Every node that holds a role, from the scan the caller's own `find` just made (a miss scans). No further awt process runs here:
   * one scan per open. A scan older than `maxAgeMs` is redone, so a caller that did not just scan still sees the tree as it is.
   */
  async roleNodes(maxAgeMs = 5000): Promise<RoleNode[]> {
    if (Date.now() - this.scannedAt > maxAgeMs) await this.scan();
    return this.roleRows;
  }

  /** Forget the cached scan: the next lookup scans again (a write the cached scan cannot show, such as an awaited archive's `status done`, has landed). */
  invalidate(): void {
    this.scannedAt = 0;
  }

  /** Milliseconds since the last tree scan finished (Infinity before the first). */
  scanAgeMs(): number {
    return this.scannedAt ? Date.now() - this.scannedAt : Infinity;
  }

  /** `roleNodes()` with the scan's verdict read in the same step (no await between the rows and `ok`). */
  async roleScan(maxAgeMs = 5000): Promise<{ rows: RoleNode[]; ok: boolean }> {
    if (Date.now() - this.scannedAt > maxAgeMs) await this.scan();
    return { rows: this.roleRows, ok: this.scanOk };
  }

  /** From now on `key` finds `node` (the same ref is on disk, so a restart finds it too, and so does the saved hint). */
  alias(key: string, node: string): void {
    this.keys.set(key, node);
    this.remember([[key, node]]);
  }

  /** True when the last lookup found `key` on more than one node. */
  isDuplicate(key: string): boolean {
    return this.duplicated.has(key);
  }

  /** Runs `fn` on the node for `key`. A nonzero exit drops the cached path and retries once on a fresh lookup. */
  async onNode(key: string, fn: (node: string) => Promise<AwtResult>): Promise<AwtResult | null> {
    const node = await this.find(key);
    if (!node) return null;
    const r = await fn(node);
    if (r.code === 0) return r;
    this.keys.delete(key);
    const again = await this.find(key);
    return again && again !== node ? fn(again) : r;
  }

  /**
   * A new agent node made WITHOUT an awt process: the same layout `awt init --kind agent` writes (a node row and a task row, `scratch/`,
   * `.awt/claims/`, the gitignore), built in a temp directory and renamed into place like awt does. For the open hook, which has no time for
   * a Python spawn at load. `reconcileFast` then runs the real awt over it (brief, refs). Returns null when it cannot (the caller falls back to `ensure`).
   */
  makeFast(parent: string, name: string, key: string, goal: string, done: string, model: string, by = "paseo-plugin", extra: { role?: string; parent?: string } = {}): string | null {
    try {
      if (!existsSync(join(parent, ".awt"))) return null;
      const base = join(parent, "agents");
      if (lstatSync(base, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
      mkdirSync(base, { recursive: true });
      const tmp = join(base, `.new-${randomBytes(4).toString("hex")}`);
      mkdirSync(tmp);
      try {
        mkdirSync(join(tmp, "scratch"));
        mkdirSync(join(tmp, ".awt", "claims"), { recursive: true });
        const host = /^[A-Za-z0-9._-]{1,64}$/.test(this.cfg.env.AWT_HOST ?? "") ? (this.cfg.env.AWT_HOST as string) : hostname();
        const ms = new Date().toISOString().slice(0, 23); // microsecond ts as awt writes it: 6 fractional digits, the second row one microsecond later
        const row = (n: number, type: string, f: Record<string, string>) => JSON.stringify({ v: 2, ts: `${ms}${String(n).padStart(3, "0")}Z`, type, host, by, model, ...f });
        writeFileSync(join(tmp, ".awt", "events.jsonl"), `${row(0, "node", { kind: "agent", name, key, ...(extra.role ? { role: extra.role } : {}), ...(extra.parent ? { parent: extra.parent } : {}) })}\n${row(1, "task", { goal, done_means: done })}\n`);
        writeFileSync(join(tmp, ".gitignore"), "scratch/\n.awt/claims/\n.awt/runs/\nBRIEF.md\n.awt/*.tmp\n");
        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/, "") || "node";
        for (let n = 1; n < 1000; n++) {
          const final = join(base, n === 1 ? slug : `${slug}-${n}`);
          try {
            renameSync(tmp, final);
            this.keys.set(key, join(parent, "agents", n === 1 ? slug : `${slug}-${n}`));
            this.remember([[key, this.keys.get(key) as string]]);
            return this.keys.get(key) as string;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOTDIR" || existsSync(final)) continue;
            throw error;
          }
        }
        throw new Error("no free slot");
      } catch (error) {
        rmSync(tmp, { recursive: true, force: true });
        throw error;
      }
    } catch (error) {
      this.log(`awt plugin: fast node for ${key} failed (${error instanceof Error ? error.message : String(error)}); using awt`);
      return null;
    }
  }

  async ensureRefs(node: string, refs: { target: string; title: string; why?: string; noAccess?: boolean }[]): Promise<void> {
    const have = new Set(parseJson<{ target: string }[]>((await awt(this.cfg, node, ["list", "refs", "--json"])).stdout, []).map((r) => r.target));
    for (const ref of refs) {
      if (have.has(ref.target)) continue;
      const args = ["ref", ref.target, "--title", cut(clean(ref.title) || ref.target, 120)];
      if (ref.why) args.push("--why", cut(clean(ref.why), 200));
      if (ref.noAccess) args.push("--no-access");
      await awt(this.cfg, node, args);
    }
  }

  async setStatusDoneOrPaused(node: string): Promise<AwtResult> {
    const current = parseJson<{ status?: string }>((await awt(this.cfg, node, ["resume", "--json"])).stdout, {}).status;
    if (current === "done") return { code: 0, stdout: "", stderr: "" };
    const done = await awt(this.cfg, node, ["status", "done"]);
    return done.code === 0 ? done : awt(this.cfg, node, ["status", "paused"]);
  }
}
