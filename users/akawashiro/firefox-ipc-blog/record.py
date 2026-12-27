import os, subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright

os.umask(0o077)
run = Path("work/run")
run.mkdir()
subprocess.run(["./exec_on_guest.sh", "cat >ff425/capture.py"], check=True,
               input=Path("capture.py").read_bytes())
cmd = ["./exec_on_guest.sh", "cd ff425 && env/bin/python capture.py"]
with sync_playwright() as api:
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
    page = browser.new_page()
    page.goto("http://127.0.0.1:9425/space")
    page.locator("#record:enabled").wait_for()
    with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as guest:
        if guest.stdout.readline().strip() != "ready":
            raise RuntimeError("Firefox startup failed")
        page.click("#record")
        guest.communicate("start\n", timeout=60)
        if guest.returncode:
            raise RuntimeError("Profiler capture failed")
    with page.expect_download() as download:
        page.click("#download-recording")
    download.value.save_as(run / "space.json")
    browser.close()

for name in ["state.json", "profile.json"]:
    with (run / name).open("wb") as out:
        subprocess.run(["./exec_on_guest.sh", "cat ff425/run/" + name], stdout=out, check=True)
