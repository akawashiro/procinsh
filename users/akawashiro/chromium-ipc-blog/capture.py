# capture.py
import json, os, subprocess, tempfile, time
from pathlib import Path
from playwright.sync_api import sync_playwright

url = "https://www.youtube.com/watch?v=MGt25mv4-2Q"
os.umask(0o077)
run = Path("run").absolute()
run.mkdir()
os.environ["DISPLAY"] = ":42"
with sync_playwright() as api, tempfile.TemporaryDirectory(dir=run) as profile:
    deadline = time.monotonic() + 100
    args = ["chromium-browser", "--user-data-dir=" + profile, "--no-first-run",
            "--no-default-browser-check", "--remote-debugging-port=9222",
            "--autoplay-policy=document-user-activation-required", "about:blank"]
    with (run / "chromium.log").open("w") as log:
        process = subprocess.Popen(args, stdout=log, stderr=log)
    try:
        for _ in range(120):
            if process.poll() is not None:
                raise RuntimeError("Chromium exited. See run/chromium.log")
            if "DevTools listening on" in (run / "chromium.log").read_text(errors="replace"):
                break
            time.sleep(0.25)
        browser = api.chromium.connect_over_cdp("http://127.0.0.1:9222")
        page = browser.contexts[0].pages[0]
        session = page.context.new_cdp_session(page)
        time.sleep(4)
        navigate = time.time_ns() // 1_000_000
        page.goto(url, wait_until="domcontentloaded")
        clicked = None
        samples = []
        while time.monotonic() < deadline:
            sample = session.send("Runtime.evaluate", {
                "userGesture": False, "returnByValue": True, "expression": """(() => {
                const player = document.querySelector("#movie_player");
                const video = player?.querySelector("video");
                return {time: Date.now(), title: document.title, url: location.href,
                    ad: player?.classList.contains("ad-showing"),
                    paused: video?.paused, ended: video?.ended, position: video?.currentTime,
                    frames: video?.getVideoPlaybackQuality().totalVideoFrames};
            })()"""})["result"]["value"]
            samples.append(sample)
            if (clicked is None and sample.get("paused") and not sample.get("ended")
                    and sample["time"] >= navigate + 6000):
                button = page.locator("#movie_player .ytp-play-button")
                if button.is_visible():
                    button.click()
                    clicked = time.time_ns() // 1_000_000
            time.sleep(0.5)
        state = {"navigate": navigate, "clicked": clicked, "samples": samples,
                 "end": time.time_ns() // 1_000_000, "version": browser.version}
        (run / "state.json").write_text(json.dumps(state))
        browser.close()
    finally:
        if process.poll() is None:
            process.terminate()
        process.wait(timeout=15)
