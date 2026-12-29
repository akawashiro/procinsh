# record.py
import os, subprocess
from pathlib import Path
from shutil import which
from playwright.sync_api import sync_playwright

os.umask(0o077)
run = Path("work/run")
run.mkdir()
subprocess.run(["./exec_on_guest.sh", "cat >capture.py"], check=True,
               input=Path("capture.py").read_bytes())
with sync_playwright() as api:
    chromium = which("chromium") or which("chromium-browser")
    if not chromium:
        raise RuntimeError("Install Chromium on the host")
    browser = api.chromium.launch(executable_path=chromium)
    page = browser.new_page()
    page.goto("http://127.0.0.1:9426/space")
    page.click("#record")
    page.locator("#recording-status", has_text="● REC").wait_for()
    subprocess.run(["./exec_on_guest.sh", "env/bin/python capture.py"],
                   check=True, timeout=180)
    with page.expect_download(timeout=90000) as download:
        page.click("#download-recording")
    download.value.save_as(run / "space.json")
    browser.close()

with (run / "state.json").open("wb") as out:
    subprocess.run(["./exec_on_guest.sh", "cat run/state.json"], stdout=out, check=True)
