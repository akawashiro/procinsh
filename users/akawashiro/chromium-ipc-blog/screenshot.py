# screenshot.py
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from playwright.sync_api import sync_playwright

run = Path("work/run")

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
    pairs = set()
    for r in data["fd_relations"]:
        if not r["peer"] or r["candidate"] or r["shared"]:
            continue
        if r["label"] not in ("UNIX STREAM", "UNIX SEQPACKET"):
            continue
        a, b = r["endpoint"]["process_id"], r["peer"]["process_id"]
        i, j = a["pid"], b["pid"]
        if (i != j and i in ps and j in ps
                and ps[i]["identity"] == a and ps[j]["identity"] == b):
            pairs.update(((i, j), (j, i)))
    return pairs

def recording_targets(run):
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

    snapshots = []
    for event in space["events"]:
        if event["type"] != "snapshot":
            continue
        data = event["data"]
        ps = processes(data)
        if ps:
            roles = {pid: role(p) for pid, p in ps.items()}
            snapshots.append((round(event["at_ms"]), roles, connections(data, ps)))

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
    pairs = {(i, j) for i, j in during[2]
             if during[1][i] == "renderer" and during[1][j] == "audio.mojom.AudioService"}
    if len(pairs) != 1:
        raise ValueError(f"Expected one Renderer/Audio Service pair, found {pairs}")
    renderer, audio = pairs.pop()
    network = find_pid(during, "network.mojom.NetworkService")
    after = next(s for s in snapshots if s[0] >= navigate
                 and (renderer, network) in s[2])
    connected = next(s for s in snapshots if s[0] >= navigate
                     and (renderer, audio) in s[2])
    return {
        "startup": scene(snapshots[0], browser),
        "empty-tab": scene(before, renderer if renderer in before[1] else browser),
        "navigation": scene(after, network),
        "renderer": scene(after, renderer),
        "audio": scene(connected, audio),
        "playback": scene(during, find_pid(during, "gpu-process")),
        "overview": [renderer if renderer in overview[1] else browser, 50_000],
    }


def drag(dx, dy, button="left"):
    page.mouse.move(400, 250)
    page.mouse.down(button=button)
    page.mouse.move(400 + dx, 250 + dy, steps=5)
    page.mouse.up(button=button)
    page.mouse.move(90, 436)
    page.clock.run_for(1800)

targets = recording_targets(run)
(run / "targets.json").write_text(json.dumps(targets, indent=2))
with sync_playwright() as api:
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
    page = browser.new_page(viewport={"width": 1200, "height": 720})
    page.clock.install()
    page.goto("http://127.0.0.1:9426/replay/space/")
    page.set_input_files("input[type=file]", run / "space.json")
    page.locator("#play:enabled").wait_for(timeout=120000)
    if page.inner_text("#play") == "Pause":
        page.click("#play")
    page.clock.pause_at(datetime.now(timezone.utc) + timedelta(seconds=1))
    for name, (pid, at) in targets.items():
        page.locator("#timeline").evaluate("""(el, at) => {
            const duration = parseFloat(el.getAttribute("aria-valuetext").split("/")[1])
            el.value = at / 1000 / duration
            el.dispatchEvent(new Event('input'))
        }""", at)
        page.clock.run_for(100)
        search = page.locator("#search")
        search.fill(str(pid))
        search.press("Enter")
        search.fill("chrome")
        search.blur()
        page.clock.run_for(200)
        page.locator("#pid", has_text=f"PID {pid} ·").wait_for()
        if name == "overview":
            for _ in range(3):
                page.keyboard.press(".")
            drag(426, 94)
            drag(-170, 131, "right")
        else:
            drag(460, 79)
            drag(-65, 0, "right")
        page.screenshot(path=run / f"{name}.png")
    browser.close()
