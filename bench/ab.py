#!/usr/bin/env python3
"""Alternates two commands N times in one folder and compares wall time and
peak RSS (medians and minimums), so machine noise hits both alike.

    ab.py N DIR ENV_A ENV_B -- CMD_A... -- CMD_B...

ENV_A/ENV_B are comma-separated KEY=VALUE lists ("-" for none)."""
import os, subprocess, sys, time

def run(cmd, env, cwd):
    t = time.perf_counter()
    p = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, cwd=cwd)
    _, _, ru = os.wait4(p.pid, 0)
    return (time.perf_counter() - t) * 1000, ru.ru_maxrss / 1024

def parse_env(s):
    env = dict(os.environ)
    if s != "-":
        for kv in s.split(","):
            k, v = kv.split("=", 1)
            env[k] = v
    return env

n, cwd, ea, eb = int(sys.argv[1]), sys.argv[2], parse_env(sys.argv[3]), parse_env(sys.argv[4])
rest = sys.argv[5:]
i = rest.index("--", 1)
a, b = rest[1:i], rest[i + 1:]
ra, rb = [], []
for k in range(n):
    for which in ((a, ea, ra), (b, eb, rb)) if k % 2 == 0 else ((b, eb, rb), (a, ea, ra)):
        which[2].append(run(which[0], which[1], cwd))
med = lambda xs: sorted(xs)[len(xs) // 2]
wa, wb = [x[0] for x in ra], [x[0] for x in rb]
ma, mb = max(x[1] for x in ra), max(x[1] for x in rb)
print(f"A {med(wa):6.1f} ms (min {min(wa):5.1f}) {ma:6.1f} MB | B {med(wb):6.1f} ms (min {min(wb):5.1f}) {mb:6.1f} MB | B/A wall {med(wb)/med(wa):.3f} min {min(wb)/min(wa):.3f} rss {mb/ma:.3f}")
