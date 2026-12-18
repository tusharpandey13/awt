// The cap on concurrent awt children: a burst of hooks must not start a process per hook.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awt } from "../server/awt.js";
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
