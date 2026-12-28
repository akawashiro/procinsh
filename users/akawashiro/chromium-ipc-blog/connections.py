# connections.py
import json, subprocess, tempfile
from datetime import datetime
from pathlib import Path
from playwright.sync_api import sync_playwright

run = Path("work/run")
space = json.loads((run / "space.json").read_bytes())
state = json.loads((run / "state.json").read_text())
targets = json.loads((run / "targets.json").read_text())
origin = round(datetime.fromisoformat(space["started_at"]).timestamp() * 1000)
navigate = state["navigate"] - origin
if state["clicked"] is None:
    raise ValueError("Expected a click before playback")
click = state["clicked"] - origin
renderer = targets["renderer"][0]
gpu = targets["playback"][0]
audio, audio_start = targets["audio"]
labels = {renderer: "Renderer", targets["startup"][0]: "Browser",
          gpu: "GPU", targets["navigation"][0]: "Network"}

def snapshot(t):
    return next(e["data"] for e in reversed(space["events"])
                if e["type"] == "snapshot" and e["at_ms"] <= t)

def streams(data):
    for r in data["fd_relations"]:
        if not r["peer"] or r["label"] != "UNIX STREAM" or r["shared"] or r["candidate"]:
            continue
        a, b = r["endpoint"], r["peer"]
        if b["process_id"]["pid"] == renderer:
            a, b = b, a
        if a["process_id"]["pid"] == renderer and b["process_id"]["pid"] != renderer:
            yield r, a, b

def extract(names, start, end, socket=None):
    ids = {p["identity"]["pid"]: p["identity"] for p in snapshot(start)["processes"]
           if p["identity"]["pid"] in names}
    if ids.keys() != names.keys():
        raise ValueError("A process is missing at the start of the clip")
    events = []
    for event in space["events"]:
        t, data = event["at_ms"], event["data"]
        if t > end + 1500:
            break
        if event["type"] == "snapshot":
            nodes = [dict(p, name=f"{names[i]} {i}", parent_id=None)
                     for p in data["processes"]
                     if ids.get(i := p["identity"]["pid"]) == p["identity"]]
            if len(nodes) != len(ids):
                if t > start:
                    break
                continue
            sockets, resources = [], []
            for r, a, b in streams(data):
                if a["process_id"] not in ids.values() or b["process_id"] not in ids.values():
                    continue
                if socket and a["resource"] != socket["resource"]:
                    continue
                sockets.append(r)
                resources.extend([a["resource"], b["resource"]])
            frame = {"processes": nodes, "fd_relations": sockets}
        elif events:
            rows = [r for r in data.get("ipc", []) if r["resource"] in resources
                    and r["process_id"] in ids.values()]
            frame = {"window_ms": data["window_ms"], "status": data["status"], "ipc": rows}
        else:
            continue
        events.append(dict(event, data=frame))
    if not events or events[-1]["at_ms"] < end:
        raise ValueError("Incomplete recording")
    return dict(space, initial_snapshot=events[0]["data"], events=events,
                duration_ms=events[-1]["at_ms"])

def stats(clip, t):
    sample = next((e for e in reversed(clip["events"])
                   if e["type"] == "activity" and e["at_ms"] <= t), None)
    if not sample:
        return ""
    rows = [r for r in sample["data"]["ipc"] if r["process_id"]["pid"] == renderer]
    values = []
    for write in (True, False):
        total = sum(r["bytes"] for r in rows if r["write"] == write)
        count = sum(r["count"] for r in rows if r["write"] == write)
        values.append(f"{count} × / {total:,} B" if count else "—")
    return f'{sample["at_ms"]/1000:.2f} s   Renderer   WRITE  {values[0]}     READ  {values[1]}'

def capture(browser, folder, key, clip, start, count, title=None, flip=False):
    source = run / f"{key}.json"
    source.write_text(json.dumps(clip))
    page = browser.new_page(viewport={"width": 1440, "height": 800})
    page.goto("http://127.0.0.1:9426/replay/space/")
    page.set_input_files("input[type=file]", source)
    page.locator("#play:enabled").wait_for()
    if page.inner_text("#play") == "Pause":
        page.click("#play")
    page.click("#reset")
    page.mouse.move(400, 240)
    page.mouse.down()
    # Top view, with the Renderer on the left for both socket comparisons.
    page.mouse.move(877 if flip else 477, 490, steps=10)
    page.mouse.up()
    page.wait_for_timeout(1700)
    if title:
        page.keyboard.press(",")
    page.add_style_tag(content="""
        #world { filter: brightness(1.5) }
        #stamp, #stats { position: fixed; left: 391px; width: 658px; color: #97fbe3;
                 font: bold 16px monospace; }
        #stamp { display: flex; justify-content: space-between; padding-bottom: 12px;
                 border-bottom: 1px solid #295459 }
        #stats { top: 492px; color: #e5f4ff; font-size: 14px; white-space: pre }
    """)
    page.evaluate("""top => {
        document.body.insertAdjacentHTML('beforeend',
          '<div id="stamp"><span></span><span></span><span></span></div><div id="stats"></div>')
        document.querySelector('#stamp').style.top = top + 'px'
    }""", 290 if title else 147)
    for n in range(count):
        t = start + n * 50
        phase = ("Before click" if t < click else "After click") if title else (
            "about:blank" if t < navigate else "YouTube")
        page.locator("#timeline").evaluate("""(el, [fraction, text, stats]) => {
            el.value = fraction
            el.dispatchEvent(new Event('input'))
            document.querySelectorAll('#stamp span').forEach((s,i) => s.textContent = text[i])
            document.querySelector('#stats').textContent = stats
        }""", [t / clip["duration_ms"], [title or "procinsh · SPACE REPLAY", phase,
                f"{t/1000:.2f} s"], stats(clip, t) if title else ""])
        page.screenshot(path=folder / f"{key}-{n:03}.png",
                        clip={"x": 360, "y": 265 if title else 122,
                              "width": 720, "height": 270 if title else 506})
    page.close()

def encode(folder, name, *keys):
    inputs = []
    for key in keys:
        inputs.extend(["-framerate", "10", "-i", folder / f"{key}-%03d.png"])
    stack = "vstack," if len(keys) == 2 else ""
    subprocess.run(["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex",
                    stack + "split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=none",
                    "-loop", "0", run / f"{name}.gif"], check=True)

storage = next(p for p in snapshot(navigate)["processes"]
               if "--utility-sub-type=storage.mojom.StorageService" in " ".join(p["command_line"] or []))
labels[storage["identity"]["pid"]] = "Storage"
pairs = [(a, b) for _, a, b in streams(snapshot(audio_start)) if b["process_id"]["pid"] == audio]
def writes(pair):
    return sum(r["bytes"] for e in space["events"] if e["type"] == "activity"
               and audio_start <= e["at_ms"] <= click + 3000 for r in e["data"].get("ipc", [])
               if r["resource"] == pair[0]["resource"] and r["write"])
primary, other = sorted(pairs, key=writes, reverse=True)
graphics = max(((a, b) for _, a, b in streams(snapshot(click)) if b["process_id"]["pid"] == gpu),
               key=writes)

if click - audio_start < 1000:
    raise ValueError("Expected at least one second of audio activity before the click")

with tempfile.TemporaryDirectory() as tmp, sync_playwright() as api:
    folder = Path(tmp)
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
    clip = extract(labels, navigate - 1500, navigate + 3500)
    capture(browser, folder, "connections", clip, navigate - 1500, 100)
    encode(folder, "connections", "connections")
    for name, start, count, rows in [
        ("audio-fds", audio_start, min(80, (click - audio_start) // 50), [primary, other]),
        ("playback-fds", click - 1600, 100, [graphics, primary]),
    ]:
        keys = []
        for a, b in rows:
            pid = b["process_id"]["pid"]
            peer = "GPU" if pid == gpu else "Audio"
            title = f'Renderer FD {a["fd"]} ↔ {peer} FD {b["fd"]}'
            key = f'{name}-{a["fd"]}'
            keys.append(key)
            clip = extract({renderer: "Renderer", pid: peer}, start, start + count * 50, a)
            capture(browser, folder, key, clip, start, count, title, flip=pid < renderer)
        encode(folder, name, *keys)
    browser.close()
