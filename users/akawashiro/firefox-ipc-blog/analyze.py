# analyze.py
import json
from datetime import datetime
from pathlib import Path

run = Path("work/run")
start, end, state, parent = json.loads((run / "state.json").read_bytes())
if state["url"] != "https://www.youtube.com/watch?v=MGt25mv4-2Q" or "YouTube" not in state["title"]:
    raise ValueError(state["url"])
space = json.loads((run / "space.json").read_bytes())
origin = datetime.fromisoformat(space["started_at"]).timestamp() * 1000
navigate = start / 1e6 - origin
if not 0 <= navigate < end / 1e6 - origin <= space["duration_ms"]:
    raise ValueError("Recording too short")
print("Navigate (ms)", navigate)
samples = [s for s in state["samples"] if s["url"] == state["url"] and s["title"] == state["title"]
           and s.get("ad") is False and s.get("paused") is False]
playing = next((b for a, b in zip(samples, samples[1:])
                if b["position"] > a["position"] and b["frames"] > a["frames"]), None)
if playing is None:
    raise ValueError("Could not verify playback")
print("Playback", playing["time"] - origin, playing["position"], playing["frames"])
snapshots = [e for e in space["events"] if e["type"] == "snapshot"]

def processes(snap):
    ps = snap["data"]["processes"]
    tree = [p for p in ps if p["identity"]["pid"] == parent]
    for p in tree:
        tree.extend(c for c in ps if c["parent_id"] == p["identity"])
    return {p["identity"]["pid"]: p for p in tree}

def streams(snap, ps):
    for r in snap["data"]["fd_relations"]:
        if r["label"] != "UNIX STREAM" or not r["peer"] or r["candidate"] or r["shared"]:
            continue
        a, b = r["endpoint"], r["peer"]
        for x, y in ((a, b), (b, a)):
            i, j = x["process_id"]["pid"], y["process_id"]["pid"]
            if (i != j and x["process_id"] == ps.get(i, {}).get("identity")
                    and y["process_id"] == ps.get(j, {}).get("identity")):
                yield i, j, x["resource"]

def scene(pid, snap):
    return [pid, snap["at_ms"] + 50]

startup = next(s for s in snapshots if parent in processes(s))
before = next(s for s in snapshots if navigate - 2000 <= s["at_ms"] < navigate)
playing_at = playing["time"] - origin
playback = next(s for s in snapshots if s["at_ms"] >= playing_at)
ps = processes(playback)
pairs = {(i, j) for i, j, _ in streams(playback, ps)
         if ps[i]["name"] == "Isolated Web Co" and ps[j]["name"] == "RDD Process"}
if len(pairs) != 1:
    raise ValueError(f"Expected one content/RDD pair, found {pairs}")
content, rdd = pairs.pop()
targets = {"startup": scene(parent, startup), "playback": scene(rdd, playback)}
identity = ps[content]["identity"]
overview = next((s for s in reversed(snapshots) if s["at_ms"] <= 50_000), None)
if overview and space["duration_ms"] >= 50_000:
    if processes(overview).get(content, {}).get("identity") == identity:
        targets["content"] = [content, 50_000]
if processes(before).get(content, {}).get("identity") == identity:
    targets["empty-tab"] = scene(content, before)
else:
    targets["empty-tab"] = scene(parent, before)

with (run / "activity.tsv").open("w") as out:
    print("ms", "window_ms", "pid", "peer", "write_bytes", "read_bytes", sep="\t", file=out)
    links = {}
    for e in space["events"]:
        if e["type"] == "snapshot":
            ps = processes(e)
            links = {}
            for i, j, resource in streams(e, ps):
                if i == content and ps[i]["identity"] == identity:
                    if ps[j]["name"] in ("RDD Process", "Utility Process"):
                        links.setdefault(j, []).append(resource)
        elif e["type"] == "activity":
            for peer, resources in links.items():
                rows = [r for r in e["data"].get("ipc", [])
                        if r["process_id"] == identity and r["resource"] in resources]
                if rows:
                    print(round(e["at_ms"]), e["data"]["window_ms"], content, peer,
                          sum(r["bytes"] for r in rows if r["write"]),
                          sum(r["bytes"] for r in rows if not r["write"]), sep="\t", file=out)

with (run / "space.tsv").open("w") as out:
    print("ms", "processes", "pid", "name", "stream_peers", "tcp_443", sep="\t", file=out)
    for snap in snapshots:
        ps = processes(snap)
        if not ps:
            continue
        t = snap["at_ms"]
        current = ps.get(content, {})
        same = current.get("identity") == identity
        peers = sorted({j for i, j, _ in streams(snap, ps) if same and i == content})
        remote = {sock["remote"]["ip"] for r in snap["data"]["fd_relations"]
                  if r["endpoint"]["process_id"] == ps[parent]["identity"]
                  and (sock := r["socket"]) and sock["protocol"]["kind"] == "tcp"
                  and (sock["state"] or {}).get("kind") == "established"
                  and (sock["remote"] or {}).get("port") == 443}
        print(round(t), len(ps), content if same else "-", current["name"] if same else "-",
              ",".join(map(str, peers)) or "-", ",".join(sorted(remote)) or "-", sep="\t", file=out)
        if t >= navigate:
            targets.setdefault("navigation", scene(parent, snap))
            if same and current["name"] == "Isolated Web Co":
                targets.setdefault("handoff", scene(content, snap))
            if rdd in peers:
                targets.setdefault("render", scene(content, snap))

(run / "targets.json").write_text(json.dumps(targets, indent=2))
