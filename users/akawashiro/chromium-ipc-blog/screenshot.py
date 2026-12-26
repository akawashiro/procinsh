from pathlib import Path

from playwright.sync_api import sync_playwright

work = Path(__file__).resolve().parent / "work"
with sync_playwright() as api:
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
    page = browser.new_page(viewport={"width": 1600, "height": 1000})
    page.goto("http://127.0.0.1:9425/space")
    page.wait_for_selector("#record:enabled", timeout=30000)
    page.wait_for_timeout(2000)
    page.screenshot(path=work / "space.png")
    browser.close()
