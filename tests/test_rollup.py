"""Real state and roll-up in the brief (SPEC.md, "Resume brief" and "Child nodes"; TEST-SPEC T60 to T65). End to end, real awt."""
import importlib.machinery, importlib.util, json, os, unittest

import test_awt
import test_tree


class Rollup(test_tree.TreeBase):
    def state(self, node, now, *extra):
        self.ok("state", "--now", now, "--next", "n", *extra, root=node)

    def test_real_state_outranks_newer_auto(self):  # T60
        root, ws, task, agent, sub = self.chain()
        self.state(agent, "real work in flight")
        self.state(agent, "stand-in handoff", "--scope", "auto")
        out = self.ok("resume", root=agent).stdout
        sect = out.split("## State")[1].split("\n## ")[0]
        self.assertIn("now: real work in flight", sect)
        self.assertNotIn("now: stand-in handoff", sect)
        self.assertRegex(sect, r"\[auto\] .*: stand-in handoff")  # one line beside it
        self.assertEqual(sect.count("now:"), 1)
        self.assertNotIn("files newer than state", out.replace("0 files", ""))  # changes still count from the real state
        only = self.mk("agent", "only-auto", task)
        self.state(only, "just the stand-in", "--scope", "auto")
        self.assertIn("now: just the stand-in", self.ok("resume", root=only).stdout)  # in full when nothing else exists

    def test_children_and_list_use_real_state(self):  # T61
        root, ws, task, agent, sub = self.chain()
        self.state(agent, "the real one")
        self.state(agent, "stand-in", "--scope", "auto")
        other = self.mk("agent", "chat-2", task)
        self.state(other, "stand-in only", "--scope", "auto")
        sect = self.ok("resume", root=task).stdout.split("## Children")[1].split("\n## ")[0]
        self.assertRegex(sect, r"chat-1.*: the real one")
        self.assertNotRegex(sect, r"chat-1.*stand-in")
        self.assertRegex(sect, r"chat-2.*\[auto\] stand-in only")
        rows = {r["name"]: r for r in json.loads(self.ok("list", "nodes", "--json", root=task).stdout)}
        self.assertEqual(rows["chat-1"]["now"], "the real one")
        self.assertEqual(rows["chat-2"]["now"], "stand-in only")  # the fallback keeps the key set

    def test_task_without_state_rolls_up(self):  # T62
        root, ws, task, agent, sub = self.chain()
        self.state(agent, "agent has the news")
        out = self.ok("resume", root=task).stdout
        self.assertRegex(out, r"newest below: agents/chat-1 .*: agent has the news")
        self.assertNotIn("No handoff yet", out)
        self.assertNotIn("newest below", self.ok("resume", root=agent).stdout)  # the agent has its own
        bare = self.mk("agent", "bare", ws)
        self.assertIn("No handoff yet", self.ok("resume", root=bare).stdout)  # agents keep the reminder
        self.assertEqual(self.ok("resume", root=task).stdout, self.ok("resume", root=task).stdout)

    def test_project_sees_the_agent_three_levels_down(self):  # T63
        root = self.make_root()
        proj = self.mk("project", "P", root)
        ws = self.mk("workspace", "W", proj)
        task = self.mk("task", "T", ws, "--goal", "g", "--done", "d")
        agent = self.mk("agent", "deep", task)
        self.state(agent, "found the cause")
        self.state(task, "task stand-in", "--scope", "auto")
        sect = self.ok("resume", root=proj).stdout.split("## Children")[1].split("\n## ")[0]
        self.assertRegex(sect, r"workspace W.*found the cause via deep")
        self.assertRegex(self.ok("resume", root=ws).stdout.split("## Children")[1], r"task T.*found the cause via deep")
        self.ok("status", "done", root=agent)
        self.assertNotIn("found the cause", self.ok("resume", root=proj).stdout)  # done nodes are not active

    def test_rollup_reads_a_bounded_number_of_nodes(self):  # T64
        root = self.make_root()
        ws = self.mk("workspace", "W", root)
        task = self.mk("task", "T", ws, "--goal", "g", "--done", "d")
        for i in range(150):  # cheap nodes: a node is a directory holding .awt/events.jsonl
            self.mk("agent", "a%03d" % i, task)
        spec = importlib.util.spec_from_loader("awtmod_r", importlib.machinery.SourceFileLoader("awtmod_r", test_awt.AWT))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        n = [0]
        real = mod.load_at
        mod.load_at = lambda p: (n.__setitem__(0, n[0] + 1), real(p))[1]
        mod.ROOT = task
        mod.brief(git_section=False)
        self.assertLessEqual(n[0], mod.ROLL["nodes"] + 2 * mod.ROLL["each"] + 150)  # summarize reads each child once; roll-up adds at most ROLL
        n[0] = 0
        mod.ROOT = ws
        mod.brief(git_section=False)  # a workspace: one child, whose roll-up is capped by `each`
        self.assertLessEqual(n[0], 1 + mod.ROLL["each"] + mod.ROLL["nodes"])
        n[0] = 0
        before = n[0]
        mod.rollup(task, [mod.ROLL["nodes"]])
        self.assertEqual(n[0] - before, mod.ROLL["nodes"])


if __name__ == "__main__":
    unittest.main()
