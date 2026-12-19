// The cap on concurrent awt children: a burst of hooks must not start a process per hook.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awt, withSignal } from "../server/awt.js";
import { Tree } from "../server/tree.js";
import type { AwtConfig } from "../server/config.js";

test("CAP1 twenty parallel awt calls never run more than 8 children at once, and all finish", async () => {
  const dir = mkdtempSync(join(tmpdir(), "awt-cap-"));
  try {
    const log = join(dir, "log");
    const bin = join(dir, "slow-awt");
    writeFileSync(bin, `#!/bin/sh\necho s >> "${log}"\nsleep 0.2\necho e >> "${log}"\n`);
    chmodSync(bin, 0o755);
    const cfg = { bin, timeoutMs: 20000, env: { PATH: process.env.PATH } } as unknown as AwtConfig;
    const results = await Promise.all(Array.from({ length: 20 }, () => awt(cfg, dir, ["x"])));
    assert.ok(results.every((r) => r.code === 0));
    let live = 0;
    let peak = 0;
    for (const l of readFileSync(log, "utf8").split("\n").filter(Boolean)) {
      live += l === "s" ? 1 : -1;
      peak = Math.max(peak, live);
    }
    assert.ok(peak > 1 && peak <= 8, `peak ${peak}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CAP2 fifty lookups that miss the key cache at once share one or two tree scans, and an aborted hook does not empty them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "awt-cap-"));
  try {
    const log = join(dir, "log");
    const bin = join(dir, "fake-awt");
    writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${log}"\ncase "$*" in *"init --kind root"*) echo "init . root";; *"list nodes"*) sleep 0.2; echo '[{"path":"agents/a","kind":"agent","name":"a","key":"k/a","status":"active"}]';; esac\n`);
    chmodSync(bin, 0o755);
    const cfg = { bin, root: join(dir, "root"), timeoutMs: 20000, env: { PATH: process.env.PATH } } as unknown as AwtConfig;
    const tree = new Tree(cfg);
    const gone = new AbortController();
    const first = withSignal(gone.signal, () => tree.find("k/a"));
    gone.abort();
    const found = await Promise.all([first, ...Array.from({ length: 49 }, () => tree.find("k/a"))]);
    assert.ok(found.every((p) => p === join(cfg.root, "agents/a")), JSON.stringify(found));
    const scans = readFileSync(log, "utf8").split("\n").filter((l) => l.includes("list nodes")).length;
    assert.ok(scans >= 1 && scans <= 2, `scans ${scans}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
