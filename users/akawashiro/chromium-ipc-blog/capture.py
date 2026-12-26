import base64
import os
import tempfile
import time
from urllib.parse import urlsplit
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
        service_workers="block",
    )
    page = context.pages[0]
    requests = []

    def filter_request(route):
        request = route.request
        url = urlsplit(request.url)
        allowed = (url.scheme == "https" and (
            (url.hostname in {"youtube.com", "www.youtube.com"}
             and request.resource_type == "document" and request.frame == page.main_frame)
            or (url.hostname in {"www.youtube.com", "i.ytimg.com", "fonts.gstatic.com"}
                and request.resource_type in {"script", "stylesheet", "font"}
                and "/videoplayback" not in url.path)
        ))
        requests.append([request.resource_type, url.hostname, allowed])
        if allowed:
            route.continue_()
        else:
            route.abort("blockedbyclient")

    context.route("**/*", filter_request)
    def log_document(response):
        if response.request.resource_type == "document":
            print("response", response.status, urlsplit(response.url).hostname,
                  response.headers.get("content-type"), flush=True)

    page.on("response", log_document)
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
        response = page.goto("https://youtube.com/watch?v=MGt25mv4-2Q",
                             wait_until="commit", timeout=15000)
        print(time.time_ns(), "commit", response.status, sep="\t", file=out)
        if response.status != 200:
            raise RuntimeError(f"HTTP {response.status}")
        print("commit", flush=True)
        page.wait_for_timeout(6000)
        print(time.time_ns(), "end", len(requests), sep="\t", file=out)
        print("title", page.title(), "DOM", page.evaluate("document.readyState"), flush=True)
        print("allowed", sorted({kind for kind, _, ok in requests if ok}), flush=True)
        print("paint", page.evaluate("performance.getEntriesByType('paint').map(p => [p.name,p.startTime])"), flush=True)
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
