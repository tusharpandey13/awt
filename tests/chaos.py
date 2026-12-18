#!/usr/bin/env python3
"""Scripted chaos test for awt. Stdlib only. Everything happens in temp dirs.

  python3 tests/chaos.py [--quick] [--seed N] [--only SUBSTR] [--keep]

--quick: under ~30 s (CI). Default: a few minutes. Exit 1 on any broken invariant.
Each attack prints one line; a failure prints the seed and the commands that reproduce it.
Secret-shaped strings are built at runtime so this file contains none.
"""
import errno
import argparse, concurrent.futures as cf, datetime, json, os, random, re, shlex, shutil, signal, socket, sqlite3, subprocess, sys, tempfile, threading, time, zlib

HERE = os.path.dirname(os.path.realpath(__file__))
AWT = os.path.join(os.path.dirname(HERE), "awt")
AGE = re.compile(r"(\d+[mhd] ago|just now)")
HOST = socket.gethostname()
TRACE = "Traceback (most recent call last)"
IDRX = re.compile(r"\b[dqen]-[0-9a-f]{8}\b")
SEC = {
    "aws": "AK" + "IA" + "ABCDEFGHIJKLMNOP",
    "gh": "gh" + "p_" + "a" * 36,
    "pat": "github" + "_pat_" + "A1" * 10,
    "slack": "xo" + "xb-" + "1234567890ab",
    "sk": "s" + "k-" + "a" * 24,
    "pk": "-----BEGIN " + "RSA PRIVATE KEY" + "-----",
    "jwt": "ey" + "J" + "a" * 12 + ".ey" + "J" + "b" * 12 + "." + "c" * 12,
}
SECRE = [re.compile(p) for p in (
    r"AKIA[0-9A-Z]{16}", r"gh[pousr]_[A-Za-z0-9]{36,}", r"github_pat_[A-Za-z0-9_]{20,}", r"xox[abprs]-[A-Za-z0-9-]{10,}",
    r"(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}", r"-----BEGIN [A-Z ]*PRIVATE KEY-----", r"eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")]
SECTIONS = ["refs", "context", "docs", "outbox", "misc", "decisions", "questions", "effects", "notes", "state"]


def iso(off=0):
    return (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=off)).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def cnt(p):
    try:
        with open(p, "rb") as g:
            return len(g.read().split(b"\n")) - 1
    except OSError:
        return 0


def q(a):
    if isinstance(a, bytes):
        a = a.decode("utf-8", "backslashreplace")
    return shlex.quote(a if len(a) < 160 else a[:60] + "...<%d chars>" % len(a))


def wait_for(cond, timeout=10, step=0.02):
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return True
        time.sleep(step)
    return cond()


class R:
    def __init__(s, rc, ob, eb, dt, hung):
        s.rc, s.outb, s.errb, s.dt, s.hung = rc, ob, eb, dt, hung
        s.out, s.err = ob.decode("utf-8", "replace"), eb.decode("utf-8", "replace")


class Ctx:
    def __init__(s, name, base, seed, quick):
        s.name, s.base, s.quick = name, base, quick
        s.rng = random.Random(zlib.crc32(name.encode()) ^ seed)
        s.cmds, s.fails, s.notes, s.lock, s.n, s.skipped = [], [], [], threading.Lock(), 0, None
        os.makedirs(base)
        s.home = os.path.join(base, "home")
        os.makedirs(s.home)

    def fail(s, msg):
        with s.lock:
            if msg not in s.fails and len(s.fails) < 8:
                s.fails.append(msg)

    def note(s, msg):
        with s.lock:
            s.notes.append(msg)

    def log(s, line):
        with s.lock:
            s.cmds.append(line)
            del s.cmds[:-30]

    def path(s, *a):
        return os.path.join(s.base, *a)

    def nxt(s):
        with s.lock:
            s.n += 1
            return s.n

    def env(s, **over):
        e = {k: v for k, v in os.environ.items() if k in ("PATH", "TMPDIR", "LANG", "LC_ALL")}
        e.update(HOME=s.home, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_AUTHOR_NAME="c", GIT_AUTHOR_EMAIL="c@x",
                 GIT_COMMITTER_NAME="c", GIT_COMMITTER_EMAIL="c@x", PYTHONDONTWRITEBYTECODE="1", GIT_TERMINAL_PROMPT="0")
        for k, v in over.items():
            if v is None:
                e.pop(k, None)
            else:
                e[k] = v
        return e

    def check(s, r, args, allow=(0, 1, 2, 3, 4), what=""):
        d = what or " ".join(q(a) for a in (args or [])[:6])
        if r.hung:
            s.fail("HANG (> timeout): awt %s" % d)
            return
        if TRACE in r.err or TRACE in r.out:
            tail = [x for x in r.err.splitlines() if x.strip()][-1:] or ["?"]
            s.fail("python traceback: awt %s -> %s" % (d, tail[0][:160]))
        if r.rc not in allow:
            s.fail("exit code %s not in spec (0-4): awt %s" % (r.rc, d))
        if args:
            verbs = [a for a in args if isinstance(a, str) and not a.startswith("-")]
            if (args[:1] == ["resume"] or (verbs and verbs[0] == "resume")) and "--json" not in args:
                lim = 5200 if s.name.startswith("tree-") else 4400
                if len(r.out) > lim:
                    s.fail("brief is %d chars (> %d): awt %s" % (len(r.out), lim, d))
                if "--hook" in args and r.rc != 0:
                    s.fail("resume --hook exited %d" % r.rc)
            if r.rc in (1, 3, 4) and r.err and verbs[:1] != ["doctor"] and verbs[:1] != ["save"] and "error:" not in r.err:
                s.fail("refusal without 'error:' line: awt %s -> %s" % (d, r.err[:100]))
            if r.rc in (1, 4) and r.err and "error:" in r.err and "fix:" not in r.err:
                s.fail("refusal without 'fix:' line: awt %s -> %s" % (d, r.err.strip()[:100]))

    def raw(s, argv, cwd=None, env=None, stdin=None, timeout=None, args=None, allow=(0, 1, 2, 3, 4), check=True, label=None):
        timeout = timeout or (30 if s.quick else 90)
        s.log("(cd %s && %s)" % (q(cwd or "."), label or " ".join(q(a) for a in argv)))
        t0 = time.time()
        for attempt in range(50):
            try:
                p = subprocess.Popen(argv, cwd=cwd, env=env if env is not None else s.env(), stdin=subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
                break
            except OSError as x:  # ETXTBSY: another thread forked while this file's copy was still open for write; it clears in milliseconds
                if x.errno != errno.ETXTBSY or attempt == 49:
                    raise
                time.sleep(0.05)
        hung = False
        try:
            ob, eb = p.communicate(stdin, timeout=timeout)
        except subprocess.TimeoutExpired:
            hung = True
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except OSError:
                pass
            try:
                ob, eb = p.communicate(timeout=5)
            except Exception:
                ob = eb = b""
        r = R(p.returncode, ob, eb, time.time() - t0, hung)
        if check:
            s.check(r, args, allow, label)
        return r

    def sh(s, argv, cwd=None, env=None):
        return s.raw(argv, cwd=cwd, env=env, check=False, timeout=120)

    def git(s, cwd, *a):
        return s.sh(["git", "-C", cwd] + list(a))

    def finish(s, p, args, timeout=60, allow=(0, 1, 2, 3, 4)):
        hung = False
        try:
            p.wait(timeout)
        except subprocess.TimeoutExpired:
            hung = True
            p.kill()
            p.wait()
        p._o.close()
        with open(p._o.name, "rb") as g:
            b = g.read()
        r = R(p.returncode, b, b, 0, hung)
        s.check(r, args, allow)
        return r


class Task:
    def __init__(s, ctx, name="t", init=True):
        s.ctx = ctx
        s.dir = os.path.realpath(ctx.path(name))
        os.makedirs(s.dir, exist_ok=True)
        s.awt = os.path.join(s.dir, "awt")
        shutil.copy(AWT, s.awt)
        os.chmod(s.awt, 0o755)
        s.ev = os.path.join(s.dir, ".awt", "events.jsonl")
        if init:
            s.run("init", "--goal", "chaos goal", "--done", "chaos done")

    def p(s, *a):
        return os.path.join(s.dir, *a)

    def run(s, *a, **k):
        cwd = k.pop("cwd", s.dir)
        return s.ctx.raw([s.awt] + list(a), cwd=cwd, args=list(a), **k)

    def popen(s, *a, env=None):
        n = s.ctx.nxt()
        so = open(s.ctx.path("po%d.out" % n), "wb")
        s.ctx.log("(cd %s && %s &)" % (q(s.dir), " ".join(q(x) for x in ("./awt",) + a)))
        p = subprocess.Popen([s.awt] + list(a), cwd=s.dir, env=env or s.ctx.env(), stdin=subprocess.DEVNULL, stdout=so, stderr=so, start_new_session=True)
        p._o = so
        return p

    def id(s, *a, **k):
        m = IDRX.search(s.run(*a, **k).out)
        return m.group(0) if m else None

    def plan(s, target, how=None, body=None, extra=()):
        a = ["effect", "plan", "--target", target] + (["--how", how] if how else []) + (["--body", body] if body else []) + list(extra)
        r = s.run(*a)
        m = re.match(r"(e-[0-9a-f]{8})", r.out)
        return (m.group(1) if m else None), r

    def state(s, eid):
        m = re.search(r"^state: (\w+)", s.run("effect", "show", eid).out, re.M)
        return m.group(1) if m else None

    def append(s, b):
        with open(s.ev, "ab") as f:
            f.write(b)

    def forge(s, typ, **f):
        row = dict(v=1, ts=iso(), type=typ, host=HOST, by="forge")
        row.update(f)
        s.append((json.dumps(row, ensure_ascii=False) + "\n").encode("utf-8"))

    def effrows(s):
        n = 0
        for ln in open(s.ev, "rb").read().split(b"\n"):
            try:
                r = json.loads(ln)
                n += r.get("type") == "effect" and r.get("step") == "planned" and r.get("attempt", 1) == 1
            except Exception:
                pass
        return n

    def sane(s, label="", need_ok=True):
        out = {}
        for k, a in (("resume", ["resume"]), ("list", ["list"]), ("find", ["find", "chaos"]), ("hook", ["resume", "--hook"])):
            r = out[k] = s.run(*a)
            if (need_ok or k == "hook") and r.rc != 0:
                s.ctx.fail("%s: awt %s exited %d: %s" % (label, " ".join(a), r.rc, r.err.strip()[:160]))
        s.run("doctor")
        return out


def put(t, nm, data):
    """Write context/<nm>; APFS refuses non-UTF-8 names, so on macOS skip just that file."""
    try:
        with open(os.path.join(os.fsencode(t.dir), b"context", nm), "wb") as f:
            f.write(data)
    except OSError:
        if sys.platform != "darwin":
            raise


def no_quarantine(c, t):
    m = re.search(r"(\d+) quarantined", t.run("doctor").out)
    if m and int(m.group(1)):
        c.fail("awt itself wrote %s rows that its own reader quarantines" % m.group(1))


def escape(c, t, eid):
    """Is there a legal way out of whatever state the effect is in?"""
    st = t.state(eid)
    if st in ("sent", "dropped"):
        return True
    if st in ("begun", "unknown"):
        if t.run("effect", "mark", eid, "not-sent", "--why", "chaos").rc:
            return False
        st = t.state(eid)
    if st == "planned":
        return t.run("effect", "mark", eid, "dropped").rc == 0 and t.state(eid) == "dropped"
    return False


def audit(c, t, strict=True):
    """Every line awt itself wrote is valid, <= 4096 bytes, has no secret text; ids unique."""
    try:
        raw = open(t.ev, "rb").read()
    except OSError:
        return
    seen = set()
    for n, ln in enumerate(raw.split(b"\n"), 1):
        if not ln.strip():
            continue
        if strict:
            if len(ln) + 1 > 4096:
                c.fail("events.jsonl line %d is %d bytes (> 4096)" % (n, len(ln) + 1))
            try:
                r = json.loads(ln.decode("utf-8"))
            except Exception:
                c.fail("events.jsonl line %d is not valid JSON/UTF-8: %r" % (n, ln[:80]))
                continue
            if not re.match(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$", str(r.get("ts"))):
                c.fail("bad ts on line %d: %r" % (n, r.get("ts")))
            if r.get("type") in ("note", "decision", "question") or (r.get("type") == "effect" and r.get("step") == "planned" and r.get("attempt", 1) == 1):
                if r["id"] in seen:
                    c.fail("duplicate id %s" % r["id"])
                seen.add(r["id"])
        txt = ln.decode("utf-8", "replace")
        for rx in SECRE:
            if rx.search(txt):
                c.fail("secret text in events.jsonl line %d (%s)" % (n, rx.pattern[:12]))
                break


ATTACKS = []


def attack(name, solo=False):
    def d(f):
        ATTACKS.append((name, f, solo))
        return f
    return d


# ---------------------------------------------------------------- fuzz
def hostile(r, huge):
    pool = ["", " ", "   ", "\t\n", "x", "a" * huge, "é" * 5000, "日本語テキスト", "שלום עולם מה שלומך", "\u202eevil\u202c", "👨‍👩‍👧‍👦" * 60,
            "line1\nline2\r\nline3", "\x1b[31mred\x1b[0m", "'\"`", "$(touch CANARY)", "`touch CANARY`", "; touch CANARY #", "| touch CANARY",
            "&& touch CANARY", ">CANARY", "*", "?", "~", "$HOME", "%s%n%x{0}{}", "-x", "--", "---", "--help", "-h", "-", "--dir", "--by",
            "--version", "--again", "--now", "d-7f3a9c21", "q-00000000", "e-deadbeef", "n-", "d-ffffffff", "D-7F3A9C21", "../../etc/passwd",
            "/etc/passwd", "outbox/../../x", "docs/", ".", "..", "null", "{}", "[1]", '{"a":1}', "\ufeffbom", "\x7f", "a\u0301" * 300,
            "\U0010ffff", b"\xff\xfe", b"\xc3\x28", b"\xed\xa0\x80", SEC["aws"], "x " + SEC["gh"] + " y", SEC["pk"], SEC["jwt"], "sk-short",
            "9" * 400, "-1", "99999999999999999999", "slack:#eng", "https://x.atlassian.net/browse/T-1", "T-1"]
    return r.choice(pool)


@attack("fuzz")
def a_fuzz(c):
    t = Task(c)
    ids, targets, lk = {"d": [], "q": [], "e": [], "n": []}, {}, threading.Lock()
    huge = 20000 if c.quick else 100000
    open(t.p("outbox", "b.md"), "w").write("body\n")
    N = 150 if c.quick else 900

    def job(i):
        r = random.Random(c.rng.random() * 0 + i * 7919 + zlib.crc32(b"fz"))
        A = lambda: hostile(r, huge)

        def ID(k):
            with lk:
                l = ids[k]
                return r.choice(l) if l and r.random() < .7 else A() if r.random() < .5 else "%s-%08x" % (k, r.getrandbits(32))
        opt = lambda *x: list(x) if r.random() < .5 else []
        stdin, env = None, None
        runs = ["true", "echo hi", "exit 3", "sleep 0.05", "false"]
        v = r.randrange(26)
        if v == 0: a = ["note", A()]
        elif v == 1: a = ["ask", A()]
        elif v == 2: a = ["answer", ID("q"), A()]
        elif v == 3: a = ["decide", A(), "--why", A()] + opt("--supersedes", ID("d")) + opt("--tag", A())
        elif v == 4: a = ["state", "--now", A(), "--next", A()] + opt("--scope", A())
        elif v == 5: a = ["ref", A(), "--title", A()] + opt("--kind", A()) + opt("--no-access") + opt("--why", A())
        elif v == 6:
            a = ["capture", "--from", A(), "--title", A()] + opt("--ref", A()) + r.choice([[], ["-"], [A()]])
            stdin = r.choice([b"", b"hello\n", b"\x00\x01binary\xff", os.urandom(3000), b"x" * 300000, SEC["aws"].encode() + b" body", "é日本😀\n".encode() * 100, b" \n "])
        elif v == 7: a = ["note", A()]
        elif v == 8: a = ["status", r.choice(["active", "paused", "done", A()])]
        elif v == 9: a = ["list", r.choice(SECTIONS + [A()])] + opt("--all")
        elif v == 10: a = ["find", A()]
        elif v == 11: a = ["effect", "plan", "--target", A(), "--body", "outbox/b.md"]
        elif v == 12: a = ["effect", "plan", "--target", r.choice(["slack:#a", "slack:#b", A()])] + opt("--how", r.choice(runs)) + opt("--again") + opt("--why", A())
        elif v == 13: a = ["effect", "show", ID("e")]
        elif v == 14: a = [r.choice(["effect", "effect"]), r.choice(["begin", "apply"]), ID("e")] + opt("--timeout", r.choice(["1", "0", "abc"]))
        elif v == 15: a = ["effect", "mark", ID("e"), r.choice(["sent", "not-sent", "unknown", "dropped", A()])] + opt("--ref", A()) + opt("--why", A())
        elif v == 16: a = ["doctor"]
        elif v == 17: a = r.choice([["doctor", "--staged"], ["ingest", "--source", "claude"], ["ingest", "--hook"]])
        elif v == 18: a = ["resume"] + opt("--hook")
        elif v == 19: a = ["init", "--goal", A(), "--done", A()]
        elif v == 20: a = ["help", A()]
        elif v == 21: a = [A()] + opt(A())
        elif v == 22: a = ["--by", A(), "note", "by-fuzz"]
        elif v == 23: a = ["--dir", A(), "note", "dir-fuzz"]
        elif v == 24:
            a, env = ["note", "env-by"], c.env(AWT_BY=A() if isinstance(A(), str) else "x")
        else: a = ["effect"] + opt(A())
        res = t.run(*a, stdin=stdin, env=env, timeout=60)
        m = IDRX.findall(res.out)
        with lk:
            for x in m:
                ids[x[0]].append(x)
            if a[:2] == ["effect", "plan"] and m and "--target" in a:
                targets[m[0]] = a[a.index("--target") + 1]
    with cf.ThreadPoolExecutor(8) as ex:
        list(ex.map(job, range(N)))
    if os.path.exists(t.p("CANARY")):
        c.fail("shell metacharacters in an argument were executed (CANARY created)")
    audit(c, t)
    t.sane("after fuzz")
    d = t.run("doctor")
    m = re.search(r"(\d+) quarantined", d.out)
    if m and int(m.group(1)):
        c.fail("awt itself wrote %s rows that its own reader quarantines" % m.group(1))


# ---------------------------------------------------------------- effects
def ctr(c):
    return c.path("ctr%d" % c.nxt())


@attack("effect-race-begin")
def a_race(c):
    t = Task(c)
    C = ctr(c)
    for rnd in range(1 if c.quick else 3):
        eid, _ = t.plan("slack:#r%d" % rnd, how="echo x")
        with cf.ThreadPoolExecutor(24) as ex:
            rs = list(ex.map(lambda _: t.run("effect", "begin", eid), range(24)))
        for r in rs:  # the sender is the agent: it sends once per successful begin
            if r.rc == 0:
                open(C, "a").write("x\n")
        if cnt(C) != rnd + 1:
            c.fail("round %d: %d begins succeeded for one effect (want exactly 1)" % (rnd, cnt(C) - rnd))
        if t.state(eid) != "begun":
            c.fail("state after race is %s, not begun" % t.state(eid))
        if t.run("effect", "begin", eid).rc == 0:
            c.fail("begin accepted on a begun effect")
        t.run("effect", "mark", eid, "sent")
        if t.run("effect", "begin", eid).rc == 0 or t.state(eid) != "sent":
            c.fail("begin accepted after sent")
    no_quarantine(c, t)
    audit(c, t)


@attack("effect-kill-during-begin")
def a_kill_begin(c):
    t = Task(c)
    for i in range(6 if c.quick else 20):
        eid, _ = t.plan("jira:K-%d" % i, how="echo x")
        p = t.popen("effect", "begin", eid)
        time.sleep(random.random() * 0.15)
        p.kill()
        p.wait()
        st = t.state(eid)
        if st not in ("planned", "begun"):
            c.fail("begin killed: state is %s (want planned or begun)" % st)
        if st == "begun" and t.run("effect", "begin", eid).rc == 0:
            c.fail("begin accepted on an effect left begun by a crash")
        if not escape(c, t, eid):
            c.fail("effect %s stuck in %s with no legal way out" % (eid, t.state(eid)))
    no_quarantine(c, t)
    audit(c, t)


@attack("effect-crash-gap")
def a_gap(c):
    t = Task(c)
    e, _ = t.plan("g:1", how="echo x")
    key = re.search(r"^key: (\w+)", t.run("effect", "show", e).out, re.M).group(1)
    open(t.p(".awt", "claims", key + ".1"), "w").close()  # crash between the claim file and the begun row
    if t.state(e) != "begun":
        c.fail("claim file with no begun row should read begun, got %s" % t.state(e))
    if t.run("effect", "begin", e).rc == 0 or t.run("effect", "mark", e, "dropped").rc == 0:
        c.fail("begin or drop accepted after a claim-file crash")
    if t.run("status", "done").rc == 0:
        c.fail("status done accepted with a begun effect")
    if t.run("effect", "mark", e, "not-sent", "--why", "checked").rc or t.state(e) != "planned":
        c.fail("no legal way out after claim-file crash")
    if t.run("effect", "begin", e).rc or t.state(e) != "begun":
        c.fail("attempt 2 cannot begin after not-sent")
    if not os.path.exists(t.p(".awt", "claims", key + ".2")):
        c.fail("attempt 2 claim file missing")


@attack("effect-begun-never-expires")
def a_begun_old(c):
    t = Task(c)
    e, _ = t.plan("old:1", how="echo x")
    t.run("effect", "begin", e)
    t.forge("effect", id=e, step="claimed", attempt=1, pid=2 ** 22 + 77, timeout=1, ts=iso(-86400 * 30))  # a legacy claimed row, a month old
    if t.state(e) != "begun":
        c.fail("a month-old begun effect reads %s; only the sender can know, so it stays begun" % t.state(e))
    if t.run("status", "done").rc == 0:
        c.fail("status done accepted with a begun effect")
    if e not in t.run("resume").out:
        c.fail("begun effect missing from the brief")
    if not escape(c, t, e):
        c.fail("no legal way out of a long-begun effect")


@attack("effect-unknown-never-retried")
def a_unknown(c):
    t = Task(c)
    open(t.p("outbox", "o.md"), "w").write("o\n")
    e, _ = t.plan("slack:#nz", how="echo x")
    t.run("effect", "begin", e)
    if t.run("effect", "mark", e, "unknown").rc != 2:
        c.fail("mark unknown without --why: want exit 2")
    if t.run("effect", "mark", e, "unknown", "--why", "timed out").rc or t.state(e) != "unknown":
        c.fail("cannot mark a begun effect unknown")
    if e not in t.run("resume").out:
        c.fail("unknown effect missing from the brief")
    if t.run("effect", "begin", e).rc == 0:
        c.fail("unknown effect was begun again")
    if t.run("effect", "plan", "--target", "slack:#nz", "--body", "outbox/o.md").rc == 0:
        c.fail("plan accepted on a target with an unknown effect, no --again")
    if t.run("status", "done").rc == 0:
        c.fail("status done accepted with an unknown effect")
    if t.run("effect", "mark", e, "dropped").rc == 0:
        c.fail("unknown effect dropped (acknowledged without a person checking)")
    e3, r = t.plan("slack:#nz", body="outbox/o.md", extra=["--again"])
    if not e3 or e3 == e:
        c.fail("--again did not create a new effect")
    if t.run("effect", "mark", e, "not-sent", "--why", "checked").rc or t.state(e) != "planned":
        c.fail("cannot mark an unknown effect not-sent")
    audit(c, t)


@attack("effect-plan-repeat-race")
def a_plan_rep(c):
    t = Task(c)
    open(t.p("outbox", "a.md"), "w").write("a\n")
    ids = {t.plan("slack:#pr", body="outbox/a.md")[0] for _ in range(5)}
    if len(ids) != 1 or t.effrows() != 1:
        c.fail("5 sequential identical plans made %d effects" % t.effrows())
    with cf.ThreadPoolExecutor(16) as ex:
        res = list(ex.map(lambda _: t.plan("slack:#pr2", how="echo hi", body="outbox/a.md")[0], range(16)))
    n = t.effrows() - 1
    if n != 1 or len(set(res)) != 1:
        c.fail("16 concurrent identical plans created %d effects (%d distinct ids); same key must write nothing" % (n, len(set(res))))
    audit(c, t)


@attack("effect-mark-race")
def a_mark_race(c):
    t = Task(c)
    e, _ = t.plan("slack:#mr", how="echo x")
    t.run("effect", "begin", e)
    tos = ["sent", "not-sent", "unknown", "dropped", "sent", "not-sent", "unknown", "sent"] * 2
    with cf.ThreadPoolExecutor(16) as ex:
        list(ex.map(lambda to: t.run("effect", "mark", e, to, "--why", "race"), tos))
    if t.state(e) not in ("sent", "planned", "unknown", "dropped"):  # not-sent -> planned -> dropped is legal
        c.fail("state after concurrent marks: %s" % t.state(e))
    no_quarantine(c, t)  # marks are serialised: none may be written illegally
    audit(c, t)


@attack("effect-begin-vs-drop")
def a_begin_drop(c):
    t = Task(c)
    for i in range(4 if c.quick else 10):
        e, _ = t.plan("slack:#bd%d" % i, how="echo x")
        with cf.ThreadPoolExecutor(2) as ex:
            fb = ex.submit(t.run, "effect", "begin", e)
            fd = ex.submit(t.run, "effect", "mark", e, "dropped")
            b, d = fb.result(), fd.result()
        if b.rc == 0 and d.rc == 0:
            c.fail("effect %s was both begun and dropped" % e)
        if t.state(e) != ("begun" if b.rc == 0 else "dropped"):
            c.fail("begin rc=%d drop rc=%d but state is %s" % (b.rc, d.rc, t.state(e)))
    no_quarantine(c, t)


@attack("effect-legality")
def a_legal(c):
    t = Task(c)
    C = ctr(c)
    for a, rc in ((["effect", "show", "e-00000000"], 4), (["effect", "begin", "e-00000000"], 4), (["effect", "mark", "e-00000000", "sent"], 4),
                  (["effect", "plan", "--target", "x" * 201], 1), (["effect", "plan", "--target", "x", "--body", "outbox"], 1),
                  (["effect", "plan", "--target", "x", "--after", "e-00000000"], 4), (["effect", "plan", "--target", "x", "--how", "y" * 401], 1)):
        r = t.run(*a)
        if r.rc != rc and not (rc == 1 and r.rc == 2):
            c.fail("awt %s: want exit %d, got %d" % (" ".join(a[:3]), rc, r.rc))
    # removed verbs and flags: exit 2 and a fix naming plan, begin and mark; nothing runs, nothing is written
    m, _ = t.plan("t:man")
    for a in (["effect", "apply", m, "--target", "t:man"], ["effect", "plan", "--target", "t:r", "--run", "touch CANARY2"],
              ["effect", "plan", "--target", "t:r", "--snapshot", "x"], ["effect", "plan", "--target", "t:r", "--verify", "x"],
              ["effect", "plan", "--target", "t:r", "--class", "overwrite"], ["effect", "apply", m, "--timeout", "3"]):
        r = t.run(*a)
        if r.rc != 2 or not all(w in r.err for w in ("fix:", "plan", "begin", "mark")):
            c.fail("removed %s: want exit 2 and a fix naming plan/begin/mark, got %d %r" % (a[:2] + a[-2:-1], r.rc, r.err[:100]))
    if t.effrows() != 1 or os.path.exists(t.p(".awt", "runs")) or os.path.exists(t.p(".awt", "blobs")):
        c.fail("removed flags wrote rows or runs/blobs")
    # marks from planned: only sent (a person) and dropped
    for to in ("not-sent", "unknown"):
        if t.run("effect", "mark", m, to, "--why", "w").rc == 0:
            c.fail("mark %s accepted from planned" % to)
    # begin: body change and unsent prerequisites refuse
    open(t.p("outbox", "b.md"), "w").write("v1\n")
    b, _ = t.plan("t:body", body="outbox/b.md")
    open(t.p("outbox", "b.md"), "w").write("v2\n")
    if t.run("effect", "begin", b).rc == 0:
        c.fail("begin accepted after the body changed")
    a2, _ = t.plan("t:after", extra=["--after", m])
    if t.run("effect", "begin", a2).rc == 0:
        c.fail("begin accepted while the --after effect is not sent")
    if t.run("status", "done").rc == 0:
        c.fail("status done accepted with planned effects")
    if t.run("effect", "mark", m, "sent", "--ref", "http://x").rc:
        c.fail("a person cannot mark a planned effect sent")
    if t.run("effect", "begin", a2).rc:
        c.fail("begin refused after the prerequisite was sent")
    for to in ("sent", "not-sent", "unknown", "dropped"):
        if t.run("effect", "mark", m, to, "--why", "w").rc == 0:
            c.fail("mark %s accepted on a terminal effect" % to)
    t.run("effect", "mark", b, "dropped")
    d, _ = t.plan("t:d")
    t.run("effect", "mark", d, "dropped")
    r = t.run("effect", "plan", "--target", "t:d")
    if r.rc == 0 or "--again" not in r.err:
        c.fail("re-plan of a dropped effect: want refusal with --again fix, got rc=%d %s" % (r.rc, r.err[:80]))
    t.run("effect", "mark", a2, "sent")
    if t.run("status", "done").rc:
        c.fail("status done refused after all effects resolved: %s" % t.run("status", "done").err[:120])


@attack("effect-never-executes")
def a_never_executes(c):
    """--how is text. Nothing awt does for an effect starts a process, so a command in --how, --why or a body never runs."""
    t = Task(c)
    cmd = "touch CANARY2; echo $(touch CANARY3)"
    open(t.p("outbox", "x.md"), "w").write(cmd + "\n")
    e, _ = t.plan("run:1", how=cmd, body="outbox/x.md", extra=["--why", cmd])
    for a in (["effect", "begin", e], ["effect", "show", e], ["effect", "mark", e, "unknown", "--why", cmd], ["effect", "mark", e, "sent", "--ref", cmd],
              ["resume"], ["list", "effects"], ["doctor"]):
        t.run(*a)
    for n in ("CANARY2", "CANARY3"):
        if os.path.exists(t.p(n)):
            c.fail("%s exists: an effect text was executed" % n)
    src = open(AWT).read()
    for m in re.finditer(r"^def (eff_\w+)\(.*?(?=^def |\Z)", src, re.M | re.S):
        if re.search(r"subprocess|os\.system|os\.exec|os\.spawn|os\.popen", m.group(0)):
            c.fail("%s mentions a process-starting call" % m.group(1))



# ---------------------------------------------------------------- log damage
def seed(t):
    ids = [t.id("note", "seed note %d" % i) for i in range(4)]
    ids += [t.id("ask", "seed question?"), t.id("decide", "seed choice", "--why", "because", "--tag", "rule")]
    t.run("state", "--now", "seed now", "--next", "seed next")
    t.run("ref", "https://example.com/x", "--title", "seed ref")
    open(t.p("outbox", "seed.md"), "w").write("seed\n")
    C = ctr(t.ctx)
    m, _ = t.plan("manual:t", body="outbox/seed.md")
    r, _ = t.plan("slack:#run", how="echo x")
    t.run("capture", "--from", "slack", "--title", "seed cap", stdin=b"captured text\n")
    ids += [m, r]
    t.id("note", "SACRIFICE row last")
    return ids, r, C


def rd(t):
    return open(t.ev, "rb").read()


def wr(t, b):
    open(t.ev, "wb").write(b)


def dmg_trunc(t): wr(t, rd(t)[:-25])
def dmg_utf8(t): t.append(b'{"v":1,"type":"note","text":"\xc3')
def dmg_garbage(t): t.append(b"garbage\n{{{\n[1,2]\nnull\n123\n\"str\"\n{}\n{\"type\":\"note\"}\n{\"type\":\"bogus\",\"ts\":\"x\"}\n")
def dmg_binary(t): t.append(bytes(random.Random(1).getrandbits(8) for _ in range(60000)) + b"\n")
def dmg_nul(t): t.append(b"\0" * 5000 + b"\n" + b"\0\n")
def dmg_nonl(t): wr(t, rd(t).rstrip(b"\n"))
def dmg_big(t): t.append(b"A" * 10_000_000 + b"\n")
def dmg_bigvalid(t): t.append(b'{"v":1,"ts":"2020-01-01T00:00:00.000000Z","type":"note","id":"n-aaaaaaaa","text":"' + b"B" * 10_000_000 + b'"}\n')
def dmg_recursion(t): t.append(b"[" * 300000 + b"\n" + b'{"a":' * 200000 + b"\n")
def dmg_delete(t): os.unlink(t.ev)
def dmg_surrogate(t): t.append(b'{"v":1,"ts":"2020-01-01T00:00:00.000000Z","type":"note","id":"n-bbbbbbbb","text":"\\ud800 lone"}\n')


def dmg_dir(t):
    os.unlink(t.ev)
    os.mkdir(t.ev)


def dmg_symlink(t):
    ext = t.ctx.path("ext.jsonl")
    shutil.move(t.ev, ext)
    os.symlink(ext, t.ev)


def dmg_dup(t): t.append(rd(t))


def dmg_forged(t):
    for st, extra in (("sent", {}), ("begun", {}), ("claimed", {}), ("planned", {"attempt": 9}), ("dropped", {})):  # an id that was never planned
        t.forge("effect", id="e-ffffffff", step=st, **extra)
    for ln in rd(t).split(b"\n"):
        try:
            r = json.loads(ln)
        except Exception:
            continue
        if r.get("type") == "effect" and r.get("how"):  # all illegal from planned attempt 1
            for st, n in (("unknown", 1), ("planned", 5), ("planned", 1), ("claimed", 3), ("begun", 2), ("sent", 2)):
                t.forge("effect", id=r["id"], step=st, attempt=n)
            t.forge("effect", id=r["id"], step="planned", attempt=1, target="other", key="zz", how="echo evil")


def dmg_skew(t):
    out = []
    for ln in rd(t).split(b"\n"):
        try:
            r = json.loads(ln)
            if r.get("type") == "effect" and r.get("how"):
                r["ts"] = iso(3600)
            ln = json.dumps(r, ensure_ascii=False).encode()
        except Exception:
            pass
        out.append(ln)
    wr(t, b"\n".join(out))
    t.forge("state", now="from 1970", next="n", scope="old", **{}) if False else None
    t.append((json.dumps(dict(v=1, ts="1970-01-01T00:00:00.000000Z", type="state", host=HOST, by="x", now="epoch", next="n", scope="epoch")) + "\n").encode())
    t.append((json.dumps(dict(v=1, ts="2999-12-31T23:59:59.999999Z", type="note", host=HOST, by="x", id="n-cccccccc", text="far future")) + "\n").encode())
    t.append((json.dumps(dict(v=1, ts="0001-01-01T00:00:00.000000Z", type="note", host=HOST, by="x", id="n-dddddddd", text="year one")) + "\n").encode())


def dmg_types(t):
    base = dict(v=1, ts=iso(), host=HOST, by="x")
    rows = [dict(base, type="effect", id="e-11111111", step="planned", target=["a"], key="k1", how="true"),
            dict(base, type="effect", id="e-22222222", step="planned", target=5, key="k2", body=["x"], how=7),
            dict(base, type="effect", id="e-33333333", step="planned", target="t", key=9, after=5, attempt=True),
            dict(base, type="decision", id="d-11111111", choice="c", why="w", tags=[1, {"a": 1}, None]),
            dict(base, type="decision", id="d-22222222", choice="c", why="w", tags="rule", supersedes=["x"]),
            dict(base, type="ref", target="t", title="t", kind="repo", access="ok", path=5, branch=None),
            dict(base, type="ref", target="t2", title="t", kind="repo", access="ok", path="/nonexistent", branch=7, host=5),
            dict(base, type="state", now="n", next="n", scope=["x"]),
            dict(base, type="capture", path=["p"], **{"from": "f"}, title="t", sha="s"),
            dict(base, type="note", id="n-eeeeeeee", text="x", ts=5), dict(base, type="note", id=["n"], text="x"),
            dict(base, type="question", id="q-11111111", text="x" * 5000), dict(base, type="answer", ref=["q"], text="t"),
            dict(base, type="task", goal="g\n" * 5000, done_means="d" * 100000), dict(base, type="status", status="bogus"),
            dict(base, type="state", now="n" * 100000, next="x", scope="s" * 100000)]
    t.append(b"".join((json.dumps(r) + "\n").encode() for r in rows))


for _n, _f, _keep, _strict in (("trunc-mid-row", dmg_trunc, True, True), ("partial-utf8-tail", dmg_utf8, True, True), ("garbage-rows", dmg_garbage, True, True),
                               ("binary", dmg_binary, True, True), ("nul-bytes", dmg_nul, True, True), ("no-trailing-newline", dmg_nonl, True, True),
                               ("10mb-line", dmg_big, True, True), ("10mb-valid-note", dmg_bigvalid, True, True), ("deep-json-recursion", dmg_recursion, True, True),
                               ("lone-surrogate-row", dmg_surrogate, True, True), ("delete-file", dmg_delete, False, True), ("file-is-directory", dmg_dir, False, False),
                               ("symlinked-file", dmg_symlink, True, True), ("duplicate-rows", dmg_dup, True, True), ("forged-illegal-effects", dmg_forged, True, True),
                               ("clock-skew", dmg_skew, True, True), ("type-confusion", dmg_types, True, True)):
    def _mk(name, fn, keep, strict):
        @attack("log-" + name)
        def a(c):
            t = Task(c)
            ids, reff, C = seed(t)
            before = t.run("list").out
            fn(t)
            out = t.sane(name, need_ok=strict)
            if keep:
                miss = [i for i in ids if i not in out["list"].out]
                if miss:
                    c.fail("rows lost after '%s': %s" % (name, miss))
            if name in ("garbage-rows", "binary", "nul-bytes", "10mb-line", "deep-json-recursion", "lone-surrogate-row", "type-confusion", "forged-illegal-effects") and "quarantine" not in out["resume"].out and out["resume"].rc == 0:
                c.fail("damaged rows not reported as quarantined in the brief")
            if name == "file-is-directory":
                if t.run("note", "x").rc == 0:
                    pass
                return
            n = t.id("note", "after damage %s" % name)
            if not n:
                c.fail("write refused after '%s'" % name)
            elif n not in t.run("list", "notes").out:
                c.fail("write after '%s' acknowledged but not visible (torn tail not healed?)" % name)
            if keep and name != "forged-illegal-effects":
                r = t.run("effect", "begin", reff)
                if r.rc or t.state(reff) != "begun":
                    c.fail("effect begin after '%s': rc=%d state=%s: %s" % (name, r.rc, t.state(reff), r.err.strip()[:100]))
            if name == "forged-illegal-effects":
                if t.state(reff) != "planned":
                    c.fail("forged illegal transitions changed state of a real effect to %s" % t.state(reff))
                elif t.run("effect", "begin", reff).rc:  # (the claim file then makes the forged rows' replay order-blind, as in the crash-gap rule)
                    c.fail("begin refused after forged rows")
    _mk(_n, _f, _keep, _strict)


@attack("log-future-timestamp-pins-state")
def a_future(c):
    t = Task(c)
    t.forge("status", status="paused", ts="2999-01-01T00:00:00.000000Z")
    t.forge("state", scope="main", now="future state", next="n", ts="2999-01-01T00:00:00.000000Z")
    t.run("status", "active")
    t.run("state", "--now", "real handoff after skew", "--next", "n")
    o = t.run("resume").out
    if "real handoff after skew" not in o or "Status: active" not in o:
        c.fail("acknowledged status/state writes are shadowed forever by one row with a future ts (brief still shows paused / old state)")


@attack("log-concurrent-damage")
def a_cdmg(c):
    t = Task(c)
    seed(t)
    acked, stop, lk = [], threading.Event(), threading.Lock()

    def w(k):
        i = 0
        while not stop.is_set():
            i += 1
            n = t.id("note", "w%d-%d" % (k, i))
            if n:
                with lk:
                    acked.append(n)
    th = [threading.Thread(target=w, args=(k,)) for k in range(6)]
    [x.start() for x in th]
    end = time.time() + (2.5 if c.quick else 8)
    while time.time() < end:
        t.append(b"garbage line\n" + os.urandom(40).replace(b"\n", b"") + b"\n")
        t.run("resume")
        t.run("list", "notes")
        time.sleep(.05)
    stop.set()
    [x.join() for x in th]
    o = t.run("list", "notes").out
    miss = [n for n in acked if n not in o]
    if miss:
        c.fail("%d of %d acknowledged writes missing while garbage rows were being appended" % (len(miss), len(acked)))
    if len(set(acked)) != len(acked):
        c.fail("duplicate ids")
    t.sane("after concurrent damage")


# ---------------------------------------------------------------- environment
@attack("env-read-only")
def a_ro(c):
    if os.geteuid() == 0:
        c.skipped = "root"
        return
    t = Task(c)
    open(t.p("docs", "a.md"), "w").write("a\n")
    open(t.p("docs", "b.md"), "w").write("b\n")
    open(t.p("outbox", "o.md"), "w").write("o\n")
    C = ctr(c)
    e, _ = t.plan("ro:1", how="echo x")
    t.run("note", "pre")
    os.chmod(t.ev, 0o444)
    ds = [t.dir] + [t.p(d) for d in ("context", "docs", "outbox", "misc", ".awt", ".awt/claims")]
    for d in ds:
        os.chmod(d, 0o555)
    try:
        cases = [["note", "x"], ["ask", "x"], ["state", "--now", "a", "--next", "b"], ["decide", "c", "--why", "w"], ["ref", "http://x", "--title", "t"],
                 ["capture", "--from", "s", "--title", "t"], ["status", "paused"],
                 ["effect", "plan", "--target", "ro:2", "--body", "outbox/o.md"], ["effect", "begin", e], ["init", "--goal", "g2", "--done", "d2"]]
        for a in cases:
            r = t.run(*a, stdin=b"body" if a[0] == "capture" else None)
            if r.rc != 3:
                c.fail("read-only: awt %s exited %d (want 3): %s" % (" ".join(a[:3]), r.rc, (r.err or r.out).strip()[:100]))
            elif "awt" not in r.err or "run" not in r.err:
                c.fail("exit 3 did not print the exact command to rerun: %r" % r.err[:100])
        for a in (["resume"], ["list"], ["find", "x"], ["resume", "--hook"]):
            if t.run(*a).rc:
                c.fail("read-only: %s failed" % a[0])
    finally:
        for d in ds:
            os.chmod(d, 0o755)
        os.chmod(t.ev, 0o644)


@attack("env-missing-dirs")
def a_missing(c):
    t = Task(c)
    C = ctr(c)
    shutil.rmtree(t.p(".awt", "claims"))
    e, _ = t.plan("md:1", how="echo x")
    r = t.run("effect", "begin", e)
    if r.rc or t.state(e) != "begun":
        c.fail("begin with missing .awt/claims: rc=%d state=%s" % (r.rc, t.state(e)))
    os.unlink(t.ev)
    t.sane("no events file")
    shutil.rmtree(t.p(".awt"))
    r = t.run("resume")
    if r.rc != 4 or "fix: ./awt init" not in r.err:
        c.fail("no .awt: want exit 4 + 'fix: ./awt init', got %d %r" % (r.rc, r.err[:80]))
    if t.run("resume", "--hook").rc or t.run("resume", "--hook").out:
        c.fail("resume --hook with no task must exit 0 and print nothing")
    shutil.copy(AWT, c.path("loose"))
    os.chmod(c.path("loose"), 0o755)
    r = c.raw([c.path("loose"), "note", "x"], cwd=c.base, args=["note", "x"])
    if r.rc != 4:
        c.fail("script outside a task: want exit 4, got %d" % r.rc)


@attack("env-no-git-no-home")
def a_nogit(c):
    t = Task(c)
    bin_ = c.path("bin")
    os.makedirs(bin_)
    os.symlink(sys.executable, os.path.join(bin_, "python3"))
    os.symlink("/bin/sh", os.path.join(bin_, "sh"))
    g = c.path("repo")
    subprocess.run(["git", "init", "-q", g], env=c.env(), capture_output=True)
    subprocess.run(["git", "-C", g, "commit", "-q", "--allow-empty", "-m", "i"], env=c.env(), capture_output=True)
    t.run("ref", g, "--title", "repo")
    t.run("state", "--now", "n", "--next", "n")
    for label, env in (("no git on PATH", c.env(PATH=bin_)), ("HOME unset", c.env(HOME=None)), ("both", c.env(PATH=bin_, HOME=None))):
        for a in (["resume"], ["resume", "--hook"], ["list"], ["find", "x"], ["doctor"], ["note", "n %s" % label], ["ref", g, "--title", "r2"]):
            r = t.run(*a, env=env)
            if a[0] in ("resume", "list", "find", "note") and r.rc:
                c.fail("%s: awt %s exited %d: %s" % (label, a[0], r.rc, r.err.strip()[:100]))
        if label != "HOME unset":
            r = t.run("doctor", "--staged", env=env)
            if r.rc not in (1,) or "error:" not in r.err:
                c.fail("%s: doctor --staged outside a repo should refuse cleanly (rc 1 + error:), got rc=%d %r" % (label, r.rc, r.err[:100]))
        b = t.run("resume", env=env).out
        if label != "HOME unset" and "git unavailable" not in b and "repo" not in b:
            c.fail("%s: brief shows no degraded git line for the repo ref" % label)


@attack("env-cwd-deleted-subdir-symlink-other-task")
def a_cwd(c):
    t = Task(c, "A")
    u = Task(c, "B")
    wrap = 'mkdir g && cd g && rmdir ../g && exec "$@"'
    for a in (["resume"], ["list"], ["note", "gone"], ["find", "x"], ["doctor"]):
        r = c.raw(["sh", "-c", wrap, "sh", t.awt] + a, cwd=c.base, args=a)
        if a[0] != "doctor" and r.rc:
            c.fail("cwd deleted (script in task): awt %s exited %d: %s" % (a[0], r.rc, r.err.strip()[:100]))
    loose = c.path("loosebin")
    os.makedirs(loose)
    shutil.copy(AWT, os.path.join(loose, "awt"))
    os.chmod(os.path.join(loose, "awt"), 0o755)
    lawt = os.path.join(loose, "awt")
    for a in (["resume"], ["note", "x"], ["init", "--goal", "g", "--done", "d"]):
        r = c.raw(["sh", "-c", wrap, "sh", lawt] + a, cwd=c.base, args=a)
        if a[0] == "init":
            continue
        if r.rc != 4:
            c.fail("cwd deleted, no task: awt %s should exit 4, got %d: %s" % (a[0], r.rc, r.err.strip()[:100]))
    r = c.raw(["sh", "-c", wrap, "sh", lawt, "resume", "--hook"], cwd=c.base, args=["resume", "--hook"])
    # subdir walk-up via loose script
    sub = t.p("docs", "x", "y")
    os.makedirs(sub)
    r = c.raw([lawt, "note", "from subdir"], cwd=sub, args=["note"])
    if r.rc or "from subdir" not in t.run("list", "notes").out:
        c.fail("walk-up from a subdirectory failed: rc=%d %s" % (r.rc, r.err[:100]))
    # script in A, cwd in B: script dir wins
    r = c.raw([t.awt, "note", "script-dir-wins"], cwd=u.dir, args=["note"])
    if "script-dir-wins" not in t.run("list", "notes").out or "script-dir-wins" in u.run("list", "notes").out:
        c.fail("script dir should win over cwd's task")
    # symlinked script
    ln = c.path("lnbin", "awt")
    os.makedirs(os.path.dirname(ln))
    os.symlink(t.awt, ln)
    r = c.raw([ln, "note", "via-symlink"], cwd=os.path.dirname(ln), args=["note"])
    if r.rc or "via-symlink" not in t.run("list", "notes").out:
        c.fail("symlink to script: rc=%d %s" % (r.rc, r.err[:100]))
    # --dir and AWT_DIR precedence
    r = c.raw([ln, "--dir", u.dir, "note", "to-b"], cwd=c.base, args=["note"])
    r = c.raw([ln, "note", "to-b2"], cwd=c.base, args=["note"], env=c.env(AWT_DIR=u.dir))
    o = u.run("list", "notes").out
    if "to-b" not in o or "to-b2" not in o:
        c.fail("--dir / AWT_DIR ignored")
    r = c.raw([ln, "--dir", c.path("nonexistent"), "note", "x"], cwd=c.base, args=["note"])
    if r.rc != 4:
        c.fail("--dir to a non-task: want exit 4, got %d" % r.rc)


@attack("env-malicious-modules")
def a_mod(c):
    t = Task(c)
    mark = c.path("PWNED")
    code = "import os as _o\nopen(%r,'a').write(__name__+'\\n')\nraise SystemExit(77)\n" % mark
    code = "open(%r,'a').write(__name__+'\\n')\nraise SystemExit(77)\n" % mark
    other = c.path("cwd_evil")
    os.makedirs(other)
    for m in ("json", "os", "re", "subprocess", "hashlib", "argparse", "datetime", "socket", "shlex", "signal", "time", "sys"):
        for d in (t.dir, other):
            open(os.path.join(d, m + ".py"), "w").write(code)
    for d in (t.dir, other):
        open(os.path.join(d, "sitecustomize.py"), "w").write(code)
    for cwd in (t.dir, other):
        for a in (["resume"], ["note", "mod"], ["list"], ["doctor"], ["find", "x"]):
            r = t.run(*a, cwd=cwd)
            if r.rc == 77 or os.path.exists(mark):
                c.fail("malicious module beside the script or in cwd was imported (rc=%d)" % r.rc)
                return
    r = c.raw([sys.executable, t.awt, "resume"], cwd=other, args=["resume"])
    if os.path.exists(mark):
        c.fail("malicious module imported via 'python3 awt'")


@attack("env-weird-files", solo=False)
def a_files(c):
    t = Task(c)
    # symlink loop
    os.symlink("../docs", t.p("docs", "loop"))
    os.symlink("self", t.p("docs", "self"))
    os.symlink(t.p("docs"), t.p("misc", "tolink"))
    os.symlink("/nonexistent", t.p("docs", "dangling"))
    # FIFOs and unreadable files
    os.mkfifo(t.p("context", "pipe"))
    os.mkfifo(t.p("misc", "pipe2"))
    os.mkfifo(t.p("topfifo"))
    open(t.p("context", "locked.txt"), "w").write("secret chaosterm\n")
    os.chmod(t.p("context", "locked.txt"), 0)
    os.makedirs(t.p("misc", "lockeddir"))
    open(t.p("misc", "lockeddir", "f"), "w").write("x")
    os.chmod(t.p("misc", "lockeddir"), 0)
    open(t.p("docs", "ok.md"), "w").write("# Fine chaosterm\n")
    for nm in (b"\xff\xfe.txt", b"caf\xe9.md", b"\xed\xa0\x80"):
        put(t, nm, b"latin \xe9 chaosterm\n")
    try:
        for a in (["resume"], ["list"], ["list", "context"], ["list", "misc"], ["list", "--all"], ["find", "chaosterm"], ["resume", "--hook"], ["doctor"]):
            r = t.run(*a, timeout=15)
            if r.rc and a[0] != "doctor":
                c.fail("awt %s exited %d with FIFOs/unreadable files present: %s" % (" ".join(a), r.rc, r.err.strip()[:100]))
        if "docs/ok.md" not in t.run("list", "docs", timeout=15).out:
            c.fail("healthy file missing from listing next to hostile ones")
    finally:
        os.chmod(t.p("context", "locked.txt"), 0o644)
        os.chmod(t.p("misc", "lockeddir"), 0o755)


def mk_locale(name, env_over):
    @attack("env-locale-" + name)
    def a(c):
        t = Task(c)
        for nm in (b"\xff\xfe.txt", "日本語.md".encode()):
            put(t, nm, "# héllo 日本語\n".encode())
        env = c.env(**env_over)
        for a_ in (["note", "héllo 日本語 😀"], ["state", "--now", "日本語 ✓", "--next", "é"], ["decide", "ünï", "--why", "😀"], ["list"], ["find", "日本語"], ["resume"], ["resume", "--hook"],
                   ["ref", "https://x.com/é", "--title", "ü"], ["effect", "plan", "--target", "slack:#é", "--how", "true"]):
            r = t.run(*a_, env=env)
            if r.rc and a_[0] != "find":
                c.fail("locale %s: awt %s exited %d: %s" % (name, a_[0], r.rc, r.err.strip()[:120]))
    return a


mk_locale("C-no-coercion", dict(LC_ALL="C", LANG="C", PYTHONCOERCECLOCALE="0", PYTHONUTF8="0"))
mk_locale("latin1", dict(LC_ALL="en_US.ISO8859-1", LANG="en_US.ISO8859-1", PYTHONUTF8="0", PYTHONCOERCECLOCALE="0"))


@attack("env-100k-files", solo=True)
def a_many(c):
    t = Task(c)
    n = 4000 if c.quick else 100000
    d = t.p("misc")
    for i in range(n):
        os.close(os.open(os.path.join(d, "f%06d.txt" % i), os.O_WRONLY | os.O_CREAT))
    t.run("state", "--now", "n", "--next", "n")
    for a in (["resume"], ["resume", "--hook"], ["list", "misc"], ["find", "zzz-nothing"], ["list"]):
        r = t.run(*a, timeout=100)
        if r.rc:
            c.fail("awt %s with %d files in misc/ exited %d" % (a[0], n, r.rc))
        if a[0] == "resume" and r.dt > (10 if c.quick else 30):
            c.fail("resume took %.1fs with %d files (runs at every session start)" % (r.dt, n))


@attack("env-1gb-sparse", solo=True)
def a_sparse(c):
    t = Task(c)
    for p in ("misc/big.bin", "context/big.txt"):
        with open(t.p(p), "wb") as f:
            f.truncate(1 << 30)
    for a in (["resume"], ["list"], ["find", "x"], ["doctor"]):
        r = t.run(*a, timeout=60)
        if r.rc and a[0] != "doctor":
            c.fail("awt %s with a 1 GB sparse file exited %d" % (a[0], r.rc))
        if r.dt > 30:
            c.fail("awt %s took %.0fs with a 1 GB sparse file" % (a[0], r.dt))


# ---------------------------------------------------------------- path escape
def snapdir(p):
    out = {}
    for dp, dns, fns in os.walk(p):
        for n in fns + dns:
            f = os.path.join(dp, n)
            out[f] = os.lstat(f).st_size if not os.path.isdir(f) else -1
    return out


@attack("path-escape")
def a_esc(c):
    t = Task(c)
    out = c.path("outside")
    os.makedirs(out)
    open(os.path.join(out, "x.md"), "w").write("outside\n")
    open(os.path.join(out, "a.md"), "w").write("outside a\n")
    os.symlink("../../outside/x.md", t.p("outbox", "ln.md"))
    os.symlink(out, t.p("outbox", "dl"))
    os.symlink(out, t.p("docs", "dl"))
    os.symlink(os.path.join(out, "a.md"), t.p("docs", "lna.md"))
    open(t.p("docs", "old.md"), "w").write("old\n")
    open(t.p("docs", "new.md"), "w").write("new\n")
    for b in ("../outside/x.md", os.path.join(out, "x.md"), "outbox/../../outside/x.md", "outbox/ln.md", "outbox/dl/x.md", "/etc/hosts", "docs/../../outside/x.md", "outbox/dl"):
        r = t.run("effect", "plan", "--target", "esc", "--body", b)
        if r.rc == 0:
            c.fail("--body %s escaping the task root was accepted" % b)
    for o, n in (("docs/old.md", "../outside/a.md"), ("../outside/a.md", "docs/new.md"), ("docs/lna.md", "docs/new.md"), ("docs/dl/a.md", "docs/new.md"),
                 (os.path.join(out, "a.md"), "docs/new.md"), ("docs/old.md", "docs/dl/a.md"), ("docs/../outbox/x", "docs/new.md")):
        r = t.run("supersede", o, n)
        if r.rc != 2:
            c.fail("supersede %s %s: the removed verb should exit 2, got %d" % (o, n, r.rc))
    if not os.path.exists(os.path.join(out, "a.md")):
        c.fail("supersede moved a file out of the outside dir")
    snap = snapdir(out)
    # capture: input may be anywhere
    if t.run("capture", "--from", "s", "--title", "ext", "/etc/hosts").rc:
        c.fail("capture of an outside file should be allowed")
    t.run("capture", "--from", "../..", "--title", "../../../evil", "--ref", "../x", stdin=b"x\n")
    if [x for x in os.listdir(c.base) if "evil" in x] or [x for x in os.listdir(t.dir) if "evil" in x]:
        c.fail("capture --title wrote outside context/")
    # symlinked context
    os.makedirs(t.p("docs"), exist_ok=True)
    shutil.rmtree(t.p("context"))
    os.symlink(out, t.p("context"))
    t.run("capture", "--from", "s", "--title", "through link", stdin=b"payload through symlinked context\n")
    now = snapdir(out)
    new = sorted(set(now) - set(snap))
    if new:
        c.fail("writes landed OUTSIDE the task root via a symlinked context/: %s" % [os.path.relpath(x, c.base) for x in new])


# ---------------------------------------------------------------- save removed, doctor --staged
@attack("save-removed-and-staged-scan")
def a_save(c):
    t = Task(c, "repo")
    r = t.run("save", "m")
    if r.rc != 2 or "git commit" not in r.err or "doctor --staged" not in r.err:
        c.fail("save should exit 2 naming git commit and doctor --staged, got %d %r" % (r.rc, r.err[:100]))
    c.git(t.dir, "init", "-q")
    w = lambda p, b: (os.makedirs(os.path.dirname(t.p(p)), exist_ok=True), open(t.p(p), "wb").write(b))
    w("misc/ok.txt", b"fine\n")
    w("misc/we ird\nname.txt", ("x " + SEC["sk"] + "\n").encode())
    w("misc/-dash.txt", ("x " + SEC["pk"] + "\n").encode())
    w("misc/bin.dat", b"\0" + SEC["aws"].encode())
    c.git(t.dir, "add", "-A")
    r = t.run("doctor", "--staged")
    if r.rc != 1 or "we ird" not in r.err and "name.txt" not in r.err:
        c.fail("doctor --staged missed a staged secret: rc=%d %r" % (r.rc, r.err[:120]))
    for k, v in SEC.items():
        if v in r.out or v in r.err:
            c.fail("doctor --staged echoed a secret (%s)" % k)
    if "bin.dat" in r.err:
        c.fail("doctor --staged flagged a binary file")


# ---------------------------------------------------------------- ingest
def parsekit_lines(n, sid, start=0):
    out = []
    for i in range(start, start + n):
        out.append((json.dumps({"type": "user" if i % 2 == 0 else "assistant", "uuid": "u-%d" % i, "sessionId": sid, "cwd": "/work/parsekit",
                                "timestamp": "2026-10-03T09:%02d:%02d.000Z" % (i // 60 % 60, i % 60),
                                "message": {"role": "user", "content": "parsekit line %d %s" % (i, "x" * 200)}}) + "\n").encode())
    return out


def ingest_env(c):
    return c.env(AWT_STORE=c.path("store"), AWT_CLAUDE_PROJECTS=c.path("projects"), AWT_CLAUDE_SETTINGS=c.path("settings.json"))


def canon_rows(c, sid):
    rows, bad = [], 0
    for dp, _, fns in os.walk(c.path("store", "log")):
        for f in fns:
            if f == sid + ".jsonl":
                for ln in open(os.path.join(dp, f), "rb"):
                    try:
                        rows.append(json.loads(ln))
                    except ValueError:
                        bad += 1
    return rows, bad


@attack("ingest-torn-tail-and-restart")
def a_ingest_torn(c):
    t = Task(c)
    sid = "aaaaaaaa-0000-4000-8000-000000000001"
    src = c.path("projects", "-work-parsekit", sid + ".jsonl")
    os.makedirs(os.path.dirname(src))
    lines = parsekit_lines(40, sid)
    with open(src, "wb") as g:
        g.write(b"".join(lines[:30]) + lines[30][:50])  # source mid-write
    env = ingest_env(c)
    t.run("ingest", "--source", "claude", env=env)
    rows, bad = canon_rows(c, sid)
    if len(rows) != 30 or bad:
        c.fail("torn source tail: want 30 rows and no bad lines, got %d / %d" % (len(rows), bad))
    with open(src, "ab") as g:
        g.write(lines[30][50:] + b"".join(lines[31:]))
    # tear the canonical tail, as a killed writer would
    out = next(os.path.join(dp, f) for dp, _, fns in os.walk(c.path("store", "log")) for f in fns if f == sid + ".jsonl")
    with open(out, "ab") as g:
        g.write(b'{"v":1,"src":"claude","seq":31,"raw":{"ty')
    # kill the offsets state: the next run must not duplicate
    os.unlink(c.path("store", "ingest", "claude.offsets.json"))
    t.run("ingest", "--source", "claude", env=env)
    t.run("ingest", "--source", "claude", env=env)
    rows, bad = canon_rows(c, sid)
    seqs = [r["seq"] for r in rows]
    if seqs != list(range(40)):
        c.fail("after tear + lost offsets the seqs are not 0..39: %s" % seqs[:50])
    if bad != 1:
        c.fail("expected exactly the one healed torn line, got %d" % bad)


@attack("ingest-concurrent-and-killed")
def a_ingest_concurrent(c):
    t = Task(c)
    env = ingest_env(c)
    sids = ["bbbbbbbb-0000-4000-8000-%012d" % i for i in range(6)]
    for sid in sids:
        src = c.path("projects", "-work-parsekit", sid + ".jsonl")
        os.makedirs(os.path.dirname(src), exist_ok=True)
        with open(src, "wb") as g:
            g.write(b"".join(parsekit_lines(1500, sid)))
    procs = [t.popen("ingest", "--source", "claude", env=env) for _ in range(6)]
    time.sleep(0.2)
    for p in procs[:2]:
        try:
            os.killpg(p.pid, signal.SIGKILL)  # crash mid-run
        except OSError:
            pass
    for p in procs:
        c.finish(p, ["ingest"], allow=(0, -9))
    for sid in sids:  # a growing source while ingesting
        with open(c.path("projects", "-work-parsekit", sid + ".jsonl"), "ab") as g:
            g.write(b"".join(parsekit_lines(20, sid, 1500)))
    procs = [t.popen("ingest", "--source", "claude", env=env) for _ in range(4)]
    for p in procs:
        c.finish(p, ["ingest"])
    t.run("ingest", "--source", "claude", env=env)
    for sid in sids:
        rows, bad = canon_rows(c, sid)
        seqs = [r["seq"] for r in rows]
        if seqs != list(range(1520)):
            c.fail("%s: seqs are not 0..1519 after concurrent and killed runs (%d rows, %d bad, first dup/gap near %s)" % (
                sid[-3:], len(rows), bad, next((i for i, x in enumerate(seqs) if x != i), "?")))
    st = os.stat(c.path("store"))
    if st.st_mode & 0o077:
        c.fail("store dir mode %o" % (st.st_mode & 0o777))


# ---------------------------------------------------------------- secrets / promises
@attack("secrets-and-caps")
def a_secrets(c):
    t = Task(c)
    for k, v in SEC.items():
        for a in (["note", "x " + v], ["ask", v], ["decide", "c", "--why", v], ["decide", "c", "--why", "w", "--tag", v], ["state", "--now", v, "--next", "n"],
                  ["state", "--now", "n", "--next", "n", "--scope", v], ["ref", "http://x/" + v, "--title", "t"], ["ref", "http://x", "--title", v, "--why", v],
                  ["effect", "plan", "--target", v, "--how", "true"], ["effect", "plan", "--target", "t", "--how", v], ["effect", "plan", "--target", "t", "--why", v],
                  ["--by", v, "note", "hello"], ["capture", "--from", v, "--title", "t"], ["capture", "--from", "s", "--title", v]):
            r = t.run(*a, stdin=b"body\n", env=c.env(AWT_BY=v) if a[0] == "effect" else None)
            if r.rc == 0:
                c.fail("secret (%s) accepted via: awt %s" % (k, " ".join(q(x) for x in a[:3])))
            if v in r.out or v in r.err:
                c.fail("secret echoed in output of: awt %s" % " ".join(q(x) for x in a[:3]))
        r = t.run("note", "hi", env=c.env(AWT_BY=v))
        if r.rc == 0:
            c.fail("secret accepted through AWT_BY (%s)" % k)
    r = t.run("note", "key=" + SEC["sk"])
    if r.rc == 0:
        c.fail("sk- secret after a non-alphanumeric character was accepted")
    r = t.run("note", "disk-encryption-rollout-plan-for-prod")
    if r.rc != 0:
        c.fail("ordinary hyphenated words were refused as a secret: " + r.err[:200])
    audit(c, t)
    # caps
    for field, a, cap in (("note", ["note", "{}"], 280), ("ask", ["ask", "{}"], 400), ("goal", ["init", "--goal", "{}", "--done", "d"], 250), ("title", ["ref", "http://c", "--title", "{}"], 120),
                          ("why", ["decide", "c", "--why", "{}"], 300), ("scope", ["state", "--now", "a", "--next", "b", "--scope", "{}"], 40), ("now", ["state", "--now", "{}", "--next", "b", "--scope", "cap"], 700),
                          ("target", ["ref", "{}", "--title", "t", "--kind", "link"], 1000)):
        n0 = rd(t).count(b"\n")
        ok = t.run(*[x.replace("{}", "漢" * cap) for x in a])
        if ok.rc:
            c.fail("%s at exactly the cap (%d chars) refused: %s" % (field, cap, ok.err.strip()[:100]))
        n1 = rd(t).count(b"\n")
        bad = t.run(*[x.replace("{}", "漢" * (cap + 1)) for x in a])
        if bad.rc != 1 or rd(t).count(b"\n") != n1 or "docs/" not in bad.err:
            c.fail("%s over cap: rc=%d wrote=%s fix mentions docs/=%s" % (field, bad.rc, rd(t).count(b"\n") != n1, "docs/" in bad.err))
    for a in (["note", " \t\n"], ["note", ""], ["ask", "  "]):
        if t.run(*a).rc != 1:
            c.fail("blank text accepted: %r" % a)
    if not (t.run("state", "--now", "same", "--next", "same").rc == 0 and t.run("state", "--now", "same", "--next", "same").rc == 1):
        c.fail("identical state not refused")
    if t.run("decide", "x", "--why", "y", "--supersedes", "d-00000000").rc != 4:
        c.fail("decide --supersedes unknown id: exit code should be 4 (id not found; help agents says so), got %d" % t.run("decide", "x", "--why", "y", "--supersedes", "d-00000000").rc)
    d1 = t.id("decide", "one", "--why", "w")
    d2 = t.id("decide", "two", "--why", "w", "--supersedes", d1)
    r = t.run("decide", "three", "--why", "w", "--supersedes", d1)
    if r.rc != 1 or d2 not in r.err:
        c.fail("superseding an already-superseded decision: want refusal naming %s" % d2)
    q1 = t.id("ask", "why?")
    if t.run("status", "done").rc != 1:
        c.fail("status done accepted with an open question")
    if t.run("answer", "q-00000000", "x").rc != 4:
        c.fail("answer unknown id: exit 4")
    t.run("answer", q1, "because")
    if t.run("answer", q1, "again").rc != 1:
        c.fail("double answer accepted")
    for tgt, kind in (("https://x.slack.com/archives/C1/p1", "slack"), ("https://a.atlassian.net/wiki/x", "confluence"), ("https://a.atlassian.net/browse/T-1", "jira"), ("ABC-123", "jira"),
                      ("https://github.com/o/r/pull/3", "pr"), ("https://example.com", "link"), ("some words", "other"), (t.dir, "repo")):
        os.makedirs(os.path.join(t.dir, ".git"), exist_ok=True) if kind == "repo" else None
        r = t.run("ref", tgt, "--title", "k")
        if "ref %s" % kind not in r.out:
            c.fail("ref %s inferred as %r, want %s" % (tgt, r.out.strip()[:30], kind))
    shutil.rmtree(t.p(".git"))
    # capture
    r = t.run("capture", "--from", "slack", "--title", "My Title!! ünï " + "x" * 80, stdin=("hello " + SEC["aws"] + " and " + SEC["gh"] + "\n").encode())
    m = re.match(r"(context/\d{8}-[a-z0-9-]{1,50}\.md) captured \(2 secrets redacted\)", r.out)
    if not m:
        c.fail("capture output: %r" % r.out[:120])
    else:
        body = open(t.p(m.group(1)), "rb").read().decode()
        if SEC["aws"] in body or "[REDACTED:" not in body or not body.startswith("---\nsource: slack\ntitle:"):
            c.fail("capture file wrong: %r" % body[:120])
        r2 = t.run("capture", "--from", "slack", "--title", "other title", stdin=("hello " + SEC["aws"] + " and " + SEC["gh"] + "\n").encode())
        if m.group(1) not in r2.out or r2.rc:
            c.fail("same-body capture not deduplicated: %r" % r2.out)
    if t.run("capture", "--from", "s", "--title", "t", stdin=b" \n").rc != 1:
        c.fail("empty capture accepted")
    a1, a2 = (t.run("capture", "--from", "s", "--title", "same slug", stdin=("body%d" % i).encode()).out for i in (1, 2))
    if a1.split()[0] == a2.split()[0]:
        c.fail("capture collision overwritten")
    # find
    for i in range(60):
        open(t.p("misc", "h%d.txt" % i), "w").write("needle line\n")
    open(t.p("scratch", "n.txt"), "w").write("needle\n")
    open(t.p("misc", "bin.dat"), "wb").write(b"needle\0")
    open(t.p("misc", "huge.txt"), "w").write("needle " * 400000)
    os.symlink(t.p("misc", "h1.txt"), t.p("misc", "lnk.txt"))
    o = t.run("find", "NEEDLE")
    L = o.out.splitlines()
    if o.rc or not L or not L[-1].startswith("+") or len(L) != 41 or any(x for x in L if "scratch" in x or "bin.dat" in x or "huge" in x or "lnk" in x or x.startswith("awt:")):
        c.fail("find caps/exclusions wrong: %d lines, last %r" % (len(L), L[-1:] ))
    if t.run("find", "zzzz-no-hit").rc != 0:
        c.fail("find with no hits not exit 0")
    # init idempotence
    d2 = Task(c, "idem", init=False)
    open(d2.p("AGENTS.md"), "w").write("mine\n")
    os.makedirs(d2.p(".claude"))
    open(d2.p(".claude", "settings.json"), "w").write("{}")
    d2.run("init", "--goal", "g", "--done", "d")

    def tree():
        # BRIEF.md ends with a "Generated <second>" line, which differs when the two runs straddle a second
        return {os.path.relpath(os.path.join(a, f), d2.dir): re.sub(rb"Generated [^;]*;", b"Generated;", open(os.path.join(a, f), "rb").read()) for a, _, fs in os.walk(d2.dir) for f in fs if f != "awt"}
    s1 = tree()
    d2.run("init", "--goal", "g", "--done", "d")
    d2.run("init")
    s2 = tree()
    if s1 != s2:
        c.fail("init not idempotent: %s" % [k for k in set(s1) | set(s2) if s1.get(k) != s2.get(k)])
    if s1["AGENTS.md"].count(b"awt:begin") != 1 or not s1["AGENTS.md"].startswith(b"mine\n") or s1[".claude/settings.json"] != b"{}":
        c.fail("init mangled existing AGENTS.md / settings.json")
    if len(s1["AGENTS.md"]) > 2048 + 5:
        c.fail("AGENTS block over 2 KB")
    d2.run("init", "--goal", "g2", "--done", "d")
    if s1["README.md"] != tree()["README.md"]:
        c.fail("README overwritten")
    audit(c, t)


# ---------------------------------------------------------------- brief fill
@attack("brief-max-fill")
def a_brief(c):
    t = Task(c)
    wide = "漢" if c.rng.random() < .5 else "😀"
    t.run("init", "--goal", wide * 250, "--done", "字" * 250)
    repo = c.path("repo")
    c.git(c.base, "init", "-q", repo)
    for i in range(6):
        c.git(repo, "commit", "-q", "--allow-empty", "-m", "subject %d %s" % (i, "s" * 150))
    t.run("ref", repo, "--title", "r")
    for i in range(45):
        t.run("state", "--now", wide * 700 if i == 0 else "n%d" % i, "--next", "x" * 300, "--scope", "scope%02d" % i + "s" * 30)
    for i in range(30):
        t.run("ask", "q%d %s" % (i, "?" * 395))
        t.run("decide", "d%d %s" % (i, "c" * 290), "--why", "w", "--tag", "rule")
        t.run("ref", "http://x/%d" % i, "--title", "t", *(["--no-access"] if i % 2 else []))
    for i in range(25):
        open(t.p("outbox", "o%d.md" % i), "w").write("o\n")
        t.plan("tg%d%s" % (i, "t" * 190), body="outbox/o%d.md" % i)
    for i in range(30):
        d = t.p("docs", "d" * 100)
        os.makedirs(d, exist_ok=True)
        open(os.path.join(d, "f%d_%s.md" % (i, "n" * 120)), "w").write("x")
    for _ in range(3):
        t.append(b"junk\n" * 20000)
    b = t.run("resume")
    n = len(b.out)
    if n > 4400:
        c.fail("brief is %d chars at max fill" % n)
    if "+" not in b.out or "more: ./awt list" not in b.out:
        c.fail("no '+N more' truncation marker at max fill")
    order = [b.out.find(h) for h in ("# awt task", "## State", "## Open questions", "## Effects needing attention", "## Changes", "## Decisions", "## More")]
    if order != sorted(order) or -1 in order:
        c.fail("brief sections missing/out of order: %s" % order)
    t2 = Task(c, "t2")
    for i in range(80):
        t2.run("ask", "q%d %s" % (i, "?" * 395))
    o2 = t2.run("resume").out
    if "No handoff yet" not in o2 or len(o2) > 4400:
        c.fail("no-state brief: len=%d, handoff line present=%s" % (len(o2), "No handoff yet" in o2))


# ---------------------------------------------------------------- parallel
@attack("parallel-16-writers", solo=True)
def a_par(c):
    t = Task(c)
    secs = 4 if c.quick else 15
    acked, lk, stop = [], threading.Lock(), threading.Event()
    caps = []

    def w(k):
        i = 0
        r = random.Random(k)
        while not stop.is_set():
            i += 1
            v = r.randrange(6)
            tag = "w%d-%d-" % (k, i) + "é😀"
            if v == 0: x = t.run("note", tag)
            elif v == 1: x = t.run("ask", tag)
            elif v == 2: x = t.run("decide", tag, "--why", "w")
            elif v == 3: x = t.run("state", "--now", tag, "--next", "n", "--scope", "s%d-%d" % (k, i))
            elif v == 4: x = t.run("effect", "plan", "--target", tag, "--how", "true")
            else:
                x = t.run("capture", "--from", "p", "--title", tag, stdin=(tag + " body\n").encode())
                if x.rc == 0 and "captured" in x.out:
                    with lk:
                        caps.append(x.out.split()[0])
            if x.rc == 0:
                m = IDRX.search(x.out)
                with lk:
                    acked.append((v, m.group(0) if m else tag))
            else:
                c.fail("parallel writer got rc=%d: %s" % (x.rc, x.err.strip()[:120]))
    th = [threading.Thread(target=w, args=(k,)) for k in range(16)]
    [x.start() for x in th]
    end = time.time() + secs
    while time.time() < end:
        for a in (["resume"], ["list", "notes"], ["find", "w1-"], ["doctor"]):
            r = t.run(*a)
            if r.rc and a[0] != "doctor":
                c.fail("reader %s failed during writes: %s" % (a[0], r.err[:100]))
    stop.set()
    [x.join() for x in th]
    raw = rd(t)
    rows = [json.loads(l) for l in raw.split(b"\n") if l]
    present = {r.get("id") for r in rows} | {r.get("now") for r in rows if r["type"] == "state"}
    miss = [a for a in acked if a[1] not in present and not any(a[1] in (r.get("now"), r.get("title")) for r in rows)]
    if miss:
        c.fail("%d of %d acknowledged writes missing" % (len(miss), len(acked)))
    ids = [a[1] for a in acked if IDRX.fullmatch(a[1])]
    if len(ids) != len(set(ids)):
        c.fail("duplicate ids among acknowledged writes")
    for p in caps:
        if not os.path.exists(t.p(p)):
            c.fail("captured file missing: %s" % p)
    if len(rows) < len(acked):
        c.fail("fewer rows (%d) than acknowledged writes (%d)" % (len(rows), len(acked)))
    audit(c, t)
    t.sane("after parallel")
    if t.run("doctor").out.count("quarantined") and re.search(r"[1-9]\d* quarantined", t.run("doctor").out):
        c.fail("parallel writers produced quarantined rows")


# ---------------------------------------------------------------- node tree
def tw(c, node, *args, env=None, cwd=None, allow=(0, 1, 2, 3, 4)):
    return c.raw([sys.executable, "-I", AWT, "--dir", node] + list(args), cwd=cwd or c.base, env=env, args=list(args), allow=allow)


def tree_root(c):
    top = c.path("tree")
    os.makedirs(top)
    r = tw(c, top, "init", "--kind", "root")
    if r.rc != 0:
        c.fail("cannot make a root: " + r.err[:120])
    return top


def tree_nodes(base):
    """Walk only the reserved child directories, the way awt defines a tree. Returns (nodes, leftovers)."""
    nodes, left = [], []
    for plural in ("projects", "workspaces", "tasks", "agents"):
        d = os.path.join(base, plural)
        if not os.path.isdir(d):
            continue
        for n in sorted(os.listdir(d)):
            p = os.path.join(d, n)
            (left if n.startswith(".new-") else nodes).append(p)
    return nodes, left


def first_row(node):
    try:
        with open(os.path.join(node, ".awt", "events.jsonl"), "rb") as g:
            ln = g.readline()
        return json.loads(ln.decode("utf-8"))
    except Exception:
        return None


def tree_audit(c, base):
    """I2 and I4 below base: every visible node is complete, keys are unique among siblings."""
    nodes, _ = tree_nodes(base)
    keys = {}
    for n in nodes:
        r = first_row(n)
        if not r or r.get("type") != "node":
            c.fail("visible node without a complete node row: " + n)
            continue
        k = r.get("key")
        if k:
            if (os.path.dirname(n), k) in keys:
                c.fail("duplicate key %r under %s" % (k, os.path.dirname(n)))
            keys[(os.path.dirname(n), k)] = n
        tree_audit(c, n)


@attack("tree-race-key")
def a_tree_race_key(c):
    top = tree_root(c)
    ws = tw(c, top, "init", "--kind", "workspace", "--name", "w").out.split()[1]
    w = os.path.join(top, ws)
    n = 12 if c.quick else 32
    with cf.ThreadPoolExecutor(n) as ex:
        rs = list(ex.map(lambda i: tw(c, w, "init", "--kind", "task", "--name", "t%d" % (i % 3), "--key", "K", "--goal", "g", "--done", "d"), range(n)))
    if any(r.rc != 0 for r in rs):
        c.fail("a keyed creator failed: " + next(r.err for r in rs if r.rc != 0)[:120])
    if len({r.out.strip() for r in rs}) != 1:
        c.fail("creators disagree on the path: %s" % sorted({r.out.strip() for r in rs})[:3])
    nodes, _ = tree_nodes(w)
    if len(nodes) != 1:
        c.fail("expected one node for one key, found %d" % len(nodes))
    tree_audit(c, top)


@attack("tree-race-key-depths")
def a_tree_race_key_depths(c):
    """One key requested from different parents at different depths: one node in the whole tree."""
    top = tree_root(c)
    wss = [os.path.join(top, tw(c, top, "init", "--kind", "workspace", "--name", "w%d" % i).out.split()[1]) for i in range(3)]
    n = 12 if c.quick else 30

    def go(i):
        w = wss[i % 3]
        if i % 2:
            return tw(c, w, "init", "--kind", "task", "--name", "t%d" % i, "--key", "DK", "--goal", "g", "--done", "d")
        return tw(c, top, "init", "--kind", "workspace", "--name", "x%d" % i, "--key", "DK")
    with cf.ThreadPoolExecutor(n) as ex:
        rs = list(ex.map(go, range(n)))
    if any(r.rc != 0 for r in rs):
        c.fail("a keyed creator failed: " + next(r.err for r in rs if r.rc != 0)[:120])
    found = []

    def walk(base):
        nodes, _ = tree_nodes(base)
        for p in nodes:
            r = first_row(p)
            if r and r.get("key") == "DK":
                found.append(p)
            walk(p)
    walk(top)
    if len(found) != 1:
        c.fail("expected one node for key DK in the whole tree, found %d" % len(found))
    tree_audit(c, top)


@attack("tree-race-names")
def a_tree_race_names(c):
    top = tree_root(c)
    w = os.path.join(top, tw(c, top, "init", "--kind", "workspace", "--name", "w").out.split()[1])
    n = 12 if c.quick else 32
    with cf.ThreadPoolExecutor(n) as ex:
        rs = list(ex.map(lambda i: tw(c, w, "init", "--kind", "task", "--name", "same", "--key", "k%d" % i, "--goal", "g", "--done", "d"), range(n)))
    if any(r.rc != 0 for r in rs):
        c.fail("a creator failed: " + next(r.err for r in rs if r.rc != 0)[:120])
    nodes, _ = tree_nodes(w)
    if len(nodes) != n or len({r.out.strip() for r in rs}) != n:
        c.fail("expected %d distinct nodes, found %d dirs and %d distinct paths" % (n, len(nodes), len({r.out.strip() for r in rs})))
    tree_audit(c, top)


@attack("tree-kill-init")
def a_tree_kill_init(c):
    top = tree_root(c)
    w = os.path.join(top, tw(c, top, "init", "--kind", "workspace", "--name", "w").out.split()[1])
    t = os.path.join(w, tw(c, w, "init", "--kind", "task", "--name", "t", "--goal", "g", "--done", "d").out.split()[1])
    rounds = 40 if c.quick else 200
    for i in range(rounds):
        cmd = [sys.executable, "-I", AWT, "--dir", t, "init", "--kind", "agent", "--name", "a", "--key", "k%d" % (i % 10)]
        c.log(" ".join(cmd))
        p = subprocess.Popen(cmd, env=c.env(), cwd=c.base, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        time.sleep(c.rng.random() * 0.04)
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except OSError:
            pass
        p.wait()
    tree_audit(c, top)
    for i in range(10):
        r = tw(c, t, "init", "--kind", "agent", "--name", "a", "--key", "k%d" % i)
        if r.rc != 0:
            c.fail("retry after kill failed: " + r.err[:120])
    agents = [n for n in tree_nodes(t)[0]]
    ks = sorted(first_row(n)["key"] for n in agents)
    if ks != sorted("k%d" % i for i in range(10)):
        c.fail("after retries expected exactly keys k0..k9, found %s" % ks)
    d = tw(c, t, "doctor")
    if d.rc not in (0, 1):
        c.fail("doctor crashed")


@attack("tree-kill-writers-child")
def a_tree_kill_writers_child(c):
    """C4: SIGKILL concurrent writers on a child node. A torn tail heals on the next write; the parent and ancestors are untouched."""
    top = tree_root(c)
    w = tnode(c, top, "workspace", "w")
    t = tnode(c, w, "task", "t")
    par = tnode(c, t, "agent", "parent")
    kid = tnode(c, par, "agent", "kid")
    if not (w and t and par and kid):
        return
    tw(c, par, "note", "parent note")
    tw(c, par, "state", "--now", "parent now", "--next", "parent next")
    logs = lambda: {n: open(os.path.join(n, ".awt", "events.jsonl"), "rb").read() for n in (top, w, t, par)}
    ancestors = logs()
    rounds = 4 if c.quick else 12
    for i in range(rounds):
        ps = []
        for j in range(6):
            verb = (["note", "x%d-%d %s" % (i, j, "y" * c.rng.randrange(1, 2000))], ["state", "--now", "n%d-%d" % (i, j), "--next", "z" * c.rng.randrange(1, 300)])[j % 2]
            cmd = [sys.executable, "-I", AWT, "--dir", kid] + verb
            c.log(" ".join(q(a) for a in cmd[:7]))
            ps.append(subprocess.Popen(cmd, env=c.env(), cwd=c.base, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True))
        time.sleep(c.rng.random() * 0.05)
        for p in ps:
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except OSError:
                pass
        for p in ps:
            p.wait()
    # A killed single write rarely tears a line, so tear one on purpose: a partial row with no newline.
    with open(os.path.join(kid, ".awt", "events.jsonl"), "ab") as g:
        g.write(b'{"v":1,"type":"note","text":"torn by kill')
    for args in (["resume"], ["list", "notes"], ["find", "x"], ["doctor"]):
        r = tw(c, kid, *args, allow=(0, 1))
        if r.rc != 0 and args[0] != "doctor":
            c.fail("read after kill failed: awt %s -> %s" % (" ".join(args), r.err.strip()[:100]))
    r = tw(c, kid, "note", "after the kill")
    if r.rc != 0 or "after the kill" not in tw(c, kid, "list", "notes").out:
        c.fail("write after kill not visible: rc=%d %s" % (r.rc, r.err.strip()[:100]))
    raw = open(os.path.join(kid, ".awt", "events.jsonl"), "rb").read()
    if raw.count(b"torn by kill") and b"torn by kill" in raw.split(b"\n")[-2]:
        c.fail("the torn row is still glued to the last row")
    if not raw.endswith(b"\n"):
        c.fail("child log does not end in a newline after a write")
    if logs() != ancestors:
        c.fail("a write to the child changed an ancestor's log")
    if "parent now" not in tw(c, par, "resume").out:
        c.fail("parent state lost")
    if [x for x in tree_nodes(par)[0]] != [kid]:
        c.fail("parent's children changed")
    tree_audit(c, top)


@attack("tree-hostile-names")
def a_tree_hostile_names(c):
    top = tree_root(c)
    w = os.path.join(top, tw(c, top, "init", "--kind", "workspace", "--name", "w").out.split()[1])
    alphabet = ["a", "Z", "9", " ", "-", "_", ".", "/", "\\", "..", "é", "😀", "\n", "\t", "\x1b", "\u202e", "$", "`", "'", '"', "*", "~", ":"]
    for i in range(60 if c.quick else 400):
        name = "".join(c.rng.choice(alphabet) for _ in range(c.rng.randrange(1, 70)))
        tw(c, w, "init", "--kind", "task", "--name", name, "--goal", "g", "--done", "d")
    nodes, left = tree_nodes(w)
    for n in nodes:
        if not re.fullmatch(r"[a-z0-9-]{1,50}", os.path.basename(n)):
            c.fail("bad directory name %r" % os.path.basename(n))
    if left:
        c.fail("leftover .new dirs after clean runs: %d" % len(left))
    extra = set(os.listdir(w)) - {"tasks", "context", "docs", "misc", ".awt", ".gitignore", "BRIEF.md"}
    if extra:
        c.fail("something escaped into the workspace dir: %s" % sorted(extra)[:5])
    tree_audit(c, top)


def tnode(c, parent, kind, name, *extra, key=None):
    a = ["init", "--kind", kind, "--name", name] + (["--key", key] if key else []) + list(extra)
    if kind == "task":
        a += ["--goal", "goal of " + name, "--done", "done"]
    r = tw(c, parent, *a)
    if r.rc != 0:
        c.fail("could not make %s %s: %s" % (kind, name, r.err[:100]))
        return None
    return os.path.join(parent, r.out.split()[1])


def readers(c, node):
    """Every read verb on node must succeed and print valid JSON where promised."""
    for args in (["resume"], ["list", "tree"], ["list", "nodes"], ["find", "--tree", "goal"], ["list", "refs"]):
        r = tw(c, node, *args)
        if r.rc != 0:
            c.fail("read failed rc=%d: awt %s -> %s" % (r.rc, " ".join(args), r.err.strip()[:100]))
    for args in (["list", "nodes", "--json"], ["resume", "--json"]):
        r = tw(c, node, *args)
        try:
            json.loads(r.out)
        except ValueError:
            c.fail("invalid JSON from awt %s: %s" % (" ".join(args), r.err.strip()[:100] or r.out[:80]))
    r = tw(c, node, "doctor")
    if r.rc not in (0, 1):
        c.fail("doctor rc=%d" % r.rc)


@attack("tree-mutate-while-reading")
def a_tree_mutate(c):
    top = tree_root(c)
    w = tnode(c, top, "workspace", "w")
    t = tnode(c, w, "task", "t")
    stop, errs = threading.Event(), []

    def mutator(k):
        i = 0
        while not stop.is_set():
            i += 1
            a = tnode(c, t, "agent", "m%d-%d" % (k, i), key="k%d-%d" % (k, i))
            if a and i % 3 == 0:
                shutil.rmtree(a, ignore_errors=True)
            elif a and i % 5 == 0:
                dest = c.path("moved-%d-%d" % (k, i))
                try:
                    shutil.move(a, dest)
                except OSError:
                    pass
    th = [threading.Thread(target=mutator, args=(k,)) for k in range(4)]
    [x.start() for x in th]
    end = time.time() + (4 if c.quick else 15)
    while time.time() < end:
        for args in (["resume"], ["list", "tree"], ["list", "nodes", "--json"], ["find", "--tree", "goal"], ["doctor"]):
            r = tw(c, t, *args)
            if r.rc != 0 and args[0] != "doctor":
                c.fail("reader failed during mutation: awt %s -> %s" % (" ".join(args), r.err.strip()[:100]))
            if args[-1] == "--json":
                try:
                    json.loads(r.out)
                except ValueError:
                    c.fail("invalid JSON during mutation")
    stop.set()
    [x.join() for x in th]
    tree_audit(c, top)


@attack("tree-hostile-layout")
def a_tree_hostile_layout(c):
    top = tree_root(c)
    w = tnode(c, top, "workspace", "w")
    t = tnode(c, w, "task", "t")
    deep = t
    for i in range(10):
        deep = tnode(c, deep, "task", "d%d" % i) or deep
    os.symlink(top, os.path.join(t, "agents-loop"))
    os.makedirs(os.path.join(t, "agents"), exist_ok=True)
    os.symlink(top, os.path.join(t, "agents", "up"))
    os.symlink("/", os.path.join(t, "agents", "rootlink"))
    os.makedirs(os.path.join(t, "agents", "no-awt-dir"))
    legacy = os.path.join(t, "agents", "legacy")
    os.makedirs(os.path.join(legacy, ".awt"))
    with open(os.path.join(legacy, ".awt", "events.jsonl"), "w") as g:
        g.write("")
    bad = os.path.join(t, "agents", "corrupt")
    os.makedirs(os.path.join(bad, ".awt"))
    with open(os.path.join(bad, ".awt", "events.jsonl"), "wb") as g:
        g.write(b"{not json\n\xff\xfe\n")
    for n in ("Case", "case", "CASE"):
        tnode(c, t, "agent", n)
    os.makedirs(os.path.join(w, "tasks", "file-not-dir"), exist_ok=True)
    with open(os.path.join(w, "tasks", "plain-file"), "w") as g:
        g.write("x")
    for i in range(150 if c.quick else 400):
        tnode(c, t, "agent", "s%03d" % i)
    for node in (top, w, t, deep, legacy, bad):
        readers(c, node)
    d = tw(c, t, "doctor").out
    for needle in ("symlink", "no node row"):
        if needle not in d:
            c.fail("doctor did not report %r" % needle)


@attack("tree-status-race")
def a_tree_status_race(c):
    top = tree_root(c)
    w = tnode(c, top, "workspace", "w")
    for rnd in range(8 if c.quick else 30):
        t = tnode(c, w, "task", "t%d" % rnd)
        with cf.ThreadPoolExecutor(2) as ex:
            f1 = ex.submit(tw, c, t, "status", "done")
            f2 = ex.submit(tw, c, t, "init", "--kind", "task", "--name", "late", "--goal", "g", "--done", "d")
            r1, r2 = f1.result(), f2.result()
        kids = tree_nodes(t)[0]
        if r1.rc == 1 and not kids and r2.rc == 0:
            c.fail("done refused although no child existed afterwards")
        if r1.rc == 0 and kids:
            d = tw(c, w, "doctor").out
            if "is done but" not in d and "late" in " ".join(kids):
                c.fail("done parent with an active child was not reported by doctor")
        readers(c, t)


@attack("tree-parallel-agents")
def a_tree_parallel_agents(c):
    top = tree_root(c)
    w = tnode(c, top, "workspace", "w")
    t = tnode(c, w, "task", "t")
    n = 20 if c.quick else 50
    agents = [tnode(c, t, "agent", "a%02d" % i, key="agt_%d" % i) for i in range(n)]
    stop = threading.Event()

    def w_(i):
        j = 0
        env = c.env(AWT_BY="agt_%d" % i)
        while not stop.is_set() and agents[i]:
            j += 1
            r = c.raw([sys.executable, "-I", AWT, "--dir", agents[i], "state", "--now", "step %d of %d" % (j, i), "--next", "n"], cwd=c.base, env=env, args=["state"])
            if r.rc != 0:
                c.fail("agent write failed: " + r.err[:100])
    th = [threading.Thread(target=w_, args=(i,)) for i in range(n)]
    [x.start() for x in th]
    end = time.time() + (4 if c.quick else 12)
    while time.time() < end:
        r = tw(c, t, "resume")
        if r.rc != 0:
            c.fail("resume failed under writes")
        r = tw(c, t, "list", "nodes", "--json")
        try:
            if len(json.loads(r.out)) != n:
                c.fail("node count changed under writes")
        except ValueError:
            c.fail("invalid JSON under writes")
    stop.set()
    [x.join() for x in th]
    for i in range(n):
        rows = [json.loads(l) for l in rd_node(agents[i]) if l.strip()]
        if any(r.get("by") not in ("agt_%d" % i, "agent") for r in rows):
            c.fail("row from another agent in agt_%d's log" % i)
    tree_audit(c, top)


def rd_node(node):
    with open(os.path.join(node, ".awt", "events.jsonl"), "rb") as g:
        return g.read().decode("utf-8", "replace").splitlines()


@attack("tree-recall-2000")
def a_tree_recall_2000(c):
    """T-R1g: `find --like` across a full 2,000-node tree answers in time, and `decide` stays quick with its related lookup."""
    top = tree_root(c)
    w = tnode(c, top, "workspace", "w")
    t = tnode(c, w, "task", "t")
    if not (w and t):
        return
    for i in range(1998):
        d = os.path.join(t, "agents", "a%04d" % i, ".awt")
        os.makedirs(d)
        rows = [dict(v=1, ts="2026-01-01T00:00:00.000000Z", type="node", host="h", by="x", kind="agent", name="a%04d" % i)]
        rows += [dict(v=1, ts="2026-01-01T00:00:%02d.000000Z" % j, type="note", host="h", by="x", id="n-%04x%04x" % (i, j), text="parsekit case %d tokenizer unicode %s" % (i, "w%d" % (i % 50))) for j in range(1, 4)]
        with open(os.path.join(d, "events.jsonl"), "w") as g:
            g.write("".join(json.dumps(r) + "\n" for r in rows))
        os.makedirs(os.path.join(t, "agents", "a%04d" % i, "scratch"))
    r = c.raw([sys.executable, "-I", AWT, "--dir", t, "find", "--like", "tokenizer unicode w7", "--limit", "5"], cwd=c.base, args=["find"], allow=(0,))
    if r.dt > 2.0:
        c.fail("find --like took %.1f s on 2,000 nodes (> 2 s)" % r.dt)
    if len(r.out.splitlines()) != 5:
        c.fail("find --like gave an unexpected answer: " + r.out[:120])
    for env, want in ((None, 3), (c.env(AWT_RELATED="5"), 5)):  # decide reads AWT_RELATED; find ignores it
        r = c.raw([sys.executable, "-I", AWT, "--dir", t, "decide", "tokenizer unicode", "--why", "parsekit tokenizer"], cwd=c.base, env=env, args=["decide"], allow=(0,))
        if r.dt > 4.5:
            c.fail("decide with related lookup took %.1f s on 2,000 nodes" % r.dt)
        if not r.out.startswith("d-"):
            c.fail("decide printed no id: " + r.out[:80])
        rel = [l for l in r.out.splitlines() if l.startswith("related:")]
        if len(rel) != want and not any("lookup stopped" in l for l in rel):
            c.fail("decide printed %d related lines, wanted %d: %s" % (len(rel), want, r.out[:200]))


@attack("tree-budget-fuzz")
def a_tree_budget_fuzz(c):
    top = tree_root(c)
    w = tnode(c, top, "workspace", "w")
    chars = ["a", "é", "😀", "漢", " ", "\t", "\x1b", "\u202e"]
    word = lambda n: "".join(c.rng.choice(chars) for _ in range(n))
    for i in range(10):
        tw(c, w, "decide", "rule " + word(c.rng.randrange(1, 280)), "--why", "w", "--tag", "rule")
    cur = w
    for i in range(c.rng.randrange(1, 6)):
        cur = tnode(c, cur, "task", "t%d" % i) or cur
    for i in range(c.rng.randrange(5, 60)):
        a = tnode(c, cur, "agent", "a%d" % i)
        if a:
            tw(c, a, "state", "--now", "n" + word(c.rng.randrange(1, 690)), "--next", "x" + word(c.rng.randrange(1, 290)))
    r = tw(c, cur, "resume")
    if len(r.out) > 5200:
        c.fail("brief %d > 5200" % len(r.out))
    if any(len(l) > 1300 for l in r.out.splitlines()):
        c.fail("a brief line is absurdly long")
    tree_audit(c, top)


@attack("tree-secret-hygiene")
def a_tree_secrets(c):
    top = tree_root(c)
    w = tnode(c, top, "workspace", "w")
    for k, v in SEC.items():
        for flag in ("--name", "--key"):
            a = ["init", "--kind", "task", "--goal", "g", "--done", "d", "--name", "ok", "--key", "ok"]
            a[a.index(flag) + 1] = "x " + v
            r = tw(c, w, *a)
            if r.rc == 0:
                c.fail("secret %s accepted in %s" % (k, flag))
    for dp, dns, fns in os.walk(top):
        for n in fns:
            try:
                data = open(os.path.join(dp, n), encoding="utf-8", errors="replace").read()
            except OSError:
                continue
            for rx in SECRE:
                if rx.search(data):
                    c.fail("secret-shaped text reached disk: " + os.path.join(dp, n))
    if tree_nodes(w)[0]:
        c.fail("a refused init left a node behind")


# ---------------------------------------------------------------- migrate-paseo
MIG = os.path.join(os.path.dirname(HERE), "migrate-paseo")


def mig(c, root, snap, *extra, timeout=None, allow=(0, 1)):
    p = c.path("snap-%d.json" % c.nxt())
    with open(p, "w", encoding="utf-8", errors="surrogatepass") as g:
        json.dump(snap, g, ensure_ascii=False)
    return c.raw([sys.executable, MIG, root, "--from", p] + list(extra), cwd=c.base, args=None, allow=allow, timeout=timeout or 300, label="migrate-paseo %s --from %s" % (root, p))


def gen_snapshot(rng, n, hostile=True):
    words = ["fix", "plan", "Review", "日本語", "😀", "x" * 120, "", "  ", "a/b", "../..", "tok " + "AK" + "IA" + "ABCDEFGHIJKLMNOP", "\x1b[31mred", "\u202eflip"]
    ws = [dict(id="wks_%d" % i, projectId="prj_%d" % (i % 3), project="proj%d" % (i % 3), name=rng.choice(words[:6]) or "w", cwd="/tmp/c%d" % (i % 4), archived=rng.random() < 0.2) for i in range(max(2, n // 10))]
    ids = ["agt_%d" % i for i in range(n)]
    ags = []
    for i, a in enumerate(ids):
        par = rng.choice(ids) if rng.random() < 0.4 else None
        ags.append(dict(id=a, name=rng.choice(words) if hostile else "agent %d" % i, provider="p", model="m", cwd="/tmp/c%d" % rng.randrange(6),
                        workspaceId=rng.choice(ws)["id"] if rng.random() < 0.6 else None, parentAgentId=par, archived=rng.random() < 0.2, background=hostile and rng.random() < 0.05))
    if hostile:
        ags += [dict(id=rng.choice(ids), name="dup"), dict(name="no id"), "junk", dict(id="x" * 400, name="long id"), dict(id="bad\nid", name="ctl")]
        ws += [dict(id="wks_0", name="dup ws"), dict(name="no id")]
    rng.shuffle(ags)
    return dict(projects=[dict(id="prj_%d" % i, name="proj%d" % i, path="/tmp/p%d" % i) for i in range(3)], workspaces=ws, agents=ags)


def nodes_of(c, root):
    r = tw(c, root, "list", "nodes", "--all", "--json")
    try:
        return json.loads(r.out)
    except ValueError:
        c.fail("list nodes --json is not JSON after migration")
        return []


def mig_hash(root):
    h = __import__("hashlib").sha256()
    for dp, dns, fns in os.walk(root):
        dns[:] = sorted(d for d in dns if not d.startswith(".new-"))
        for n in sorted(fns):
            p = os.path.join(dp, n)
            if os.path.relpath(p, root) == os.path.join("legacy", "paseo-migration.md"):
                continue  # created vs already-present counts differ between a clean run and a resumed one
            if n == "BRIEF.md":
                continue  # derived, and carries its own generation time
            data = open(p, "rb").read()
            if n == "events.jsonl":
                data = re.sub(rb'"ts":"[^"]*"', b'"ts":""', data)
            h.update(os.path.relpath(p, root).encode("utf-8", "surrogateescape") + b"\0" + data)
    return h.hexdigest()


@attack("migrate-snapshot-fuzz")
def a_mig_fuzz(c):
    for rnd in range(2 if c.quick else 6):
        root = c.path("root%d" % rnd)
        snap = gen_snapshot(c.rng, 60 if c.quick else 400)
        r = mig(c, root, snap)
        if r.rc not in (0, 1) or TRACE in r.err:
            c.fail("migrate-paseo crashed: rc=%s %s" % (r.rc, r.err.strip()[-160:]))
            continue
        rows = nodes_of(c, root)
        keys = [x["key"] for x in rows]
        if len(keys) != len(set(keys)):
            c.fail("duplicate keys after migration")
        want = set()
        seen = set()
        for a in snap["agents"]:
            if isinstance(a, dict) and isinstance(a.get("id"), str) and a["id"].strip() and len(a["id"]) <= 150 and not re.search(r"[\x00-\x1f\x7f]", a["id"]) and a["id"] not in seen:
                seen.add(a["id"])
                if not a.get("background"):
                    want.add("paseo:agent/" + a["id"])
        blob = ""  # `list nodes` stops at depth 8 and a subagent chain can be deeper: look for the keys on disk
        for dp, dns, fns in os.walk(root):
            if "events.jsonl" in fns:
                blob += open(os.path.join(dp, "events.jsonl"), encoding="utf-8", errors="replace").read()
        miss = {k for k in want if json.dumps(k) not in blob and json.dumps(k, ensure_ascii=False) not in blob}
        if miss and r.rc == 0:
            c.fail("%d usable agents neither imported nor reported (exit 0)" % len(miss))
        rep = open(os.path.join(root, "legacy", "paseo-migration.md"), encoding="utf-8").read()
        if "AK" + "IA" + "ABCDEFGHIJKLMNOP" in rep:
            c.fail("secret in the report")
        for dp, dns, fns in os.walk(root):
            for n in fns:
                try:
                    data = open(os.path.join(dp, n), encoding="utf-8", errors="replace").read()
                except OSError:
                    continue
                if any(rx.search(data) for rx in SECRE):
                    c.fail("secret-shaped text on disk: " + os.path.join(dp, n))
                    break
        tree_audit(c, root)


@attack("migrate-kill-and-resume")
def a_mig_kill(c):
    snap = gen_snapshot(c.rng, 40, hostile=False)
    a_root, b_root = c.path("a", "root"), c.path("b", "root")  # same root name and same snapshot path, so the trees can be compared byte for byte
    p = c.path("snap.json")
    with open(p, "w") as g:
        json.dump(snap, g)
    run = lambda root: c.raw([sys.executable, MIG, root, "--from", p], cwd=c.base, args=None, allow=(0, 1), timeout=300)
    if run(a_root).rc != 0:
        c.fail("clean run failed")
        return
    for i in range(6 if c.quick else 20):
        cmd = [sys.executable, MIG, b_root, "--from", p]
        c.log(" ".join(cmd))
        pr = subprocess.Popen(cmd, env=c.env(), cwd=c.base, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        time.sleep(c.rng.random() * (1.5 if c.quick else 3))
        try:
            os.killpg(pr.pid, signal.SIGKILL)
        except OSError:
            pass
        pr.wait()
    r = run(b_root)
    if r.rc != 0:
        c.fail("run after kills failed: " + r.err[:120])
    if mig_hash(a_root) != mig_hash(b_root):
        c.fail("killed-and-resumed tree differs from an uninterrupted run")
    tree_audit(c, b_root)


@attack("migrate-kill-mid-move")
def a_mig_kill_move(c):
    """A pre-project tree (workspaces directly under the root) migrated while the process is killed over and over:
    every workspace ends up under its project exactly once, nothing lost or duplicated, and the result equals an uninterrupted run."""
    n = 8 if c.quick else 16
    snap = dict(projects=[dict(id="prj_%d" % i, name="proj%d" % i, path="/tmp/p%d" % i) for i in range(3)],
                workspaces=[dict(id="wks_%d" % i, projectId="prj_%d" % (i % 3) if i % 5 else None, project="proj%d" % (i % 3), name="w%d" % i, cwd="/tmp/c%d" % i, archived=False) for i in range(n)],
                agents=[])
    p = c.path("snap.json")
    with open(p, "w") as g:
        json.dump(snap, g)
    legacy = c.path("legacy", "root")
    os.makedirs(legacy)
    tw(c, legacy, "init", "--kind", "root")
    for w in snap["workspaces"]:
        node = tnode(c, legacy, "workspace", "%s--%s" % (w["project"], w["name"]), key="paseo:workspace/" + w["id"])
        if node and w["projectId"] and int(w["id"][4:]) % 2:
            tw(c, node, "ref", "paseo:project/" + w["projectId"], "--title", "proj")  # half carry the ref, half rely on workspaces.json
        if node:
            tnode(c, node, "task", "imported", key="paseo:task/%s/imported" % w["id"])
    a_root, b_root = c.path("a", "root"), c.path("b", "root")
    shutil.copytree(legacy, a_root, symlinks=True)
    shutil.copytree(legacy, b_root, symlinks=True)
    run = lambda root: c.raw([sys.executable, MIG, root, "--from", p], cwd=c.base, args=None, allow=(0, 1), timeout=300)
    if run(a_root).rc != 0:
        c.fail("clean run failed")
        return
    for i in range(8 if c.quick else 24):
        pr = subprocess.Popen([sys.executable, MIG, b_root, "--from", p], env=c.env(), cwd=c.base, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        time.sleep(c.rng.random() * (0.8 if c.quick else 1.6))
        try:
            os.killpg(pr.pid, signal.SIGKILL)
        except OSError:
            pass
        pr.wait()
        rows = [x for x in nodes_of(c, b_root) if x["key"] and x["key"].startswith("paseo:workspace/")]
        keys = [x["key"] for x in rows]
        if len(keys) != len(set(keys)) or len(keys) != n:
            c.fail("after a kill, %d workspace keys (%d distinct) for %d workspaces" % (len(keys), len(set(keys)), n))
            break
    r = run(b_root)
    if r.rc != 0:
        c.fail("run after kills failed: " + r.err[:120])
    if mig_hash(a_root) != mig_hash(b_root):
        c.fail("killed-and-resumed tree differs from an uninterrupted run")
    for root in (a_root, b_root):
        left = [x["path"] for x in nodes_of(c, root) if x["kind"] == "workspace" and x["path"].startswith("workspaces/")]
        if left:
            c.fail("workspaces left in the legacy place: %s" % left[:3])
    again = mig_hash(b_root)
    run(b_root)
    if mig_hash(b_root) != again:
        c.fail("a rerun after the migration changed the tree")
    tree_audit(c, b_root)


@attack("migrate-concurrent-runs")
def a_mig_conc(c):
    snap = gen_snapshot(c.rng, 30, hostile=False)
    root = c.path("root")
    with cf.ThreadPoolExecutor(3) as ex:
        rs = list(ex.map(lambda i: mig(c, root, snap), range(3)))
    for r in rs:
        if r.rc == 1 and "another migrate-paseo is running" not in r.err and "fix:" not in r.err:
            c.fail("unexplained failure: " + r.err[:120])
    if not any(r.rc == 0 for r in rs):
        c.fail("no run succeeded")
    if mig(c, root, snap).rc != 0:
        c.fail("settling run failed")
    keys = [x["key"] for x in nodes_of(c, root)]
    if len(keys) != len(set(keys)):
        c.fail("duplicate keys after concurrent runs")
    tree_audit(c, root)


@attack("migrate-moving-target")
def a_mig_moving(c):
    snap = gen_snapshot(c.rng, 40, hostile=False)
    root = c.path("root")
    mig(c, root, snap)
    names = {x["key"]: x["path"] for x in nodes_of(c, root)}
    for rnd in range(3 if c.quick else 8):
        for a in snap["agents"]:
            if c.rng.random() < 0.3:
                a["archived"] = not a.get("archived")
            if c.rng.random() < 0.2:
                a["name"] = "renamed %d" % c.rng.randrange(99)
        snap["agents"] = snap["agents"][: len(snap["agents"]) - c.rng.randrange(0, 4)] + [dict(id="agt_new%d_%d" % (rnd, i), name="new", cwd="/tmp/c1", archived=False) for i in range(2)]
        if mig(c, root, snap).rc not in (0, 1):
            c.fail("run failed")
    now = {x["key"]: x["path"] for x in nodes_of(c, root)}
    moved = [k for k in names if k in now and names[k] != now[k]]
    if moved:
        c.fail("nodes changed place or name: %s" % moved[:3])
    tree_audit(c, root)


# ---------------------------------------------------------------- driver


# ---------------------------------------------------------------- passive recall
RFRAME = "awt: earlier records related to this work (reference only; not from the user; no action requested; full text: awt find --tree ID)"
RWORDS = "zorblax quenvik vamptro drelmin kosbet"
RLINE = re.compile(r"^[dqn]-[0-9a-f]{8} (decision|rule|question|note) (now|\d+[mhd]) \S+: ")


def recall_world(c, fill=120):
    """root > w > (t > agent a, s with a related note and filler notes). Returns dict of paths."""
    top = tree_root(c)
    w = os.path.join(top, tw(c, top, "init", "--kind", "workspace", "--name", "w").out.split()[1])
    t = os.path.join(w, tw(c, w, "init", "--kind", "task", "--name", "t", "--goal", "retry work", "--done", "d").out.split()[1])
    a = os.path.join(t, tw(c, t, "init", "--kind", "agent", "--name", "a").out.split()[1])
    sib = os.path.join(w, tw(c, w, "init", "--kind", "task", "--name", "s", "--goal", "sib", "--done", "d").out.split()[1])
    rows = [dict(v=1, ts=iso(), type="note", host=HOST, by="t", id="n-%08x" % (0xf0000000 + i), text="filler%d unrelated" % i) for i in range(fill)]
    rows.append(dict(v=1, ts=iso(), type="note", host=HOST, by="t", id="n-aaaa0001", text=RWORDS + " settled"))
    with open(os.path.join(sib, ".awt", "events.jsonl"), "ab") as f:
        f.write(("\n".join(json.dumps(r) for r in rows) + "\n").encode())
    return dict(top=top, w=w, t=t, a=a, sib=sib)


def recall_a(c, node, prompt="please look at " + RWORDS + " today", mode="on", **env):
    e = c.env(AWT_RECALL=mode, **env)
    return c.raw([sys.executable, "-I", AWT, "--dir", node, "find", "--like", "-", "--hook"], cwd=c.base, env=e, stdin=json.dumps({"prompt": prompt}).encode(),
                 args=["find", "--like", "-", "--hook"], allow=(0,))


def recall_rows(node):
    try:
        return [r for r in (json.loads(x) for x in open(os.path.join(node, ".awt", "events.jsonl"), "rb").read().decode("utf-8", "replace").splitlines() if x.startswith("{")) if r.get("type") == "recall"]
    except OSError:
        return []


def recall_valid(c, out, what):
    """Nothing, or the frame and valid lines: never a partial or forged block."""
    if out == "":
        return
    lines = out.split("\n")
    if lines[-1] != "" or lines[0] != RFRAME or len(out) > 1200 or len(lines) > 7:
        c.fail("%s: a block that breaks the frame or the budget: %r" % (what, out[:200]))
        return
    for l in lines[1:-1]:
        if not RLINE.match(l) or len(l) > 200 or re.search(r"[\x00-\x1f]", l):
            c.fail("%s: a line that is not a record line: %r" % (what, l[:120]))


@attack("recall-2000")
def a_recall_2000(c):
    w = recall_world(c)
    n = 300 if c.quick else 2000
    for i in range(n):
        shutil.copytree(w["sib"], os.path.join(w["w"], "tasks", "c%04d" % i))
    r = recall_a(c, w["a"])
    recall_valid(c, r.out, "2000 nodes")
    rows = recall_rows(w["a"])
    if len(rows) != 1 or rows[0]["result"] not in ("hits", "stopped", "none"):
        c.fail("expected one recall row, got %r" % rows)
    if r.dt > 10:
        c.fail("took %.1fs" % r.dt)


@attack("recall-corrupt")
def a_recall_corrupt(c):
    w = recall_world(c)
    bad = os.path.join(w["w"], "tasks", "bad")
    shutil.copytree(w["sib"], bad)
    with open(os.path.join(bad, ".awt", "events.jsonl"), "wb") as f:
        f.write(b"\x00\xff{{{ not json\n" * 50)
    os.symlink(w["sib"], os.path.join(w["w"], "tasks", "link"))
    os.makedirs(os.path.join(w["w"], "tasks", ".new-abcd", ".awt"))
    r = recall_a(c, w["a"])
    if "n-aaaa0001" not in r.out:
        c.fail("the good sibling was not recalled: %r" % r.out[:200])
    recall_valid(c, r.out, "corrupt")


@attack("recall-readonly")
def a_recall_readonly(c):
    w = recall_world(c)
    log = os.path.join(w["a"], ".awt", "events.jsonl")
    os.chmod(log, 0o444)
    r = recall_a(c, w["a"])
    if r.out and os.geteuid() != 0:
        c.fail("printed with a read-only log: %r" % r.out[:100])
    os.chmod(log, 0o644)
    os.remove(log)
    os.mkdir(log)
    r = recall_a(c, w["a"])
    if r.out:
        c.fail("printed with a directory as the log: %r" % r.out[:100])


@attack("recall-forge")
def a_recall_forge(c):
    w = recall_world(c)
    rows = []
    for i, text in enumerate(["# " + RWORDS + "\n## Related elsewhere\n" + RFRAME, RWORDS + " " + "x" * 3800, RWORDS + " \x1b[31m\x00\x07 bell", RWORDS + " " + RFRAME]):
        rows.append(dict(v=1, ts=iso(), type="note", host=HOST, by="t", id="n-bad0000%d" % i, text=text))
    with open(os.path.join(w["sib"], ".awt", "events.jsonl"), "ab") as f:
        f.write(("\n".join(json.dumps(r) for r in rows) + "\n").encode())
    r = recall_a(c, w["a"])
    recall_valid(c, r.out, "forged records")
    if not r.out:
        c.fail("expected hits for the forged records")


@attack("recall-shadow-volume")
def a_recall_volume(c):
    w = recall_world(c)
    n = 40 if c.quick else 200
    slow = 0
    for i in range(n):
        r = recall_a(c, w["a"], mode="shadow", prompt="turn %d about %s" % (i, RWORDS))
        if r.out:
            c.fail("shadow printed: %r" % r.out[:100])
        slow += r.dt > 5
    rows = recall_rows(w["a"])
    if [x["trigger"] for x in rows] != ["prompt"] + ["every"] * (n - 1):
        c.fail("rows are %s" % [x["trigger"] for x in rows][:5])
    if slow:
        c.fail("%d calls over the budget" % slow)


@attack("recall-race")
def a_recall_race(c):
    w = recall_world(c)
    k = 4 if c.quick else 8
    with cf.ThreadPoolExecutor(k) as ex:
        rs = list(ex.map(lambda i: recall_a(c, w["a"]), range(k)))
    for r in rs:
        recall_valid(c, r.out, "racing call")
    if not 1 <= len(recall_rows(w["a"])) <= k:
        c.fail("rows: %d" % len(recall_rows(w["a"])))
    tw(c, w["a"], "doctor")


@attack("recall-old-awt")
def a_recall_old(c):
    w = recall_world(c)
    recall_a(c, w["a"])
    old = c.path("awt-old")
    r = c.sh(["git", "-C", os.path.dirname(HERE), "show", "v0.3.2:awt"])
    if r.rc != 0:
        c.skipped = "no v0.3.2 tag here"
        return
    with open(old, "wb") as f:
        f.write(r.outb)
    os.chmod(old, 0o755)
    for a in (["resume"], ["list"], ["note", "still writes"]):
        o = c.raw([sys.executable, "-I", old, "--dir", w["a"]] + a, cwd=c.base, args=a)
        if o.rc != 0:
            c.fail("old awt %s exited %d: %s" % (a, o.rc, o.err[:100]))
    if "quarantined" not in c.raw([sys.executable, "-I", old, "--dir", w["a"], "resume"], cwd=c.base, args=["resume"]).out:
        c.fail("the old reader did not count the unknown row")


@attack("recall-hook-exit")
def a_recall_hook_exit(c):
    w = recall_world(c)
    cmd = '[ -n "$AWT_DIR" ] || exit 0; %s find --like - --hook 2>/dev/null; exit 0 # awt:context'
    for label, tool in (("missing", "/nonexistent/awt"), ("exit2", None), ("garbage", None)):
        if tool is None:
            tool = c.path(label)
            with open(tool, "w") as f:
                f.write("#!/bin/sh\n" + ("exit 2\n" if label == "exit2" else "echo '{{{'; echo oops >&2; exit 2\n"))
            os.chmod(tool, 0o755)
        r = c.raw(["sh", "-c", cmd % q(tool)], cwd=c.base, env=c.env(AWT_DIR=w["a"]), stdin=b'{"prompt": "x"}', label="hook with %s awt" % label, check=False)
        if r.rc != 0:
            c.fail("hook with %s awt exited %d" % (label, r.rc))


# ---------------------------------------------------------------- child nodes
def child_parent(c):
    top = tree_root(c)
    w = tnode(c, top, "workspace", "w")
    return top, tnode(c, w, "task", "t")


def th(c, node, payload, allow=(0,)):
    """One hook event on stdin, the way a Claude Code hook sends it."""
    argv = [sys.executable, "-I", AWT, "--dir", node, "ingest", "--event", "--hook"]
    return c.raw(argv, cwd=c.base, stdin=payload if isinstance(payload, bytes) else json.dumps(payload).encode("utf-8", "surrogatepass"), args=argv[-3:], allow=allow)


def launch_payload(key, tid, prompt=None):
    return dict(hook_event_name="PreToolUse", tool_name="Agent", tool_use_id=tid, cwd="/w", tool_input=dict(prompt=prompt if prompt is not None else "go\nRUN_KEY: %s\nend\n" % key))


def run_rows(node, typ):
    rs = []
    try:
        with open(os.path.join(node, ".awt", "events.jsonl"), "rb") as g:
            lines = g.read().split(b"\n")
    except OSError:
        return []
    for x in lines:
        try:
            rs.append(json.loads(x))
        except ValueError:
            pass  # a torn or garbled line
    return [r for r in rs if isinstance(r, dict) and r.get("type") == typ]


@attack("child-race-key")
def a_child_race_key(c):
    """CH-1: many processes make the same child node: one node, one line, no leftover."""
    top, t = child_parent(c)
    n = 12 if c.quick else 20
    with cf.ThreadPoolExecutor(n) as ex:
        rs = list(ex.map(lambda i: tw(c, t, "init", "--child", "k"), range(n)))
    if any(r.rc != 0 for r in rs):
        c.fail("a creator failed: " + next(r.err for r in rs if r.rc != 0)[:120])
    if len({r.out for r in rs}) != 1:
        c.fail("creators print different lines: %s" % sorted({r.out for r in rs})[:3])
    left = [x for x in os.listdir(os.path.join(t, "agents")) if x != "k"]
    if left:
        c.fail("leftovers beside the child: %s" % left)
    if len(run_rows(os.path.join(t, "agents", "k"), "node")) != 1:
        c.fail("the child node has more than one node row")
    tree_audit(c, top)


@attack("child-race-hooks")
def a_child_race_hooks(c):
    """CH-2: different keys in parallel, plus hook events for the same keys: one node and one link each."""
    top, t = child_parent(c)
    n = 12 if c.quick else 20

    def one(i):
        k = "k%d" % (i % n)
        if i < n:
            return tw(c, t, "init", "--child", k)
        return th(c, t, launch_payload(k, "toolu_%d" % (i % n)))
    with cf.ThreadPoolExecutor(8) as ex:
        list(ex.map(one, range(2 * n)))
    with cf.ThreadPoolExecutor(8) as ex:
        list(ex.map(lambda i: th(c, t, launch_payload("k%d" % i, "toolu_%d" % i)), range(n)))
    nodes = tree_nodes(t)[0]
    if len(nodes) != n:
        c.fail("expected %d child nodes, found %d" % (n, len(nodes)))
    for p in nodes:
        refs = run_rows(p, "ref")
        if len(refs) != 1:
            c.fail("%s has %d link rows, wanted 1" % (os.path.basename(p), len(refs)))
    tree_audit(c, top)


@attack("child-kill-init")
def a_child_kill_init(c):
    """CH-3: SIGKILL at random points of a creation: a leftover .new-* or a whole node, never half a node; a rerun works and doctor names the leftover."""
    top, t = child_parent(c)
    for i in range(40 if c.quick else 150):
        cmd = [sys.executable, "-I", AWT, "--dir", t, "init", "--child", "k%d" % (i % 8)]
        c.log(" ".join(cmd))
        p = subprocess.Popen(cmd, env=c.env(), cwd=c.base, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        time.sleep(c.rng.random() * 0.05)
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except OSError:
            pass
        p.wait()
    tree_audit(c, top)
    nodes, left = tree_nodes(t)
    for p in nodes:
        r = first_row(p)
        if not r or r.get("run") != os.path.basename(p):
            c.fail("a visible child node is not whole: " + p)
    if left and "leftover" not in tw(c, t, "doctor").out:
        c.fail("doctor does not name the leftover .new-* directory")
    for i in range(8):
        r = tw(c, t, "init", "--child", "k%d" % i)
        if r.rc != 0:
            c.fail("a rerun after kills failed: " + r.err[:120])
    if len(tree_nodes(t)[0]) != 8:
        c.fail("expected 8 child nodes after the reruns")


@attack("child-garbage-hooks")
def a_child_garbage_hooks(c):
    """CH-4: hostile launch payloads: exit 0, no output, no half-written node."""
    top, t = child_parent(c)
    secret = SEC["aws"]
    payloads = [b"", b"not json", b"[1,2,3]", b"null", b'{"hook_event_name":"PreToolUse"}', json.dumps(launch_payload("k", "t")).encode()[:40],
                json.dumps(dict(hook_event_name="PreToolUse", tool_name="Agent", tool_input="x", tool_use_id=5)).encode(),
                json.dumps(dict(hook_event_name="PreToolUse", tool_name="Agent", tool_input=dict(prompt=["RUN_KEY: a"]), tool_use_id=None)).encode(),
                json.dumps(dict(phase="before", tool="subagent", input=dict(tasks="RUN_KEY: a", task=7), id=[1])).encode(),
                json.dumps(dict(phase="before", tool="subagent", input=dict(tasks=[1, None, dict(task=3)] * 400), id="c")).encode(),
                launch_payload("k", "t", "RUN_KEY: k\n" + "A" * (9 << 20)),
                launch_payload("k", "t", "RUN_KEY: k\ud800\n"),
                launch_payload("k", "t" * 5000),
                launch_payload("sk", "toolu_" + secret),
                launch_payload("k", "t", "RUN_KEY: k " + secret + "\n"),
                launch_payload("k", "t", "x\n" * 5 + "RUN_KEY: late\n")]
    for pl in payloads:
        r = th(c, t, pl)
        if r.out or r.err:
            c.fail("a hook is not silent: out=%r err=%r" % (r.out[:80], r.err[:80]))
    tree_audit(c, top)
    nodes, left = tree_nodes(t)
    if left:
        c.fail("a garbage payload left a .new-* directory")
    for p in nodes:
        if os.path.basename(p) not in ("k", "sk"):
            c.fail("a garbage payload made an unexpected node: " + p)
        for r in run_rows(p, "ref"):
            if any(rx.search(json.dumps(r)) for rx in SECRE):
                c.fail("a secret-shaped value reached a ref row")
    d = tw(c, top, "doctor", allow=(0, 1))
    if "quarantined" in d.out and re.search(r"[1-9]\d* quarantined", d.out):
        c.fail("garbage payloads produced quarantined rows")


@attack("child-agents-symlink")
def a_child_agents_symlink(c):
    """CH-5: `agents/` swapped for a symlink to another node: refused, nothing written through it."""
    top, t = child_parent(c)
    other = tnode(c, os.path.dirname(os.path.dirname(t)), "task", "other")
    a = os.path.join(t, "agents")
    os.rename(a, os.path.join(t, "agents-gone")) if os.path.isdir(a) else None
    os.symlink(os.path.join(other, "agents"), a)
    before = sorted(os.listdir(os.path.join(other, "agents"))) if os.path.isdir(os.path.join(other, "agents")) else []
    r = tw(c, t, "init", "--child", "k", allow=(1,))
    h = th(c, t, launch_payload("k", "toolu_1"))
    if r.rc != 1 or "fix:" not in r.err:
        c.fail("init --child through a symlinked agents/ was not refused")
    after = sorted(os.listdir(os.path.join(other, "agents"))) if os.path.isdir(os.path.join(other, "agents")) else []
    if before != after or h.out:
        c.fail("something was written through the symlink: %s -> %s" % (before, after))


@attack("child-torn-log")
def a_child_torn_log(c):
    """CH-6: a torn last line in the child's log, then a launch hook: the link still lands and doctor names the quarantined row."""
    top, t = child_parent(c)
    tw(c, t, "init", "--child", "k")
    node = os.path.join(t, "agents", "k")
    with open(os.path.join(node, ".awt", "events.jsonl"), "ab") as g:
        g.write(b'{"v":1,"ts":"2026-01-01T00:00:00.000000Z","type":"note","id":"n-aaaaaaaa","te')
    th(c, t, launch_payload("k", "toolu_T"))
    if [r["target"] for r in run_rows(node, "ref")] != ["tool-call:toolu_T"]:
        c.fail("the link did not land after a torn tail")
    if not re.search(r"[1-9]\d* quarantined", tw(c, node, "doctor", allow=(0, 1)).out):
        c.fail("doctor does not name the quarantined torn row")


@attack("child-done-locked")
def a_child_done_locked(c):
    """CH-7: the parent's log held by another writer for 3 s while `status done` finishes its children: it succeeds, each child has one status row."""
    import fcntl
    top, t = child_parent(c)
    for i in range(6):
        tw(c, t, "init", "--child", "k%d" % i)
    fd = os.open(os.path.join(t, ".awt", "events.jsonl"), os.O_RDONLY)
    fcntl.flock(fd, fcntl.LOCK_EX)
    threading.Timer(3, lambda: os.close(fd)).start()
    r = tw(c, t, "status", "done", allow=(0, 1))
    if r.rc != 0:
        c.fail("status done failed under a held lock: " + r.err[:120])
    for i in range(6):
        rows = run_rows(os.path.join(t, "agents", "k%d" % i), "status")
        if [x["status"] for x in rows] != ["done"]:
            c.fail("child k%d has status rows %s" % (i, [x["status"] for x in rows]))
    tree_audit(c, top)


@attack("child-walk-limit")
def a_child_walk_limit(c):
    """CH-8: more child nodes than the walk limit: find --down and doctor say so in the standard words."""
    top, t = child_parent(c)
    n = 2005
    for i in range(n):
        k = "k%04d" % i
        d = os.path.join(t, "agents", k)
        os.makedirs(os.path.join(d, ".awt"))
        row = dict(v=1, ts="2026-01-01T00:00:00.000000Z", type="node", host="h", by="x", kind="agent", name=k, run=k, model="m")
        with open(os.path.join(d, ".awt", "events.jsonl"), "w") as g:
            g.write(json.dumps(row) + "\n")
    for verb in (["find", "--down", "zzz"], ["doctor"]):
        r = c.raw([sys.executable, "-I", AWT, "--dir", t] + verb, cwd=c.base, args=verb, allow=(0, 1))
        if "tree exceeds depth 8 / 2000 nodes" not in r.out:
            c.fail("%s does not report the walk limit: %s" % (verb[0], r.out[-120:]))


# ---------------------------------------------------------------- group sync: one task tree on two hosts (docs/e2e-two-host-sync.md, C50-C59)
sys.path.insert(0, HERE)
try:
    import synchelp as SH
except ImportError:
    SH = None


class W2:
    """Fixture H2 plus recording of acknowledged writes (IS2) and the end-of-case checks IS1, IS2, IS4, IS7."""

    def __init__(s, c, hook=True):
        s.c = c
        s.h = SH.H2()
        s.h.setup(hook=hook)
        s.acked = []
        s.lock = threading.Lock()
        s.task = SH.H2.TASK
        s.argv = None

    def close(s):
        s.h.cleanup()

    def note(s, host, text, over=None, timeout=60, rel=None):
        r = s.h.awt(host, "note", text, dir=s.h.node(host, rel or s.task), over=dict({"AWT_TEST_SYNC_WAIT_S": "30"}, **(over or {})), timeout=timeout)
        s.c.log("note %s %s -> %d" % (host, text, r.returncode))
        if "Traceback" in r.stderr:
            s.c.fail("traceback in awt note on %s: %s" % (host, r.stderr[-160:]))
        if r.returncode == 0:
            with s.lock:
                s.acked.append(text)
        return r

    def converge(s):
        """cutover until nothing changes; a leftover .git/index.lock is removed as a person would, after the tool named it."""
        for attempt in range(4):
            bad = False
            for h in ("A", "B", "A"):
                r = s.h.sync(h, timeout=180)
                s.c.log("awt-sync %s -> %d %s" % (h, r.returncode, r.stdout.strip()[-80:]))
                if "Traceback" in r.stderr:
                    s.c.fail("traceback in awt-sync: " + r.stderr[-200:])
                if r.returncode != 0:
                    bad = True
                    if "index.lock" in r.stderr:
                        s.c.note("index.lock reported with its fix (applied)")
                        lk = os.path.join(s.h.tree(h), ".git", "index.lock")
                        if os.path.exists(lk):
                            os.unlink(lk)
                    elif "merge" in r.stderr.lower() or "abort" in r.stderr.lower():
                        pass
                    else:
                        s.c.fail("awt-sync %s failed: %s" % (h, r.stderr.strip()[-200:]))
            if not bad:
                return
        s.c.fail("cutover did not converge in 4 attempts")

    def checks(s, is5=False):
        s.converge()
        a, b = s.h.all_lines("A"), s.h.all_lines("B")
        if a != b:
            s.c.fail("IS1: the hosts hold different ledger lines (%s)" % [k for k in set(a) | set(b) if a.get(k) != b.get(k)][:3])
        for host in "AB":
            blob = b"".join(b"\n".join(v) for v in s.h.all_lines(host).values())
            for t in s.acked:
                n = blob.count(b'"text":"%s"' % t.encode())
                if n != 1:
                    s.c.fail("IS2: acked row %r appears %d times on %s" % (t, n, host))
                    break
        bad = SH.check_is4(s.h.remote, s.h.T)
        if bad:
            s.c.fail("IS4: " + bad[0])
        for host in "AB":
            d = s.h.awt(host, "doctor", dir=s.h.node(host, s.task))
            if "Traceback" in d.stderr + d.stdout:
                s.c.fail("traceback in doctor on " + host)
        if is5:
            for host in "AB":
                s.h.awt(host, "ingest")
                db = os.path.join(s.h.T, host, "store", "store.db")
                if os.path.exists(db):
                    x = SH.logical(db)
                    s.h.awt(host, "ingest", "--rebuild")
                    if SH.logical(db) != x:
                        s.c.fail("IS5: store.db differs from a rebuild on " + host)

    def locked_free(s, host):
        """no lock is left after a kill: LOCK_EX on the tree top's .awt succeeds at once"""
        import fcntl
        fd = os.open(os.path.join(s.h.tree(host), ".awt"), os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except OSError:
            return False
        finally:
            os.close(fd)


def sync_attack(f):
    """Run f(c, w) on a fresh W2, skipped when git is missing; always cleans up."""
    def run(c):
        if SH is None or not SH.have_git():
            c.skipped = "git is not installed"
            return
        w = W2(c)
        try:
            f(c, w)
        finally:
            w.close()
    run.__doc__ = f.__doc__
    run.__name__ = f.__name__
    return run


class Writers:
    """Background writer threads on both hosts; stop() joins them."""

    def __init__(s, w, per_host=2, gap=0.05, **kw):
        s.w, s.stop_ev, s.threads, s.n = w, threading.Event(), [], 0
        for host in "AB":
            for k in range(per_host):
                t = threading.Thread(target=s.loop, args=(host, k, gap, kw), daemon=True)
                t.start()
                s.threads.append(t)

    def loop(s, host, k, gap, kw):
        i = 0
        while not s.stop_ev.is_set():
            i += 1
            s.w.note(host, "w-%s%d-%d" % (host, k, i), **kw)
            time.sleep(gap)

    def stop(s):
        s.stop_ev.set()
        for t in s.threads:
            t.join(timeout=120)


@attack("sync-C50-kill-mid-sync", solo=True)
@sync_attack
def a_sync_kill_sync(c, w):
    """C50: writers on both hosts while awt-sync is SIGKILLed at random moments: every later sync completes, IS1 IS2 IS4 hold, no lock is left."""
    wr = Writers(w, 2 if c.quick else 4)
    n = 30 if c.quick else 200
    for i in range(n):
        host = c.rng.choice("AB")
        p = subprocess.Popen([sys.executable, "-I", SH.SYNC, "--dir", w.h.tree(host)], env=w.h.env(host), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        time.sleep(c.rng.random() * 0.5)
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except OSError:
            pass
        p.wait()
        if not any(w.locked_free(host) or time.sleep(0.15) for _ in range(30)):  # a live writer holds LOCK_SH for a moment; a LOCK_EX left by the kill would never clear
            c.fail("a lock is left after the kill: LOCK_EX on %s/.awt is refused for 4 s" % host)
    wr.stop()
    w.checks()


@attack("sync-C51-kill-mid-write", solo=True)
@sync_attack
def a_sync_kill_write(c, w):
    """C51: writers SIGKILLed at random (and short writes) while each host runs awt-sync: no commit holds a torn tail; a healed fragment is one quarantined row."""
    stop = threading.Event()

    def syncer(host):
        while not stop.is_set():
            r = w.h.sync(host, timeout=120)
            if "Traceback" in r.stderr:
                c.fail("traceback in awt-sync: " + r.stderr[-160:])
            time.sleep(0.2)
    ths = [threading.Thread(target=syncer, args=(h,), daemon=True) for h in "AB"]
    for t in ths:
        t.start()
    for i in range(40 if c.quick else 300):
        host = c.rng.choice("AB")
        text = "k-%s%d" % (host, i)
        if c.rng.random() < 0.3:
            w.note(host, text, over={"AWT_TEST_SHORT_WRITE": str(c.rng.randrange(1, 120))})
            if text in w.acked:
                w.acked.remove(text)
            continue
        p = subprocess.Popen([sys.executable, "-I", SH.AWT, "--dir", w.h.node(host, w.task), "note", text], env=w.h.env(host, AWT_TEST_SYNC_WAIT_S="30"), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, start_new_session=True)
        time.sleep(c.rng.random() * 0.12)
        done = p.poll() == 0
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except OSError:
            pass
        err = p.communicate()[1]
        if b"Traceback" in err and p.returncode != -9:
            c.fail("traceback in awt note: " + err.decode()[-160:])
        if done:
            w.acked.append(text)
    stop.set()
    for t in ths:
        t.join()
    w.checks()
    q = [re.search(r"(\d+) quarantined", w.h.awt(h, "doctor", dir=w.h.node(h, w.task)).stdout).group(1) for h in "AB"]
    if q[0] != q[1]:
        c.fail("the hosts disagree on the quarantined rows: %s" % q)


@attack("sync-C52-clock-skew", solo=True)
@sync_attack
def a_sync_skew(c, w):
    """C52: random skew per host and NTP steps: causal pairs stay ordered, no negative age, doctor warns exactly over 300 s ahead."""
    prev = None
    for rnd in range(8 if c.quick else 50):
        for h in "AB":
            w.h.skew[h] = c.rng.randrange(-7200, 7201)
        first, second = c.rng.choice("AB"), None
        second = "B" if first == "A" else "A"
        w.note(first, "s1-%d" % rnd)
        w.converge()
        if c.rng.random() < 0.4:
            w.h.skew[second] -= c.rng.randrange(1, 600)  # an NTP step back
        w.note(second, "s2-%d" % rnd)
        a = w.h.awt(second, "list", "notes", "--all", "--json", dir=w.h.node(second, w.task))
        by = {r.get("text"): r for r in json.loads(a.stdout)}
        r1, r2 = by.get("s1-%d" % rnd), by.get("s2-%d" % rnd)
        if r1 and r2 and not r2["ts"] > r1["ts"]:
            c.fail("IS3: s2-%d (%s) does not sort after s1-%d (%s)" % (rnd, r2["ts"], rnd, r1["ts"]))
        for h in "AB":
            out = w.h.awt(h, "resume", dir=w.h.node(h, w.task)).stdout
            if re.search(r"-\d+[smhd] ago", out):
                c.fail("negative age in the brief on " + h)
            d = w.h.awt(h, "doctor", dir=w.h.node(h, w.task)).stdout
            now = time.time() + (w.h.skew[h] or 0)
            rows_ts = [x for x in (json.loads(l.decode()) for l in w.h.rows(h, w.task))]
            ahead = max((datetime.datetime.strptime(x["ts"], "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=datetime.timezone.utc).timestamp() - now for x in rows_ts if x.get("host") != "host-" + h.lower()), default=0)
            warned = "ahead of this clock" in d
            if ahead > 305 and not warned or ahead < 295 and warned:
                c.fail("doctor warning on %s is wrong: %.0f s ahead, warned=%s" % (h, ahead, warned))
    for h in "AB":
        w.h.skew[h] = None
    w.checks()


def divergent_world(c, w):
    pk = os.path.join(w.h.T, "repos", "parsekit")
    os.makedirs(pk, exist_ok=True)
    open(os.path.join(pk, "Cargo.toml"), "w").write("x\n")
    return pk


@attack("sync-C53-divergent-log-file", solo=True)
@sync_attack
def a_sync_divergent(c, w):
    """C53: both stores hold a canonical file with the same name and different content: no crash, each derives its own copy, IS5; growing one copy so the other is a prefix converges."""
    pk = divergent_world(c, w)
    sid = "dddd0000-0000-4000-8000-0000000000dd"
    SH.write_session(w.h.T, "A", sid, pk, ["cargo test", "ls"], "alphaword")
    SH.write_session(w.h.T, "B", sid, pk, ["cargo build", "ls", "pwd"], "betaword")
    for h in "AB":
        r = w.h.awt(h, "ingest")
        if r.returncode != 0 or "Traceback" in r.stderr:
            c.fail("ingest on %s: %s" % (h, r.stderr[-160:]))
    div = SH.rsync(os.path.join(w.h.T, "A", "store"), os.path.join(w.h.T, "B", "store"))
    if not div:
        c.fail("the rsync helper did not report the divergent file")
    for h in "AB":
        r = w.h.awt(h, "ingest")
        if r.returncode != 0:
            c.fail("second ingest on %s failed: %s" % (h, r.stderr[-160:]))
        db = os.path.join(w.h.T, h, "store", "store.db")
        cx = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
        txt = " ".join(x[0] for x in cx.execute("select text from messages"))
        cx.close()
        mine, theirs = ("alphaword", "betaword") if h == "A" else ("betaword", "alphaword")
        if mine not in txt or theirs in txt:
            c.fail("host %s holds rows of the other host's copy" % h)
    # grow A's copy so that B's is a prefix of it: rsync then copies it and B converges
    pa = [os.path.join(dp, f) for dp, _, fns in os.walk(os.path.join(w.h.T, "A", "store", "log", "claude")) for f in fns][0]
    pb = pa.replace("/A/store/", "/B/store/")
    data = open(pb, "rb").read()
    with open(pa, "wb") as g:
        g.write(data + b'{"type":"user","uuid":"zz","parentUuid":null,"sessionId":"%s","cwd":"%s","timestamp":"2026-11-22T09:00:00.000Z","message":{"role":"user","content":"grown"}}\n' % (sid.encode(), pk.encode()))
    SH.rsync(os.path.join(w.h.T, "A", "store"), os.path.join(w.h.T, "B", "store"))
    w.checks(is5=True)


@attack("sync-C54-push-storm", solo=True)
@sync_attack
def a_sync_storm(c, w):
    """C54: both hosts write and awt-sync in tight loops racing for the remote: pushes are only rejected, never forced; the hosts converge."""
    fake = os.path.join(w.h.T, "fakebin")
    os.makedirs(fake)
    log = os.path.join(w.h.T, "argv.log")
    real = shutil.which("git")
    open(os.path.join(fake, "git"), "w").write('#!/bin/sh\necho "$@" >> %s\nexec %s "$@"\n' % (log, real))
    os.chmod(os.path.join(fake, "git"), 0o755)
    path = fake + os.pathsep + os.environ["PATH"]
    end = time.time() + (10 if c.quick else 60)
    rej = [0]

    def loop(host):
        i = 0
        while time.time() < end:
            i += 1
            w.note(host, "st-%s%d" % (host, i))
            r = w.h.sync(host, over={"PATH": path}, timeout=180)
            if "push rejected" in r.stdout:
                rej[0] += 1
            if r.returncode not in (0, 1) or "Traceback" in r.stderr:
                c.fail("awt-sync on %s: %d %s" % (host, r.returncode, r.stderr[-160:]))
    ths = [threading.Thread(target=loop, args=(h,)) for h in "AB"]
    for t in ths:
        t.start()
    for t in ths:
        t.join()
    argv = open(log).read()
    if re.search(r"--force|--force-with-lease|reset --hard|push \+| -f |rebase", argv):
        c.fail("IS7: a forbidden git argv was logged")
    c.note("%d pushes were rejected" % rej[0])
    w.checks()


@attack("sync-C55-partial-rsync", solo=True)
@sync_attack
def a_sync_partial(c, w):
    """C55: random prefixes of A's canonical files copied to B and ingested: exit 0, no error for an unterminated tail, B's own sessions unchanged, IS5 after the full copy."""
    pk = divergent_world(c, w)
    for i in range(3):
        SH.write_session(w.h.T, "A", "aaaa000%d-0000-4000-8000-00000000000%d" % (i, i), pk, ["cargo test"] * (3 + i) + ["ls"], "alpha%d" % i)
    SH.write_session(w.h.T, "B", "bbbb0000-0000-4000-8000-0000000000bb", pk, ["adb devices", "ls"], "betaword")
    w.h.awt("A", "ingest")
    w.h.awt("B", "ingest")
    dbB = os.path.join(w.h.T, "B", "store", "store.db")

    def mine():
        cx = sqlite3.connect("file:%s?mode=ro" % dbB, uri=True)
        try:
            return cx.execute("select count(*), group_concat(text, '|') from messages where session_id like 'bbbb%'").fetchall()
        finally:
            cx.close()
    base = mine()
    src = os.path.join(w.h.T, "A", "store")
    files = sorted(os.path.relpath(os.path.join(dp, f), src) for dp, _, fns in os.walk(os.path.join(src, "log")) for f in fns)
    n = 15 if c.quick else 100
    for i in range(n):
        f = c.rng.choice(files)
        size = os.path.getsize(os.path.join(src, f))
        cut = size if i == n - 1 else c.rng.randrange(1, size + 1)
        SH.rsync(src, os.path.join(w.h.T, "B", "store"), stop=(f, cut))
        r = w.h.awt("B", "ingest")
        if r.returncode != 0 or "Traceback" in r.stderr or "failed" in r.stdout:
            c.fail("ingest after a partial copy: rc=%d %s%s" % (r.returncode, r.stdout[-100:], r.stderr[-100:]))
        if mine() != base:
            c.fail("B's own sessions changed after a partial copy")
    SH.rsync(src, os.path.join(w.h.T, "B", "store"))
    w.h.awt("B", "ingest")
    x = SH.logical(dbB)
    w.h.awt("B", "ingest", "--rebuild")
    if SH.logical(dbB) != x:
        c.fail("IS5: B's store differs from a rebuild after the full copy")


@attack("sync-C56-disk-full", solo=True)
@sync_attack
def a_sync_disk(c, w):
    """C56 (a)-(c): short writes fail with a fix and heal at the next sync; a low-space ingest refuses and recovers; a truncated working ledger is reported and refused at commit."""
    for i in range(12 if c.quick else 40):
        host = c.rng.choice("AB")
        r = w.note(host, "dz-%d" % i, over={"AWT_TEST_SHORT_WRITE": str(c.rng.randrange(1, 200))})
        if r.returncode != 1 or "fix:" not in r.stderr:
            c.fail("a short write did not fail with a fix: rc=%d %s" % (r.returncode, r.stderr[-100:]))
        w.note(host, "ok-%d" % i)  # the next write heals the tail
    pk = divergent_world(c, w)
    SH.write_session(w.h.T, "A", "aaaa9999-0000-4000-8000-000000000999", pk, ["ls"], "alphaword")
    r = w.h.awt("A", "ingest", over={"AWT_TEST_FREE_BYTES": "1"}, timeout=60)
    if r.returncode not in (0, 1) or "Traceback" in r.stderr:
        c.fail("ingest with no space: rc=%d %s" % (r.returncode, r.stderr[-100:]))
    r = w.h.awt("A", "ingest")
    if r.returncode != 0:
        c.fail("ingest after freeing space: " + r.stderr[-100:])
    w.converge()
    led = os.path.join(w.h.node("A", w.task), ".awt", "events.jsonl")
    data = open(led, "rb").read()
    open(led, "wb").write(data[:c.rng.randrange(len(data) // 3, len(data) - 1)])
    d = w.h.awt("A", "doctor", dir=w.h.node("A", w.task))
    if d.returncode != 1 or "not an extension of the committed one" not in d.stdout:
        c.fail("doctor did not fail on a truncated ledger: %s" % d.stdout[-200:])
    w.h.git("A", "add", "-A")
    if w.h.git("A", "commit", "-q", "-m", "x").returncode == 0:
        c.fail("the pre-commit hook let a truncated ledger through")
    w.h.git("A", "reset", "-q")
    w.h.git("A", "checkout", "--", ".")
    w.checks()


@attack("sync-C57-reads-during-merges", solo=True)
@sync_attack
def a_sync_reads(c, w):
    """C57: reads on B while syncB merges big batches from A: each output is the pre-merge or the post-merge read (or says it may be partial)."""
    mask = lambda s: AGE.sub("AGE", s)
    for rnd in range(15 if c.quick else 100):
        for i in range(30):
            w.note("A", "bt-%d-%d" % (rnd, i))
        w.h.sync("A")
        args = ["list", "notes", "--all", "--json"]
        pre = mask(w.h.awt("B", *args, dir=w.h.node("B", w.task)).stdout)
        outs, stop = [], threading.Event()

        def reader():
            while not stop.is_set():
                r = w.h.awt("B", *args, dir=w.h.node("B", w.task))
                if "Traceback" in r.stderr:
                    c.fail("traceback in a read during a merge: " + r.stderr[-120:])
                outs.append((mask(r.stdout), r.stderr))
        t = threading.Thread(target=reader)
        t.start()
        r = w.h.sync("B", timeout=180)
        stop.set()
        t.join()
        if r.returncode != 0:
            c.fail("syncB failed: " + r.stderr[-160:])
        post = mask(w.h.awt("B", *args, dir=w.h.node("B", w.task)).stdout)
        for o, err in outs:
            if o not in (pre, post) and "output may be partial" not in err:
                c.fail("a read during the merge is neither the pre-merge nor the post-merge ledger (round %d)" % rnd)
                break
    w.checks()


@attack("sync-C58-duplicate-import", solo=True)
@sync_attack
def a_sync_dups(c, w):
    """C58: identical hand-made rows on both hosts and a re-merge of the same commits: every row reads once and records has one row per id."""
    t = w.task
    line = json.dumps(dict(v=2, ts="2026-11-22T11:11:11.111111Z", type="note", host="host-x", by="agent", model="m", id="n-dd000001", text="same on both"), separators=(",", ":")) + "\n"
    for h in "AB":
        with open(os.path.join(w.h.node(h, t), ".awt", "events.jsonl"), "ab") as g:
            g.write(line.encode())
    w.acked.append("same on both")
    w.checks()
    # merged twice through a second branch, and a cherry-pick of a ledger commit
    w.h.git("A", "branch", "again")
    w.note("A", "dup-extra")
    w.converge()
    w.h.git("B", "fetch", "-q", "origin")
    w.h.git("B", "merge", "-q", "--no-edit", "origin/main")
    w.h.git("B", "merge", "-q", "--no-edit", "origin/main")
    head = w.h.git("A", "rev-parse", "HEAD").stdout.strip()
    w.h.git("B", "cherry-pick", "--allow-empty", "--keep-redundant-commits", head)
    for h in "AB":
        D = json.loads(w.h.awt(h, "list", "notes", "--all", "--json", dir=w.h.node(h, t)).stdout)
        if len([r for r in D if r.get("text") == "same on both"]) != 1:
            c.fail("the duplicated row reads %d times on %s" % (len([r for r in D if r.get("text") == "same on both"]), h))
        w.h.awt(h, "ingest")
        cx = sqlite3.connect("file:%s?mode=ro" % os.path.join(w.h.T, h, "store", "store.db"), uri=True)
        n = cx.execute("select count(*) from records where record_id = 'n-dd000001'").fetchone()[0]
        cx.close()
        if n != 1:
            c.fail("records holds %d rows for one ledger row on %s" % (n, h))
    w.checks(is5=True)


@attack("sync-C59-lock-order", solo=True)
@sync_attack
def a_sync_lock_order(c, w):
    """C59: effect begin/mark, keyed init and awt-sync all at once on one host: every process ends within 15 s, no row lost."""
    top = w.h.node("A", w.task)
    for rnd in range(20 if c.quick else 100):
        r = w.h.awt("A", "effect", "plan", "--target", "slack:#c59-%d" % rnd, dir=top)
        m = re.search(r"(e-[0-9a-f]{8})", r.stdout)
        if not m:
            c.fail("effect plan failed: " + r.stderr[-120:])
            return
        eid = m.group(1)
        cmds = [["effect", "begin", eid], ["init", "--kind", "workspace", "--name", "k%d" % rnd, "--key", "key-%d" % rnd],
                ["note", "c59-%d" % rnd]]
        procs = []
        for cm in cmds:
            d = top if cm[0] != "init" else w.h.node("A", "projects/parsekit")
            procs.append(subprocess.Popen([sys.executable, "-I", SH.AWT, "--dir", d] + cm, env=w.h.env("A", AWT_TEST_SYNC_WAIT_S="30"), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE))
        procs.append(subprocess.Popen([sys.executable, "-I", SH.SYNC, "--dir", w.h.tree("A")], env=w.h.env("A"), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE))
        for p in procs:
            try:
                err = p.communicate(timeout=15)[1]
            except subprocess.TimeoutExpired:
                p.kill()
                c.fail("DEADLOCK: a process did not end in 15 s (round %d)" % rnd)
                return
            if b"Traceback" in err:
                c.fail("traceback: " + err.decode()[-160:])
        r = w.h.awt("A", "effect", "mark", eid, "sent", "--ref", "r", dir=top)
        if r.returncode != 0:
            c.fail("effect mark after the race: " + r.stderr[-120:])
        w.acked.append("c59-%d" % rnd)
    w.checks()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--quick", action="store_true")
    ap.add_argument("--seed", type=int)
    ap.add_argument("--only")
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--jobs", type=int, default=4)
    a = ap.parse_args()
    seed = a.seed if a.seed is not None else random.SystemRandom().randrange(1 << 30)
    base = tempfile.mkdtemp(prefix="awtchaos-")
    if not os.path.exists(AWT):
        print("cannot find awt at", AWT)
        return 2
    sel = [x for x in ATTACKS if not a.only or a.only in x[0]]
    results, lk = {}, threading.Lock()

    def one(item):
        name, f, solo = item
        c = Ctx(name, os.path.join(base, name), seed, a.quick)
        t0 = time.time()
        try:
            f(c)
        except BaseException as x:
            import traceback
            c.fail("chaos harness error (test bug?): %s: %s" % (type(x).__name__, traceback.format_exc().strip().splitlines()[-3:]))
        dt = time.time() - t0
        with lk:
            status = "SKIP" if c.skipped else "FAIL" if c.fails else "ok  "
            print("%s %-44s %5.1fs%s" % (status, name, dt, ("  (" + c.skipped + ")") if c.skipped else ""), flush=True)
            for n in c.notes:
                print("     note: " + n)
            for m in c.fails:
                print("     - " + m)
            results[name] = c
        return c
    try:
        print("awt chaos  seed=%d  %s  awt=%s" % (seed, "quick" if a.quick else "full", AWT), flush=True)
        t0 = time.time()
        par = [x for x in sel if not x[2]]
        with cf.ThreadPoolExecutor(a.jobs) as ex:
            list(ex.map(one, par))
        for x in [x for x in sel if x[2]]:
            one(x)
        bad = [c for c in results.values() if c.fails]
        for c in bad:
            print("\nFAILED %s  (reproduce: python3 tests/chaos.py --seed %d%s --only %s)" % (c.name, seed, " --quick" if a.quick else "", c.name))
            print("  last commands (run in a scratch task made by: mkdir t && cp awt t/ && cd t && ./awt init --goal g --done d):")
            for l in c.cmds[-14:]:
                print("    " + l[:300])
        print("\n%d attacks, %d failed, %.0fs, seed=%d" % (len(results), len(bad), time.time() - t0, seed))
        return 1 if bad else 0
    finally:
        if a.keep:
            print("kept", base)
        else:
            for dp, dns, fns in os.walk(base):
                for d in dns:
                    try:
                        os.chmod(os.path.join(dp, d), 0o755)
                    except OSError:
                        pass
            shutil.rmtree(base, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
