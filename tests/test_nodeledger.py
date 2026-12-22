"""One true ledger: #84 two ledgers for one cwd, #75 a stale ./awt, #86 live writes under a migrated task, #73 the no-node fix line."""
import os, re, shutil, sys, unittest

import test_awt
from test_awt import AWT, Base


class TwoLedgers(Base):
    """#84: a cwd with its own task-root ledger while AWT_DIR (or --dir) points at a node somewhere else."""

    def setUp(self):
        super().setUp()
        self.node = os.path.join(self.tmp, "node")
        os.mkdir(self.node)
        self.init()
        self.ok("init", "--goal", "n", "--done", "d", root=self.node)
        self.env["AWT_BY"] = "agent-1"

    def run_in_root(self, *args):
        env = dict(self.env, AWT_DIR=self.node)
        return self.awt(*args, root="", env=env, cwd=self.root)

    def test_resume_names_both_ledgers(self):
        r = self.run_in_root("resume")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertRegex(r.stderr, r"warn: cwd has its own ledger %s \(last write \d{4}-\d\d-\d\d\); reading AWT_DIR %s" % (re.escape(self.root), re.escape(self.node)))

    def test_a_write_says_where_it_goes(self):
        r = self.run_in_root("note", "x")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("writing to AWT_DIR %s" % self.node, r.stderr)
        self.assertEqual(len([x for x in self.rows("note")]), 0)  # the task-root ledger got nothing

    def test_no_warning_when_cwd_and_node_agree(self):
        r = self.awt("resume", root="", env=dict(self.env, AWT_DIR=self.root), cwd=self.root)
        self.assertEqual(r.returncode, 0)
        self.assertNotIn("own ledger", r.stderr)
        r = self.awt("resume", root="", env=dict(self.env, AWT_DIR=self.node), cwd=self.node)
        self.assertNotIn("own ledger", r.stderr)

    def test_doctor_lists_ledgers_one_actor_wrote_in_overlapping_periods(self):
        self.ok("note", "a")  # agent-1 in the task root
        self.ok("note", "b", root=self.node)  # agent-1 in the node
        r = self.run_in_root("doctor")
        self.assertRegex(r.stdout, r"warn cwd has its own ledger")
        self.assertRegex(r.stdout, r"warn the same actor wrote both ledgers in overlapping periods: agent-1")


class StaleCopy(Base):
    """#75: a ./awt beside the root that is older than the running awt."""

    def old_copy(self, version="0.1.0"):
        with open(AWT, encoding="utf-8") as g:
            text = g.read()
        text = re.sub(r'^VERSION = "[^"]+"', 'VERSION = "%s"' % version, text, count=1, flags=re.M)
        with open(self.p("awt"), "w", encoding="utf-8") as g:
            g.write(text)
        os.chmod(self.p("awt"), 0o755)

    def test_doctor_fails_on_an_older_copy(self):
        self.init()
        self.old_copy()
        r = self.bad("doctor")
        self.assertRegex(r.stdout, r"fail \./awt is 0\.1\.0, awt on PATH is \d+\.\d+\.\d+")

    def test_resume_warns_on_an_older_copy(self):
        self.init()
        self.old_copy()
        r = self.ok("resume")
        self.assertRegex(r.stderr, r"warn: \./awt is 0\.1\.0, awt on PATH is")

    def test_the_same_or_a_newer_copy_is_quiet(self):
        self.init()
        self.install_awt()
        self.assertNotIn("./awt is", self.bad_or_ok("doctor").stdout)
        self.old_copy("99.0.0")
        self.assertNotIn("fail ./awt is", self.bad_or_ok("doctor").stdout)
        self.assertNotIn("./awt is", self.ok("resume").stderr)

    def bad_or_ok(self, *a):
        return self.awt(*a)


class MigratedTask(Base):
    """#86: agent nodes with live rows under the migrated "reference only" task."""

    def make(self, parent, kind, name, key, by="paseo-plugin", goal=None):
        args = ["--by", by, "init", "--kind", kind, "--name", name, "--key", key] + (["--goal", goal, "--done", "reference only"] if goal else [])
        return os.path.join(parent, self.ok(*args, root=parent).stdout.split()[1])  # "init projects/p project"

    def tree(self):
        self.root = os.path.join(self.tmp, "store")
        os.mkdir(self.root)
        self.ok("init", "--kind", "root")
        proj = self.make(self.root, "project", "p", "paseo:project/p", by="migrate-paseo")
        ws = self.make(proj, "workspace", "w", "paseo:workspace/w", by="migrate-paseo")
        return ws

    def test_doctor_lists_agent_nodes_with_live_writes_under_the_migrated_task(self):
        ws = self.tree()
        imported = self.make(ws, "task", "imported", "paseo:task/w/imported", by="migrate-paseo", goal="Imported from Paseo")
        main = self.make(ws, "task", "main", "paseo:task/w/main", goal="Work in this workspace")
        quiet = self.make(imported, "agent", "old", "paseo:agent/old", by="migrate-paseo", goal="old")
        live = self.make(imported, "agent", "live", "paseo:agent/live", by="migrate-paseo", goal="live")
        fine = self.make(main, "agent", "fine", "paseo:agent/fine", goal="fine")
        self.ok("--by", "agt_live", "note", "still working here", root=live)
        self.ok("--by", "agt_fine", "note", "all good", root=fine)
        r = self.awt("doctor", root=self.root)
        self.assertRegex(r.stdout, r"warn .*agents/live-?\w* has 1 live rows under a migrated task", r.stdout)
        self.assertNotIn("agents/old", r.stdout.split("migrated task")[0].splitlines()[-1] if "migrated task" in r.stdout else "")
        self.assertEqual(r.stdout.count("under a migrated task"), 1, r.stdout)
        self.assertNotIn("fine", "".join(l for l in r.stdout.splitlines() if "migrated task" in l))
        del quiet


class NoNodeFix(Base):
    """#73: with no AWT_DIR and no ./awt, the no-task fix does not tell an agent to run init."""

    def test_resume_in_a_tree_install_never_prints_dot_awt_init(self):
        empty = os.path.join(self.tmp, "empty")
        os.mkdir(empty)
        r = self.awt("resume", root="", cwd=empty, env=dict(self.env, AWT_BY="agt_1"))  # an agent whose open lost AWT_DIR still has AWT_BY
        self.assertEqual(r.returncode, 4)
        self.assertNotIn("./awt init", r.stderr)
        self.assertNotIn("awt init\n", r.stderr.replace("awt init is for", ""))
        self.assertIn("awt help agents", r.stderr)

    def test_a_task_directory_with_its_own_copy_still_says_dot_awt_init(self):
        d = os.path.join(self.tmp, "taskdir")
        os.mkdir(d)
        shutil.copy2(AWT, os.path.join(d, "awt"))
        r = self.awt("resume", root="", cwd=d)
        self.assertEqual(r.returncode, 4)
        self.assertIn("awt init", r.stderr)


if __name__ == "__main__":
    unittest.main()
