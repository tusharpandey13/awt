import assert from "node:assert/strict";
import { test } from "node:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { readConfig } from "../server/config.js";

test("defaults: AWT_BIN awt, 5000 ms, root under XDG_DATA_HOME or ~/.local/share", () => {
  const c = readConfig({});
  assert.equal(c.bin, "awt");
  assert.equal(c.timeoutMs, 5000);
  assert.equal(c.hookMs, 1200);
  assert.equal(c.root, join(homedir(), ".local", "share", "awt"));
  assert.equal(readConfig({ XDG_DATA_HOME: "/x/data" }).root, "/x/data/awt");
});

test("explicit settings win; a bad timeout falls back to 5000", () => {
  const c = readConfig({ AWT_BIN: "/b/awt", AWT_ROOT: "/r", AWT_TIMEOUT_MS: "1500" });
  assert.deepEqual([c.bin, c.root, c.timeoutMs], ["/b/awt", "/r", 1500]);
  for (const bad of ["0", "-3", "soon", ""]) assert.equal(readConfig({ AWT_TIMEOUT_MS: bad }).timeoutMs, 5000);
});

test("AWT_RECEIPT accepts off as well as 0; anything unknown is on and flagged", () => {
  for (const v of ["0", "off"]) assert.deepEqual([readConfig({ AWT_RECEIPT: v }).receipt, readConfig({ AWT_RECEIPT: v }).receiptBad], ["off", false]);
  assert.equal(readConfig({ AWT_RECEIPT: "changes" }).receipt, "changes");
  assert.equal(readConfig({ AWT_RECEIPT: "all" }).receipt, "all");
  assert.equal(readConfig({}).receipt, "on");
  assert.deepEqual([readConfig({ AWT_RECEIPT: "sometimes" }).receipt, readConfig({ AWT_RECEIPT: "sometimes" }).receiptBad], ["on", true]);
});

test("AWT_COMPACT_BRIEF is off unless it is 1", () => {
  assert.equal(readConfig({}).compactBrief, false);
  assert.equal(readConfig({ AWT_COMPACT_BRIEF: "1" }).compactBrief, true);
  assert.equal(readConfig({ AWT_COMPACT_BRIEF: "0" }).compactBrief, false);
});

test("the detached-job deadline is AWT_DETACH_MS (default 30000); bad values fall back", () => {
  assert.equal(readConfig({}).detachMs, 30000);
  assert.equal(readConfig({ AWT_DETACH_MS: "1500" }).detachMs, 1500);
  for (const bad of ["0", "-3", "soon", ""]) assert.equal(readConfig({ AWT_DETACH_MS: bad }).detachMs, 30000);
});

test("the blocking-hook deadline is AWT_HOOK_MS, never above AWT_TIMEOUT_MS, and bad values fall back", () => {
  assert.equal(readConfig({ AWT_HOOK_MS: "700" }).hookMs, 700);
  assert.equal(readConfig({ AWT_HOOK_MS: "9000" }).hookMs, 5000);
  assert.equal(readConfig({ AWT_HOOK_MS: "500", AWT_TIMEOUT_MS: "300" }).hookMs, 300);
  for (const bad of ["0", "-3", "soon", ""]) assert.equal(readConfig({ AWT_HOOK_MS: bad }).hookMs, 1200);
});
