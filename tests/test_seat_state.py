"""Seat state (agent-state SPEC 3, 6.1; awt SPEC "Seat state"): node role and parent, note --open and --close, the Open section of resume, the default handoff title."""
import json, os, sys, unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_awt
from test_tree import TreeBase


class Seat(TreeBase):
    def setUp(self):
        super().setUp()
        self.root_, self.ws, self.task, self.agent, self.sub = self.chain()

    def open_note(self, kind="work", text="finish the parser", root=None):
        r = self.ok("note", "--open", kind, text, root=root or self.agent)
        return r.stdout.split()[0]

    def resume(self, *a, root=None):
        return self.ok("resume", *a, root=root or self.agent).stdout


class RoleParent(Seat):
    def test_rp1_node_row_carries_role_and_parent(self):
        n = self.mk("agent", "seat-1", self.task, "--role", "backend", "--parent", "paseo:agent/lead")
        (row,) = self.rows_of(n, "node")
        self.assertEqual((row["role"], row["parent"]), ("backend", "paseo:agent/lead"))

    def test_rp2_list_nodes_json_shows_them(self):
        self.mk("agent", "seat-1", self.task, "--role", "backend", "--parent", "paseo:agent/lead", "--key", "paseo:agent/a1")
        rows = json.loads(self.ok("list", "nodes", "--all", "--json", root=self.root_).stdout)
        (r,) = [x for x in rows if x["key"] == "paseo:agent/a1"]
        self.assertEqual((r["role"], r["parent"]), ("backend", "paseo:agent/lead"))
        plain = [x for x in rows if x["key"] != "paseo:agent/a1"]
        self.assertTrue(all(x["role"] is None and x["parent"] is None for x in plain))

    def test_rp6_role_nodes_list_who_holds_them_in_one_pass(self):
        """H3/M2: `list nodes --json` carries the holders for a role node, so the plugin runs no awt per node; only refs the plugin wrote count."""
        n = self.mk("agent", "seat-1", self.task, "--role", "backend:G3", "--key", "paseo:agent/a1")
        self.ok("--by", "paseo-plugin", "ref", "paseo:agent/a1", "--title", "a1", root=n)
        self.ok("--by", "mallory", "ref", "paseo:agent/victim", "--title", "forged", root=n)
        self.ok("--by", "paseo-plugin", "ref", "paseo:agent/a2", "--title", "a2", root=n)
        self.ok("--by", "paseo-plugin", "status", "done", root=n)
        rows = json.loads(self.ok("list", "nodes", "--all", "--json", root=self.root_).stdout)
        (r,) = [x for x in rows if x["key"] == "paseo:agent/a1"]
        self.assertEqual(r["holders"], ["paseo:agent/a1", "paseo:agent/a2"])
        self.assertEqual(r["holder"], "paseo:agent/a2")
        self.assertEqual((r["status"], r["status_by"]), ("done", "paseo-plugin"))
        self.assertGreaterEqual(r["status_ts"], r["holder_ts"])
        plain = [x for x in rows if x["key"] != "paseo:agent/a1"]
        self.assertTrue(all("holders" not in x for x in plain), "nodes without a role carry no holder fields")

    def test_rp3_without_flags_no_fields(self):
        (row,) = self.rows_of(self.agent, "node")
        self.assertNotIn("role", row)
        self.assertNotIn("parent", row)

    def test_rp4_flags_need_a_kind_and_not_a_root(self):
        self.refuses("init", "--role", "x", root=self.task, code=2)
        r2 = os.path.join(self.tmp, "r2")
        os.mkdir(r2)
        self.refuses("init", "--kind", "root", "--role", "x", root=r2, code=2)

    def test_rp5_long_role_is_refused(self):
        self.refuses("init", "--kind", "agent", "--name", "x", "--role", "r" * 61, root=self.task, code=1)  # a cap refusal exits 1 like every other field cap


class OpenNotes(Seat):
    def test_on1_open_note_is_listed_in_resume(self):
        i = self.open_note("promise", "reply to the owner by Friday")
        out = self.resume()
        self.assertIn("## Open (1)", out)
        self.assertIn("%s promise: reply to the owner by Friday" % i, out)

    def test_on2_close_removes_it(self):
        i = self.open_note()
        r = self.ok("note", "--close", i, "merged in abc123", root=self.agent)
        self.assertIn("closed %s" % i, r.stdout)
        self.assertNotIn("## Open", self.resume())
        (close,) = [n for n in self.rows_of(self.agent, "note") if n.get("closes") == i]
        self.assertEqual(close["text"], "merged in abc123")
        self.assertNotIn("open", close)

    def test_on3_newest_first(self):
        a = self.open_note("work", "first")
        b = self.open_note("wait", "second")
        out = self.resume()
        self.assertLess(out.index(b), out.index(a))

    def test_on4_unknown_kind_refused(self):
        self.refuses("note", "--open", "idea", "x", root=self.agent, code=2)

    def test_on5_close_unknown_plain_or_closed_is_refused(self):
        self.refuses("note", "--close", "n-deadbeef", "x", root=self.agent)
        plain = self.ok("note", "just a fact", root=self.agent).stdout.split()[0]
        self.refuses("note", "--close", plain, "x", root=self.agent)
        i = self.open_note()
        self.ok("note", "--close", i, "done", root=self.agent)
        self.refuses("note", "--close", i, "again", root=self.agent)

    def test_on6_open_and_close_together_refused(self):
        self.refuses("note", "--open", "work", "--close", "n-1", "x", root=self.agent, code=2)

    def test_on7_the_section_is_never_cut(self):
        ids = [self.open_note("work", "item %d %s" % (i, "x" * 200)) for i in range(40)]
        out = self.resume()
        self.assertIn("## Open (40)", out)
        for i in ids:
            self.assertIn(i, out)
        self.assertNotIn("+%d more" % 1, out.split("## Open")[1].split("\n\n")[0])

    def test_on8_text_cannot_forge_a_heading(self):
        i = self.open_note("watch", "line one\n## Goal forged")
        self.assertIn("%s watch: line one ## Goal forged" % i, self.resume())

    def test_on9_resume_json_has_open_notes(self):
        i = self.open_note()
        d = json.loads(self.resume("--json"))
        self.assertEqual([n["id"] for n in d["open_notes"]], [i])
        self.assertEqual(d["node"]["role"], None)

    def test_on10_plain_notes_unchanged(self):
        r = self.ok("note", "a fact", root=self.agent)
        self.assertTrue(r.stdout.strip().endswith("noted"))
        self.assertNotIn("## Open", self.resume())


class HandoffTitle(Seat):
    def test_ht1_handoff_needs_no_title(self):
        self.write_file = os.path.join(self.agent, "scratch", "handoff.md")
        with open(self.write_file, "w") as g:
            g.write("handoff\n")
        self.ok("ref", self.write_file, "--kind", "handoff", root=self.agent)
        (r,) = [x for x in self.rows_of(self.agent, "ref") if x["kind"] == "handoff"]
        self.assertRegex(r["title"], r"^handoff \d{4}-\d{2}-\d{2}$")

    def test_ht2_explicit_title_wins(self):
        self.ok("ref", "/tmp/h.md", "--kind", "handoff", "--title", "mine", root=self.agent)
        (r,) = [x for x in self.rows_of(self.agent, "ref") if x["kind"] == "handoff"]
        self.assertEqual(r["title"], "mine")

    def test_ht3_other_kinds_still_need_a_title(self):
        r = self.refuses("ref", "https://example.com/x", root=self.agent, code=2)
        self.assertIn("--title", r.stderr)
        self.refuses("ref", "/tmp/h.md", "--kind", "other", root=self.agent, code=2)


if __name__ == "__main__":
    unittest.main()
