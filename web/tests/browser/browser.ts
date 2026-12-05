// Browser integration via tsx and DevTools Protocol. Requires Chromium.
import {
  launch as spawnCaptured,
  delay,
  until,
  repositoryPath,
  type TestProcess,
} from "../support/runtime.js";
import { connectPage, pages } from "./harness.js";
import type { Protocol } from "devtools-protocol";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { checkProcessSessions } from "./process-sessions.js";
import { processEventRecording } from "./process-events.js";
import { checkBuildHeader } from "./build-header.js";

const children: TestProcess[] = [],
  errors: string[] = [];
function launch(program: string, args: string[]) {
  const child = spawnCaptured(program, args, {
    env: {
      ...process.env,
      PROCINSH_TEST_ENV: "value=with\nline <b>literal</b>",
    },
  });
  children.push(child);
  return child;
}
const profile = await mkdtemp(join(tmpdir(), "procinsh-browser-"));
let socket: WebSocket | undefined;
try {
  const recursive = launch("tests/targets/bin/recursive", [
    "--allow-inspector",
  ]);
  const threads = launch("tests/targets/bin/threads", ["--allow-inspector"]);
  await until(
    () => recursive.output.includes("\n") && threads.output.includes("\n"),
    "test fixtures",
  );
  const app = launch("./target/debug/procinsh", ["--listen", "127.0.0.1:0"]);
  const url = await until(
    () => app.output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0],
    "HTTP server",
  );
  const chromium = launch(process.env.CHROMIUM || "/usr/bin/chromium", [
    "--headless=new",
    "--no-sandbox",
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "about:blank",
  ]);
  const debugUrl = await until(
    () =>
      chromium.output.match(
        /ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\/[\w-]+/,
      )?.[0],
    "Chromium DevTools",
  );
  const debugPort = new URL(debugUrl).port;
  const page = (await pages(debugPort)).find((page) => page.type === "page");
  assert.ok(page, "Chromium exposes a browser page");
  const connection = await connectPage(page.webSocketDebuggerUrl, errors);
  socket = connection.socket;
  const { cdp, evaluate, waitFor } = connection;
  await cdp("Runtime.enable");
  await cdp("Log.enable");
  await cdp("Page.enable");
  await cdp("Network.enable");
  const targetGets: string[] = [];
  const onRequest = (event: MessageEvent<string>) => {
    const message = JSON.parse(event.data);
    if (message.method === "Network.requestWillBeSent") {
      const r = (message.params as Protocol.Network.RequestWillBeSentEvent)
        .request;
      if (new URL(r.url).pathname === "/api/target") targetGets.push(r.url);
    }
  };
  socket.addEventListener("message", onRequest);
  await cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: processEventRecording,
  });
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1100,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp("Page.navigate", { url: url + "/list" });
  await waitFor(
    "document.querySelectorAll('#process-list tr').length > 2",
    "process explorer",
  );
  await waitFor(
    "document.getElementById('error').hidden",
    "initial SSE recovers from connection error",
  );
  assert.equal(await evaluate("document.getElementById('inspector')"), null);
  assert.equal(
    await evaluate("window.targetSources.length"),
    0,
    "list opens no detail SSE",
  );
  assert.equal(await evaluate("document.title"), "procinsh");
  const manifest = await cdp("Page.getAppManifest");
  assert.equal(manifest.url, url + "/procinsh.webmanifest");
  assert.deepEqual(manifest.errors, []);
  const { installabilityErrors } = await cdp("Page.getInstallabilityErrors");
  assert.deepEqual(installabilityErrors, []);
  assert.equal(await evaluate("document.querySelector('header #back')"), null);
  const buildRevision = await checkBuildHeader(evaluate);
  const listReads = await evaluate(
    "window.pageRequests.filter(p=>p==='/api/processes').length",
  );
  await evaluate("window.dispatchEvent(new Event('pagehide'))");
  await delay(1200);
  assert.equal(
    await evaluate(
      "window.pageRequests.filter(p=>p==='/api/processes').length",
    ),
    listReads,
    "pagehide stops list polling",
  );
  await evaluate(
    "window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}))",
  );
  await waitFor(
    `window.pageRequests.filter(p=>p==='/api/processes').length>${listReads}`,
    "list resumes after page cache",
  );
  await evaluate(
    "document.getElementById('sort').value='pid';document.getElementById('sort').dispatchEvent(new Event('change'))",
  );
  assert.ok(
    await evaluate(
      "(()=>{const pids=Array.from(document.querySelectorAll('#process-list tr'),r=>Number(r.cells[0].textContent));return pids.every((pid,i)=>!i||pids[i-1]<=pid)})()",
    ),
    "PID sort",
  );
  async function choose(pid: number) {
    await waitFor(
      "document.querySelectorAll('#process-list tr').length > 2",
      "list ready",
    );
    await evaluate(
      `document.getElementById('search').value = '${pid}'; document.getElementById('search').dispatchEvent(new Event('input'));`,
    );
    await waitFor(
      `Array.from(document.querySelectorAll('#process-list tr')).some(r => r.cells[0].textContent === '${pid}')`,
      "process search",
    );
    const link = `Array.from(document.querySelectorAll('#process-list tr')).find(r => r.cells[0].textContent === '${pid}').querySelector('a')`;
    const href = await evaluate<string>(`${link}.getAttribute('href')`);
    assert.match(
      href,
      new RegExp("^/process/" + pid + "\\?start_time_ticks=\\d+$"),
    );
    await evaluate(`${link}.click()`);
    await waitFor(
      `document.getElementById('inspector')?.hidden===false && document.getElementById('identity')?.textContent.includes('PID ${pid} /')`,
      "process selection",
    );
    await waitFor(
      "document.getElementById('error')?.hidden===true",
      "initial SSE recovers",
    );
    assert.equal(
      await evaluate("document.getElementById('explorer')"),
      null,
      "detail has no list DOM",
    );
    assert.deepEqual(await checkBuildHeader(evaluate), buildRevision);
    return href;
  }
  const recursiveHref = await choose(recursive.pid!);
  const processName = await evaluate(
    "document.getElementById('target-name').textContent",
  );
  await evaluate(
    "const reused=structuredClone(window.lastObservation);reused.summary.identity.start_time_ticks++;reused.summary.name='reused identity';window.targetSources.at(-1).dispatchEvent(new MessageEvent('observation',{data:JSON.stringify(reused)}))",
  );
  assert.equal(
    await evaluate("document.getElementById('target-name').textContent"),
    processName,
    "SSE cannot switch to a reused PID",
  );
  const listLookups = await evaluate(
    "window.pageRequests.filter(p=>p==='/api/processes').length",
  );
  await delay(2200);
  assert.equal(
    await evaluate(
      "window.pageRequests.filter(p=>p==='/api/processes').length",
    ),
    listLookups,
    "detail does not poll the list",
  );
  const mismatchedHref = recursiveHref.replace(
    /start_time_ticks=(\d+)/,
    (_: string, ticks: string) => "start_time_ticks=" + (Number(ticks) + 1),
  );
  await cdp("Page.navigate", { url: url + mismatchedHref });
  await waitFor(
    "document.getElementById('error')?.textContent.includes('PID was reused')",
    "pinned identity mismatch",
  );
  assert.equal(
    await evaluate("window.targetSources.length"),
    0,
    "mismatched identity opens no stream",
  );
  assert.equal(await evaluate("document.getElementById('explorer')"), null);
  await cdp("Page.navigate", {
    url: url + "/process/" + recursive.pid + "?start_time_ticks=invalid",
  });
  await waitFor(
    "document.getElementById('error')?.textContent.includes('Invalid process start time')",
    "invalid start time",
  );
  assert.equal(await evaluate("window.targetSources.length"), 0);
  await cdp("Page.navigate", { url: url + "/process/" + threads.pid });
  await waitFor(
    `document.getElementById('identity')?.textContent.includes('PID ${threads.pid} /')`,
    "direct URL selects requested target",
  );
  await waitFor(
    "window.targetSources.length===1",
    "direct URL opens one identified stream",
  );
  await waitFor(
    "document.getElementById('error')?.hidden===true",
    "direct SSE connected",
  );
  await evaluate(
    "window.oldSource=window.targetSources[0];window.dispatchEvent(new Event('pagehide'))",
  );
  await evaluate(
    "window.oldSource.dispatchEvent(new MessageEvent('observation',{data:'invalid stale data'}))",
  );
  assert.equal(
    await evaluate("document.getElementById('error').hidden"),
    true,
    "stopped stream events are ignored",
  );
  assert.equal(
    await evaluate("window.oldSource.readyState"),
    2,
    "pagehide closes SSE",
  );
  const pinnedIdentity = await evaluate("location.search");
  await evaluate(
    "window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}))",
  );
  await waitFor(
    "window.targetSources.length===2 && document.getElementById('inspector')?.hidden===false && document.getElementById('error')?.hidden===true",
    "page cache reconnect",
  );
  assert.equal(
    await evaluate("location.search"),
    pinnedIdentity,
    "page cache retains identity",
  );
  const navigation = await cdp("Page.getNavigationHistory");
  const detailEntry = navigation.entries[navigation.currentIndex];
  await evaluate(
    "window.oldSource.dispatchEvent(new MessageEvent('observation',{data:'invalid stale data'}));document.getElementById('back').click()",
  );
  await waitFor(
    "document.querySelectorAll('#process-list tr').length>2",
    "back opens list",
  );
  assert.equal(await evaluate("window.targetSources.length"), 0);
  await cdp("Page.navigateToHistoryEntry", { entryId: detailEntry.id });
  await waitFor(
    `document.getElementById('identity')?.textContent.includes('PID ${threads.pid} /') && document.getElementById('error')?.hidden===true`,
    "browser back restores details",
  );
  assert.equal(
    await evaluate("location.search"),
    pinnedIdentity,
    "browser history retains the observed identity",
  );
  await evaluate("document.getElementById('back').click()");
  await choose(threads.pid!);
  assert.ok(
    await evaluate(
      `document.getElementById('identity').textContent.includes('PID ${threads.pid} /')`,
    ),
    "stale initial stream is ignored",
  );
  await cdp("Page.navigate", { url: url + "/process/2147483647" });
  await waitFor(
    "document.getElementById('error')?.textContent.includes('Process exited')",
    "missing direct PID",
  );
  assert.equal(
    await evaluate("document.getElementById('inspector').hidden"),
    true,
    "missing PID hides detail panels",
  );
  assert.equal(
    await evaluate("document.getElementById('explorer')"),
    null,
    "missing PID stays on detail page",
  );
  assert.equal(
    await evaluate("document.getElementById('back').getAttribute('href')"),
    "/list",
  );
  await cdp("Page.navigate", { url: url + "/process/" + recursive.pid });
  await waitFor(
    `document.getElementById('identity')?.textContent.includes('PID ${recursive.pid} /')`,
    "direct URL original target",
  );
  assert.equal(
    await evaluate("document.getElementById('target-status').hidden"),
    true,
  );
  assert.equal(
    await evaluate("document.querySelector('header #back').hidden"),
    false,
  );
  assert.equal(
    await evaluate("document.querySelector('header #back').textContent"),
    "Go to list view",
  );
  assert.equal(await evaluate("document.title"), "procinsh");
  await checkProcessSessions({
    cdp,
    evaluate,
    choose,
    until,
    delay,
    url,
    debugPort,
    originalPid: recursive.pid!,
    otherPid: threads.pid!,
  });
  await waitFor(
    "document.querySelector('#scene canvas') && /RIP|PC/.test(document.querySelector('.thread-card pre')?.textContent)",
    "3D scene with live registers",
  );
  // Use the captured address layout with a deterministic deep stack and ARM registers.
  const deepStack = await evaluate<string>(`(() => {
    const observation = structuredClone(window.lastObservation);
    const sample = observation.live_samples.find(s => s.call_stack.length);
    const original = sample.call_stack[0];
    sample.call_stack = Array(12).fill(original);
    const names = [...Array.from({length:31},(_,i)=>'X'+i),'SP','PC','PSTATE'];
    sample.registers = names.map(name=>({...sample.registers[0],name,role:name==='PC'?'pc':'general',value:original.address}));
    const source=window.targetSources.at(-1);
    source.close();
    observation.observation.threads.push({...observation.observation.threads[0],tid:987654});
    observation.live_samples.push({...sample,tid:987654});
    source.dispatchEvent(new MessageEvent('observation',{data:JSON.stringify(observation)}));
    return String(sample.tid);
  })()`);
  await waitFor(
    `document.querySelector('.thread-card[data-tid="${deepStack}"] pre')?.textContent.includes('PSTATE')`,
    "AArch64 register face",
  );
  await waitFor(
    "document.querySelector('.stack-end')?.textContent.includes('frames')",
    "folded recursive stack",
  );
  await evaluate("document.querySelector('.stack-end').click()");
  await waitFor(
    "document.querySelector('.stack-end')?.textContent.includes('Collapse')",
    "expanded recursive stack",
  );
  const alignment = await evaluate<number[][]>(`(async()=>{
    const card=tid=>document.querySelector('.thread-card[data-tid="'+tid+'"]');
    const position=tid=>{const m=new DOMMatrix(card(tid).style.transform.match(/matrix3d[(].*?[)]/)[0]);return [m.m41,m.m42,m.m43]};
    const paint=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    await paint();
    const first=position(${deepStack}), second=position(987654);
    const next=structuredClone(window.lastObservation);
    const pc=next.live_samples.find(s=>s.tid===987654).registers.find(r=>r.role==='pc');
    pc.value=next.maps.at(-1).start;
    window.targetSources.at(-1).dispatchEvent(new MessageEvent('observation',{data:JSON.stringify(next)}));
    await paint();
    return [first,second,position(${deepStack}),position(987654)];
  })()`);
  assert.equal(
    alignment[0][0],
    alignment[1][0],
    "same PC shares a floor position",
  );
  assert.notEqual(
    alignment[0][2],
    alignment[1][2],
    "different TIDs occupy separate lanes",
  );
  assert.notEqual(
    alignment[0][1],
    alignment[1][1],
    "expanded stack adds height",
  );
  assert.deepEqual(
    alignment[0],
    alignment[2],
    "stationary thread retains its position",
  );
  assert.notEqual(
    alignment[1][0],
    alignment[3][0],
    "changed PC moves its thread",
  );
  assert.equal(
    await evaluate("document.querySelector('#inspector table')"),
    null,
  );
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });
  assert.equal(
    await evaluate("document.documentElement.scrollWidth <= 390"),
    true,
    "mobile layout must not overflow",
  );
  assert.deepEqual(await checkBuildHeader(evaluate), buildRevision);
  await evaluate("document.getElementById('back').click()");
  await waitFor(
    "document.querySelectorAll('#process-list tr').length>2",
    "return to explorer",
  );
  assert.equal(await evaluate("document.getElementById('disassembly')"), null);
  await choose(threads.pid!);
  await waitFor(
    "document.querySelectorAll('.thread-card').length >= 6",
    "simultaneous thread lanes",
  );

  await waitFor(
    "Array.from(document.querySelectorAll('.thread-card pre')).filter(p=>/RIP|PC/.test(p.textContent)).length >= 6",
    "register faces on every lane",
  );
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await evaluate("document.querySelector('#fit').click()");
  await evaluate(
    "new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))",
  );
  const face = await evaluate<{
    x: number;
    y: number;
    width: number;
    tid: string;
  }>(`(() => {
    for(const card of document.querySelectorAll('.thread-card')){
      const r=card.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
      if(document.elementFromPoint(x,y)?.closest('.thread-card')===card)
        return {x,y,width:r.width,tid:card.dataset.tid};
    }
    throw Error('No visible thread face');
  })()`);
  await cdp("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: face.x,
    y: face.y,
    button: "left",
    clickCount: 1,
  });
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: face.x,
    y: face.y,
    button: "left",
    clickCount: 1,
  });
  await waitFor(
    `document.querySelector('.thread-card[data-tid="${face.tid}"]')?.getBoundingClientRect().width > ${face.width * 1.2}`,
    "pointer click focuses the thread face",
  );
  await evaluate("document.querySelector('#fit').click()");
  await evaluate(
    "new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))",
  );
  const png = await cdp("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: true,
  });
  await writeFile(
    repositoryPath("target/browser-inspector.png"),
    Buffer.from(png.data, "base64"),
  );
  threads.kill("SIGTERM");
  await waitFor(
    "document.getElementById('target-status').textContent.includes('Process exited')",
    "process exit",
  );
  const detailReads = await evaluate(
    "window.pageRequests.filter(p=>p.startsWith('/api/processes/environment?')).length",
  );
  await delay(5500);
  assert.equal(
    await evaluate(
      "window.pageRequests.filter(p=>p.startsWith('/api/processes/environment?')).length",
    ),
    detailReads,
    "process exit stops detail timer",
  );
  assert.equal(
    await evaluate("document.getElementById('target-status').hidden"),
    false,
  );
  assert.ok(
    await evaluate(
      "window.targetSources.at(-1).readyState===EventSource.CLOSED",
    ),
    "process exit closes the stream",
  );
  await evaluate("document.getElementById('back').click()");
  await choose(recursive.pid!);
  // An open SSE connection must not hang graceful shutdown.
  app.kill("SIGTERM");
  await until(() => app.exitCode !== null, "shutdown with active SSE", 5000);
  const removed = launch("./target/debug/procinsh", [
    "--pid",
    String(recursive.pid),
  ]);
  await until(() => removed.exitCode !== null, "removed CLI option");
  assert.notEqual(removed.exitCode, 0);
  // Connection failures caused by deliberately shutting down the first server are expected.
  assert.deepEqual(
    errors.filter(
      (e) => !/ERR_CONNECTION_REFUSED|Failed to load resource/.test(e),
    ),
    [],
  );
  assert.deepEqual(targetGets, [], "UI never requests removed /api/target");
  console.log(
    "Browser checks passed: explorer, search, selection, SSE initialization/direct URLs/stale events, live samples, source lines, removed memory UI, mobile layout, thread switching, process exit, graceful shutdown, removed --pid.",
  );
} finally {
  socket?.close();
  for (const child of children.reverse())
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
  await delay(300);
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
