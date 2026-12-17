#!/usr/bin/env python3
"""Measure an exported Agent Room markdown transcript (Export -> Markdown).

Usage: python3 measure.py room.md [more.md ...]
Note: the export groups consecutive messages from one sender under one header, so counts are "blocks", good for comparing rooms, not exact message counts.
Prints the trial yardsticks so a trial room can be compared with a baseline room.
"""
import re, sys, statistics, datetime, collections

H = re.compile(r'^### (.+?) · (Agent|Human) · (\d+)/(\d+)/(\d+), (\d+):(\d+):(\d+) (AM|PM)\s*$', re.M)

def parse(path):
    t = open(path, encoding='utf-8').read()
    ms = list(H.finditer(t))
    out = []
    for i, m in enumerate(ms):
        name, role, mo, d, y, h, mi, se, ap = m.groups()
        h = int(h) % 12 + (12 if ap == 'PM' else 0)
        when = datetime.datetime(int(y), int(mo), int(d), h, int(mi), int(se))
        end = ms[i + 1].start() if i + 1 < len(ms) else len(t)
        out.append((name, role, when, t[m.end():end].strip()))
    return out

def report(path):
    msgs = parse(path)
    if not msgs:
        print(path, ': no messages found'); return
    n = len(msgs)
    agents = [m for m in msgs if m[1] == 'Agent']
    humans = [m for m in msgs if m[1] == 'Human']
    se = sum(len(re.findall(r'^(?:START|END)\b', m[3], re.M)) for m in agents)
    fmt = sum(1 for m in agents if re.match(r'(DECISION|DO THIS|FYI):', m[3]))
    loop = sum(1 for m in agents if re.search(r'^LOOP \d+:', m[3], re.M))
    claims = sum(1 for m in agents if re.search(r'\bCLAIM #\d+', m[3]))
    gaps = [(msgs[i + 1][2] - msgs[i][2]).total_seconds() / 3600 for i in range(n - 1)]
    big = max(gaps) if gaps else 0
    long_gaps = sum(1 for g in gaps if g >= 2)
    span = (msgs[-1][2] - msgs[0][2]).total_seconds() / 3600
    # repeated human nudges: same short human text 2+ times in 10 minutes ("OK", "yes")
    nudges = 0
    for i, m in enumerate(humans):
        if len(m[3]) < 25 and any(h[3].lower() == m[3].lower() and 0 < (m[2] - h[2]).total_seconds() < 600 for h in humans[:i]):
            nudges += 1
    amed = statistics.median([len(m[3]) for m in agents]) if agents else 0
    print(f'== {path}')
    print(f'message blocks {n} (agents {len(agents)}, human {len(humans)}); room span {span:.1f} h')
    print(f'START/END lines per 100 agent blocks: {100*se/max(1,len(agents)):.0f}  ({se} lines)')
    print(f'human msgs per 100 agent msgs: {100*len(humans)/max(1,len(agents)):.0f}')
    print(f'median agent message length: {amed:.0f} chars')
    print(f'longest silence: {big:.1f} h; silences of 2 h or more: {long_gaps}')
    print(f'human repeat nudges (same short reply twice in 10 min): {nudges}')
    print(f'trial-format usage: DECISION/DO THIS/FYI {fmt}, LOOP lines {loop}, CLAIM {claims}')
    print()

for p in sys.argv[1:]:
    report(p)
