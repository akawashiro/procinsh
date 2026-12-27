# analyze.py
import json
from datetime import datetime
from collections import defaultdict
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
            if m and m.get("type") == "Network" and m.get("URI") == state["url"]:
                offset = p["meta"]["startTime"] - origin
                print(pid, m["status"], m.get("requestMethod"), m.get("responseStatus"),
                      offset + m["startTime"], offset + m["endTime"])
            if not m or m.get("type") != "IPC" or m["phase"] != "endpoint":
                continue
            t = (p["meta"]["startTime"] - origin) + row[cols["startTime"]]
            if 0 <= t <= end / 1e6 - origin and pid != m["otherPid"]:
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
    print("sent_ms\treceived_ms\tsender_pid\treceiver_pid\tmethod\tsequence", file=out)
    for t, u, a, b, name, seq in sorted(events):
        print(f"{t:.3f}", f"{u:.3f}", a, b, name, seq, sep="\t", file=out)

content, = pages[state["url"]]
blank, = {b for t, _, a, b, name, _ in events if t >= navigate and a == parent
          and name == "PContent::Msg_LoadURI" and b in pages["about:blank"]}
samples = [s for s in state["samples"] if s["url"] == state["url"] and s["title"] == state["title"]
           and s.get("ad") is False and s.get("paused") is False]
playing = next((b for a, b in zip(samples, samples[1:])
                if b["position"] > a["position"] and b["frames"] > a["frames"]), None)
if playing is None:
    raise ValueError("Could not verify playback")
print("Playback", playing["time"] - origin, playing["position"], playing["frames"])
snapshots = [e for e in space["events"] if e["type"] == "snapshot"]

def scene(pid, at):
    for snap in snapshots:
        if snap["at_ms"] < at:
            continue
        for proc in snap["data"]["processes"]:
            if proc["identity"]["pid"] == pid:
                return [pid, snap["at_ms"] + 50]
    raise ValueError((pid, at))

def first(sender, name, after=0, receiver=None):
    return min(e for e in events if e[2] == sender and e[4] == name
               and e[0] >= after and (receiver is None or e[3] == receiver))

load = first(parent, "PContent::Msg_LoadURI", navigate, blank)
resume = first(parent, "PBrowser::Msg_ResumeLoad", navigate, content)
draw = first(content, "PWebRenderBridge::Msg_SetDisplayList", resume[0], parent)
rdd, = {p["identity"]["pid"] for s in snapshots for p in s["data"]["processes"]
        if p["name"] == "RDD Process"}
decode = first(content, "PRemoteDecoder::Msg_Decode", navigate, rdd)
targets = {
    "startup": scene(parent, 0),
    "empty-tab": scene(blank, navigate - 2000),
    "navigation": [parent, load[0] + 50],
    "handoff": scene(content, resume[0]),
    "render": scene(content, draw[0] + 1500),
    "playback": scene(decode[3], playing["time"] - origin),
}
print(targets)
(run / "targets.json").write_text(json.dumps(targets, indent=2))
