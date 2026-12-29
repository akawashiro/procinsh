# connections.py
import json
import subprocess
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from playwright.sync_api import sync_playwright

run = Path("work/run")
targets = json.loads((run / "targets.json").read_text())
renderer = targets["renderer"][0]

def seek(ms):
    page.locator("#timeline").evaluate("""(el, ms) => {
        const seconds = parseFloat(el.getAttribute("aria-valuetext").split("/")[1])
        el.value = ms / 1000 / seconds
        el.dispatchEvent(new Event("input"))
    }""", ms)
    page.clock.run_for(50)

def drag(dx, dy, button="left"):
    page.mouse.move(490, 250)
    page.mouse.down(button=button)
    page.mouse.move(490 + dx, 250 + dy, steps=5)
    page.mouse.up(button=button)
    page.mouse.move(90, 436)
    page.clock.run_for(1800)

def aim_camera(at, x, y, zoom=0, gpu=False):
    seek(at)
    search = page.locator("#search")
    search.fill(str(renderer))
    search.press("Enter")
    search.fill("chrome")
    search.blur()
    page.clock.run_for(200)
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

def capture(name, length_ms, network_at=None):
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

with sync_playwright() as api:
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
    page = browser.new_page(viewport={"width": 1200, "height": 720})
    page.clock.install()
    page.goto("http://127.0.0.1:9426/replay/space/")
    page.set_input_files("input[type=file]", run / "space.json")
    page.locator("#play:enabled").wait_for(timeout=120000)
    if page.inner_text("#play") == "Pause":
        page.click("#play")
    page.get_by_label("Playback speed").select_option("0.5")
    page.clock.pause_at(datetime.now(timezone.utc) + timedelta(seconds=1))

    # Camera positions, FDs and timing are for the recording in the article.
    aim_camera(targets["navigation"][1] - 2100, -18, 136)
    capture("connections", 4600, network_at=2250)

    aim_camera(targets["audio"][1] + 100, 37, 72, zoom=2)
    select_socket("audio", 41, (547, 422, 602, 520))
    capture("audio-fds", 3900)

    aim_camera(targets["playback"][1] - 2650, -26, 80, zoom=1, gpu=True)
    capture("playback-fds", 4900)
    browser.close()
