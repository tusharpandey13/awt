import assert from "node:assert/strict";
import { test, afterEach } from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AWT, agentPayload, openReq, rig, type Rig } from "./harness.js";

const rigs: Rig[] = [];
const mk = (...a: Parameters<typeof rig>) => {
  const r = rig(...a);
  rigs.push(r);
  return r;
};
afterEach(() => rigs.splice(0).forEach((r) => r.cleanup()));
const WS = {
  wks_1: { name: "main", directory: "/tmp/parsekit", projectId: "prj_1" },
  wks_2: { name: "other", directory: "/tmp/parsekit-2", projectId: "prj_1" },
};
/** The labels of an enrolled seat: ens.state=awt, a seat lineage and a seat role. */
const seat = (role = "backend:G3", extra: Record<string, string> = {}) => ({ "ens.role": role, "ens.state": "awt", "ens/lineage": "G3.SEAT/r1", ...extra });
const dirOf = async (r: Rig, id: string, labels: Record<string, string>, workspaceId = "wks_1") => (await r.call("agent.open.before", openReq(id, { labels, workspaceId }))).env.AWT_DIR as string;
const archive = (r: Rig, id: string) => r.call("agent.archive.after", { agent: agentPayload(id), archivedAt: "2026-12-22T00:00:00Z" });
const fail = async (r: Rig, id: string) => {
  await r.call("agent.turn.before", { agent: agentPayload(id), turnId: "t1" });
  await r.call("agent.turn.after", { agent: agentPayload(id), turnId: "t1", outcome: { kind: "failed", error: { code: "boom", message: "x" } }, timeline: [] });
};
const agentNodes = (r: Rig) => r.nodes().filter((n: any) => n.kind === "agent");
/** A stand-in for the awt binary: logs each call's arguments, then runs the real one (or, with `old`, refuses --role/--parent like a CLI from before roles). */
const wrapper = (log: string, old = false) => {
  const p = join(mkdtempSync(join(tmpdir(), "awtwrap-")), "awt");
  writeFileSync(p, `#!/bin/sh\necho "$@" >> '${log}'\n${old ? `case " $* " in *" --role "*|*" --parent "*) echo "awt: error: unrecognized arguments: --role" >&2; exit 2;; esac\n` : ""}exec '${AWT}' "$@"\n`);
  chmodSync(p, 0o755);
  return p;
};

test("S1 a new seat with the same role opens onto the node of an archived one", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  const node = r.nodes().find((n: any) => n.key === "paseo:agent/seat_1");
  assert.equal(node.role, "backend:G3");
  r.awt(first, "note", "--open", "work", "finish the parser");
  await archive(r, "seat_1");
  const second = await dirOf(r, "seat_2", seat());
  assert.equal(second, first);
  assert.match(r.awt(second, "resume"), /## Open \(1\)[\s\S]*work: finish the parser/);
  assert.equal(r.rows(second, "status").at(-1).status, "active");
  assert.ok(r.rows(second, "note").some((n: any) => String(n.text).includes("seat_2")));
  assert.equal(agentNodes(r).length, 1, "no second node");
});

test("S2 the takeover survives a plugin restart", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  await archive(r, "seat_1");
  await dirOf(r, "seat_2", seat());
  r.restart();
  const again = await dirOf(r, "seat_2", seat());
  assert.equal(again, first);
  assert.equal(agentNodes(r).length, 1);
});

test("S3 a different role gets a node of its own", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  await archive(r, "seat_1");
  const other = await dirOf(r, "seat_2", seat("leader:platform"));
  assert.notEqual(other, first);
  assert.equal(r.nodes().find((n: any) => n.key === "paseo:agent/seat_2").role, "leader:platform");
});

test("S4 a live agent's node is never taken over", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  const second = await dirOf(r, "seat_2", seat());
  assert.notEqual(second, first);
});

test("S5 a failed turn is not proof of loss: only a lead's ens.replaces for the current holder takes the node", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  await fail(r, "seat_1");
  assert.notEqual(await dirOf(r, "seat_2", seat()), first, "no ens.replaces: a failed turn alone leaves the node alone");
  assert.equal(await dirOf(r, "seat_3", seat("backend:G3", { "ens.replaces": "seat_1" })), first);
});

test("S6 ens.replaces names the node, and is refused when the roles differ", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  await archive(r, "seat_1");
  const refused = await dirOf(r, "seat_2", seat("leader:platform", { "ens.replaces": "seat_1" }));
  assert.notEqual(refused, first);
  assert.ok(r.logs.some((l: string) => /may not take over/.test(l)), JSON.stringify(r.logs));
  const noRole = await dirOf(r, "seat_3", { "ens.replaces": "seat_1" });
  assert.notEqual(noRole, first);
  assert.equal(await dirOf(r, "seat_4", seat("backend:G3", { "ens.replaces": "seat_1" })), first);
});

test("S7 a subagent records its parent on the node only when it is a seat", async () => {
  const r = mk({}, WS);
  await dirOf(r, "seat_1", seat());
  await dirOf(r, "seat_2", seat("worker:W1", { "paseo.parent-agent-id": "seat_1" }));
  assert.equal(r.nodes().find((n: any) => n.key === "paseo:agent/seat_2").parent, "paseo:agent/seat_1");
  await r.call("agent.open.before", openReq("kid_1", { labels: { "paseo.parent-agent-id": "seat_1" } }));
  assert.equal(r.nodes().find((n: any) => n.key === "paseo:agent/kid_1").parent ?? null, null);
});

test("H1 a stale failed mark on the first holder does not let a third agent take a live replacement's node", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  await fail(r, "seat_1");
  assert.equal(await dirOf(r, "seat_2", seat("backend:G3", { "ens.replaces": "seat_1" })), first, "the lead's replace of the failed seat works");
  const third = await dirOf(r, "seat_3", seat());
  assert.notEqual(third, first, "seat_2 is live and holds the node; seat_3 must not take it");
  const fourth = await dirOf(r, "seat_4", seat("backend:G3", { "ens.replaces": "seat_1" }));
  assert.notEqual(fourth, first, "seat_1 no longer holds the node, so naming it again is refused");
  assert.ok(r.logs.some((l: string) => /no longer holds/.test(l)), JSON.stringify(r.logs));
});

test("N1 archiving a former holder leaves the live replacement's node active and held by it", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  await fail(r, "seat_1");
  assert.equal(await dirOf(r, "seat_2", seat("backend:G3", { "ens.replaces": "seat_1" })), first);
  await archive(r, "seat_1");
  assert.equal(r.rows(first, "status").at(-1).status, "active", "the node stays live");
  const third = await dirOf(r, "seat_3", seat());
  assert.notEqual(third, first, "seat_3 must not take seat_2's live node");
  assert.equal(r.rows(first, "status").at(-1).status, "active");
});

test("H1b an agent that ran awt status done on itself while live is not gone", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  r.awt(first, "--by", "seat_1", "status", "done");
  assert.notEqual(await dirOf(r, "seat_2", seat()), first);
});

test("H1c a takeover cut short after the ref (status still done) does not make the node adoptable again", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  await archive(r, "seat_1");
  r.awt(first, "--by", "paseo-plugin", "ref", "paseo:agent/seat_2", "--title", "half done takeover");
  assert.notEqual(await dirOf(r, "seat_3", seat()), first);
});

test("H2 only an enrolled seat with a seat role replaces; a bare ens.role behaves as before", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "back_1", { "ens.role": "backend" });
  assert.equal(r.nodes().find((n: any) => n.key === "paseo:agent/back_1").role ?? null, null, "no role recorded for a bare ens.role");
  await archive(r, "back_1");
  assert.notEqual(await dirOf(r, "back_2", { "ens.role": "backend" }), first, "bare role, no ens.state");
  assert.notEqual(await dirOf(r, "back_3", { "ens.role": "backend", "ens.state": "awt", "ens/lineage": "G3.SEAT/r1" }), first, "enrolled but a bare role");
  const s1 = await dirOf(r, "seat_1", seat());
  await archive(r, "seat_1");
  assert.notEqual(await dirOf(r, "seat_2", { "ens.role": "backend:G3", "ens/lineage": "G3.SEAT/r1" }), s1, "seat role but not enrolled");
  assert.notEqual(await dirOf(r, "seat_3", { "ens.role": "backend:G3", "ens.state": "awt" }), s1, "enrolled but no lineage");
  assert.notEqual(await dirOf(r, "seat_4", { "ens.role": "backend:G3", "ens.state": "other", "ens/lineage": "G3.SEAT/r1" }), s1, "ens.state is not awt");
  assert.equal(await dirOf(r, "seat_5", seat()), s1, "the enrolled seat still replaces");
});

test("H3 an open scans the tree once and runs no awt per role node", async () => {
  const log = join(mkdtempSync(join(tmpdir(), "awtlog-")), "calls.log");
  const r = mk({ AWT_BIN: wrapper(log) }, WS);
  for (let i = 0; i < 6; i++) await dirOf(r, `seat_${i}`, seat(`backend:G${i}`));
  await archive(r, "seat_3");
  writeFileSync(log, "");
  await dirOf(r, "seat_new", seat("backend:G3"));
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  const scans = calls.filter((c) => / list nodes /.test(` ${c} `));
  assert.ok(scans.length <= 1, `at most one tree scan per open (the role index usually needs none): ${calls.join(" | ")}`);
  assert.equal(calls.filter((c) => / list refs/.test(` ${c}`)).length, 0, "no `list refs` per node");
  assert.ok(calls.length <= 8,`a takeover is a scan plus a ref, a status and a note: ${calls.join(" | ")}`);
});

test("M1 two agents with the same role opening together: one takes the node, the other gets its own", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  await archive(r, "seat_1");
  const [a, b] = await Promise.all([dirOf(r, "seat_2", seat(), "wks_1"), dirOf(r, "seat_3", seat(), "wks_2")]);
  assert.equal([a, b].filter((d) => d === first).length, 1, `exactly one takes ${first}: ${a} ${b}`);
  assert.notEqual(a, b);
  const holders = r.nodes().find((n: any) => n.path && n.key === "paseo:agent/seat_1").holders;
  assert.equal(holders.length, 2, "the first holder and one replacement");
});

test("M1b a retry by the same agent after a half-finished takeover completes it; a different agent is refused", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  await archive(r, "seat_1");
  const claims = join(first, ".awt", "claims");
  // seat_2 crashed after taking the claim, before its ref.
  const name = `takeover-${createHash("sha1").update("seat_1").digest("hex").slice(0, 16)}`;
  mkdirSync(join(claims, name), { recursive: true });
  writeFileSync(join(claims, name, "by"), "seat_2");
  assert.notEqual(await dirOf(r, "seat_3", seat()), first, "another agent cannot pass the claim");
  assert.ok(r.logs.some((l: string) => /lost the takeover/.test(l)), JSON.stringify(r.logs));
  assert.equal(await dirOf(r, "seat_2", seat()), first, "the claimant itself finishes it");
  assert.ok(r.rows(first, "ref").some((x: any) => x.target === "paseo:agent/seat_2" && x.by === "paseo-plugin"));
});

test("M2 a ref a stranger wrote on a role node does not steer an agent onto it", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  r.awt(first, "--by", "mallory", "ref", "paseo:agent/victim", "--title", "forged holder");
  const victim = await dirOf(r, "victim", {});
  assert.notEqual(victim, first);
  r.restart();
  assert.equal(await dirOf(r, "victim", {}), victim, "and it keeps its own node after a restart");
});

test("M3 an awt CLI from before roles: the node is still made, without a role, and the log says to install the CLI first", async () => {
  const log = join(mkdtempSync(join(tmpdir(), "awtlog-")), "calls.log");
  const r = mk({ AWT_BIN: wrapper(log, true) }, WS);
  const dir = await dirOf(r, "seat_1", seat());
  assert.ok(existsSync(dir));
  assert.equal(r.nodes().find((n: any) => n.key === "paseo:agent/seat_1").role ?? null, null);
  assert.ok(r.logs.some((l: string) => /too old.*install the new CLI first|install the new CLI first/.test(l)), JSON.stringify(r.logs));
});

test("S8 ens.replaces naming a node whose holder is live is refused", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  assert.notEqual(await dirOf(r, "seat_2", seat("backend:G3", { "ens.replaces": "seat_1" })), first);
  assert.ok(r.logs.some((l: string) => /still live/.test(l)), JSON.stringify(r.logs));
});

test("S9 with several gone nodes of one role, the one with the newest state wins", async () => {
  const r = mk({}, WS);
  const a = await dirOf(r, "seat_a", seat());
  const b = await dirOf(r, "seat_b", seat()); // seat_a is live, so seat_b has its own node, with the same role
  assert.notEqual(a, b);
  r.awt(a, "state", "--now", "older", "--next", "x");
  r.awt(b, "state", "--now", "newer", "--next", "y");
  await archive(r, "seat_b");
  await archive(r, "seat_a");
  const newest = r.nodes().filter((n: any) => n.role === "backend:G3").sort((x: any, y: any) => String(y.state_ts).localeCompare(String(x.state_ts)))[0];
  assert.equal(await dirOf(r, "seat_c", seat()), join(r.root, newest.path), "the node with the newest state is taken");
  assert.equal(r.nodes().filter((n: any) => n.kind === "agent").length, 2, "no third node");
});

const claimName = (id: string) => `takeover-${createHash("sha1").update(id).digest("hex").slice(0, 16)}`;

test("F1a an archive that meets a takeover's claim leaves the node alone; without a claim it closes and clears its claim", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  // A takeover of seat_1 is between its claim and its ref: the archive's holder check must not be acted on.
  const claim = join(first, ".awt", "claims", claimName("seat_1"));
  mkdirSync(claim, { recursive: true });
  writeFileSync(join(claim, "by"), "seat_2");
  await archive(r, "seat_1");
  assert.ok(!["done", "paused"].includes(r.rows(first, "status").at(-1)?.status), "the node stays live while a takeover holds the claim");
  assert.ok(r.logs.some((l: string) => /takeover holds or held the claim/.test(l)), JSON.stringify(r.logs));
  assert.ok(existsSync(claim), "the takeover's claim is not the archive's to remove");
  // No takeover: the current holder's archive still closes the node, and its claim is gone so a later explicit replacement works.
  const r2 = mk({}, WS);
  const node = await dirOf(r2, "seat_1", seat());
  await archive(r2, "seat_1");
  assert.equal(r2.rows(node, "status").at(-1).status, "done");
  assert.ok(!existsSync(join(node, ".awt", "claims", claimName("seat_1"))), "the archive's claim is released");
  assert.equal(await dirOf(r2, "seat_2", seat("backend:G3", { "ens.replaces": "seat_1" })), node);
});

test("F1b archiving the current holder after a takeover closes the node", async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  await fail(r, "seat_1");
  assert.equal(await dirOf(r, "seat_2", seat("backend:G3", { "ens.replaces": "seat_1" })), first);
  await archive(r, "seat_2");
  assert.equal(r.rows(first, "status").at(-1).status, "done");
});

test("F1c a failed node scan on archive leaves the node untouched and logs it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "awtscan-"));
  const flag = join(dir, "fail-scan");
  const bin = join(dir, "awt");
  writeFileSync(bin, `#!/bin/sh\nif [ -e '${flag}' ]; then case " $* " in *" list nodes "*) echo "scan failed" >&2; exit 1;; esac; fi\nexec '${AWT}' "$@"\n`);
  chmodSync(bin, 0o755);
  const r = mk({ AWT_BIN: bin }, WS);
  const first = await dirOf(r, "seat_1", seat());
  writeFileSync(flag, "");
  await archive(r, "seat_1");
  assert.ok(!["done", "paused"].includes(r.rows(first, "status").at(-1)?.status), "a holder that cannot be read leaves the node alone");
  assert.ok(r.logs.some((l: string) => /scan failed, so its holder is unknown/.test(l)), JSON.stringify(r.logs));
});

/** A stand-in awt that waits while `<dir>/block` exists before running a call whose arguments contain ` <sub> `. */
const gated = (sub: string, after = false) => {
  const dir = mkdtempSync(join(tmpdir(), "awtgate-"));
  const flag = join(dir, "block");
  const bin = join(dir, "awt");
  const wait = `while [ -e '${flag}' ]; do sleep 0.1; done`;
  writeFileSync(bin, after
    ? `#!/bin/sh\ncase " $* " in *" ${sub} "*) '${AWT}' "$@"; rc=$?; ${wait}; exit $rc;; esac\nexec '${AWT}' "$@"\n` // the call lands first, then it is held
    : `#!/bin/sh\ncase " $* " in *" ${sub} "*) ${wait};; esac\nexec '${AWT}' "$@"\n`);
  chmodSync(bin, 0o755);
  return { bin, flag };
};
const until = async (what: string, ok: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((res) => setTimeout(res, 50));
  }
};

test("F1a2 a real takeover racing a real archive: the takeover claims first, the archive leaves the node to the replacement", { timeout: 30000 }, async () => {
  const g = gated("ref");
  const r = mk({ AWT_BIN: g.bin, AWT_HOOK_MS: "20000", AWT_TIMEOUT_MS: "20000" }, WS); // R5-5: a slow runner must not push the open past the hook deadline
  const first = await dirOf(r, "seat_1", seat());
  await fail(r, "seat_1");
  writeFileSync(g.flag, ""); // the takeover stops at its ref, holding its claim
  const open = r.callNow("agent.open.before", openReq("seat_2", { labels: seat("backend:G3", { "ens.replaces": "seat_1" }), workspaceId: "wks_1" }));
  await until("the takeover's claim", () => existsSync(join(first, ".awt", "claims", claimName("seat_1"))));
  void r.callNow("agent.archive.after", { agent: agentPayload("seat_1"), archivedAt: "2026-12-22T00:00:00Z" });
  await until("the archive to meet the claim", () => r.logs.some((l: string) => /takeover holds or held the claim/.test(l)));
  rmSync(g.flag);
  assert.equal(((await open) as any).env.AWT_DIR, first);
  await r.settled();
  assert.equal(r.rows(first, "status").at(-1).status, "active", "the replacement's node is not closed by the former holder's archive");
  // R5-5: "last is active" also holds if the archive closed the node and the takeover reopened it; no close by the plugin may appear at all.
  const closes = r.rows(first, "status").filter((s: any) => ["done", "paused"].includes(s.status) && s.by === "paseo-plugin");
  assert.equal(closes.length, 0, `the archive wrote no close: ${JSON.stringify(closes)}`);
});

test("R4-1 a takeover that meets a live archive's claim waits for it and still carries the node over", { timeout: 30000 }, async () => {
  const g = gated("status", true);
  const r = mk({ AWT_BIN: g.bin, AWT_HOOK_MS: "20000", AWT_TIMEOUT_MS: "20000" }, WS); // a slow runner must not push the open past the hook deadline
  const first = await dirOf(r, "seat_1", seat());
  writeFileSync(g.flag, ""); // the archive's `status done` lands, then it is held before it releases its claim: the holder reads as gone, the claim is still there
  void r.callNow("agent.archive.after", { agent: agentPayload("seat_1"), archivedAt: "2026-12-22T00:00:00Z" });
  await until("the archive's status to land", () => r.rows(first, "status").at(-1)?.status === "done");
  assert.ok(existsSync(join(first, ".awt", "claims", claimName("seat_1"))), "the archive still holds its claim");
  const open = r.callNow("agent.open.before", openReq("seat_2", { labels: seat("backend:G3", { "ens.replaces": "seat_1" }), workspaceId: "wks_1" }));
  setTimeout(() => rmSync(g.flag), 800);
  assert.equal(((await open) as any).env.AWT_DIR, first, `the seat's node is carried over, not a fresh one: ${JSON.stringify(r.logs)}`);
  await r.settled();
  assert.equal(agentNodes(r).length, 1);
  assert.equal(r.rows(first, "status").at(-1).status, "active");
});

test("R4-2 a stale claim left by a dead archive does not block the seat", { timeout: 30000 }, async () => {
  const r = mk({}, WS);
  const first = await dirOf(r, "seat_1", seat());
  await archive(r, "seat_1");
  const claim = join(first, ".awt", "claims", claimName("seat_1"));
  mkdirSync(claim, { recursive: true });
  writeFileSync(join(claim, "by"), "archive:seat_1");
  writeFileSync(join(claim, "ts"), String(Date.now() - 10 * 60_000)); // ten minutes old
  assert.equal(await dirOf(r, "seat_2", seat("backend:G3", { "ens.replaces": "seat_1" })), first);
  assert.ok(r.logs.some((l: string) => /archive claim .* is stale/.test(l)), JSON.stringify(r.logs));
});

test("R4-3a a failed node scan does not stop a non-seat agent's archive", { timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "awtscan-"));
  const flag = join(dir, "fail-scan");
  const bin = join(dir, "awt");
  writeFileSync(bin, `#!/bin/sh\nif [ -e '${flag}' ]; then case " $* " in *" list nodes "*) echo "scan failed" >&2; exit 1;; esac; fi\nexec '${AWT}' "$@"\n`);
  chmodSync(bin, 0o755);
  const r = mk({ AWT_BIN: bin }, WS);
  const node = await dirOf(r, "worker_1", { "ens.role": "worker" }); // a bare role is not a seat
  writeFileSync(flag, "");
  await archive(r, "worker_1");
  assert.equal(r.rows(node, "status").at(-1).status, "done", "a non-seat's node is closed even when the scan fails");
});

test("R4-3b a scan that exits 0 with output that does not parse is a failed scan: a seat's node is left alone", { timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "awtscan-"));
  const flag = join(dir, "garble-scan");
  const bin = join(dir, "awt");
  writeFileSync(bin, `#!/bin/sh\nif [ -e '${flag}' ]; then case " $* " in *" list nodes "*) echo "not json"; exit 0;; esac; fi\nexec '${AWT}' "$@"\n`);
  chmodSync(bin, 0o755);
  const r = mk({ AWT_BIN: bin }, WS);
  const first = await dirOf(r, "seat_1", seat());
  writeFileSync(flag, "");
  await archive(r, "seat_1");
  assert.ok(!["done", "paused"].includes(r.rows(first, "status").at(-1)?.status), "an unreadable scan leaves a seat's node alone");
  assert.ok(r.logs.some((l: string) => /scan failed, so its holder is unknown/.test(l)), JSON.stringify(r.logs));
});

test("R5-2 a replacement waits for the archive in flight before it joins the lane: the node is carried over and a bystander in the workspace still gets its AWT_DIR at the production hook deadline", { timeout: 60000 }, async () => {
  const g = gated("status");
  const r = mk({ AWT_BIN: g.bin, AWT_HOOK_MS: "1200", AWT_TIMEOUT_MS: "20000" }, WS); // 1200 ms is the production hook deadline
  await r.callNow("agent.open.before", openReq("seat_1", { labels: seat(), workspaceId: "wks_1" })); // on a loaded host this returns at the 1200 ms deadline without AWT_DIR: the node is found after settled()
  await r.settled();
  const first = join(r.root, r.nodes().find((n: any) => n.role === "backend:G3").path);
  writeFileSync(g.flag, ""); // the archive takes its claim, then its `status done` is held: the archive is in flight
  void r.callNow("agent.archive.after", { agent: agentPayload("seat_1"), archivedAt: "2026-12-22T00:00:00Z" });
  await until("the archive's claim", () => existsSync(join(first, ".awt", "claims", claimName("seat_1"))));
  const open = r.callNow("agent.open.before", openReq("seat_2", { labels: seat("backend:G3", { "ens.replaces": "seat_1" }), workspaceId: "wks_1" }));
  const by = await r.callNow("agent.open.before", openReq("bystander_1", { labels: {}, workspaceId: "wks_1" }));
  assert.ok((by as any).env.AWT_DIR, `a bystander in the same workspace is not held behind the wait: ${JSON.stringify(r.logs)}`);
  rmSync(g.flag);
  await open;
  await r.settled();
  const node = r.nodes().find((n: any) => n.role === "backend:G3");
  assert.ok(node.holders.includes("paseo:agent/seat_2"), `seat_2 holds the carried-over node: ${JSON.stringify(node)}`);
  assert.equal(agentNodes(r).length, 2, "the seat's node plus the bystander's, no extra node for seat_2");
  assert.equal(r.rows(first, "status").at(-1).status, "active");
});

test("R6-1 a replacement opened while a FAST archive is in flight (status write under 250 ms) still adopts the old node with its state", { timeout: 60000 }, async () => {
  const r = mk({ AWT_HOOK_MS: "20000", AWT_TIMEOUT_MS: "20000" }, WS);
  const first = await dirOf(r, "seat_1", seat());
  const arch = r.callNow("agent.archive.after", { agent: agentPayload("seat_1"), archivedAt: "2026-12-22T00:00:00Z" }); // no gate: the archive scans, then writes `status done` at once
  const open = r.callNow("agent.open.before", openReq("seat_2", { labels: seat("backend:G3", { "ens.replaces": "seat_1" }), workspaceId: "wks_1" }));
  await Promise.all([arch, open]);
  await r.settled();
  const node = r.nodes().find((n: any) => n.role === "backend:G3");
  assert.ok(node.holders.includes("paseo:agent/seat_2"), `seat_2 holds the carried-over node: ${JSON.stringify(node)} ${JSON.stringify(r.logs)}`);
  assert.equal(agentNodes(r).length, 1, "no fresh node for seat_2");
  assert.equal(r.rows(first, "status").at(-1).status, "active");
});

test("R7-1 a new plain agent opens WITH AWT_DIR inside the hook budget while every awt call takes 3 s, and awt reconciles the node afterwards", { timeout: 90000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "awtslow-"));
  const flag = join(dir, "slow");
  const bin = join(dir, "awt");
  writeFileSync(bin, `#!/bin/sh\nif [ -e '${flag}' ]; then sleep 3; fi\nexec '${AWT}' "$@"\n`);
  chmodSync(bin, 0o755);
  const r = mk({ AWT_BIN: bin, AWT_HOOK_MS: "1200", AWT_TIMEOUT_MS: "20000" }, WS);
  await r.callNow("agent.open.before", openReq("plain_1", { labels: {}, workspaceId: "wks_1" })); // the first agent of the workspace places it (slow path, awt fast)
  await r.settled();
  writeFileSync(flag, "");
  const t0 = Date.now();
  const res = await r.callNow("agent.open.before", openReq("plain_2", { labels: {}, workspaceId: "wks_1" }));
  const took = Date.now() - t0;
  const node = res.env.AWT_DIR as string;
  assert.ok(node, `AWT_DIR is in the answer: ${JSON.stringify(r.logs)}`);
  assert.ok(took < 1200, `the hook answered in ${took} ms`);
  assert.ok(existsSync(join(node, ".awt", "events.jsonl")) && existsSync(join(node, "scratch")), "the node is on disk at once");
  rmSync(flag);
  await until("the reconcile's ref", () => { try { return r.rows(node, "ref").some((x: any) => x.target === "paseo:agent/plain_2"); } catch { return false; } }, 60000);
  assert.equal(agentNodes(r).filter((n: any) => n.key === "paseo:agent/plain_2").length, 1, "one node for plain_2");
  assert.equal(agentNodes(r).length, 2);
  assert.ok(r.awt(node, "resume").length > 0, "awt reads the node the plugin made");
});

test("R5-4 a worker reopened after a restart is not treated as a seat when the scan fails", { timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "awtscan-"));
  const flag = join(dir, "fail-scan");
  const bin = join(dir, "awt");
  writeFileSync(bin, `#!/bin/sh\nif [ -e '${flag}' ]; then case " $* " in *" list nodes "*) echo "scan failed" >&2; exit 1;; esac; fi\nexec '${AWT}' "$@"\n`);
  chmodSync(bin, 0o755);
  const r = mk({ AWT_BIN: bin }, WS);
  await dirOf(r, "worker_1", { "ens.role": "worker" });
  r.restart(); // a fresh plugin instance over the same tree: nothing remembered
  const node = await dirOf(r, "worker_1", { "ens.role": "worker" }); // reopened: found by key, no node creation
  writeFileSync(flag, "");
  await archive(r, "worker_1");
  assert.equal(r.rows(node, "status").at(-1).status, "done", "the reopened worker's node is closed even though the scan fails");
});

test("C30b settled() rejects with a clear error when a Paseo SDK call never returns", { timeout: 20000 }, async () => {
  const r = mk({ AWT_TIMEOUT_MS: "1500", AWT_DETACH_MS: "1500" }, WS);
  r.hangProjects.on = true;
  await r.callNow("agent.open.before", openReq("seat_1", { labels: seat(), workspaceId: "wks_1" })).catch(() => {}); // returns at the hook deadline; the creation is still stuck on projects.list
  await assert.rejects(() => r.settled(300), /settled\(\) timed out after 300 ms/);
});

/** A rig whose awt takes 3 s per call while the `slow` flag file exists; the hook answers within 1200 ms. */
const slowRig = () => {
  const dir = mkdtempSync(join(tmpdir(), "awtslow-"));
  const flag = join(dir, "slow");
  const bin = join(dir, "awt");
  writeFileSync(bin, `#!/bin/sh\nif [ -e '${flag}' ]; then sleep 3; fi\nexec '${AWT}' "$@"\n`);
  chmodSync(bin, 0o755);
  const r = mk({ AWT_BIN: bin }, WS); // setup opens run without a hook budget; `slow()` then restarts the plugin with the 1200 ms budget (the saved files carry over)
  return {
    r,
    slow: () => {
      writeFileSync(flag, "");
      r.env.AWT_HOOK_MS = "1200";
      r.env.AWT_TIMEOUT_MS = "20000";
      r.restart();
    },
    fast: () => rmSync(flag, { force: true }),
  };
};
const timed = async (r: Rig, id: string, over: Record<string, unknown>) => {
  const t0 = Date.now();
  const res = await r.callNow("agent.open.before", openReq(id, over));
  return { dir: res.env.AWT_DIR as string | undefined, took: Date.now() - t0 };
};

test("R8-1 a seat respawned with ens.replaces gets the old node's AWT_DIR inside the hook budget while every awt call takes 3 s", { timeout: 120000 }, async () => {
  const { r, slow, fast } = slowRig();
  const first = await dirOf(r, "seat_1", seat());
  await archive(r, "seat_1");
  slow();
  const { dir, took } = await timed(r, "seat_2", { labels: seat("backend:G3", { "ens.replaces": "seat_1" }), workspaceId: "wks_1" });
  assert.equal(dir, first, `AWT_DIR is the old node: ${JSON.stringify(r.logs)}`);
  assert.ok(took < 1200, `the hook answered in ${took} ms`);
  fast();
  await until("the takeover's ref", () => { try { return r.rows(first, "ref").some((x: any) => x.target === "paseo:agent/seat_2"); } catch { return false; } }, 60000);
  await r.settled();
  assert.equal(r.rows(first, "status").at(-1).status, "active");
  assert.equal(agentNodes(r).length, 1, "no second node");
});

test("R8-2 a seat respawned without ens.replaces, and one opened after a restart, are as fast", { timeout: 120000 }, async () => {
  const { r, slow, fast } = slowRig();
  const first = await dirOf(r, "seat_1", seat());
  await archive(r, "seat_1");
  r.restart();
  slow();
  const a = await timed(r, "seat_2", { labels: seat(), workspaceId: "wks_1" });
  assert.equal(a.dir, first);
  assert.ok(a.took < 1200, `${a.took} ms`);
  fast();
  await r.settled();
  // a brand-new seat (no node to take) is made in-process too
  slow();
  const b = await timed(r, "seat_3", { labels: seat("leader:platform"), workspaceId: "wks_1" });
  assert.ok(b.dir && b.dir !== first, "its own node");
  assert.ok(b.took < 1200, `${b.took} ms`);
  fast();
  await r.settled();
  assert.equal(r.nodes().find((n: any) => n.key === "paseo:agent/seat_3").role, "leader:platform");
});

test("R8-3 an agent with a parent opens with AWT_DIR under the parent's node while every awt call takes 3 s", { timeout: 120000 }, async () => {
  const { r, slow, fast } = slowRig();
  const parent = await dirOf(r, "plain_1", {});
  slow();
  const { dir, took } = await timed(r, "child_1", { labels: { "paseo.parent-agent-id": "plain_1" }, workspaceId: "wks_1" });
  assert.ok(dir, `AWT_DIR: ${JSON.stringify(r.logs)}`);
  assert.ok(took < 1200, `${took} ms`);
  assert.ok(dir!.startsWith(parent + "/"), "under the parent's node");
  fast();
  await r.settled();
  assert.equal(agentNodes(r).filter((n: any) => n.key === "paseo:agent/child_1").length, 1);
});

test("R8-4 the first open after a plugin restart, new agent or known one, needs no awt call", { timeout: 120000 }, async () => {
  const { r, slow, fast } = slowRig();
  const known = await dirOf(r, "plain_1", {});
  await r.settled();
  r.restart();
  slow();
  const again = await timed(r, "plain_1", { labels: {}, reason: "load" });
  assert.equal(again.dir, known);
  assert.ok(again.took < 1200, `known: ${again.took} ms`);
  const fresh = await timed(r, "plain_2", { labels: {} });
  assert.ok(fresh.dir && fresh.dir !== known, `fresh: ${JSON.stringify(r.logs)}`);
  assert.ok(fresh.took < 1200, `fresh: ${fresh.took} ms`);
  fast();
  await r.settled();
  assert.equal(agentNodes(r).length, 2);
});

test("R8-5 backstop: an open that failed open gets its node's path at the end of its next turn", { timeout: 120000 }, async () => {
  const { r, slow, fast } = slowRig();
  slow();
  const { dir } = await timed(r, "plain_9", { labels: {}, workspaceId: "wks_2" }); // a workspace never seen: the slow path, which cannot finish in 1200 ms
  assert.equal(dir, undefined, "the open failed open");
  fast();
  await r.settled();
  await r.call("agent.turn.after", { agent: agentPayload("plain_9", { workspaceId: "wks_2" }), turnId: "t1", outcome: { kind: "completed" }, timeline: [] });
  const node = r.nodes().find((n: any) => n.key === "paseo:agent/plain_9");
  assert.ok(node);
  assert.ok(r.sent.some((s) => s.id === "plain_9" && s.text.includes(join(r.root, node.path))), `sent: ${JSON.stringify(r.sent)}`);
});
