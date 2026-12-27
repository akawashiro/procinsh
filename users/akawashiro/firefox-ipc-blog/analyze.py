import json
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path

run = Path(__file__).resolve().parent / "work/run"
start, end, video, parent = json.loads((run / "state.json").read_text())
space = json.loads((run / "space.json").read_bytes())
origin = datetime.fromisoformat(space["started_at"]).timestamp() * 1000
if not 0 <= start / 1e6 - origin < end / 1e6 - origin <= space["duration_ms"]:
    raise RuntimeError("Space recording does not cover navigation and playback")
if video[0] <= 0 or video[1] or video[2] or not video[3]:
    raise RuntimeError("Autoplay check failed")
print("Playback", video, "Space offset (ms)", start / 1e6 - origin)


def processes(profile):
    yield profile
    for child in profile["processes"]:
        yield from processes(child)


roles = {}
markers = defaultdict(list)
for profile in processes(json.loads((run / "profile.json").read_bytes())):
    offset = profile["meta"]["startTime"] - start / 1e6
    for thread in profile["threads"]:
        pid = thread["pid"]
        roles[pid] = thread["processType"]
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

counts = Counter(
    (a, b) for _, _, a, b, name, _ in events if name == "PRemoteDecoder::Msg_Decode"
)
targets = {}
for (content, decoder), count in counts.items():
    print(content, decoder, roles[decoder], count)
    targets["content"] = content
    targets[roles[decoder]] = decoder
if not targets:
    raise RuntimeError("No paired Decode events")
(run / "targets.json").write_text(json.dumps(targets))

seen = set()
for event in space["events"]:
    for link in event["data"].get("fd_relations", []):
        if link["candidate"] or not link.get("peer") or link["id"] in seen:
            continue
        a, b = link["endpoint"], link["peer"]
        pair = (a["process_id"]["pid"], b["process_id"]["pid"])
        if pair in counts or pair[::-1] in counts:
            seen.add(link["id"])
            print(
                link["label"],
                link["id"],
                a["resource"]["inode"],
                b["resource"]["inode"],
            )
