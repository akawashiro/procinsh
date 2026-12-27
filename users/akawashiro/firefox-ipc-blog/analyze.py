import json
from collections import defaultdict
from datetime import datetime
from pathlib import Path

run = Path(__file__).resolve().parent / "work/run"
start, end, state, parent = json.loads((run / "state.json").read_text())
space = json.loads((run / "space.json").read_bytes())
origin = datetime.fromisoformat(space["started_at"]).timestamp() * 1000
if not 0 <= start / 1e6 - origin < end / 1e6 - origin <= space["duration_ms"]:
    raise RuntimeError("Space recording does not cover navigation and page load")
if (
    state["url"] != "https://www.youtube.com/watch?v=MGt25mv4-2Q"
    or "YouTube" not in state["title"]
):
    raise RuntimeError("Unexpected page")
print(state, "Space offset (ms)", start / 1e6 - origin)


def processes(profile):
    yield profile
    for child in profile["processes"]:
        yield from processes(child)


pages = defaultdict(set)
markers = defaultdict(list)
for profile in processes(json.loads((run / "profile.json").read_bytes())):
    offset = profile["meta"]["startTime"] - start / 1e6
    for page in profile.get("pages", []):
        if page.get("embedderInnerWindowID") == 0:
            pages[page["url"]].add(profile["threads"][0]["pid"])
    for thread in profile["threads"]:
        pid = thread["pid"]

        table = thread["markers"]
        for row in table["data"]:
            if len(row) <= table["schema"]["data"]:
                continue
            data = row[table["schema"]["data"]]
            if not data or data.get("type") != "IPC" or data["phase"] != "endpoint":
                continue
            elapsed = offset + row[table["schema"]["startTime"]]
            if not 0 <= elapsed <= (end - start) / 1e6:
                continue
            key = (pid, data["otherPid"], data["messageType"], data["messageSeqno"])
            markers[key].append((elapsed, data["direction"]))

events = []
for (pid, peer, method, seq), entries in markers.items():
    if pid == peer:
        continue
    sends = [t for t, d in entries if d == "sending"]
    receives = [
        t for t, d in markers.get((peer, pid, method, seq), []) if d == "receiving"
    ]
    if len(sends) == len(receives) == 1:
        events.append((sends[0], receives[0], pid, peer, method, seq))
with (run / "ipc.tsv").open("w") as out:
    for sent, received, pid, peer, name, seq in sorted(events):
        print(
            f"{sent:.3f}", f"{received:.3f}", pid, peer, name, seq, sep="\t", file=out
        )

(content,) = pages[state["url"]]
(blank,) = {
    b
    for _, _, a, b, name, _ in events
    if a == parent and name == "PContent::Msg_LoadURI" and b in pages["about:blank"]
}
targets = {"content": content, "blank": blank}
snapshot = max(
    (
        e
        for e in space["events"]
        if e["type"] == "snapshot" and e["at_ms"] <= space["duration_ms"] * 0.6
    ),
    key=lambda e: e["at_ms"],
)
ps = snapshot["data"]["processes"]
(root,) = [p for p in ps if p["identity"]["pid"] == parent]
tree = [root]
for proc in tree:
    tree.extend(p for p in ps if p.get("parent_id") == proc["identity"])
print(snapshot["at_ms"], len(tree), [(p["identity"]["pid"], p["name"]) for p in tree])
if not set(targets.values()) <= {p["identity"]["pid"] for p in tree}:
    raise RuntimeError("Missing Firefox process in Space snapshot")
(run / "targets.json").write_text(json.dumps(targets))
