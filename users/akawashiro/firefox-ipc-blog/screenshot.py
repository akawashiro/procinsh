import json
from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parent
run = root / "work/run"
targets = json.loads((run / "targets.json").read_text())
with sync_playwright() as api:
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
    for name, pid in targets.items():
        page = browser.new_page(viewport={"width": 1200, "height": 720})
        page.goto("http://127.0.0.1:9425/replay/space/")
        page.locator("input[type=file]").set_input_files(run / "space.json")
        page.locator("#play:enabled").wait_for()
        if page.locator("#play").inner_text() == "Pause":
            page.locator("#play").click()
        page.locator("#timeline").evaluate("""el => {
            el.value = '0.6'
            el.dispatchEvent(new Event('input'))
        }""")
        page.wait_for_timeout(800)
        search = page.locator("#search")
        search.fill(str(pid))
        search.press("Enter")
        search.fill("")
        search.blur()
        page.wait_for_timeout(900)
        page.screenshot(path=run / f"{name}.png")
        page.close()
    browser.close()
