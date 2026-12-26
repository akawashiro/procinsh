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
        ignore_default_args=["--mute-audio"],
    )
    page = context.pages[0]
    session = context.browser.new_browser_cdp_session()
    finished = []
    session.on("Tracing.tracingComplete", finished.append)
    input("Space の記録を開始して Enter > ")
    session.send("Tracing.start", {
        "transferMode": "ReturnAsStream",
        "streamFormat": "proto",
        "traceConfig": {"includedCategories": [
            "mojom", "toplevel", "mojom.flow", "toplevel.flow",
        ]},
    })
    page.goto("https://www.youtube.com/watch?v=MGt25mv4-2Q", wait_until="commit")
    input("CM 本編の再生中に Enter > ")
    for marker in ("start", "end"):
        if marker == "end":
            page.wait_for_timeout(10000)
        state = page.evaluate("""() => {
          const v = document.querySelector('video')
          return [v.currentTime, v.paused, v.muted,
                  document.querySelector('.ad-showing') !== null]
        }""")
        print(marker, state)
        if state[1:] != [False, False, False]:
            raise RuntimeError("一時停止、ミュート、または広告を検出")
        if marker == "start":
            position = state[0]
        elif state[0] - position < 8:
            raise RuntimeError("再生時間が十分に進んでいません")
        with (run / "playback.tsv").open("a") as out:
            print(time.time_ns(), marker, state[0], sep="\t", file=out)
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
