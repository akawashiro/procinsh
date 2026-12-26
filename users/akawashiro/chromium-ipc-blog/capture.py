import base64
import os
import tempfile
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

os.umask(0o077)
work = Path(__file__).resolve().parent / "work"
run = work / "run"
run.mkdir()
chrome = work / "src/out/IPC/chrome"

with sync_playwright() as api, tempfile.TemporaryDirectory(dir=work) as profile:
    context = api.chromium.launch_persistent_context(
        profile, executable_path=str(chrome), headless=False, chromium_sandbox=True,
        args=["--autoplay-policy=no-user-gesture-required"],
        ignore_default_args=["--mute-audio"],
    )
    page = context.pages[0]
    page.add_init_script("""document.addEventListener('playing', e => {
        window.playingAt = performance.timeOrigin + performance.now()
    }, {once:true, capture:true})""")
    session = context.browser.new_browser_cdp_session()
    finished = []
    session.on("Tracing.tracingComplete", finished.append)
    print("ready", flush=True)
    if input() != "start":
        raise RuntimeError("Space recorder not ready")
    session.send("Tracing.start", {
        "transferMode": "ReturnAsStream",
        "streamFormat": "proto",
        "traceConfig": {"traceBufferSizeInKb": 131072, "includedCategories": [
            "mojom", "toplevel", "mojom.flow", "toplevel.flow",
        ]},
    })
    with (run / "navigation.tsv").open("w") as out:
        print(time.time_ns(), "request", 0, sep="\t", file=out)
        response = page.goto("http://127.0.0.1:8425/", wait_until="commit")
        if response.status != 200:
            raise RuntimeError(f"HTTP {response.status}")
        print("commit", flush=True)
        page.wait_for_function("window.playingAt > 0", timeout=5000)
        print(round(page.evaluate("window.playingAt") * 1e6), "playing", 0, sep="\t", file=out)
        page.wait_for_timeout(5500)
        position, frames, paused, muted = page.locator("video").evaluate(
            "v => [v.currentTime, v.getVideoPlaybackQuality().totalVideoFrames, v.paused, v.muted]"
        )
        if paused or muted or position < 1 or frames < 2:
            raise RuntimeError("動画の自動再生を確認できません")
        end = time.time_ns()
        print(end, "position", position, sep="\t", file=out)
        print(end, "frames", frames, sep="\t", file=out)
    processes = session.send("SystemInfo.getProcessInfo")["processInfo"]
    with (run / "pids.tsv").open("w") as out:
        for proc in processes:
            pid = proc["id"]
            try:
                args = Path(f"/proc/{pid}/cmdline").read_bytes().decode().split("\0")
                ticks = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19]
            except FileNotFoundError:
                continue
            role = next((a.split("=", 1)[1] for a in args
                         if a.startswith("--utility-sub-type=")), proc["type"])
            print(pid, ticks, role, sep="\t", file=out)
    session.send("Tracing.end")
    deadline = time.monotonic() + 60
    while not finished:
        if time.monotonic() > deadline:
            raise TimeoutError("Tracing.end")
        page.wait_for_timeout(100)
    if finished[0].get("dataLossOccurred"):
        raise RuntimeError("trace data loss")
    handle = finished[0]["stream"]
    with (run / "trace.pb").open("wb") as out:
        while True:
            chunk = session.send("IO.read", {"handle": handle})
            out.write(base64.b64decode(chunk["data"]))
            if chunk["eof"]:
                break
    context.close()
