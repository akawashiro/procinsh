import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time

os.umask(0o077)
base = Path(__file__).resolve().parent
run = base / "run"
run.mkdir()
os.environ.update(
    MOZ_REMOTE_ALLOW_SYSTEM_ACCESS="1",
    DISPLAY=":42",
    MOZ_PROFILER_STARTUP="1",
    MOZ_PROFILER_STARTUP_FEATURES="ipcmessages,markersallthreads",
)


def receive():
    size = bytearray()
    while (byte := stream.read(1)) != b":":
        if not byte:
            raise EOFError()
        size.extend(byte)
    return json.loads(stream.read(int(size)))


def command(name, params):
    data = json.dumps([0, 1, name, params]).encode()
    stream.write(str(len(data)).encode() + b":" + data)
    stream.flush()
    _, _, error, reply = receive()
    if error:
        raise RuntimeError(error["message"])
    return reply


def evaluate(script):
    return command("WebDriver:ExecuteScript", {"script": script, "args": []})["value"]


with tempfile.TemporaryDirectory(dir=base) as profile:
    Path(profile, "user.js").write_text('user_pref("media.autoplay.default", 5);\n')
    with (run / "firefox.log").open("w") as log:
        browser = subprocess.Popen(
            [
                base / "firefox/firefox",
                "--profile",
                profile,
                "--no-remote",
                "--marionette",
                "about:blank",
            ],
            stdout=log,
            stderr=log,
        )
    try:
        for attempt in range(100):
            try:
                conn = socket.create_connection(("127.0.0.1", 2828), timeout=30)
                break
            except ConnectionRefusedError:
                time.sleep(0.1)
        else:
            raise TimeoutError("Marionette")
        stream = conn.makefile("rwb")
        receive()
        command(
            "WebDriver:NewSession",
            {"capabilities": {"alwaysMatch": {"pageLoadStrategy": "eager"}}},
        )
        command("Marionette:SetContext", {"value": "chrome"})
        evaluate("""
            const policy = Components.interfaces.nsIContentPolicy;
            const allowed = [policy.TYPE_DOCUMENT, policy.TYPE_SCRIPT,
                             policy.TYPE_STYLESHEET, policy.TYPE_FONT];
            const hosts = ["www.youtube.com", "i.ytimg.com", "fonts.gstatic.com"];
            Services.obs.addObserver({observe(request) {
                try {
                    const ch = request.QueryInterface(Components.interfaces.nsIHttpChannel);
                    if (ch.URI.scheme === "https" && hosts.includes(ch.URI.asciiHost)
                        && allowed.includes(ch.loadInfo.externalContentPolicyType)
                        && !ch.URI.pathQueryRef.includes("videoplayback")) return;
                } catch {}
                request.cancel(Components.results.NS_BINDING_ABORTED);
            }}, "http-on-modify-request");
        """)
        command("Marionette:SetContext", {"value": "content"})
        print("ready", flush=True)
        if input() != "start":
            raise RuntimeError("Recorder not ready")
        start = time.time_ns()
        command(
            "WebDriver:Navigate", {"url": "https://www.youtube.com/watch?v=MGt25mv4-2Q"}
        )
        time.sleep(5)
        state = evaluate(
            """return {url:location.href, title:document.title, ready:document.readyState,
                paint:performance.getEntriesByType("paint").map(p=>[p.name,p.startTime]),
                heading:document.querySelector("h1")?.innerText,
                frames:document.querySelector("video")?.getVideoPlaybackQuality().totalVideoFrames}"""
        )
        print(state, flush=True)
        (run / "state.json").write_text(
            json.dumps([start, time.time_ns(), state, browser.pid])
        )
        command("Marionette:SetContext", {"value": "chrome"})
        saved = command(
            "WebDriver:ExecuteAsyncScript",
            {
                "script": "const done=arguments[arguments.length-1]; Services.profiler.dumpProfileToFileAsync("
                + json.dumps(str(run / "profile.json"))
                + ").then(()=>done(true),e=>done(String(e)))",
                "args": [],
            },
        )
        if saved["value"] is not True:
            raise RuntimeError(saved["value"])
        command("Marionette:Quit", {"flags": ["eForceQuit"]})
        browser.wait(timeout=12)
    finally:
        if browser.poll() is None:
            browser.terminate()
            browser.wait(timeout=10)
