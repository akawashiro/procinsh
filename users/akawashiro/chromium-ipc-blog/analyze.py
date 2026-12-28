# analyze.py
import json
from datetime import datetime
from pathlib import Path

run = Path("work/run")
state = json.loads((run / "state.json").read_text())
space = json.loads((run / "space.json").read_bytes())
origin = round(datetime.fromisoformat(space["started_at"]).timestamp() * 1000)
navigate = state["navigate"] - origin
if not 0 < navigate < state["end"] - origin <= space["duration_ms"]:
    raise ValueError("Check the recording duration and the two clocks")

def playing(s):
    return (s["url"] == "https://www.youtube.com/watch?v=MGt25mv4-2Q"
            and "YouTube" in s["title"] and s.get("ad") is False
            and s.get("paused") is False)

samples = state["samples"]
first = next((b for a, b in zip(samples, samples[1:]) if playing(a) and playing(b)
              and b["position"] > a["position"] and b["frames"] > a["frames"]), None)
if first is None:
    raise ValueError("Could not verify YouTube playback")
playback = first["time"] - origin
print("Navigate (ms)", navigate, "Click (ms)", state["clicked"] and state["clicked"] - origin)
print("Playback (ms)", playback, "Position (s)", first["position"], "Frames", first["frames"])

def role(p):
    args = " ".join(p["command_line"] or []).split()
    for prefix in ("--utility-sub-type=", "--type="):
        for arg in args:
            if arg.startswith(prefix):
                return arg[len(prefix):]
    if "--remote-debugging-port=9222" in args and p["name"] in ("chrome", "chromium"):
        return "browser"
    return p["name"]

def processes(data):
    ps = data["processes"]
    tree = [p for p in ps if role(p) == "browser"]
    for p in tree:
        tree.extend(c for c in ps if c["parent_id"] == p["identity"])
    return {p["identity"]["pid"]: p for p in tree}

def connections(data, ps):
    for r in data["fd_relations"]:
        a, b = r["endpoint"], r["peer"]
        if r["label"] not in ("UNIX STREAM", "UNIX SEQPACKET") or not b:
            continue
        if r["candidate"] or r["shared"]:
            continue
        for x, y in ((a, b), (b, a)):
            i, j = x["process_id"]["pid"], y["process_id"]["pid"]
            if (i != j and x["process_id"] == ps.get(i, {}).get("identity")
                    and y["process_id"] == ps.get(j, {}).get("identity")):
                yield i, j, x["resource"], x["fd"], y["fd"]

snapshots = []
links = {}
with (run / "space.tsv").open("w") as out, (run / "activity.tsv").open("w") as activity:
    print("ms", "processes", "pid", "parent", "role", "unix_peers", "remote_443",
          sep="\t", file=out)
    print("ms", "window_ms", "pid", "fd", "peer", "peer_fd", "write_bytes", "writes",
          "read_bytes", "reads", sep="\t", file=activity)
    for event in space["events"]:
        data, t = event["data"], round(event["at_ms"])
        if event["type"] == "snapshot":
            ps = processes(data)
            links = list(connections(data, ps))
            if not ps:
                continue
            roles = {i: role(p) for i, p in ps.items()}
            snapshots.append((t, roles, links))
            for i, p in ps.items():
                peers = sorted({j for pid, j, *_ in links if i == pid})
                remote = {s["protocol"]["kind"] + "/" + s["remote"]["ip"]
                          for r in data["fd_relations"]
                          if r["endpoint"]["process_id"] == p["identity"]
                          and (s := r["socket"]) and (s["remote"] or {}).get("port") == 443}
                print(t, len(ps), i, (p["parent_id"] or {}).get("pid", "-"), roles[i],
                      ",".join(map(str, peers)) or "-", ",".join(sorted(remote)) or "-",
                      sep="\t", file=out)
        else:
            for i, j, resource, fd, other in links:
                rows = [r for r in data.get("ipc", []) if r["process_id"] == ps[i]["identity"]
                        and r["resource"] == resource]
                if rows:
                    totals = [sum(r[k] for r in rows if r["write"] == write)
                              for write in (True, False) for k in ("bytes", "count")]
                    print(t, data["window_ms"], i, fd, j, other, *totals, sep="\t", file=activity)

def find_pid(snap, role_name):
    return next(i for i, name in snap[1].items() if name == role_name)

def scene(snap, pid):
    return [pid, snap[0] + 50]

if not snapshots or space["duration_ms"] < 50_000:
    raise ValueError("Expected at least 50 seconds of Space data with Chromium")
before = next(s for s in reversed(snapshots) if s[0] + 50 < navigate)
during = next(s for s in snapshots if s[0] >= playback)
overview = next(s for s in reversed(snapshots) if s[0] <= 50_000)
browser = find_pid(during, "browser")
pairs = {(i, j) for i, j, *_ in during[2]
         if during[1][i] == "renderer" and during[1][j] == "audio.mojom.AudioService"}
if len(pairs) != 1:
    raise ValueError(f"Expected one Renderer/Audio Service pair, found {pairs}")
renderer, audio = pairs.pop()
network = find_pid(during, "network.mojom.NetworkService")
after = next(s for s in snapshots if s[0] >= navigate
             and any(i == renderer and j == network for i, j, *_ in s[2]))
connected = next(s for s in snapshots if s[0] >= navigate
                 and any(i == renderer and j == audio for i, j, *_ in s[2]))
targets = {
    "startup": scene(snapshots[0], browser),
    "empty-tab": scene(before, renderer if renderer in before[1] else browser),
    "navigation": scene(after, network),
    "renderer": scene(after, renderer),
    "audio": scene(connected, audio),
    "playback": scene(during, find_pid(during, "gpu-process")),
    "overview": [renderer if renderer in overview[1] else browser, 50_000],
}
(run / "targets.json").write_text(json.dumps(targets, indent=2))
