# screenshot.py
import json
import subprocess
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from shutil import which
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


def seek(ms):
    page.locator("#timeline").evaluate("""(el, ms) => {
        const seconds = parseFloat(el.getAttribute("aria-valuetext").split("/")[1])
        el.value = ms / 1000 / seconds
        el.dispatchEvent(new Event("input"))
    }""", ms)
    page.clock.run_for(50)


def drag(dx, dy, button="left"):
    page.mouse.move(400, 250)
    page.mouse.down(button=button)
    page.mouse.move(400 + dx, 250 + dy, steps=5)
    page.mouse.up(button=button)
    page.mouse.move(90, 436)
    page.clock.run_for(1800)


def focus(pid, at):
    seek(at)
    search = page.locator("#search")
    search.fill(str(pid))
    search.press("Enter")
    search.fill("chrome")
    search.blur()
    page.clock.run_for(200)
    page.locator("#pid", has_text=f"PID {pid} ·").wait_for()


def capture_images():
    for name, (pid, at) in targets.items():
        focus(pid, at)
        if name == "overview":
            for _ in range(3):
                page.keyboard.press(".")
            drag(426, 94)
            drag(-170, 131, "right")
        else:
            drag(460, 79)
            drag(-65, 0, "right")
        page.screenshot(path=run / f"{name}.png")


def aim_camera(at, x, y, zoom=0, gpu=False):
    focus(renderer, at)
    if gpu:
        # Pick the GPU socket from the side before returning to the overhead view.
        drag(274, 27)
        drag(-200, 60, "right")
        seek(at)
        if not select_socket("playback", 28, (335, 430, 420, 480)):
            return aim_camera(at, x, y, zoom)
        drag(200, -60, "right")
        drag(152, 180)
    else:
        drag(426, 207)
    for _ in range(zoom):
        page.keyboard.press(",")
    drag(x, y, "right")


def select_socket(scene, fd, box):
    peer = targets[scene][0]
    # Use Space's tooltip to distinguish overlapping lines in this recording.
    point = page.locator("#world").evaluate(r"""(canvas, [box, local, peer]) => {
        const [x1, y1, x2, y2] = box, tip = document.querySelector("#hover")
        for (let y = y1; y < y2; y += 2) {
            for (let x = x1; x < x2; x += 2) {
                canvas.dispatchEvent(new PointerEvent("pointermove", {clientX:x, clientY:y}))
                const text = tip.textContent
                if (!tip.hidden && text.startsWith("UNIX STREAM") &&
                    text.split("\n")[1]?.split(" ↔ ").includes(local) && text.includes(peer)) return [x, y]
            }
        }
    }""", [box, f"PID {renderer} / FD {fd}", f"PID {peer} / FD "])
    if not point:
        page.mouse.move(90, 436)
        print(f"{scene}: no match for {renderer}/{fd} to {peer}, keeping Renderer selected")
        return False
    page.mouse.click(*point)
    page.mouse.move(90, 436)
    details = page.locator("aside").inner_text()
    if not all(s in details for s in ("UNIX STREAM", f"PID {renderer} ·", f"FD {fd} ·", f"PID {peer} ·")):
        raise ValueError(details)
    return True


def capture_gif(name, length_ms, network_at=None):
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        page.locator("#play").evaluate("el => el.click()")
        # At 0.5x, 100 ms on screen advances the recording by 50 ms.
        for i in range(length_ms // 50):
            if i * 50 == network_at:
                select_socket("navigation", 31, (485, 350, 575, 435))
            page.clock.run_for(100)
            page.screenshot(path=folder / f"{i:03}.png")
        page.locator("#play").evaluate("el => el.click()")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-framerate", "10",
                        "-i", folder / "%03d.png", "-filter_complex",
                        "split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=none",
                        "-loop", "0", run / f"{name}.gif"], check=True)


def capture_gifs():
    page.get_by_label("Playback speed").select_option("0.5")
    # Camera positions, FDs and timing are for the recording in the article.
    aim_camera(targets["navigation"][1] - 2100, -18, 136)
    capture_gif("connections", 4600, network_at=2250)

    aim_camera(targets["audio"][1] + 100, 37, 72, zoom=2)
    select_socket("audio", 41, (547, 422, 602, 520))
    capture_gif("audio-fds", 3900)

    aim_camera(targets["playback"][1] - 2650, -26, 80, zoom=1, gpu=True)
    capture_gif("playback-fds", 4900)


targets = recording_targets(run)
renderer = targets["renderer"][0]
with sync_playwright() as api:
    chromium = which("chromium") or which("chromium-browser")
    if not chromium:
        raise RuntimeError("Install Chromium on the host")
    browser = api.chromium.launch(executable_path=chromium)
    page = browser.new_page(device_scale_factor=1.5, viewport={"width": 1200, "height": 720})
    page.clock.install()
    page.goto("http://127.0.0.1:9426/replay/space/")
    page.set_input_files("input[type=file]", run / "space.json")
    page.locator("#play:enabled").wait_for(timeout=120000)
    if page.inner_text("#play") == "Pause":
        page.click("#play")
    page.clock.pause_at(datetime.now(timezone.utc) + timedelta(seconds=1))
    capture_images()
    capture_gifs()
    browser.close()
