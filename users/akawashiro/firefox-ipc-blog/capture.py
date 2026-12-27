import json, os, subprocess, tempfile, time
from pathlib import Path
from marionette_driver.marionette import Marionette

url = "https://www.youtube.com/watch?v=MGt25mv4-2Q"
os.umask(0o077)
run = Path("run").absolute()
run.mkdir()
os.environ.update(DISPLAY=":42", MOZ_REMOTE_ALLOW_SYSTEM_ACCESS="1",
                  MOZ_PROFILER_STARTUP="1",
                  MOZ_PROFILER_STARTUP_FEATURES="ipcmessages,markersallthreads")
with tempfile.TemporaryDirectory() as profile:
    Path(profile, "user.js").write_text('user_pref("media.autoplay.default", 5);')
    args = ["firefox/firefox", "--profile", profile, "--no-remote",
            "--marionette", "about:blank"]
    with (run / "firefox.log").open("w") as log:
        browser = subprocess.Popen(args, stdout=log, stderr=log)
    try:
        m = Marionette()
        m.start_session({"pageLoadStrategy": "eager"})
        with m.using_context("chrome"):
            m.execute_script("""
                const p = Components.interfaces.nsIContentPolicy;
                const types = [p.TYPE_DOCUMENT, p.TYPE_SCRIPT, p.TYPE_STYLESHEET, p.TYPE_FONT];
                const hosts = ["www.youtube.com", "i.ytimg.com", "fonts.gstatic.com"];
                Services.obs.addObserver({observe(req) {
                    const ch = req.QueryInterface(Components.interfaces.nsIHttpChannel);
                    if (ch.URI.scheme != "https" || !hosts.includes(ch.URI.asciiHost)
                        || !types.includes(ch.loadInfo.externalContentPolicyType)
                        || ch.URI.pathQueryRef.includes("videoplayback"))
                        ch.cancel(Components.results.NS_BINDING_ABORTED);
                }}, "http-on-modify-request");
            """)
        print("ready", flush=True)
        if input() != "start":
            raise RuntimeError("Recorder not ready")
        start = time.time_ns()
        m.navigate(url)
        time.sleep(5)
        state = m.execute_script("""
            return {url: location.href, title: document.title, ready: document.readyState,
                    paint: performance.getEntriesByType("paint").map(p => [p.name,p.startTime]),
                    frames: document.querySelector("video")?.getVideoPlaybackQuality().totalVideoFrames}
        """)
        data = [start, time.time_ns(), state, browser.pid]
        (run / "state.json").write_text(json.dumps(data))
        with m.using_context("chrome"):
            error = m.execute_async_script("""
                const [path, done] = arguments;
                Services.profiler.dumpProfileToFileAsync(path).then(() => done(null),
                    e => done(String(e)));
            """, [str(run / "profile.json")])
            if error:
                raise RuntimeError(error)
    finally:
        browser.terminate()
        browser.wait(timeout=15)
