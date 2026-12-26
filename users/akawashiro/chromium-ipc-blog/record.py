import os
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

os.umask(0o077)
root = Path(__file__).resolve().parent
run = root / "work/run"
run.mkdir()
with sync_playwright() as api:
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
    page = browser.new_page(viewport={"width": 1600, "height": 1000})
    page.goto("http://127.0.0.1:9425/space")
    page.locator("#record:enabled").click()
    print("ゲストで本編を再生し、capture.py で Enter を押した直後にこちらでも Enter")
    input()
    page.wait_for_timeout(3000)
    page.screenshot(path=run / "space.png")
    page.wait_for_timeout(8000)
    if "REC" not in page.locator("#recording-status").inner_text():
        raise RuntimeError("Space の記録が中断しました")
    with page.expect_download() as download:
        page.locator("#download-recording").click()
    download.value.save_as(run / "space.json")
    browser.close()

with (run / "guest.tar").open("wb") as out:
    subprocess.run([root / "guest", "tar -C work/run -cf - trace.pb playback.tsv pids.tsv"],
                   stdout=out, check=True)
subprocess.run(["tar", "-C", run, "-xf", run / "guest.tar"], check=True)
(run / "guest.tar").unlink()
