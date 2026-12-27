import json
import os
from pathlib import Path
import subprocess

from playwright.sync_api import sync_playwright

os.umask(0o077)
root = Path(__file__).resolve().parent
run = root / "work/run"
run.mkdir()
ssh = root / "guest"
subprocess.run(
    [ssh, "cat >ff425/capture.py"], input=(root / "capture.py").read_bytes(), check=True
)
with sync_playwright() as api:
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
    page = browser.new_page()
    page.goto("http://127.0.0.1:9425/space")
    page.locator("#record:enabled").wait_for()
    with subprocess.Popen(
        [ssh, "python3 ff425/capture.py"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    ) as guest:
        if guest.stdout.readline().strip() != "ready":
            raise RuntimeError("Firefox startup failed")
        page.locator("#record").click()
        output, _ = guest.communicate("start\n", timeout=60)
        if guest.returncode:
            raise RuntimeError("Profiler capture failed")
    with page.expect_download() as download:
        page.locator("#download-recording").click()
    download.value.save_as(run / "space.json")
    browser.close()

for name in ["state.json", "profile.json"]:
    with (run / name).open("wb") as out:
        subprocess.run([ssh, "cat ff425/run/" + name], stdout=out, check=True)
print(json.loads((run / "state.json").read_text()))
