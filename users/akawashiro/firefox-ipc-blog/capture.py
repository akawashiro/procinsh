# capture.py
import json, os, subprocess, tempfile, time
from pathlib import Path
from marionette_driver.marionette import Marionette

url = "https://www.youtube.com/watch?v=MGt25mv4-2Q"
os.umask(0o077)
run = Path("run").absolute()
run.mkdir()
os.environ.update(DISPLAY=":42", MOZ_REMOTE_ALLOW_SYSTEM_ACCESS="1",
                  MOZ_PROFILER_STARTUP="1",
                  MOZ_PROFILER_STARTUP_FEATURES="ipcmessages,markersallthreads")
deadline = time.monotonic() + 100
with tempfile.TemporaryDirectory(dir=run) as profile:
    Path(profile, "user.js").write_text('user_pref("media.autoplay.default", 5);')
    args = ["firefox", "--profile", profile, "--no-remote",
            "--marionette", "about:blank"]
    with (run / "firefox.log").open("w") as log:
        browser = subprocess.Popen(args, stdout=log, stderr=log)
    try:
        m = Marionette()
        m.start_session({"pageLoadStrategy": "eager"})
        time.sleep(4)
        start = time.time_ns()
        m.navigate(url)
        samples = []
        clicked = False
        while time.monotonic() < deadline:
            sample = m.execute_script("""
                const player = document.querySelector("#movie_player");
                const video = player?.querySelector("video");
                return {time: Date.now(), title: document.title, url: location.href,
                    ad: player?.classList.contains("ad-showing"),
                    paused: video?.paused, position: video?.currentTime,
                    frames: video?.getVideoPlaybackQuality().totalVideoFrames};
            """)
            samples.append(sample)
            if not clicked and sample.get("paused") and sample["time"] > start / 1e6 + 6000:
                buttons = m.find_elements("css selector", "#movie_player .ytp-play-button")
                if buttons and buttons[0].is_displayed():
                    buttons[0].click()
                    clicked = True
            time.sleep(0.5)
        state = {"url": sample["url"], "title": sample["title"], "samples": samples}
        data = [start, time.time_ns(), state, browser.pid]
        (run / "state.json").write_text(json.dumps(data))
        with m.using_context("chrome"):
            error = m.execute_async_script("""
                const [path, done] = arguments;
                Services.profiler.dumpProfileToFileAsync(path).then(() => done(null),
                    e => done(String(e)));
            """, [str(run / "profile.json")])
            if error:
                raise RuntimeError(error)
    finally:
        browser.terminate()
        browser.wait(timeout=15)
