import assert from "node:assert/strict";
import { test, afterEach } from "node:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentPayload, AWT, openReq, rig, type Rig } from "./harness.js";

const rigs: Rig[] = [];
const mk = (...a: Parameters<typeof rig>) => {
  const r = rig(...a);
  rigs.push(r);
  return r;
};
afterEach(() => rigs.splice(0).forEach((r) => r.cleanup()));
const WS = { wks_1: { name: "main", directory: "/tmp/parsekit", projectId: "prj_1" } };
const completed = { kind: "completed" };
const WORKSPACE = { id: "wks_1", projectId: "prj_1", cwd: "/tmp/parsekit", name: "main", archivedAt: null };

/** An awt that is slow while the flag file exists (SECS seconds per call) and the real one otherwise. */
function slowAwt(secs: number, once = false) {
  const tmp = mkdtempSync(join(tmpdir(), "awtturn-"));
  const flag = join(tmp, "slow");
  const bin = join(tmp, "awt");
  // `once`: only the first call after `slow()` is slow; the flag is consumed.
  writeFileSync(bin, `#!/bin/sh\n[ -e "${flag}" ] && { ${once ? `rm -f "${flag}"; ` : ""}sleep ${secs}; }\nexec "${AWT}" "$@"\n`);
  chmodSync(bin, 0o755);
  return { bin, slow: () => writeFileSync(flag, ""), fast: () => existsSync(flag) && unlinkSync(flag), taken: () => !existsSync(flag) };
}

const timed = async <T>(p: Promise<T>): Promise<[T, number]> => {
  const t0 = Date.now();
  const v = await p;
  return [v, Date.now() - t0];
};

test("C43 with a slow awt every after-hook and permission.before return at once; the work lands, in order, once awt is quick again", async () => {
  const s = slowAwt(3);
  const r = mk({ AWT_BIN: s.bin, AWT_TIMEOUT_MS: "20000", AWT_HOOK_MS: "20000" }, WS); // a long hook deadline: the setup open must get its AWT_DIR on a cold Mac
  const open = await r.call("agent.open.before", openReq("agt_1"));
  const dir = open.env.AWT_DIR as string;
  s.slow();
  const agent = agentPayload("agt_1");
  const mine = { id: "perm-1", provider: "claude", name: "Write", kind: "tool", detail: { type: "write", filePath: join(dir, "notes.md"), content: "x" } };
  const calls: [string, unknown][] = [
    ["agent.turn.after", { agent, turnId: "t1", outcome: completed, timeline: [] }],
    ["agent.create.after", { agent: agentPayload("agt_2") }],
    ["agent.archive.after", { agent: agentPayload("agt_2") }],
    ["workspace.create.after", { workspace: WORKSPACE }],
    ["workspace.archive.after", { workspace: WORKSPACE }],
    ["agent.permission.before", { agent, request: mine }],
    ["agent.permission.after", { agent, requestId: "perm-1", resolution: { behavior: "allow" } }],
  ];
  r.said.set("agt_1", ["Fixed the tokenizer."]);
  await r.callNow("agent.turn.before", { agent, turnId: "t1" });
  r.awt(dir, "note", "agent note");
  for (const [name, payload] of calls) {
    const [, ms] = await timed(r.callNow(name, payload));
    assert.ok(ms < 400, `${name} took ${ms} ms with a slow awt`);
  }
  assert.deepEqual(r.answered.map((a) => a.requestId), ["perm-1"], "the plugin's own answer is not behind an awt call");
  assert.equal(r.appended.length, 0, "nothing has landed yet: the work is queued behind the slow awt");
  s.fast();
  await r.settled();
  const st = r.rows(dir, "state");
  assert.equal(st.length, 1);
  assert.equal(st[0].scope, "auto");
  assert.equal(r.appended.length, 1, r.logs.join("\n"));
  const rec = r.appended[0].item;
  assert.equal(rec.id, "awt-receipt.t1");
  assert.equal(rec.data.auto, true, "the receipt counts the stand-in handoff written just before it");
  assert.equal(rec.data.counts.state, 1);
  assert.equal(rec.data.counts.note, 1);
  assert.ok(r.nodes().some((n) => n.key === "paseo:workspace/wks_1"));
});

test("C44 a resume burst: 16 agents' creates and turns at once with a slow awt, every hook returns in under 1.5 s; the work lands once awt is quick", async () => {
  const s = slowAwt(3);
  const r = mk({ AWT_BIN: s.bin, AWT_TIMEOUT_MS: "20000", AWT_HOOK_MS: "20000", AWT_DETACH_MS: "60000" }, WS);
  const ids = Array.from({ length: 16 }, (_, i) => `agt_${i}`);
  const dirs = new Map<string, string>();
  for (const id of ids.slice(0, 8)) dirs.set(id, (await r.call("agent.open.before", openReq(id))).env.AWT_DIR); // 8 known agents; the other 8 have no node yet
  s.slow();
  const max = new Map<string, number>();
  const run = async (name: string, payload: unknown) => {
    const [, ms] = await timed(r.callNow(name, payload));
    max.set(name, Math.max(max.get(name) ?? 0, ms));
  };
  await Promise.all(ids.map(async (id) => {
    const agent = agentPayload(id);
    r.said.set(id, [`done ${id}`]);
    await run("agent.turn.before", { agent, turnId: "t1" });
    await Promise.all([
      run("agent.create.after", { agent }),
      run("agent.turn.after", { agent, turnId: "t1", outcome: completed, timeline: [] }),
      run("agent.permission.before", { agent, request: { id: `p-${id}`, provider: "claude", name: "Bash", kind: "tool", detail: { type: "shell", command: "ls" } } }),
      run("agent.permission.after", { agent, requestId: `p-${id}`, resolution: { behavior: "allow" } }),
    ]);
  }));
  console.log("C44 max hook ms: " + [...max].map(([k, v]) => `${k}=${v}`).join(" "));
  for (const [name, ms] of max) assert.ok(ms < 1500, `${name} took ${ms} ms in the burst`);
  s.fast();
  await r.settled();
  for (const [id, dir] of dirs) assert.equal(r.rows(dir, "state").length, 1, `${id}: ${r.logs.join("\n")}`);
  assert.equal(r.nodes().filter((n) => n.kind === "agent").length, 16);
});

test("C43 a turn handed in behind a slow earlier turn waits for it: the receipts land in turn order", async () => {
  // Turn 1's job is slow (its first awt call takes 3 s); turn 2 is handed in at once. Jobs run one after the other per agent, so turn 2's quick
  // job must not overtake turn 1's. (The old inline hooks were ordered because each hook awaited its work, so this cannot fail on 55f3d93 without
  // the lane: it guards the lane itself, which is new.)
  const s = slowAwt(3, true);
  const r = mk({ AWT_BIN: s.bin, AWT_TIMEOUT_MS: "20000", AWT_HOOK_MS: "20000" }, WS);
  const dir = (await r.call("agent.open.before", openReq("agt_1"))).env.AWT_DIR as string;
  const agent = agentPayload("agt_1");
  r.said.set("agt_1", ["reply"]);
  await r.callNow("agent.turn.before", { agent, turnId: "t1" });
  r.awt(dir, "note", "note 1");
  s.slow();
  await r.callNow("agent.turn.after", { agent, turnId: "t1", outcome: completed, timeline: [] });
  await r.callNow("agent.turn.before", { agent, turnId: "t2" });
  r.awt(dir, "note", "note 2");
  await r.callNow("agent.turn.after", { agent, turnId: "t2", outcome: completed, timeline: [] });
  assert.equal(r.appended.length, 0, "turn 2's job did not run ahead of turn 1's");
  await r.settled();
  assert.deepEqual(r.appended.map((a) => a.item.id), ["awt-receipt.t1", "awt-receipt.t2"]);
});

test("C45 a resend warning is not queued behind the agent's earlier jobs", async () => {
  // The agent's lane is busy with a slow turn job (3 s). The permission request's detect step has its own lane, so the warning lands while it is
  // still busy; behind the lane (55f3d93) it landed only after the 3 s.
  const s = slowAwt(3, true);
  const r = mk({ AWT_BIN: s.bin, AWT_TIMEOUT_MS: "20000", AWT_HOOK_MS: "20000" }, WS);
  const dir = (await r.call("agent.open.before", openReq("agt_1"))).env.AWT_DIR as string;
  const agent = agentPayload("agt_1");
  const cmd = "gh pr comment 12 --body-file b.md";
  const ask = (id: string) => ({ agent, request: { id, provider: "claude", name: "Bash", kind: "tool", title: cmd, detail: { type: "shell", command: cmd, cwd: "/tmp/parsekit" } } });
  await r.call("agent.permission.before", ask("perm-1"));
  r.items.set("agt_1", [{ type: "tool_call", id: "i-c1", callId: "c1", name: "Bash", status: "completed", error: null, detail: { type: "shell", command: cmd, cwd: "/tmp/parsekit", exitCode: 0 } }]);
  await r.call("agent.turn.before", { agent, turnId: "t1" });
  await r.call("agent.turn.after", { agent, turnId: "t1", outcome: completed, timeline: [] }); // the first send is now settled
  r.appended.length = 0;
  await r.callNow("agent.turn.before", { agent, turnId: "t2" });
  s.slow();
  await r.callNow("agent.turn.after", { agent, turnId: "t2", outcome: completed, timeline: [] }); // its job holds the lane for 3 s
  while (!s.taken()) await new Promise((x) => setTimeout(x, 20)); // the turn job's awt call has begun its 3 s; the request comes in behind it
  await r.callNow("agent.permission.before", ask("perm-2"));
  const t0 = Date.now();
  while (!r.appended.some((a) => a.item.kind === "awt-resend") && Date.now() - t0 < 2000) await new Promise((x) => setTimeout(x, 50));
  assert.ok(r.appended.some((a) => a.item.kind === "awt-resend"), "the resend note landed within 2 s, while the turn job still holds the lane: " + r.logs.join("\n"));
  await r.settled();
  assert.ok(dir);
});

test("C46 a job that runs out of time sends no late compaction brief", async () => {
  // AWT_COMPACT_BRIEF=1; the first awt call of the turn job hangs (60 s) past AWT_DETACH_MS (1.5 s). The job is dropped; its leftover code must not
  // go on to read the brief and send it (55f3d93: the nested `within` had a signal of its own, so the brief went out late).
  const s = slowAwt(60, true);
  const r = mk({ AWT_BIN: s.bin, AWT_TIMEOUT_MS: "20000", AWT_HOOK_MS: "20000", AWT_DETACH_MS: "1500", AWT_COMPACT_BRIEF: "1" }, WS);
  const dir = (await r.call("agent.open.before", openReq("agt_1"))).env.AWT_DIR as string;
  const agent = agentPayload("agt_1");
  r.awt(dir, "note", "before compact");
  const e = (seq: number, item: Record<string, unknown>) => ({ provider: "claude", item, seqStart: seq, seqEnd: seq });
  r.pages.set("agt_1", { entries: [e(1, { type: "user_message", text: "/compact" }), e(2, { type: "compaction", status: "completed", trigger: "manual" }), e(3, { type: "assistant_message", text: "done" })] });
  await r.callNow("agent.turn.before", { agent, turnId: "t1" });
  s.slow();
  await r.callNow("agent.turn.after", { agent, turnId: "t1", outcome: completed, timeline: [] });
  await r.settled();
  await new Promise((x) => setTimeout(x, 1500)); // what a zombie would still do
  assert.ok(r.logs.some((l) => l.includes("agent.turn.after exceeded 1500 ms")), r.logs.join("\n"));
  assert.deepEqual(r.sent, [], "no brief after the job's deadline");
});

test("C47 the pipe's turn row carries the time the turn ended, not the time its job ran", async () => {
  const s = slowAwt(3, true);
  const r = mk({ AWT_BIN: s.bin, AWT_TIMEOUT_MS: "20000", AWT_HOOK_MS: "20000", AWT_PIPE: "1" }, WS);
  await r.call("agent.open.before", openReq("agt_1"));
  const agent = agentPayload("agt_1");
  await r.callNow("agent.turn.before", { agent, turnId: "t1" });
  s.slow();
  await r.callNow("agent.turn.after", { agent, turnId: "t1", outcome: completed, timeline: [] }); // its job takes 3 s
  await r.callNow("agent.turn.before", { agent, turnId: "t2" });
  await r.callNow("agent.turn.after", { agent, turnId: "t2", outcome: completed, timeline: [] }); // queued behind turn 1's job
  const hookEnd = Date.now();
  await r.settled();
  await r.idle();
  const dir = join(r.store, "log", "paseo");
  const rows = readFileSync(join(dir, "agt_1.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).raw).filter((x) => x.event === "turn");
  const t2 = rows.find((x) => x.turnId === "t2");
  assert.ok(t2, JSON.stringify(rows));
  assert.ok(Date.parse(t2.endedAt) <= hookEnd, `endedAt ${t2.endedAt} is after the hook returned (${new Date(hookEnd).toISOString()})`);
});

test("C43 a job that outlives AWT_DETACH_MS is dropped with a log line; the agent's next job still runs", async () => {
  // The first awt call of turn 1's job hangs (60 s); every later call is quick. Turn 2 is handed in at once, behind it in the same lane.
  const s = slowAwt(60, true);
  const r = mk({ AWT_BIN: s.bin, AWT_TIMEOUT_MS: "20000", AWT_HOOK_MS: "20000", AWT_DETACH_MS: "12000", AWT_RECEIPT: "0" }, WS);
  const open = await r.call("agent.open.before", openReq("agt_1"));
  const dir = open.env.AWT_DIR as string;
  const agent = agentPayload("agt_1");
  r.said.set("agt_1", ["first"]);
  await r.callNow("agent.turn.before", { agent, turnId: "t1" });
  s.slow();
  const [, ms] = await timed(r.callNow("agent.turn.after", { agent, turnId: "t1", outcome: completed, timeline: [] }));
  assert.ok(ms < 500, `turn.after took ${ms} ms`);
  r.said.set("agt_1", ["first", "second"]);
  await r.callNow("agent.turn.before", { agent, turnId: "t2" });
  await r.callNow("agent.turn.after", { agent, turnId: "t2", outcome: completed, timeline: [] });
  await r.settled();
  assert.ok(r.logs.some((l) => l.includes("agent.turn.after exceeded 12000 ms")), r.logs.join("\n"));
  const st = r.rows(dir, "state");
  assert.equal(st.length, 1, "turn 1's job was dropped and wrote nothing; turn 2's job ran after it");
  assert.match(st[0].now, /second$/);
});
