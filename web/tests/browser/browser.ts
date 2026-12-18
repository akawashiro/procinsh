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
  await cdp("Page.navigate", { url: url + "/space" });
  await waitFor("document.querySelector('#world') !== null", "Space opens");
  assert.equal(await evaluate("document.title"), "procinsh");
  const manifest = await cdp("Page.getAppManifest");
  assert.equal(manifest.url, url + "/procinsh.webmanifest");
  assert.deepEqual(manifest.errors, []);
  const { installabilityErrors } = await cdp("Page.getInstallabilityErrors");
  assert.deepEqual(installabilityErrors, []);
  assert.equal(
    await evaluate("document.querySelector('header #space-link')"),
    null,
  );
  const buildRevision = await checkBuildHeader(evaluate);
  async function choose(pid: number) {
    await cdp("Page.navigate", { url: url + "/process/" + pid });
    await waitFor(
      `document.getElementById('inspector')?.hidden===false && document.getElementById('identity')?.textContent.includes('PID ${pid} /')`,
      "process selection",
    );
    await waitFor(
      "document.getElementById('error')?.hidden===true",
      "initial SSE recovers",
    );
    assert.deepEqual(await checkBuildHeader(evaluate), buildRevision);
    return evaluate<string>("location.pathname + location.search");
  }
  const recursiveHref = await choose(recursive.pid!);
  assert.equal(await evaluate("document.querySelector('#activity')"), null);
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
    "window.oldSource.dispatchEvent(new MessageEvent('observation',{data:'invalid stale data'}));document.getElementById('space-link').click()",
  );
  await waitFor(
    "document.querySelector('#world') !== null",
    "link opens Space",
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
  await evaluate("document.getElementById('space-link').click()");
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
    await evaluate("location.pathname"),
    "/process/2147483647",
    "missing PID stays on detail page",
  );
  assert.equal(
    await evaluate(
      "document.getElementById('space-link').getAttribute('href')",
    ),
    "/space",
  );
  await cdp("Page.navigate", {
    url: url + "/process/" + recursive.pid + "?depth=address",
  });
  await waitFor(
    `document.getElementById('identity')?.textContent.includes('PID ${recursive.pid} /')`,
    "direct URL original target",
  );
  assert.equal(
    await evaluate("new URL(location.href).searchParams.has('depth')"),
    false,
  );
  assert.equal(
    await evaluate("document.getElementById('target-status').hidden"),
    true,
  );
  assert.equal(
    await evaluate("document.querySelector('header #space-link').hidden"),
    false,
  );
  assert.equal(
    await evaluate("document.querySelector('header #space-link').textContent"),
    "Go to space view",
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
    "document.querySelector('#scene canvas') && document.querySelector('.selected .stack-list li strong')",
    "3D scene with a live call stack",
  );
  await waitFor(
    `(() => {
      const observations = window.processObservations.slice(-2);
      const [prev, next] = observations.map(o => o.observation.timestamp);
      return window.processSceneSamples.filter(s => prev < s.captured_at &&
        s.captured_at < next && s.process_id.pid === ${recursive.pid} &&
        s.pcs.some(p => p.tid === ${recursive.pid} && /^0x[0-9a-f]+$/.test(p.pc))).length >= 3;
    })()`,
    "multiple lightweight PC samples between consecutive full observations",
  );
  await waitFor(
    `window.processSceneSamples.some(s => s.process_id.pid === ${recursive.pid} &&
      s.memory_activity?.threads > 0 && s.memory_activity.samples.length <= 512 &&
      s.memory_activity.samples.some(m => m.kind === 'pc' && m.tid === ${recursive.pid} &&
        /^0x[0-9a-f]+$/.test(m.page) && m.count > 0 && m.observed_at <= s.captured_at))`,
    "fresh sampled PC activity without requiring a hardware load/store PMU",
  );
  await evaluate("document.querySelector('#activity-key').click()");
  await waitFor(
    "document.querySelector('#activity-guide:popover-open #activity-coverage')?.textContent.match(/threads|unavailable/)",
    "activity key describes hardware coverage",
  );
  await evaluate("document.querySelector('#activity-guide').hidePopover()");
  await waitFor(
    "document.querySelector('.instruction-current') && document.querySelector('.map-label.active')",
    "sampled instruction and PC mapping",
  );
  await evaluate(`(() => {
    const reads = () => window.pageRequests.filter(path => path.startsWith('/api/processes/memory?'));
    if (reads().length) throw Error("Initial rendering must use only the observation stream");
    if (document.querySelector('.scene-tools,#mapping-select,#thread-select,#inspect-stack,.stack-heading,#full-stack,.instruction-block button'))
      throw Error("The scene and frames must follow their headings directly");
    if (document.querySelector('#lens,#page-plot,#read-form,#depth-key,#depth-guide') ||
        !document.querySelector('#tower-legend').textContent.includes('Depth · Page offset'))
      throw Error('Page offsets should be visible on the tower without a picker or read panel');
    document.querySelector('.map-label.active').click();
  })()`);
  await waitFor(
    "document.querySelector('.map-label.active.exposed[aria-pressed=true]') && document.querySelector('.instruction-current')",
    "open the PC mapping and retain the sampled instruction",
  );
  await evaluate(`(async () => {
    if (window.pageRequests.some(path => path.startsWith('/api/processes/memory?')))
      throw Error('Opening a mapping should only change the 3D scene');
    document.querySelector('#scene').style.width = '390px';
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const row = document.querySelector('.selected .stack-list li:nth-child(2)');
    if (!row?.querySelector('button:enabled')) throw Error("Expected a readable caller");
    const top = row.getBoundingClientRect().top;
    row.querySelector('strong').click();
    if (document.querySelector('.resume-stack').hidden || Math.abs(row.getBoundingClientRect().top-top)>1)
      throw Error('Showing Live should keep the tapped frame in place');
  })()`);
  await waitFor(
    `(() => {
      const current = document.querySelector('.instruction-current');
      const frame = document.querySelector('.selected .stack-list li:nth-child(2)[aria-current] button');
      return frame && current && BigInt(current.dataset.address) === BigInt(frame.dataset.address)
        && document.querySelector('#code-link').hasAttribute('d');
    })()`,
    "disassemble a caller at its return address",
  );
  await evaluate(`(async () => {
    const scene = document.querySelector('#scene');
    const map = document.querySelector('#map-link');
    const code = document.querySelector('#code-link');
    const second = document.querySelector('.selected .stack-list li:nth-child(2)');
    const reads = () => window.pageRequests.filter(p => p.startsWith('/api/processes/memory?')).length;
    const count = reads();
    const rows = [...scene.querySelectorAll('.instruction-row')];
    const selected = rows.indexOf(scene.querySelector('.instruction-current'));
    if (selected < 1 || selected > 8 || selected === rows.length - 1 || rows.length > selected + 9 ||
        rows.some((row, i) => i && BigInt(rows[i-1].dataset.address) >= BigInt(row.dataset.address)))
      throw Error('The selected return address should have instructions on both sides');
    const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const request = window.pageRequests.find(p => p.startsWith('/api/processes/memory?'));
    if (count !== 1 || new URL(request, location.href).searchParams.get('instruction_context') !== 'true')
      throw Error('Selecting a caller should request a single instruction window');
    for (const width of ['320px', '390px', '']) {
      scene.style.width=width;
      scene.style.maxHeight = width === '320px' ? '300px' : '';
      await paint();
      const bounds = scene.getBoundingClientRect();
      const frame = second.getBoundingClientRect();
      // A scrollbar can narrow the row. The curves meet the outer panel edges at the frame's height.
      const panel = second.closest('.thread-panel').getBoundingClientRect();
      const left = map.getPointAtLength(map.getTotalLength());
      const right = code.getPointAtLength(0);
      const end = code.getPointAtLength(code.getTotalLength());
      const row = document.querySelector('.instruction-current').getBoundingClientRect();
      const mid = frame.top + frame.height/2 - bounds.top;
      if (!second.matches('[aria-current]') || Math.abs(left.x + bounds.left - panel.left)>2 ||
          Math.abs(left.y-mid)>2 || Math.abs(right.y-mid)>2 || Math.abs(right.x + bounds.left - panel.right)>2 ||
          Math.abs(end.x + bounds.left - row.left)>2 || Math.abs(end.y + bounds.top - row.top-row.height/2)>2 ||
          getComputedStyle(map).markerEnd !== 'none' || getComputedStyle(code).markerEnd !== 'none' ||
          panel.right >= row.left || row.right > bounds.right || row.top < bounds.top || row.bottom > bounds.bottom ||
          document.querySelector('#lens,#page-plot,#read-form'))
        throw Error('Plain lines must connect the map, selected caller and disassembly at width '+bounds.width);
      if (width === '320px') {
        const list = scene.querySelector('.instruction-rows');
        const rect = list.getBoundingClientRect();
        if (!list.scrollTop || Math.abs(rect.top + rect.height/2 - row.top - row.height/2) > 2)
          throw Error('A long disassembly should start centered on the caller');
        list.scrollTop += 22;
        await paint();
        const tip = code.getPointAtLength(code.getTotalLength());
        const moved = rows[selected].getBoundingClientRect();
        if (moved.top >= row.top || Math.abs(tip.y + bounds.top - moved.top - moved.height/2)>2)
          throw Error('The connector must follow the selected instruction while scrolling');
        const frames = second.parentElement;
        frames.style.maxHeight = (second.offsetTop + Math.round(second.offsetHeight / 3)) + 'px';
        frames.scrollTop = 0;
        await paint();
        const clipped = second.getBoundingClientRect();
        const bottom = frames.getBoundingClientRect().bottom;
        const center = (clipped.top + bottom) / 2 - bounds.top;
        if (bottom <= clipped.top || bottom >= clipped.top + clipped.height/2 ||
            !code.hasAttribute('d') || Math.abs(code.getPointAtLength(0).y - center) > 2 ||
            Math.abs(map.getPointAtLength(map.getTotalLength()).y - center) > 2)
          throw Error('Both connectors should meet the visible part of a clipped caller');
        frames.style.maxHeight = '';
      }
    }
    const other = document.querySelector('.map-label:not(.active)');
    other.click();
    await paint();
    if (count !== reads() || !second.matches('[aria-current]') ||
        !other.matches('.exposed[aria-pressed=true]') || !rows[selected].matches('.instruction-current') ||
        !rows[selected].isConnected || !map.hasAttribute('d') || !code.hasAttribute('d'))
      throw Error('Opening a different layer should keep the pinned caller, instructions and connectors');
    document.querySelector('.stack-list li:first-child button').click();
    if (!document.querySelector('.stack-list li:first-child[aria-current]') || count !== reads())
      throw Error('Frame zero must resume live instructions without an extra memory request');
  })()`);
  await evaluate(`(async () => {
    const source = window.targetSources.at(-1);
    source.close();
    const original = structuredClone(window.lastObservation);
    const target = structuredClone(original);
    const main = target.summary.identity.pid;
    const thread = target.observation.threads[0];
    const sample = target.live_samples.find(sample => sample.registers.some(r => r.role === 'pc'));
    const mapping = target.maps[0];
    target.maps = [
      {...mapping, start:'0x1000', end:'0x1100', pathname:'/pc/one', readable:true, executable:true},
      {...mapping, start:'0x1100', end:'0x1200', pathname:'/pc/two', readable:true, executable:true, rss_bytes:0, swap_bytes:128},
    ];
    target.maps_captured_at += 1;
    target.observation.threads = [main, 987651, 987652, 987653, 987654].map(tid => ({...thread, tid}));
    const makeSample = (tid, pc, text, sampled_at = 1000, size = 2) => ({
      ...sample, tid, sampled_at, error:null, call_stack:[],
      registers:[{...sample.registers[0], role:'pc', value:pc}],
      disassembly:{address:pc, bytes:Array(size).fill(144), error:null,
        instructions:[{address:pc, bytes:Array(size).fill(144), text, current:true}]},
    });
    target.live_samples = [
      makeSample(main, '0x10fd', 'older shared decode'),
      makeSample(987651, '0x000010fd', 'latest shared decode', 1001),
      makeSample(987652, '0x10fe', 'overlapping decode'),
      makeSample(987653, '0x1100', 'other mapping'),
      {...makeSample(987654, '0x1104', ''), disassembly:{error:'Sample read failed', address:'0x1104', bytes:[], instructions:[]}},
    ];
    const send = (name, data) => source.dispatchEvent(new MessageEvent(name, {data:JSON.stringify(data)}));
    const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const row = pc => document.querySelector('.instruction-current[data-address="'+pc+'"]');
    const viewport = document.querySelector('#scene');
    const button = document.querySelector('#pc-instructions');
    const requests = () => window.pageRequests.filter(path => path.startsWith('/api/processes/memory?')).length;
    const before = requests();
    const links = viewport.querySelector('#thread-links');
    const linkCount = () => (links.getAttribute('d') || '').split('M').length - 1;
    const checkSingleLink = (tid, origin) => {
      const panel = viewport.querySelector('.thread-card[data-tid="'+tid+'"]').closest('.thread-panel');
      const rect = panel.getBoundingClientRect();
      const scene = viewport.getBoundingClientRect();
      const start = links.getPointAtLength(0);
      const end = links.getPointAtLength(links.getTotalLength());
      if (linkCount() !== 1 || !links.getClientRects().length || panel.classList.contains('selected') ||
          Math.hypot(start.x-origin.x,start.y-origin.y)>1 ||
          Math.hypot(end.x+scene.left-rect.left,end.y+scene.top-rect.top-rect.height/2)>2)
        throw Error('A faint curve must join the sampled PC to the unselected thread header');
    };
    if(button || document.querySelector('#floor,#memory-window,#fit,#front,.process-views')) throw Error('Unexpected view selector');
    send('observation', {...target, live_samples:[]});
    await paint();
    if(!document.querySelector('.thread-card').textContent.includes('Waiting for sample')) throw Error('Missing waiting state');
    const deep = structuredClone(target);
    deep.live_samples[0].call_stack = Array.from({length:64},(_,i)=>({
      address:'0x10fd', symbol:'nested'+i, symbol_offset:'0x2',
      source_file:'/src/worker.cc', line:10+i,
      inline_frames:[
        {function:'nested'+i,file:'/src/worker.cc',line:10+i},
        {function:'caller',file:'/src/main.cc',line:7},
      ],
    }));
    deep.live_samples[0].unwind_stop='capture limit';
    send('observation',deep);
    await paint();
    const list=document.querySelector('.stack-list');
    const heading = document.querySelector('.selected .thread-card');
    if (list.textContent.includes('0x10fd') || heading.textContent !== thread.name + ' · ' + main)
      throw Error('Thread headings and frames should omit per-thread metrics and absolute addresses');
    if (list.parentElement.textContent.includes('capture limit') ||
        !document.querySelector('.resume-stack').hidden ||
        Math.abs(list.getBoundingClientRect().top - document.querySelector('.selected .thread-card').getBoundingClientRect().bottom) > 1)
      throw Error('Frames must start directly under the thread and omit the unwind footer');
    if (list.children.length!==64 || !list.textContent.includes('worker.cc:10') ||
        !list.textContent.includes('caller · main.cc:7') || list.scrollHeight <= list.clientHeight)
      throw Error('Deep stack missing source locations, inline callers or scrolling');
    const firstFrame=list.firstElementChild.getBoundingClientRect();
    const code=row('0x10fd').getBoundingClientRect();
    const trace=viewport.querySelector('#map-link');
    const tip=trace.getPointAtLength(trace.getTotalLength());
    const bounds=viewport.getBoundingClientRect();
    if(firstFrame.left <= bounds.left + Number(viewport.querySelector('#trace circle').getAttribute('cx')) ||
       firstFrame.right >= code.left || code.right > bounds.right ||
       Math.abs(tip.x + bounds.left - firstFrame.left)>2 ||
       Math.abs(tip.y + bounds.top - firstFrame.top - firstFrame.height/2)>2)
      throw Error('The highlighted mapping should connect to the first frame with disassembly to its right');
    const caller = list.children[2].querySelector("button");
    const changed = structuredClone(deep);
    changed.live_samples[0].call_stack[2].address = "0x1100";
    const touch = {bubbles:true,pointerId:3,isPrimary:true,pointerType:'touch',button:0};
    caller.dispatchEvent(new PointerEvent("pointerdown",touch));
    send('observation',changed);
    await paint();
    if(!caller.isConnected || caller.dataset.address !== "0x10fd")
      throw Error('A new sample must not replace a frame under a finger');
    caller.dispatchEvent(new PointerEvent("pointercancel",touch));
    send('observation',changed);
    await paint();
    if(!caller.isConnected || caller.dataset.address !== "0x1100")
      throw Error('After a canceled tap the same button should follow new samples again');
    list.scrollTop=list.scrollHeight;
    send('observation',deep);
    await paint();
    if (!list.scrollTop || list.lastElementChild.getBoundingClientRect().bottom>list.getBoundingClientRect().bottom+1)
      throw Error('Live stack updates should preserve the position at the last frame');
    const compact = structuredClone(deep);
    compact.observation.threads = compact.observation.threads.slice(0,3).map(t => ({...t, name:'worker-thread'}));
    compact.live_samples = compact.live_samples.slice(0,3);
    viewport.style.width = '320px';
    viewport.style.maxHeight = '420px';
    send('observation',compact);
    await paint();
    if (linkCount() !== 2) throw Error('Link both visible unselected threads on narrow screens');
    const bottom = viewport.getBoundingClientRect().bottom;
    if ([...viewport.querySelectorAll('.thread-card')].some(card => card.getBoundingClientRect().bottom > bottom))
      throw Error('Leave room for the other two thread headers when their names wrap');
    viewport.style.width = viewport.style.maxHeight = '';
    send('observation',target);
    await paint();
    if (list.children.length || !list.hidden || !document.querySelector('.thread-stack').textContent.includes('No stack captured'))
      throw Error('An empty sample should replace stale frames with the empty state');
    const sharedSample=target.live_samples[1];
    sharedSample.architecture='x86_64';
    sharedSample.disassembly.previous_instructions=[{address:'0x10fc',bytes:[144],text:'nop',current:false}];
    send('observation', target);
    await paint();
    const threadOrder = () => [...viewport.querySelectorAll('.thread-card')]
      .sort((a,b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
      .map(card => card.dataset.tid).join(',');
    const chooseThread = async tid => {
      const order = threadOrder();
      document.querySelector('.thread-card[data-tid="'+tid+'"]').click();
      await paint();
      if (threadOrder() !== order || document.querySelector('.selected .thread-card').dataset.tid !== String(tid))
        throw Error('Selecting a thread should expand it in place and preserve the visual thread order');
    };
    const only = (pc,text) => document.querySelectorAll('.instruction-current').length === 1 &&
      row(pc)?.textContent.includes(text);
    if(!only('0x10fd','older shared decode') || viewport.querySelectorAll('.instruction-row').length !== 1)
      throw Error('Other threads must not contribute disassembly even at the same PC');
    const dot = viewport.querySelector('#focus-trace circle');
    const origin = {x:dot.cx.baseVal.value,y:dot.cy.baseVal.value};
    const faint = getComputedStyle(links);
    if (linkCount() !== 4 || !(+faint.opacity > 0 && +faint.opacity < 0.5) ||
        parseFloat(faint.strokeWidth) >= parseFloat(getComputedStyle(trace).strokeWidth))
      throw Error('Unselected threads should have thinner, fainter links even if decoding failed');
    send('observation', {...target, live_samples:[
      target.live_samples[0], sharedSample,
      makeSample(987652, '0x10fe', '', null),
      makeSample(987653, '0x1200', ''),
      {...target.live_samples[4], registers:[]},
    ]});
    await paint();
    checkSingleLink(987651, origin);
    await chooseThread(987651);
    checkSingleLink(main, origin);
    send('observation', {...target, live_samples:[target.live_samples[0], makeSample(987651, '0x1180', 'moved')]});
    await paint();
    if (Math.abs(dot.cy.baseVal.value-origin.y)<10) throw Error('The selected PC must move to the second mapping');
    checkSingleLink(main, origin);
    send('observation', {...target, live_samples:[target.live_samples[0]]});
    await paint();
    checkSingleLink(main, origin);
    if (getComputedStyle(viewport.querySelector('#focus-trace')).display !== 'none')
      throw Error('Hide only the focused trace while its thread is waiting for a sample');
    send('observation', target);
    await paint();
    if(!only('0x10fd','latest shared decode'))
      throw Error('Switching to a thread with the same PC should use its own sample');
    const prior = document.querySelector('[data-address="0x10fc"]');
    if(prior?.textContent !== 'nop' || prior.getBoundingClientRect().top >= row('0x10fd').getBoundingClientRect().top)
      throw Error('Previous instruction should precede current PC');
    await chooseThread(987652);
    if(!only('0x10fe','overlapping decode') || document.querySelector('[data-address="0x10fc"]'))
      throw Error('The old instruction block must be removed when the focus changes');
    await chooseThread(987654);
    if (viewport.querySelector('.instruction-row') || !document.querySelector('#no-code').textContent.includes('Sample read failed'))
      throw Error('A failed decode must not display a different thread’s instructions');
    if (!document.querySelector('.thread-card[data-tid="987654"]').textContent.includes('Sample read failed'))
      throw Error('A failed decode should be visible on its thread');
    await chooseThread(main);
    const face = row('0x10fd').getBoundingClientRect();
    if(Math.abs(face.top + face.height/2 - viewport.getBoundingClientRect().top - viewport.clientHeight/2)>1) throw Error('PC should be centered');
    const y = row('0x10fd').getBoundingClientRect().top;
    send('process_scene', {process_id:target.summary.identity, captured_at:target.observation.timestamp + 5,
      pcs:[{tid:main,pc:'0x1100'}], page_faults:{pages:[], unavailable_threads:0, lost:0}});
    target.live_samples[3] = makeSample(987653, '0x1101', 'updated sample');
    send('observation', target);
    await paint();
    if (!only('0x10fd','older shared decode') || Math.abs(row('0x10fd').getBoundingClientRect().top-y)>1)
      throw Error('Unrelated samples must leave the selected disassembly in place');
    await chooseThread(987653);
    if (!only('0x1101','updated sample')) throw Error('Missing updated code for newly focused thread');
    target.observation.threads = target.observation.threads.filter(t => t.tid !== 987653);
    send('observation',target);
    await paint();
    if (linkCount() !== 3) throw Error('A stale sample must not link a departed thread');
    if(!only('0x10fd','older shared decode') || requests() !== before)
      throw Error('Focus must fall back to the main thread after a thread exits');
    const extraTids = Array.from({length: 48}, (_, index) => 988000 + index);
    for (const [index, tid] of extraTids.entries()) {
      const pc = '0x' + (0x1114 + index * 4).toString(16);
      target.observation.threads.push({...thread, tid});
      target.live_samples.push(makeSample(tid, pc, 'more sampled code'));
    }
    target.live_samples.at(-1).call_stack = deep.live_samples[0].call_stack.map(frame => ({...frame, address:'0x11d0'}));
    send('observation', target);
    await paint();
    viewport.dispatchEvent(new KeyboardEvent('keydown', {key:'PageDown', bubbles:true, cancelable:true}));
    await paint();
    if (!only('0x10fd','older shared decode') || viewport.querySelectorAll('.instruction-row').length !== 1)
      throw Error('Panning must not expose unselected instruction blocks');
    await chooseThread(988047);
    const order = threadOrder();
    viewport.style.width = '390px';
    send('observation', {...target, observation:{...target.observation, threads:[...target.observation.threads].reverse()}});
    await paint();
    const lastRow = row('0x11d0')?.getBoundingClientRect();
    const scene = viewport.getBoundingClientRect();
    const cards = document.querySelector('.instruction-threads').getBoundingClientRect();
    const selectedPanel = viewport.querySelector('.thread-panel.selected').getBoundingClientRect();
    const selectedFrame = list.querySelector('[aria-current]').getBoundingClientRect();
    const linkStart = viewport.querySelector('#code-link').getPointAtLength(0);
    if (threadOrder() !== order || selectedPanel.top < scene.top || selectedPanel.bottom > scene.bottom + 1 ||
        Math.abs(linkStart.y + scene.top - selectedFrame.top - selectedFrame.height/2) > 2)
      throw Error('The last stack must stay visible and connected without reordering on resize or refresh');
    if (!only('0x11d0','more sampled code') || !document.querySelector('#code-link').hasAttribute('d') || requests() !== before)
      throw Error('Selecting a thread should show only its sampled code without a memory request');
    if (!lastRow || lastRow.height < 20 || cards.left <= scene.left || cards.right >= lastRow.left || lastRow.right > scene.right)
      throw Error('Sampled instructions and thread cards should have room at narrow widths');
    await chooseThread(main);
    viewport.style.width = '';
    const context = makeSample(main, '0x1080', 'nop');
    const instructions = Array.from({length: 20}, (_, i) => ({
      address:'0x' + (0x1078 + i).toString(16), text:'nop', bytes:[144], current:i===8,
    }));
    context.disassembly.previous_instructions = instructions.slice(0, 8);
    context.disassembly.instructions = instructions.slice(8);
    context.disassembly.bytes = Array(12).fill(144);
    send('observation', {...target, live_samples:[context]});
    await paint();
    if (linkCount()) throw Error('Remove stale thread links when samples disappear');
    const block = [...viewport.querySelectorAll('.instruction-row')]
      .sort((a,b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    if (block.length !== 17 || block[8] !== row('0x1080'))
      throw Error('Expected eight instructions on either side of the current PC');
    const time = Date.now() + 30000;
    const packet = {
      process_id:target.summary.identity, captured_at:time, pcs:[],
      page_faults:{pages:[],unavailable_threads:0,lost:0},
      memory_activity:{threads:3,load_threads:2,store_threads:1,lost:0,samples:[
        {tid:main,page:'0x1000',kind:'load',count:7,observed_at:time-50},
        {tid:main,page:'0x1000',kind:'store',count:3,observed_at:time-20},
      ]},
    };
    send('process_scene',packet);
    send('process_scene',packet);
    send('process_scene',{...packet, captured_at:time-1});
    const next = {...target,live_samples:[context], maps_captured_at:target.maps_captured_at+1,
      maps:[target.maps[0],{...target.maps[1], rss_bytes:128, swap_bytes:0}]};
    send('observation',next);
    await paint();
    const label = () => document.querySelector('.map-label.active').title;
    if (![...viewport.querySelectorAll('.map-label')].some(el => el.title.includes('RSS +128 B · Swap −128 B')))
      throw Error('Show net RSS and swap changes on the corresponding mapping');
    if (!label().includes('Load ×7 · Store ×3') ||
        !document.querySelector('#activity-coverage').textContent.includes('Store events open on 1 of 3'))
      throw Error('Count only fresh samples for the mapped region');
    const canvas = viewport.querySelector('canvas');
    const line = viewport.querySelector('#map-face');
    const point = line.getPointAtLength(line.getTotalLength()/2);
    const box = viewport.getBoundingClientRect();
    const clientX = point.x + box.left, clientY = point.y + box.top;
    if (canvas.clientWidth >= viewport.clientWidth/3 ||
        document.elementFromPoint(clientX,clientY) !== canvas)
      throw Error('The activity canvas should cover the map and leave the other columns clear');
    canvas.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,clientX,clientY}));
    if (!viewport.querySelector('#pick').textContent.includes('Load ×7 · Store ×3'))
      throw Error('Hover should pick the same mapping as the projected PC');
    const originalURL = location.href;
    for (const selected of ['.map-label:not(.active)', '.map-label.active']) {
      const layer = viewport.querySelector(selected);
      layer.click();
      await paint();
      if (viewport.querySelectorAll('.map-label.exposed').length !== 1 ||
          !layer.matches('.exposed[aria-pressed=true]') ||
          !layer.querySelector('small').textContent.includes('+0 … +256 B') ||
          location.href !== originalURL || requests() !== before ||
          !row('0x1080') || window.targetSources.at(-1) !== source)
        throw Error('Opening a layer should only change the exposed page offsets');
    }
    send('process_scene',{...packet, captured_at:time+5000});
    await paint();
    send('observation',next);
    await paint();
    if (label().includes('Load ×') || requests() !== before || !row('0x1080'))
      throw Error('Delayed samples must expire without a memory request or a change in focus');
    send('process_scene',{...packet, captured_at:time+5010, memory_activity:{...packet.memory_activity,
      samples:[], load_threads:0, store_threads:0}});
    await paint();
    if (!document.querySelector('#activity-coverage').textContent.includes('unavailable'))
      throw Error('Show when hardware sampling is unavailable');
  })()`);
  const slab = await evaluate<{ x: number; y: number }>(`(async () => {
    document.querySelector('.map-label:not(.active)').click();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (document.querySelector('.map-label.active.exposed')) throw Error('Expected a closed PC mapping');
    const line = document.querySelector('#map-face');
    const point = line.getPointAtLength(line.getTotalLength()/2);
    const box = document.querySelector('#scene').getBoundingClientRect();
    return {x:box.left + point.x, y:box.top + point.y};
  })()`);
  for (const type of ["mousePressed", "mouseReleased"] as const)
    await cdp("Input.dispatchMouseEvent", {
      type,
      ...slab,
      button: "left",
      clickCount: 1,
    });
  await waitFor(
    `document.querySelector('.map-label.active.exposed') &&
      document.querySelector('.instruction-current[data-address="0x1080"]') &&
      window.pageRequests.filter(path => path.startsWith('/api/processes/memory?')).length === 1`,
    "click the 3D mapping without reading memory or replacing the selected code",
  );
  const face = await evaluate<{
    x: number;
    y: number;
    width: number;
    cardWidth: number;
  }>(`(() => {
    const r=document.querySelector('.instruction-current').getBoundingClientRect();
    return {x:r.left+r.width/2,y:r.top+r.height/2,width:r.width,cardWidth:document.querySelector('.thread-panel').getBoundingClientRect().width};
  })()`);
  await cdp("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: face.x,
    y: face.y,
    button: "left",
    clickCount: 1,
  });
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: face.x - 80,
    y: face.y + 12,
    buttons: 1,
  });
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: face.x - 80,
    y: face.y + 12,
    button: "left",
  });
  await waitFor(
    `(() => {
    const r=document.querySelector('.instruction-current').getBoundingClientRect();
    const line=document.querySelector('#code-link');
    const card=document.querySelector('.thread-panel').getBoundingClientRect();
    if(!line.hasAttribute('d'))return false;
    const tip=line.getPointAtLength(line.getTotalLength());
    const scene=document.querySelector('#scene').getBoundingClientRect();
    return Math.abs(r.width - ${face.width}) < 1 &&
      Math.abs(card.width/${face.cardWidth}-r.width/${face.width})<0.01 &&
      Math.abs(tip.x+scene.left-r.left)<2 && Math.abs(tip.y+scene.top-(r.top+11))<2;
  })()`,
    "drag leaves instructions, cards and PC connector in place",
  );
  const sizes = await evaluate<number[]>(
    `['.instruction-current','.thread-panel'].map(s=>document.querySelector(s).getBoundingClientRect().width)`,
  );
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: face.x,
    y: face.y,
    deltaX: 0,
    deltaY: -240,
  });
  await evaluate(
    "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
  );
  assert.deepEqual(
    await evaluate(
      `['.instruction-current','.thread-panel'].map(s=>document.querySelector(s).getBoundingClientRect().width)`,
    ),
    sizes,
  );
  const mapWidth = "document.querySelector('#scene > canvas').clientWidth";
  const desktopWidth = await evaluate<number>(mapWidth);
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    ...slab,
    deltaX: 0,
    deltaY: -240,
  });
  await waitFor(mapWidth + " > " + desktopWidth, "wheel zooms the map");
  assert.equal(
    await evaluate(
      "document.querySelector('.metrics, #reset-camera') === null",
    ),
    true,
  );
  await evaluate("document.querySelector('#scene').focus()");
  await cdp("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "0",
    code: "Digit0",
  });
  await waitFor(
    `Math.abs(document.querySelector('.thread-panel').getBoundingClientRect().width-${face.cardWidth})<1`,
    "cards keep their scale",
  );
  await waitFor(mapWidth + " === " + desktopWidth, "reset restores map scale");
  assert.equal(
    await evaluate(
      "getComputedStyle(document.querySelector('#target-name')).fontSize",
    ),
    "20px",
  );
  assert.deepEqual(await checkBuildHeader(evaluate), buildRevision);
  await evaluate("document.getElementById('space-link').click()");
  await waitFor("document.querySelector('#world') !== null", "return to Space");
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await cdp("Page.navigate", {
    url: url + "/process/" + threads.pid + "?view=floor",
  });
  await waitFor(
    "document.querySelectorAll('.thread-card').length >= 6",
    "simultaneous thread cards",
  );

  await waitFor(
    "document.querySelectorAll('.thread-stack').length === 1 && document.querySelector('.stack-list li')",
    "call stack for the focused thread",
  );
  await evaluate(`(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const header = document.querySelector('.inspector-heading').getBoundingClientRect();
    const scene = document.querySelector('#scene').getBoundingClientRect();
    const command = document.querySelector('#command').getBoundingClientRect();
    if (scene.top !== header.bottom || header.bottom - command.bottom > 12 ||
        document.body.scrollWidth > innerWidth || document.querySelector('.metrics, #reset-camera'))
      throw Error('The scene should begin directly below the process name and command');
    if(document.querySelector('.thread-card pre') || /RIP|RSP|RAX/.test(document.querySelector('.thread-card').textContent))
      throw Error("Thread cards must omit the register dump");
    const card = document.querySelector('.thread-panel:not(.selected) .thread-card');
    if (card.getBoundingClientRect().top >= scene.bottom)
      throw Error('The focused stack must leave room for the next thread');
    card.click();
    if(document.querySelector('.selected .thread-card') !== card)
      throw Error("Selecting a thread card must switch the focused stack");
  })()`);
  await waitFor(
    "document.querySelector('.selected .stack-list li')",
    "second thread stack",
  );
  await cdp("Emulation.setTouchEmulationEnabled", {
    enabled: true,
    maxTouchPoints: 2,
  });
  const originalWidth = await evaluate<number>(mapWidth);
  async function pinchMap(
    type: "touchStart" | "touchMove" | "touchEnd",
    radius: number,
  ) {
    await cdp("Input.dispatchTouchEvent", {
      type,
      touchPoints: radius
        ? [
            { id: 1, x: 20, y: 450 - radius },
            { id: 2, x: 20, y: 450 + radius },
          ]
        : [],
    });
  }
  await pinchMap("touchStart", 60);
  await pinchMap("touchMove", 140);
  await waitFor(
    mapWidth + " > " + originalWidth * 2,
    "pinch expands the memory map",
  );
  await pinchMap("touchEnd", 0);
  const panelLeft =
    "document.querySelector('.instruction-threads').getBoundingClientRect().left";
  const initialLeft = await evaluate<number>(panelLeft);
  const codeBox =
    "document.querySelector('.instruction-block').getBoundingClientRect()";
  const initialCode = await evaluate<{ left: number; width: number }>(
    codeBox + ".toJSON()",
  );
  async function slidePanel(selector: string, dx: number, dy = 0) {
    const { x, y } = await evaluate<{ x: number; y: number }>(`(() => {
      const r=document.querySelector('${selector}').getBoundingClientRect();
      return {x:r.left+20,y:r.top+Math.min(25,r.height/2)};
    })()`);
    await cdp("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    for (const fraction of dx || dy ? [0.5, 1] : [])
      await cdp("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: x + dx * fraction, y: y + dy * fraction }],
      });
    await cdp("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  }
  await slidePanel(".selected .stack-list li", 100);
  await waitFor(
    `Math.abs(${panelLeft} - ${initialLeft + 100}) < 2 &&
    Math.abs(${codeBox}.left - ${initialCode.left + 100}) < 2 &&
    ${codeBox}.width === ${initialCode.width}`,
    "stack and instructions slide together without resizing",
  );
  await waitFor(
    `(() => {
    const line = document.querySelector("#map-link");
    const tip = line.getPointAtLength(line.getTotalLength());
    return Math.abs(tip.x + document.querySelector("#scene").getBoundingClientRect().left - ${panelLeft}) < 2;
  })()`,
    "map connector follows the shifted stack",
  );
  await slidePanel(".instruction-block", -50);
  await waitFor(
    `Math.abs(${panelLeft} - ${initialLeft + 50}) < 2`,
    "instructions can slide both panels back",
  );
  await slidePanel(".selected .thread-card", 240);
  await slidePanel(".panel-handle", 65);
  await waitFor(
    `${panelLeft} === innerWidth && document.querySelector('.panel-handle').getBoundingClientRect().right === innerWidth`,
    "handle remains reachable with panels off screen",
  );
  await slidePanel(".panel-handle", -180);
  await waitFor(
    `Math.abs(${panelLeft} - (innerWidth-180)) < 2`,
    "drag handle to reveal panels",
  );
  await delay(350);
  await slidePanel(".panel-handle", 0);
  await waitFor(
    `${panelLeft} === ${initialLeft}`,
    "restore panels without resetting map",
  );
  assert.ok((await evaluate<number>(mapWidth)) > originalWidth * 2);
  await evaluate(
    "document.querySelector('.instruction-threads').style.maxHeight='150px'",
  );
  await slidePanel(".instruction-threads", 3, -70);
  await waitFor(
    `document.querySelector('.instruction-threads').scrollTop > 0 && ${panelLeft} === ${initialLeft}`,
    "vertical swipes scroll without sliding panels",
  );
  await evaluate(
    "document.querySelector('.instruction-threads').style.maxHeight=''",
  );
  await pinchMap("touchStart", 140);
  await pinchMap("touchMove", 50);
  await waitFor(
    mapWidth + " === " + originalWidth,
    "pinch restores the memory map",
  );
  await pinchMap("touchEnd", 0);
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: false });
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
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
  await waitFor(
    "document.querySelector('#time-axis text:last-child').textContent === 'end'",
    "an exited process freezes its final activity window",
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
  assert.equal(
    await evaluate(`(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: true}));
      window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true}));
      return document.querySelector('.thread-card') !== null &&
        document.querySelector('#scene canvas') !== null;
    })()`),
    true,
    "the process scene can be remounted when restoring an exited process page",
  );
  await evaluate("document.getElementById('space-link').click()");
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
    "Browser checks passed: Space navigation, SSE initialization/direct URLs/stale events, live samples, source lines, sampled PC instructions, mobile layout, thread switching, process exit, graceful shutdown, removed --pid.",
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
