import assert from "node:assert/strict";
import { test, afterEach } from "node:test";
import { mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentPayload, exists, openReq, rig, type Rig } from "./harness.js";
import { AWT_BLOCK, COMPACTED_MARK } from "../server/prompt.js";

const rigs: Rig[] = [];
const mk = (...a: Parameters<typeof rig>) => {
  const r = rig(...a);
  rigs.push(r);
  return r;
};
afterEach(() => rigs.splice(0).forEach((r) => r.cleanup()));
const WS = { wks_1: { name: "main", directory: "/tmp/parsekit", projectId: "prj_1" } };

test("P1 workspace.create.after builds workspace and main task with refs", async () => {
  const r = mk({}, WS);
  await r.call("workspace.create.after", { workspace: { id: "wks_1", projectId: "prj_1", cwd: "/tmp/parsekit", name: "main", archivedAt: null } });
  const n = r.nodes();
  const ws = n.find((x) => x.key === "paseo:workspace/wks_1")!;
  assert.equal(ws.kind, "workspace");
  assert.equal(ws.path, "projects/parsekit/workspaces/parsekit-main");
  assert.ok(n.find((x) => x.key === "paseo:task/wks_1/main"));
  assert.deepEqual(n.find((x) => x.key === "paseo:project/prj_1"), { ...n.find((x) => x.key === "paseo:project/prj_1")!, path: "projects/parsekit", kind: "project", name: "parsekit", status: "active" });
  const targets = JSON.parse(r.awt(join(r.root, ws.path), "list", "refs", "--json")).map((x: any) => x.target).sort();
  assert.deepEqual(targets, ["/tmp/parsekit", "paseo:project/prj_1", "paseo:workspace/wks_1"]);
  await r.call("workspace.create.after", { workspace: { id: "wks_1", projectId: "prj_1", cwd: "/tmp/parsekit", name: "main", archivedAt: null } });
  assert.equal(r.nodes().length, n.length);
});

test("P2 agent.create.before appends the static block once and touches nothing else", async () => {
  const r = mk();
  const config = { provider: "claude", cwd: "/x", systemPrompt: "be kind", model: "m" };
  const out = await r.call("agent.create.before", { request: { config, env: { A: "1" } } });
  assert.equal(out.config.systemPrompt, "be kind\n\n" + AWT_BLOCK);
  assert.ok(AWT_BLOCK.length <= 360, String(AWT_BLOCK.length));
  assert.match(AWT_BLOCK, /awt_find/);
  assert.match(AWT_BLOCK, /"awt xref"/);
  assert.match(AWT_BLOCK, /\$AWT_DIR\/BRIEF\.md/);
  assert.match(AWT_BLOCK, /awt_resume/);
  assert.match(AWT_BLOCK, /awt decide/);
  assert.match(AWT_BLOCK, /awt ask/);
  assert.ok(!/state|note|resume`/.test(AWT_BLOCK), "decision 15: no handoff line, no other verbs");
  assert.deepEqual({ ...out.config, systemPrompt: undefined }, { ...config, systemPrompt: undefined });
  assert.deepEqual(out.env, { A: "1", AWT_MODEL: "m" }); // the configured model, for the agent's own awt calls
  const again = await r.call("agent.create.before", { request: out });
  assert.equal(again.config.systemPrompt, out.config.systemPrompt);
  assert.ok(!AWT_BLOCK.includes("awt resume`:") && !/# awt task/.test(AWT_BLOCK), "no brief text in the prompt");
});

test("P2b an opened agent has BRIEF.md at AWT_DIR without calling any tool, and awt writes keep it fresh", async () => {
  const r = mk({}, WS);
  const out = await r.call("agent.open.before", openReq("a1", { title: "Brief me" }));
  const dir = out.env.AWT_DIR as string;
  const brief = () => readFileSync(join(dir, "BRIEF.md"), "utf8");
  assert.match(brief(), /# awt task/);
  r.awt(dir, "decide", "pick-sqlite", "--why", "local");
  assert.match(brief(), /pick-sqlite/);
});

test("P3 two agents opened at once share one main task", async () => {
  const r = mk({}, WS);
  await Promise.all(["a1", "a2", "a3", "a4"].map((a) => r.call("agent.open.before", openReq(a))));
  const n = r.nodes();
  assert.equal(n.filter((x) => x.key === "paseo:task/wks_1/main").length, 1);
  assert.equal(n.filter((x) => x.kind === "agent").length, 4);
  assert.equal(n.filter((x) => x.kind === "workspace").length, 1);
});

test("P4/P5 agent.open.before: env, tool, idempotent on resume", async () => {
  const r = mk({}, WS);
  const first = await r.call("agent.open.before", openReq("agt_1"));
  assert.equal(first.env.KEEP, "1");
  assert.equal(first.env.AWT_BY, "agt_1");
  assert.ok(exists(join(first.env.AWT_DIR, ".awt", "events.jsonl")));
  assert.ok(first.env.AWT_DIR.startsWith(r.root + "/projects/parsekit/workspaces/parsekit-main/tasks/main/agents/"), first.env.AWT_DIR);
  assert.deepEqual(first.tools.map((t: any) => t.name), ["awt_resume", "awt_find"]);
  assert.deepEqual(first.mcpServers, {});
  const again = await r.call("agent.open.before", openReq("agt_1", { reason: "resume", tools: first.tools }));
  assert.equal(again.env.AWT_DIR, first.env.AWT_DIR);
  assert.equal(again.tools.length, 2);
  assert.equal(r.nodes().filter((x) => x.kind === "agent").length, 1);
});

test("P6 awt_resume returns this agent's brief only", async () => {
  const r = mk({}, WS);
  const open = await r.call("agent.open.before", openReq("agt_1"));
  const text = (await open.tools[0].execute({}, { agent: agentPayload("agt_1"), paseo: {}, signal: new AbortController().signal })).text;
  assert.match(text, /# awt task/);
  assert.match(text, /## Lineage/);
  assert.match(text, /workspace parsekit--main/);
  const other = await open.tools[0].execute({}, { agent: agentPayload("agt_nope"), paseo: {}, signal: new AbortController().signal });
  assert.equal(other.isError, true);
});

test("P6b awt_find runs awt find --like, passes limit, fails soft", async () => {
  const r = mk({}, WS);
  const open = await r.call("agent.open.before", openReq("agt_1"));
  const find = open.tools.find((t: any) => t.name === "awt_find");
  assert.ok(find);
  assert.ok(find.description.length < 300, String(find.description.length));
  assert.match(find.description, /Search every awt workspace/);
  const cx = { agent: agentPayload("agt_1"), paseo: {}, signal: new AbortController().signal };
  const dir = open.env.AWT_DIR;
  r.awt(dir, "decide", "use-sqlite-zq41", "--why", "local storage");
  // Words are whole tokens: `use-sqlite-zq41` is one word, so the query must repeat it. find --like does not exclude the caller's own node.
  const hit = await find.execute({ query: "use-sqlite-zq41 local storage" }, cx);
  assert.ok(!hit.isError, hit.text);
  assert.match(hit.text, /use-sqlite-zq41/);
  const miss = await find.execute({ query: "sqlite storage zq41" }, cx); // only one whole word shared: below the gate of 2
  assert.equal(miss.text, "no related records");
  // The query is the value of --like, never a flag: awt's global --dir/--by scan must not see it.
  for (const q of ["--dir=/nonexistent-awt", "--by=person", "--dir"]) {
    const inj = await find.execute({ query: q }, cx);
    assert.ok(!inj.isError, `${q}: ${inj.text}`);
  }
  const lim = await find.execute({ query: "sqlite storage zq41", limit: 1 }, cx);
  assert.ok(!lim.isError, lim.text);
  const bad = await find.execute({ query: "x", limit: 99999 }, cx);
  assert.equal(bad.isError, true);
  assert.ok(!bad.text.includes("\n"), "one line");
  const none = await open.tools.find((t: any) => t.name === "awt_find").execute({ query: "x" }, { ...cx, agent: agentPayload("agt_nope") });
  assert.equal(none.isError, true);
});

test("P4 a subagent whose parent is known lands under the parent's node", async () => {
  const r = mk({}, WS);
  const parent = await r.call("agent.open.before", openReq("agt_p"));
  await r.call("agent.create.after", { agent: agentPayload("agt_p") });
  await r.call("agent.create.after", { agent: agentPayload("agt_c", { parentAgentId: "agt_p" }) });
  const child = r.nodes().find((x) => x.key === "paseo:agent/agt_c")!;
  assert.ok((r.root + "/" + child.path).startsWith(parent.env.AWT_DIR + "/agents/"), child.path);
});

test("P4 a subagent opened before its parent is known gets a parent ref and a note", async () => {
  const r = mk({}, WS);
  const parent = await r.call("agent.open.before", openReq("agt_p"));
  const child = await r.call("agent.open.before", openReq("agt_c")); // open request carries no parent
  await r.call("agent.create.after", { agent: agentPayload("agt_c", { parentAgentId: "agt_p" }) });
  const notes = r.rows(child.env.AWT_DIR, "note").map((n) => n.text);
  assert.ok(notes.some((t) => t.includes("agt_p")), JSON.stringify(notes));
  assert.ok(r.rows(child.env.AWT_DIR, "ref").some((x) => x.kind === "node" && x.target === parent.env.AWT_DIR));
});

test("P4 the parent note and ref are the plugin's rows, not the subagent's", async () => {
  const r = mk({}, WS);
  await r.call("agent.open.before", openReq("agt_p"));
  const child = await r.call("agent.open.before", openReq("agt_c"));
  await r.call("agent.create.after", { agent: agentPayload("agt_c", { parentAgentId: "agt_p" }) });
  for (const type of ["note", "ref"]) {
    const rows = r.rows(child.env.AWT_DIR, type);
    assert.ok(rows.length > 0, type);
    assert.ok(rows.every((x) => x.by === "paseo-plugin"), type + " " + JSON.stringify(rows));
  }
  const ghost = mk({}, WS);
  await ghost.call("agent.create.after", { agent: agentPayload("agt_c", { parentAgentId: "agt_ghost" }) });
  const kid = ghost.nodes().find((x) => x.key === "paseo:agent/agt_c")!;
  assert.ok(ghost.rows(ghost.root + "/" + kid.path, "note").every((x) => x.by === "paseo-plugin"));
});

test("P4 a subagent whose parent has no node lands under the task and a note names the missing parent", async () => {
  const r = mk({}, WS);
  await r.call("agent.create.after", { agent: agentPayload("agt_c", { parentAgentId: "agt_ghost" }) });
  const child = r.nodes().find((x) => x.key === "paseo:agent/agt_c")!;
  assert.ok(child);
  const notes = r.rows(r.root + "/" + child.path, "note").map((n) => n.text);
  assert.ok(notes.some((t) => t.includes("agt_ghost")), JSON.stringify(notes));
});

test("P7 by default no follow-up prompt is ever sent", async () => {
  const r = mk({}, WS);
  await r.call("agent.open.before", openReq("agt_1"));
  for (let i = 0; i < 4; i++) {
    await r.call("agent.turn.before", { agent: agentPayload("agt_1"), turnId: `t${i}` });
    await r.call("agent.turn.after", { agent: agentPayload("agt_1"), turnId: `t${i}`, outcome: { kind: "completed" }, timeline: [] });
  }
  assert.equal(r.sent.length, 0);
});

const completed = { kind: "completed" };
const turn = async (r: Rig, id: string, n: number) => {
  await r.call("agent.turn.before", { agent: agentPayload(id), turnId: `t${n}` });
  await r.call("agent.turn.after", { agent: agentPayload(id), turnId: `t${n}`, outcome: completed, timeline: [] });
};

test("P14 without a handoff the last reply is kept as state in scope auto, and nothing is sent to the chat", async () => {
  const r = mk({}, WS);
  const open = await r.call("agent.open.before", openReq("agt_1"));
  r.said.set("agt_1", ["older", "Fixed the tokenizer; tests green."]);
  await turn(r, "agt_1", 1);
  assert.equal(r.sent.length, 0);
  const st = r.rows(open.env.AWT_DIR, "state");
  assert.equal(st.length, 1);
  assert.equal(st[0].scope, "auto");
  assert.match(st[0].now, /^\[auto\] Fixed the tokenizer; tests green\.$/);
  assert.match(r.awt(open.env.AWT_DIR, "resume"), /\[auto\].*Fixed the tokenizer/s);
});

test("P14 a handoff the agent wrote is never replaced, and an unchanged reply adds no row", async () => {
  const r = mk({}, WS);
  const open = await r.call("agent.open.before", openReq("agt_1"));
  r.said.set("agt_1", ["one"]);
  await turn(r, "agt_1", 1);
  await turn(r, "agt_1", 2); // same reply: awt refuses an unchanged state, nothing is added
  assert.equal(r.rows(open.env.AWT_DIR, "state").length, 1);
  await r.call("agent.turn.before", { agent: agentPayload("agt_1"), turnId: "t3" });
  r.awt(open.env.AWT_DIR, "state", "--now", "did x", "--next", "do y");
  r.said.set("agt_1", ["one", "two"]);
  await r.call("agent.turn.after", { agent: agentPayload("agt_1"), turnId: "t3", outcome: completed, timeline: [] });
  const st = r.rows(open.env.AWT_DIR, "state");
  assert.equal(st.length, 2);
  assert.equal(st[1].scope, "main");
  assert.equal(r.sent.length, 0);
});

test("P14 AWT_AUTO_HANDOFF=0 turns the stand-in off; failed turns and empty replies write nothing", async () => {
  const off = mk({ AWT_AUTO_HANDOFF: "0" }, WS);
  const o = await off.call("agent.open.before", openReq("agt_1"));
  off.said.set("agt_1", ["hello"]);
  await turn(off, "agt_1", 1);
  assert.equal(off.rows(o.env.AWT_DIR, "state").length, 0);

  const r = mk({}, WS);
  const open = await r.call("agent.open.before", openReq("agt_1"));
  await turn(r, "agt_1", 1); // nothing said yet
  r.said.set("agt_1", ["hello"]);
  await r.call("agent.turn.before", { agent: agentPayload("agt_1"), turnId: "t2" });
  await r.call("agent.turn.after", { agent: agentPayload("agt_1"), turnId: "t2", outcome: { kind: "failed", error: { message: "x" } }, timeline: [] });
  assert.equal(r.rows(open.env.AWT_DIR, "state").length, 0);
});

test("P7 with AWT_NUDGE=1, turn.after nudges once for a completed turn with no handoff", async () => {
  const r = mk({ AWT_NUDGE: "1" }, WS);
  const open = await r.call("agent.open.before", openReq("agt_1"));
  const done = { kind: "completed" };
  await r.call("agent.turn.before", { agent: agentPayload("agt_1"), turnId: "t1" });
  await r.call("agent.turn.after", { agent: agentPayload("agt_1"), turnId: "t1", outcome: done, timeline: [] });
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0].text, /awt state/);
  // the turn that answers the nudge never triggers another
  await r.call("agent.turn.before", { agent: agentPayload("agt_1"), turnId: "t2" });
  await r.call("agent.turn.after", { agent: agentPayload("agt_1"), turnId: "t2", outcome: done, timeline: [] });
  assert.equal(r.sent.length, 1);
  // a handoff recorded during the turn means no nudge
  await r.call("agent.turn.before", { agent: agentPayload("agt_1"), turnId: "t3" });
  r.awt(open.env.AWT_DIR, "state", "--now", "did it", "--next", "ship");
  await r.call("agent.turn.after", { agent: agentPayload("agt_1"), turnId: "t3", outcome: done, timeline: [] });
  assert.equal(r.sent.length, 1);
});

test("P7 no nudge for failed, canceled, subagent or unknown turns", async () => {
  const r = mk({ AWT_NUDGE: "1" }, WS);
  await r.call("agent.open.before", openReq("agt_1"));
  for (const outcome of [{ kind: "failed", error: { message: "x" } }, { kind: "canceled", reason: "user" }]) {
    await r.call("agent.turn.before", { agent: agentPayload("agt_1"), turnId: "t" });
    await r.call("agent.turn.after", { agent: agentPayload("agt_1"), turnId: "t", outcome, timeline: [] });
  }
  const sub = agentPayload("agt_1", { parentAgentId: "agt_x" });
  await r.call("agent.turn.before", { agent: sub, turnId: "t" });
  await r.call("agent.turn.after", { agent: sub, turnId: "t", outcome: { kind: "completed" }, timeline: [] });
  await r.call("agent.turn.after", { agent: agentPayload("agt_1"), turnId: "t", outcome: { kind: "completed" }, timeline: [] }); // no turn.before seen
  assert.equal(r.sent.length, 0);
});

test("P4 a subagent whose parent is only a label nests under the parent, in open.before and create.after", async () => {
  const r = mk({}, WS);
  const parent = await r.call("agent.open.before", openReq("agt_p"));
  const labels = { "paseo.parent-agent-id": "agt_p", "paseo.parent-server-id": "srv_1" };
  const child = await r.call("agent.open.before", openReq("agt_c", { labels }));
  assert.ok(child.env.AWT_DIR.startsWith(parent.env.AWT_DIR + "/agents/"), child.env.AWT_DIR);
  // later hooks may carry no parentAgentId and no labels: the parent seen at open still applies
  await r.call("agent.create.after", { agent: agentPayload("agt_c") });
  assert.equal(r.rows(child.env.AWT_DIR, "note").length, 0);
  // a payload with only the label works too, even for an agent never opened
  await r.call("agent.create.after", { agent: { ...agentPayload("agt_d"), labels } });
  const d = r.nodes().find((x) => x.key === "paseo:agent/agt_d")!;
  assert.ok((r.root + "/" + d.path).startsWith(parent.env.AWT_DIR + "/agents/"), d.path);
});

test("P7 no nudge for a subagent known only by its label", async () => {
  const r = mk({ AWT_NUDGE: "1" }, WS);
  await r.call("agent.open.before", openReq("agt_p"));
  await r.call("agent.open.before", openReq("agt_c", { labels: { "paseo.parent-agent-id": "agt_p" } }));
  await r.call("agent.turn.before", { agent: agentPayload("agt_c"), turnId: "t" });
  await r.call("agent.turn.after", { agent: agentPayload("agt_c"), turnId: "t", outcome: { kind: "completed" }, timeline: [] });
  assert.equal(r.sent.length, 0);
  await r.call("agent.turn.before", { agent: { ...agentPayload("agt_e"), labels: { "paseo.parent-agent-id": "agt_p" } }, turnId: "t" });
  await r.call("agent.turn.after", { agent: { ...agentPayload("agt_e"), labels: { "paseo.parent-agent-id": "agt_p" } }, turnId: "t", outcome: { kind: "completed" }, timeline: [] });
  assert.equal(r.sent.length, 0);
});

const ask = (id: string, requestId: string, over: Record<string, unknown>) => ({ agent: agentPayload(id), request: { id: requestId, provider: "opencode", kind: "tool", ...over } });
const extDir = (...dirs: string[]) => ({ name: "external_directory", input: { patterns: dirs.map((d) => d + "/*") } });

test("P8 permission: an agent writing inside its own node is allowed, nothing else is touched", async () => {
  const r = mk({}, WS);
  const a = await r.call("agent.open.before", openReq("agt_a"));
  const b = await r.call("agent.open.before", openReq("agt_b"));
  const own: string = a.env.AWT_DIR;
  mkdirSync(join(own, "sub"), { recursive: true });
  const outside = join(r.tmp, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(own, "link"));
  const allowed = [extDir(own), extDir(join(own, "sub")), extDir(join(own, "not-yet", "deeper")), { name: "write", detail: { type: "write", filePath: join(own, "notes.md") } }];
  const refused = [
    extDir(b.env.AWT_DIR), // a sibling
    extDir(join(own, "..")), // up to the parent
    extDir(join(own, "sub", "..", "..", "x")),
    extDir(join(own, "link")), // symlink out
    { name: "write", detail: { type: "write", filePath: join(own, "link", "f.md") } },
    extDir(r.root), // AWT_ROOT as a whole
    extDir(own, r.root), // one bad target spoils the request
    extDir(own + "-evil"),
    { name: "external_directory", input: { patterns: [own + "/**/*"] } },
    { name: "external_directory", input: { patterns: ["rel/*"] } },
    { name: "external_directory" },
    { name: "bash", detail: { type: "shell", command: "ls", cwd: own } },
  ];
  let n = 0;
  for (const req of allowed) await r.call("agent.permission.before", ask("agt_a", `ok${n++}`, req));
  assert.deepEqual(r.answered.map((x) => x.requestId), ["ok0", "ok1", "ok2", "ok3"]);
  assert.ok(r.answered.every((x) => x.id === "agt_a" && x.behavior === "allow"));
  for (const req of refused) await r.call("agent.permission.before", ask("agt_a", `no${n++}`, req));
  await r.call("agent.permission.before", ask("agt_unknown", "u1", extDir(own))); // an agent with no node of its own
  assert.equal(r.answered.length, 4);
  assert.deepEqual(r.logs, []);
});

test("P9 archive hooks mark done, or paused when work is open", async () => {
  const r = mk({}, WS);
  const a = await r.call("agent.open.before", openReq("agt_1"));
  await r.call("agent.archive.after", { agent: agentPayload("agt_1"), archivedAt: "2026-01-01T00:00:00Z" });
  assert.equal(r.nodes().find((x) => x.key === "paseo:agent/agt_1")!.status, "done");
  const b = await r.call("agent.open.before", openReq("agt_2"));
  r.awt(b.env.AWT_DIR, "ask", "who owns this?");
  await r.call("agent.archive.after", { agent: agentPayload("agt_2"), archivedAt: "2026-01-01T00:00:00Z" });
  assert.equal(r.nodes().find((x) => x.key === "paseo:agent/agt_2")!.status, "paused");
  await r.call("workspace.archive.after", { workspace: { id: "wks_1", projectId: "prj_1", cwd: "/tmp/parsekit", name: "main", archivedAt: "x" } });
  const ws = r.nodes().find((x) => x.key === "paseo:workspace/wks_1")!;
  assert.ok(["done", "paused"].includes(ws.status));
  assert.ok(a.env.AWT_DIR);
});

test("P10 history opens are left alone", async () => {
  const r = mk({}, WS);
  const req = openReq("agt_h", { purpose: "history" });
  const out = await r.call("agent.open.before", req);
  assert.deepEqual(out, req.request);
  assert.equal(r.nodes().length, 0);
});

test("an agent without a workspace goes to an unassigned workspace", async () => {
  const r = mk();
  const out = await r.call("agent.open.before", openReq("agt_1", { workspaceId: null, cwd: "/tmp/loose" }));
  assert.match(out.env.AWT_DIR, /projects\/unassigned\/workspaces\/unassigned-loose\/tasks\/main\/agents\//);
  const p = r.nodes().find((x) => x.key === "paseo:project/unassigned")!;
  assert.equal(p.kind, "project");
});

test("current-task pointer set with the CLI redirects new agents", async () => {
  const r = mk({}, WS);
  await r.call("workspace.create.after", { workspace: { id: "wks_1", projectId: "prj_1", cwd: "/tmp/parsekit", name: "main", archivedAt: null } });
  const ws = join(r.root, r.nodes().find((x) => x.key === "paseo:workspace/wks_1")!.path);
  r.awt(ws, "init", "--kind", "task", "--name", "retry bug", "--key", "paseo:task/wks_1/retry", "--goal", "fix retries", "--done", "merged");
  r.awt(ws, "state", "--scope", "current-task", "--now", "paseo:task/wks_1/retry", "--next", "-");
  const out = await r.call("agent.open.before", openReq("agt_9"));
  assert.match(out.env.AWT_DIR, /tasks\/retry-bug\/agents\//);
});

test("P12 the lockfile resolves every package from registry.npmjs.org", () => {
  const lock = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package-lock.json"), "utf8"));
  const urls = Object.values<{ resolved?: string }>(lock.packages).map((p) => p.resolved).filter((u): u is string => !!u);
  assert.ok(urls.length > 0);
  const bad = urls.filter((u) => new URL(u).host !== "registry.npmjs.org");
  assert.deepEqual(bad, []);
});

test("P13 the project display name labels the workspace", async () => {
  const r = mk({}, WS);
  await r.call("workspace.create.after", { workspace: { id: "wks_1", projectId: "prj_1", cwd: "/tmp/other", name: "main", archivedAt: null } });
  const ws = r.nodes().find((x) => x.key === "paseo:workspace/wks_1")!;
  assert.equal(ws.path, "projects/parsekit/workspaces/parsekit-main");
});

test("P14 a reply streamed as several items with one messageId is joined", async () => {
  const { lastAssistantText } = await import("../server/hooks.js");
  const page = { entries: [
    { item: { type: "assistant_message", text: "old", messageId: "m1" } },
    { item: { type: "assistant_message", text: "Done: ", messageId: "m2" } },
    { item: { type: "assistant_message", text: "tests pass.", messageId: "m2" } },
  ] };
  assert.equal(lastAssistantText(page), "Done: tests pass.");
  assert.equal(lastAssistantText({ entries: [{ item: { type: "assistant_message", text: "a" } }, { item: { type: "assistant_message", text: "  " } }] }), "a");
  assert.equal(lastAssistantText({ entries: [] }), null);
});

const WS_CREATE = (id = "wks_1", projectId: string | null = "prj_1", name = "main") => ({ workspace: { id, projectId, cwd: "/tmp/parsekit", name, archivedAt: null } });
const ROW = (over: Record<string, unknown> = {}) => ({ projectId: "prj_1", projectKey: "/tmp/parsekit", displayName: "parsekit", customName: null, rootPath: "/tmp/parsekit", kind: "git", archivedAt: null, ...over });
const keyed = (r: Rig, key: string) => r.nodes().find((x) => x.key === key)!;
const projectsOf = (r: Rig) => r.nodes().filter((x) => x.kind === "project");

test("PJ1 workspace.create.after creates the project node from projectId, with a ref to its root path", async () => {
  const r = mk({}, WS);
  await r.call("workspace.create.after", WS_CREATE());
  const p = keyed(r, "paseo:project/prj_1");
  assert.equal(p.kind, "project");
  assert.equal(p.name, "parsekit");
  assert.equal(p.path, "projects/parsekit");
  const targets = JSON.parse(r.awt(join(r.root, p.path), "list", "refs", "--json")).map((x: any) => x.target).sort();
  assert.deepEqual(targets, ["/tmp/parsekit", "paseo:project/prj_1"]);
  const ws = keyed(r, "paseo:workspace/wks_1");
  assert.ok(ws.path.startsWith(p.path + "/workspaces/"), ws.path);
  assert.ok(keyed(r, "paseo:task/wks_1/main").path.startsWith(ws.path + "/tasks/"));
});

test("PJ2 two workspaces of one project share one project node; replays and concurrent creates add nothing", async () => {
  const r = mk({}, WS);
  await Promise.all([r.call("workspace.create.after", WS_CREATE("wks_1")), r.call("workspace.create.after", WS_CREATE("wks_2", "prj_1", "second")), r.call("workspace.create.after", WS_CREATE("wks_1"))]);
  assert.equal(projectsOf(r).length, 1);
  assert.equal(r.nodes().filter((x) => x.kind === "workspace").length, 2);
  const before = r.nodes().length;
  await r.call("workspace.create.after", WS_CREATE("wks_2", "prj_1", "second"));
  assert.equal(r.nodes().length, before);
  r.restart(); // a new plugin process: empty caches, same answer
  await r.call("workspace.create.after", WS_CREATE("wks_1"));
  assert.equal(r.nodes().length, before);
});

test("PJ3 the project name is customName, else displayName (projects.json beats the SDK listing)", async () => {
  const r = mk({}, WS);
  r.writeProjects([ROW({ customName: "Parser Kit" })]);
  await r.call("workspace.create.after", WS_CREATE());
  const p = keyed(r, "paseo:project/prj_1");
  assert.equal(p.name, "Parser Kit");
  assert.equal(p.path, "projects/parser-kit");
  const r2 = mk({}, WS);
  r2.writeProjects([ROW({ displayName: "from file" })]);
  await r2.call("workspace.create.after", WS_CREATE());
  assert.equal(keyed(r2, "paseo:project/prj_1").name, "from file");
});

test("PJ4 a workspace with no projectId goes under the project unassigned", async () => {
  const r = mk();
  await r.call("workspace.create.after", WS_CREATE("wks_9", null));
  const p = keyed(r, "paseo:project/unassigned");
  assert.equal(p.kind, "project");
  assert.ok(keyed(r, "paseo:workspace/wks_9").path.startsWith("projects/unassigned/workspaces/"));
  assert.deepEqual(JSON.parse(r.awt(join(r.root, p.path), "list", "refs", "--json")), []);
});

test("PJ5 an agent opened before its workspace exists still lands under the project", async () => {
  const r = mk({}, WS);
  const out = await r.call("agent.open.before", openReq("agt_1"));
  assert.ok(out.env.AWT_DIR.startsWith(r.root + "/projects/parsekit/workspaces/parsekit-main/tasks/main/agents/"), out.env.AWT_DIR);
});

test("PJ6 archive: a workspace archive with projects.json archivedAt sets the project done", async () => {
  const r = mk({}, WS);
  r.writeProjects([ROW()]);
  await r.call("workspace.create.after", WS_CREATE());
  await r.call("workspace.archive.after", WS_CREATE());
  assert.equal(keyed(r, "paseo:project/prj_1").status, "active", "project not archived in projects.json");
  r.writeProjects([ROW({ archivedAt: "2026-11-01T00:00:00.000Z" })]);
  await r.call("workspace.archive.after", WS_CREATE());
  assert.equal(keyed(r, "paseo:workspace/wks_1").status, "paused", "the main task is still active, so the workspace pauses");
  assert.equal(keyed(r, "paseo:project/prj_1").status, "paused", "work below is open: paused, as for a workspace");
});

test("PJ7 archive: project done when nothing below is open", async () => {
  const r = mk({}, WS);
  r.writeProjects([ROW({ archivedAt: "2026-11-01T00:00:00.000Z" })]);
  await r.call("workspace.create.after", WS_CREATE());
  const task = join(r.root, keyed(r, "paseo:task/wks_1/main").path);
  r.awt(task, "status", "done");
  await r.call("workspace.archive.after", WS_CREATE());
  assert.equal(keyed(r, "paseo:workspace/wks_1").status, "done");
  assert.equal(keyed(r, "paseo:project/prj_1").status, "done");
});

test("PJ8 archive is read only from projects.json: a missing, broken or hostile file changes nothing and throws nothing", async () => {
  for (const content of [null, "{nope", "[1,null,\"x\",{\"projectId\":5,\"archivedAt\":\"x\"}]", "{\"projectId\":\"prj_1\"}", "[".repeat(50000)]) {
    const r = mk({}, WS);
    if (content !== null) writeFileSync(r.projectsFile, content);
    await r.call("workspace.create.after", WS_CREATE());
    await r.call("workspace.archive.after", WS_CREATE());
    assert.equal(keyed(r, "paseo:project/prj_1").status, "active");
    assert.equal(r.logs.filter((l) => /failed/.test(l)).length, 0, r.logs.join("\n"));
  }
});

test("PJ9 a symlinked projects.json is ignored", async () => {
  const r = mk({}, WS);
  const real = join(r.tmp, "real.json");
  writeFileSync(real, JSON.stringify([ROW({ archivedAt: "x" })]));
  symlinkSync(real, r.projectsFile);
  await r.call("workspace.create.after", WS_CREATE());
  await r.call("workspace.archive.after", WS_CREATE());
  assert.equal(keyed(r, "paseo:project/prj_1").status, "active");
});

test("PJ10 a node moved by migrate-paseo is found again by key: cached paths that are gone are dropped", async () => {
  const r = mk({}, WS);
  const first = await r.call("agent.open.before", openReq("agt_1"));
  await r.call("agent.create.after", { agent: agentPayload("agt_1") });
  const ws = keyed(r, "paseo:workspace/wks_1");
  // what migrate-paseo does: one rename of the workspace, under a project it made
  const prj = r.awt(r.root, "init", "--kind", "project", "--name", "moved", "--key", "paseo:project/other").split(/\s+/)[1];
  mkdirSync(join(r.root, prj, "workspaces"), { recursive: true });
  const to = join(r.root, prj, "workspaces", "parsekit-main");
  renameSync(join(r.root, ws.path), to);
  assert.ok(!exists(first.env.AWT_DIR));
  const again = await r.call("agent.open.before", openReq("agt_1"));
  assert.ok(again.env.AWT_DIR.startsWith(to + "/"), again.env.AWT_DIR);
  assert.ok(exists(again.env.AWT_DIR));
  const brief = await r.call("agent.turn.before", { agent: agentPayload("agt_1"), turnId: "t" });
  assert.equal(brief, undefined);
  await r.call("agent.archive.after", { agent: agentPayload("agt_1"), archivedAt: "x" });
  assert.equal(keyed(r, "paseo:agent/agt_1").status, "done");
  assert.equal(r.nodes().filter((x) => x.kind === "workspace").length, 1, "no duplicate workspace after the move");
});

test("PJ11 a workspace still directly under the root (legacy) is found and used; no copy is made", async () => {
  const r = mk({}, WS);
  r.awt(r.root, "init", "--kind", "root");
  r.awt(r.root, "init", "--kind", "workspace", "--name", "parsekit--main", "--key", "paseo:workspace/wks_1");
  const out = await r.call("agent.open.before", openReq("agt_1"));
  assert.ok(out.env.AWT_DIR.startsWith(r.root + "/workspaces/parsekit-main/tasks/main/agents/"), out.env.AWT_DIR);
  await r.call("workspace.create.after", WS_CREATE());
  assert.equal(r.nodes().filter((x) => x.kind === "workspace").length, 1);
});

test("PJ12 hostile project names never escape the tree or reach disk as secrets", async () => {
  const r = mk({}, WS);
  const AKIA = "AK" + "IA" + "ABCDEFGHIJKLMNOP";
  r.writeProjects([ROW({ customName: "../../etc " + AKIA, rootPath: "/tmp/x\n## injected" })]);
  await r.call("workspace.create.after", WS_CREATE());
  const p = keyed(r, "paseo:project/prj_1");
  assert.ok(p, "the project exists under a fallback name");
  assert.ok(!p.path.includes(".."));
  for (const n of r.nodes()) for (const f of readdirSync(join(r.root, n.path), { recursive: true, encoding: "utf8" })) {
    if (f.endsWith("events.jsonl")) assert.ok(!readFileSync(join(r.root, n.path, f), "utf8").includes(AKIA), f);
  }
});

const entry = (seq: number, item: Record<string, unknown>) => ({ provider: "claude", item, seqStart: seq, seqEnd: seq }); // Paseo 0.15.4's entry shape
const compactedPage = (...tail: Record<string, unknown>[]) => ({
  entries: [entry(1, { type: "user_message", text: "/compact" }), entry(2, { type: "compaction", status: "loading" }), entry(3, { type: "compaction", status: "completed", trigger: "manual" }), ...tail.map((t, i) => entry(4 + i, t))],
});

test("R5 a turn that ends with a completed compaction gets the brief sent back, once", async () => {
  const r = mk({ AWT_COMPACT_BRIEF: "1" }, WS);
  const open = await r.call("agent.open.before", openReq("agt_1"));
  r.awt(open.env.AWT_DIR, "note", "before compact");
  const done = { kind: "completed" };
  const end = (t: string) => r.call("agent.turn.after", { agent: agentPayload("agt_1"), turnId: t, outcome: done, timeline: [] });
  r.pages.set("agt_1", compactedPage());
  await r.call("agent.turn.before", { agent: agentPayload("agt_1"), turnId: "t1" });
  await end("t1");
  assert.equal(r.sent.length, 1);
  assert.ok(r.sent[0].text.startsWith(COMPACTED_MARK), r.sent[0].text);
  assert.ok(r.sent[0].text.includes("# awt task"), r.sent[0].text);
  // the same page again (our own message not yet in it): no second message
  await end("t2");
  assert.equal(r.sent.length, 1);
  // our message is the last user message now: nothing to do
  r.pages.set("agt_1", { entries: [...compactedPage().entries, entry(9, { type: "user_message", text: r.sent[0].text }), entry(10, { type: "assistant_message", text: "ok" })] });
  await end("t3");
  assert.equal(r.sent.length, 1);
  assert.deepEqual(r.logs, []);
});

test("R5 no brief for a loading compaction, a failed turn, a subagent, or an agent with no node", async () => {
  const r = mk({ AWT_COMPACT_BRIEF: "1" }, WS);
  await r.call("agent.open.before", openReq("agt_1"));
  await r.call("agent.open.before", openReq("agt_s", { labels: { "paseo.parent-agent-id": "agt_1" } }));
  const page = compactedPage();
  r.pages.set("agt_1", { entries: page.entries.slice(0, 2) });
  await r.call("agent.turn.after", { agent: agentPayload("agt_1"), turnId: "a", outcome: { kind: "completed" }, timeline: [] });
  r.pages.set("agt_1", page);
  await r.call("agent.turn.after", { agent: agentPayload("agt_1"), turnId: "b", outcome: { kind: "failed", error: { message: "x" } }, timeline: [] });
  r.pages.set("agt_s", page);
  await r.call("agent.turn.after", { agent: agentPayload("agt_s"), turnId: "c", outcome: { kind: "completed" }, timeline: [] });
  r.pages.set("agt_x", page);
  await r.call("agent.turn.after", { agent: agentPayload("agt_x"), turnId: "d", outcome: { kind: "completed" }, timeline: [] });
  assert.deepEqual(r.sent, []);
});

test("R5 a compaction outside any turn (pi /compact) gets its brief at the next turn end, once, also after a reload (decided from the timeline)", async () => {
  const r = mk({ AWT_COMPACT_BRIEF: "1" }, WS);
  await r.call("agent.open.before", openReq("agt_1"));
  r.pages.set("agt_1", { entries: [...compactedPage().entries, entry(9, { type: "user_message", text: "go on" }), entry(10, { type: "assistant_message", text: "done" })] });
  const end = (t: string) => r.call("agent.turn.after", { agent: agentPayload("agt_1"), turnId: t, outcome: { kind: "completed" }, timeline: [] });
  await end("a");
  assert.equal(r.sent.length, 1);
  await end("b");
  assert.equal(r.sent.length, 1);
  // our message is on the page now; a reload (empty memory) must not send it again
  r.pages.set("agt_1", { entries: [...compactedPage().entries, entry(9, { type: "user_message", text: "go on" }), entry(10, { type: "assistant_message", text: "done" }), entry(11, { type: "user_message", text: r.sent[0].text }), entry(12, { type: "assistant_message", text: "ok" }), entry(13, { type: "user_message", text: "more" }), entry(14, { type: "assistant_message", text: "done" })] });
  r.restart();
  await end("c");
  assert.equal(r.sent.length, 1);
  // a later compaction is a new one
  r.pages.set("agt_1", { entries: [...compactedPage().entries, entry(11, { type: "user_message", text: r.sent[0].text }), entry(12, { type: "user_message", text: "carry on" }), entry(13, { type: "compaction", status: "completed" })] });
  await end("e");
  assert.equal(r.sent.length, 2);
  await end("f");
  assert.equal(r.sent.length, 2);
});

test("R5 the compaction brief replaces the nudge for that turn", async () => {
  const r = mk({ AWT_COMPACT_BRIEF: "1", AWT_NUDGE: "1" }, WS);
  await r.call("agent.open.before", openReq("agt_1"));
  r.pages.set("agt_1", compactedPage());
  await r.call("agent.turn.before", { agent: agentPayload("agt_1"), turnId: "t1" });
  await r.call("agent.turn.after", { agent: agentPayload("agt_1"), turnId: "t1", outcome: { kind: "completed" }, timeline: [] });
  assert.equal(r.sent.length, 1);
  assert.ok(r.sent[0].text.startsWith(COMPACTED_MARK));
});

test("P8 permission: the plugin's own awt_resume tool is allowed under its per-provider name, a look-alike is not", async () => {
  const r = mk({ AWT_COMPACT_BRIEF: "1" }, WS);
  await r.call("agent.open.before", openReq("agt_a"));
  const rows: [string, string, string][] = [["claude", "mcp__paseo__awt_resume", "tool"], ["pi", "awt_resume", "tool"], ["claude", "mcp__paseo__awt_find", "tool"], ["pi", "awt_find", "tool"]];
  for (const [provider, name, kind] of rows) await r.call("agent.permission.before", ask("agt_a", `${provider}:${name}`, { provider, name, kind }));
  const no: [string, string, string][] = [
    ["opencode", "awt_resume", "tool"], ["opencode", "awt_resume", "mcp"], ["claude", "awt_resume", "tool"], ["claude", "mcp__paseo__awt_resume", "mcp"],
    ["pi", "awt_resume", "other"], ["claude", "mcp__other__awt_resume", "tool"], ["pi", "awt_resume2", "tool"], ["opencode", "awt_find", "tool"], ["claude", "awt_find", "tool"], ["claude", "mcp__other__awt_find", "tool"], ["pi", "awt_find", "mcp"], ["claude", "mcp__paseo__create_agent", "tool"], ["claude", "Bash", "tool"],
  ];
  for (const [provider, name, kind] of no) await r.call("agent.permission.before", ask("agt_a", `${provider}:${name}:${kind}`, { provider, name, kind }));
  assert.deepEqual(r.answered.map((x) => x.requestId), ["claude:mcp__paseo__awt_resume", "pi:awt_resume", "claude:mcp__paseo__awt_find", "pi:awt_find"]);
});


// ---- review findings on the compaction brief (PR #16) ----
const done = { kind: "completed" };
const endTurn = async (r: ReturnType<typeof mk>, t: string, id = "agt_1") => {
  await r.call("agent.turn.before", { agent: agentPayload(id), turnId: t });
  await new Promise((x) => setTimeout(x, 20)); // a state row written in the same millisecond is not newer than the turn
  await r.call("agent.turn.after", { agent: agentPayload(id), turnId: t, outcome: done, timeline: [] });
};
const work = [entry(1, { type: "user_message", text: "fix tokenizer" }), entry(2, { type: "compaction", status: "completed" }), entry(3, { type: "assistant_message", text: "Fixed the tokenizer bug in parsekit; tests pass." })];
const briefPage = (r: ReturnType<typeof mk>) => ({ entries: [...work, entry(4, { type: "user_message", text: r.sent[0].text }), entry(5, { type: "assistant_message", text: "ok" })] });
const states = (r: ReturnType<typeof mk>, dir: string): { scope?: string; now?: string }[] => JSON.parse(r.awt(dir, "list", "state", "--all", "--json"));

test("H1 the compaction turn keeps its stand-in handoff; the brief turn adds neither a handoff nor a nudge", async () => {
  const r = mk({ AWT_COMPACT_BRIEF: "1" }, WS);
  const open = await r.call("agent.open.before", openReq("agt_1"));
  r.pages.set("agt_1", { entries: work });
  await endTurn(r, "t1");
  assert.equal(r.sent.length, 1);
  assert.ok(r.sent[0].text.startsWith(COMPACTED_MARK));
  const after1 = states(r, open.env.AWT_DIR);
  assert.equal(after1.length, 1);
  assert.match(after1[0].now ?? "", /^\[auto\] Fixed the tokenizer bug/);
  r.pages.set("agt_1", briefPage(r));
  await endTurn(r, "t2");
  assert.equal(r.sent.length, 1);
  assert.deepEqual(states(r, open.env.AWT_DIR).map((x) => x.now), after1.map((x) => x.now));
});

test("M2 with AWT_NUDGE=1 neither the compaction turn nor the brief turn sends a nudge", async () => {
  const r = mk({ AWT_COMPACT_BRIEF: "1", AWT_NUDGE: "1" }, WS);
  await r.call("agent.open.before", openReq("agt_1"));
  r.pages.set("agt_1", { entries: work });
  await endTurn(r, "t1");
  r.pages.set("agt_1", briefPage(r));
  await endTurn(r, "t2");
  assert.deepEqual(r.sent.map((x) => x.text.slice(0, COMPACTED_MARK.length)), [COMPACTED_MARK]);
});

test("M4 a failing timeline fetch does not lose the stand-in handoff", async () => {
  const r = mk({ AWT_COMPACT_BRIEF: "1" }, WS);
  const open = await r.call("agent.open.before", openReq("agt_1"));
  r.pages.set("agt_1", { entries: [entry(1, { type: "user_message", text: "x" }), entry(2, { type: "assistant_message", text: "All done here." })] });
  r.failRefetch.n = 1;
  await endTurn(r, "t1");
  assert.match(states(r, open.env.AWT_DIR)[0]?.now ?? "", /^\[auto\] All done here/);
});

test("M4 a refused send of the brief does not lose the stand-in handoff or the nudge, and is retried at the next turn", async () => {
  const r = mk({ AWT_COMPACT_BRIEF: "1" }, WS);
  const open = await r.call("agent.open.before", openReq("agt_1"));
  r.pages.set("agt_1", { entries: work });
  r.sendMode.mode = "fail";
  await endTurn(r, "t1");
  assert.equal(r.sent.length, 0);
  assert.match(states(r, open.env.AWT_DIR)[0]?.now ?? "", /^\[auto\] Fixed/);
  r.sendMode.mode = "ok";
  await endTurn(r, "t2");
  assert.equal(r.sent.length, 1);
  const n = mk({ AWT_COMPACT_BRIEF: "1", AWT_NUDGE: "1" }, WS);
  await n.call("agent.open.before", openReq("agt_1"));
  n.pages.set("agt_1", { entries: work });
  await endTurn(n, "t1"); // brief sent, so no nudge
  assert.equal(n.sent.length, 1);
});

test("M4 a brief that hangs ends at the deadline and the turn still ends", async () => {
  const r = mk({ AWT_COMPACT_BRIEF: "1" }, WS);
  const open = await r.call("agent.open.before", openReq("agt_1")); // opens under the rig's long deadline: a loaded run cannot cut the open short
  assert.ok(open.env?.AWT_DIR, "the open hook gave no node");
  r.env.AWT_TIMEOUT_MS = r.env.AWT_HOOK_MS = "6000";
  r.restart();
  r.pages.set("agt_1", { entries: work });
  r.sendMode.mode = "hang";
  const t0 = Date.now();
  await endTurn(r, "t1");
  assert.ok(Date.now() - t0 < 25000, `took ${Date.now() - t0} ms`);
  assert.ok(r.logs.some((l) => /exceeded/.test(l)), r.logs.join("\n"));
  assert.match(states(r, open.env.AWT_DIR)[0]?.now ?? "", /^\[auto\]/);
});

test("M5 the tail asked for is wide enough for a compaction early in a long turn", async () => {
  const r = mk({ AWT_COMPACT_BRIEF: "1" }, WS);
  await r.call("agent.open.before", openReq("agt_1"));
  const long = [entry(1, { type: "user_message", text: "go" }), entry(2, { type: "compaction", status: "completed" }), ...Array.from({ length: 400 }, (_, i) => entry(3 + i, { type: "assistant_message", text: `step ${i}` }))];
  r.pages.set("agt_1", { entries: long });
  await endTurn(r, "t1");
  assert.equal(r.sent.length, 1);
  // The compaction/stand-in read is wide; the detect scan (phase 3) has its own 200-item tail.
  assert.ok(r.refetchOpts.every((o) => o.direction === "tail") && r.refetchOpts.some((o) => Number(o.limit) >= 300), JSON.stringify(r.refetchOpts));
});

test("H2 no brief when an error row follows the compaction (pi: Nothing to compact)", async () => {
  for (const err of [{ type: "assistant_message", text: "[Error] Nothing to compact (session too small)" }, { type: "error", message: "Nothing to compact" }]) {
    const r = mk({ AWT_COMPACT_BRIEF: "1" }, WS);
    await r.call("agent.open.before", openReq("agt_1"));
    r.pages.set("agt_1", { entries: [entry(1, { type: "user_message", text: "/compact" }), entry(2, { type: "compaction", status: "loading" }), entry(3, err), entry(4, { type: "compaction", status: "completed" })] });
    await endTurn(r, "t1");
    assert.deepEqual(r.sent, []);
  }
});

test("the default config never sends a message into a chat: no brief after a compaction, no nudge", async () => {
  const r = mk({}, WS);
  await r.call("agent.open.before", openReq("agt_1"));
  r.pages.set("agt_1", compactedPage({ type: "assistant_message", text: "done" }));
  for (const t of ["t1", "t2", "t3"]) await endTurn(r, t);
  assert.deepEqual(r.sent, []);
});

test("M3 AWT_COMPACT_BRIEF=0 sends no brief; the stand-in handoff still runs", async () => {
  const r = mk({ AWT_COMPACT_BRIEF: "0" }, WS);
  const open = await r.call("agent.open.before", openReq("agt_1"));
  r.pages.set("agt_1", { entries: work });
  await endTurn(r, "t1");
  assert.deepEqual(r.sent, []);
  assert.match(states(r, open.env.AWT_DIR)[0]?.now ?? "", /^\[auto\] Fixed/);
});

test("L1 a compaction with a lower seq than one seen before (timeline reset) still gets its brief", async () => {
  const r = mk({ AWT_COMPACT_BRIEF: "1", AWT_AUTO_HANDOFF: "0" }, WS);
  await r.call("agent.open.before", openReq("agt_1"));
  r.pages.set("agt_1", { entries: [entry(50, { type: "user_message", text: "a" }), entry(51, { type: "compaction", status: "completed" })] });
  await endTurn(r, "t1");
  r.pages.set("agt_1", { entries: [entry(1, { type: "user_message", text: "b" }), entry(2, { type: "compaction", status: "completed" })] });
  await endTurn(r, "t2");
  assert.equal(r.sent.length, 2);
});

test("L2 two turn ends at once send one brief", async () => {
  const r = mk({ AWT_COMPACT_BRIEF: "1", AWT_AUTO_HANDOFF: "0" }, WS);
  await r.call("agent.open.before", openReq("agt_1"));
  r.pages.set("agt_1", { entries: work });
  const end = (t: string) => r.call("agent.turn.after", { agent: agentPayload("agt_1"), turnId: t, outcome: done, timeline: [] });
  await Promise.all([end("a"), end("b")]);
  assert.equal(r.sent.length, 1);
});
