from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parent
run = root / "work/run"
roles = {}
for line in (run / "pids.tsv").read_text().splitlines():
    pid, ticks, role = line.split("\t")
    roles[pid] = role
with (run / "flows.tsv").open() as flows:
    for line in flows:
        _, sender, receiver, method, *_ = line.split("\t")
        if method.endswith("AudioOutputStream::Play") and roles.get(sender) == "renderer":
            targets = {"renderer": sender, "audio": receiver}
            break
    else:
        raise RuntimeError("AudioOutputStream.Play が見つかりません")

with sync_playwright() as api:
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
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
    for name, pid in targets.items():
        search.fill(pid)
        search.press("Enter")
        search.fill("chrome")
        search.blur()
        page.wait_for_timeout(900)
        page.screenshot(path=run / f"{name}.png")
    browser.close()
