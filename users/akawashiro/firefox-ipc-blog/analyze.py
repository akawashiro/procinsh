# analyze.py
import json
from datetime import datetime
from collections import defaultdict
from pathlib import Path

run = Path("work/run")
start, end, state, parent = json.loads((run / "state.json").read_bytes())
if state["url"] != "https://www.youtube.com/watch?v=MGt25mv4-2Q" or "YouTube" not in state["title"]:
    raise ValueError(state)
pages = defaultdict(set)
pairs = defaultdict(lambda: {"sending": [], "receiving": []})
profiles = [json.loads((run / "profile.json").read_bytes())]
while profiles:
    p = profiles.pop()
    profiles.extend(p["processes"])
    pid = p["threads"][0]["pid"]
    for page in p.get("pages", []):
        if page.get("embedderInnerWindowID") == 0:
            pages[page["url"]].add(pid)

    for thread in p["threads"]:
        table = thread["markers"]
        cols = table["schema"]
        for row in table["data"]:
            m = row[cols["data"]] if len(row) > cols["data"] else None
            if not m or m.get("type") != "IPC" or m["phase"] != "endpoint":
                continue
            t = (p["meta"]["startTime"] - start / 1e6) + row[cols["startTime"]]
            if 0 <= t <= (end - start) / 1e6 and pid != m["otherPid"]:
                direction = m["direction"]
                a, b = pid, m["otherPid"]
                if direction == "receiving":
                    a, b = b, a
                pairs[a, b, m["messageType"], m["messageSeqno"]][direction].append(t)

events = []
for key, times in pairs.items():
    sent, received = times["sending"], times["receiving"]
    if len(sent) == len(received) == 1:
        events.append((sent[0], received[0], *key))
with (run / "ipc.tsv").open("w") as out:
    for t, u, a, b, name, seq in sorted(events):
        print(f"{t:.3f}", f"{u:.3f}", a, b, name, seq, sep="\t", file=out)

content, = pages[state["url"]]
blank, = {b for _, _, a, b, name, _ in events if a == parent
          and name == "PContent::Msg_LoadURI" and b in pages["about:blank"]}
targets = {"blank": blank, "content": content}
print(parent, targets)
(run / "targets.json").write_text(json.dumps(targets))

space = json.loads((run / "space.json").read_bytes())
origin = datetime.fromisoformat(space["started_at"]).timestamp() * 1000
if not space["events"] or space["events"][-1]["at_ms"] < 50_000:
    raise ValueError("Recording ends before 50 seconds")
if not origin <= start / 1e6 < end / 1e6 <= origin + space["duration_ms"]:
    raise ValueError("Recording too short")
snap = max((e for e in space["events"] if e["type"] == "snapshot"
            and e["at_ms"] <= 50_000), key=lambda e: e["at_ms"])
ps = snap["data"]["processes"]
root, = [p for p in ps if p["identity"]["pid"] == parent]
tree = [root]
for proc in tree:
    tree.extend(p for p in ps if p.get("parent_id") == proc["identity"])
print(snap["at_ms"], len(tree), [(p["identity"]["pid"], p["name"]) for p in tree])
if not {blank, content} <= {p["identity"]["pid"] for p in tree}:
    raise ValueError("Missing Firefox process")
