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
        # The two periods must interleave (a, b, a): single rows written one after the other are two points, not overlapping spans.
        self.ok("note", "a")  # agent-1 in the task root
        self.ok("note", "b", root=self.node)  # agent-1 in the node
        self.ok("note", "c")  # agent-1 in the task root again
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
        self.assertRegex(r.stderr, r"warn: \S*awt is 0\.1\.0, awt on PATH is")  # resume prints the copy's full path; doctor's fail line names ./awt (SPEC is silent)

    def test_the_same_or_a_newer_copy_is_quiet(self):
        self.init()
        self.install_awt()
        self.assertNotIn("./awt is", self.bad_or_ok("doctor").stdout)
        self.old_copy("99.0.0")
        self.assertNotIn("fail ./awt is", self.bad_or_ok("doctor").stdout)
        self.assertNotIn("./awt is", self.ok("resume").stderr)

    def bad_or_ok(self, *a):
        return self.awt(*a)


class TreeBase(Base):
    """A node tree made by hand, as migrate-paseo and the plugin make it."""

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


class SiblingNodes(TreeBase):
    """#84 (M1): two nodes of one tree are not two ledgers."""

    def test_siblings_in_one_tree_do_not_warn(self):
        ws = self.tree()
        a = self.make(ws, "task", "a", "paseo:task/w/a", goal="a")
        b = self.make(ws, "task", "b", "paseo:task/w/b", goal="b")
        r = self.awt("note", "hi", root="", env=dict(self.env, AWT_DIR=b), cwd=a)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("own ledger", r.stderr)


class AgentWithoutNode(Base):
    """#73 (M5): AWT_BY without AWT_DIR, writing to the ledger the cwd reaches."""

    def test_the_cli_names_the_ledger_it_writes_to(self):
        self.init()
        r = self.awt("note", "x", root="", cwd=self.root, env=dict(self.env, AWT_BY="agt_1"))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("agent without its node: writing to the cwd ledger %s" % self.root, r.stderr)
        r = self.awt("note", "y", root="", cwd=self.root)  # a person: no warning
        self.assertNotIn("without its node", r.stderr)


class StaleCopyElsewhere(Base):
    """#75 (M2): the stale copy sits in the agent's cwd, not beside its node."""

    def stale(self, d):
        with open(AWT, encoding="utf-8") as g:
            text = re.sub(r'^VERSION = "[^"]+"', 'VERSION = "0.1.0"', g.read(), count=1, flags=re.M)
        with open(os.path.join(d, "awt"), "w", encoding="utf-8") as g:
            g.write(text)

    def test_doctor_checks_the_cwd_and_its_ledger(self):
        node = os.path.join(self.tmp, "node")
        os.mkdir(node)
        self.ok("init", "--goal", "n", "--done", "d", root=node)
        plain = os.path.join(self.tmp, "plain")  # a cwd with a copy and no ledger of its own
        os.mkdir(plain)
        self.stale(plain)
        r = self.awt("doctor", root="", env=dict(self.env, AWT_DIR=node), cwd=plain)
        self.assertRegex(r.stdout, r"fail \./awt is 0\.1\.0, awt on PATH is .*%s" % re.escape(plain))
        self.init()
        self.stale(self.root)  # the cwd's own task root
        r = self.awt("doctor", root="", env=dict(self.env, AWT_DIR=node), cwd=self.root)
        self.assertRegex(r.stdout, r"fail \./awt is 0\.1\.0, awt on PATH is .*%s" % re.escape(self.root))
        r = self.awt("resume", root="", env=dict(self.env, AWT_DIR=node), cwd=self.root)
        self.assertRegex(r.stderr, r"warn: .*awt is 0\.1\.0")


class MigratedTask(TreeBase):
    """#86: agent nodes with live rows under the migrated "reference only" task."""

    def test_doctor_node_flags_a_seat_under_the_imported_task_with_no_rows(self):
        ws = self.tree()
        imported = self.make(ws, "task", "imported", "paseo:task/w/imported", by="migrate-paseo", goal="Imported from Paseo")
        main = self.make(ws, "task", "main", "paseo:task/w/main", goal="Work in this workspace")
        seat = self.make(imported, "agent", "seat", "paseo:agent/seat", goal="seat")  # no live rows yet
        fine = self.make(main, "agent", "fine", "paseo:agent/fine", goal="fine")
        r = self.bad("doctor", "--node", seat, root=self.root)
        self.assertIn("under the migrated task", r.stdout)
        r = self.ok("doctor", "--node", fine, root=self.root)
        self.assertIn("not under a migrated task", r.stdout)
        self.bad("doctor", "--node", os.path.join(self.tmp, "nowhere"), root=self.root)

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
        hits = [l for l in r.stdout.splitlines() if "live rows under a migrated task" in l]
        self.assertEqual(len(hits), 1, r.stdout)
        self.assertIn("live", hits[0])
        self.assertNotIn("fine", hits[0])
        self.assertNotIn(os.path.basename(quiet), hits[0])


class NoNodeFix(Base):
    """#73: with no AWT_DIR and no ./awt, the no-task fix does not tell an agent to run init."""

    def test_resume_in_a_tree_install_never_prints_dot_awt_init(self):
        empty = os.path.join(self.tmp, "empty")
        os.mkdir(empty)
        r = self.awt("resume", root="", cwd=empty, env=dict(self.env, AWT_BY="agt_1"))  # an agent whose open lost AWT_DIR still has AWT_BY
        self.assertEqual(r.returncode, 4)
        self.assertNotIn("./awt init", r.stderr)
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
