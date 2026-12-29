# screenshot.py
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from playwright.sync_api import sync_playwright

run = Path("work/run")
targets = json.loads((run / "targets.json").read_text())

def drag(dx, dy, button="left"):
    page.mouse.move(400, 250)
    page.mouse.down(button=button)
    page.mouse.move(400 + dx, 250 + dy, steps=5)
    page.mouse.up(button=button)
    page.mouse.move(90, 436)
    page.clock.run_for(1800)

with sync_playwright() as api:
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
    page = browser.new_page(viewport={"width": 1200, "height": 720})
    page.clock.install()
    page.goto("http://127.0.0.1:9426/replay/space/")
    page.set_input_files("input[type=file]", run / "space.json")
    page.locator("#play:enabled").wait_for(timeout=120000)
    if page.inner_text("#play") == "Pause":
        page.click("#play")
    page.clock.pause_at(datetime.now(timezone.utc) + timedelta(seconds=1))
    for name, (pid, at) in targets.items():
        page.locator("#timeline").evaluate("""(el, at) => {
            const duration = parseFloat(el.getAttribute("aria-valuetext").split("/")[1])
            el.value = at / 1000 / duration
            el.dispatchEvent(new Event('input'))
        }""", at)
        page.clock.run_for(100)
        search = page.locator("#search")
        search.fill(str(pid))
        search.press("Enter")
        search.fill("chrome")
        search.blur()
        page.clock.run_for(200)
        page.locator("#pid", has_text=f"PID {pid} ·").wait_for()
        if name == "overview":
            for _ in range(3):
                page.keyboard.press(".")
            drag(426, 94)
            drag(-170, 131, "right")
        else:
            drag(460, 79)
            drag(-65, 0, "right")
        page.screenshot(path=run / f"{name}.png")
    browser.close()
