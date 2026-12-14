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
    "!document.querySelector('#inspect-stack').disabled && document.querySelector('.map-label.active')",
    "sampled stack pointer and PC mapping",
  );
  await evaluate(`(() => {
    const reads = () => window.pageRequests.filter(path => path.startsWith('/api/processes/memory?'));
    if (reads().length) throw Error("Initial rendering must use only the observation stream");
    const tid = Number(document.querySelector('#thread-select').value);
    const sample = window.lastObservation.live_samples.find(s => s.tid === tid);
    const sp = sample.registers.find(r => r.role === 'sp').value;
    document.querySelector('#inspect-stack').click();
    if (reads().length !== 1 || BigInt(new URL(reads()[0], location.href).searchParams.get('address')) !== BigInt(sp))
      throw Error('Stack bytes must read just the selected thread’s SP');
  })()`);
  await waitFor(
    "document.querySelector('#snapshot').textContent.length > 0 && document.querySelector('#snapshot').textContent.startsWith(document.querySelector('#read-address').value)",
    "live stack bytes at the selected address",
  );
  await evaluate("document.querySelector('#depth-key').click()");
  await waitFor(
    "document.querySelector('#depth-guide:popover-open')?.textContent.includes('50%')",
    "mapping depth scale with resident percentages",
  );
  for (const type of ["keyDown", "keyUp"] as const) {
    await cdp("Input.dispatchKeyEvent", {
      type,
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
    });
  }
  await waitFor(
    "!document.querySelector('#depth-guide:popover-open') && !document.querySelector('#lens').hidden",
    "dismissing the legend should preserve the memory snapshot",
  );
  await evaluate(`(() => {
    document.querySelector('#close-lens').click();
    if (document.querySelector('#snapshot').textContent) throw Error("Closed snapshot retained bytes");
  })()`);
  await waitFor(
    "document.querySelector('.map-label.active strong')?.textContent.startsWith('PC')",
    "restore the sampled mapping after closing a snapshot",
  );
  await evaluate("document.querySelector('.map-label.active').click()");
  await waitFor(
    "document.querySelector('#snapshot').textContent.includes('\\n\\n')",
    "instructions and hex dump for a selected executable address",
  );
  await evaluate(`(async () => {
    document.querySelector('#close-lens').click();
    const link = document.querySelector('.selected .stack-list li:nth-child(2) button:enabled');
    if (!link) throw Error("Expected a readable stack frame");
    link.click();
    if (BigInt(document.querySelector('#read-address').value) !== BigInt(link.textContent))
      throw Error("Stack frame should select its address");
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const scene = document.querySelector('#scene').getBoundingClientRect();
    const frame = link.closest('li').getBoundingClientRect();
    const trace = document.querySelector('#trace path');
    const left = trace.getPointAtLength(trace.getTotalLength());
    const right = document.querySelector('#snapshot-link').getPointAtLength(0);
    const lens = document.querySelector('#lens').getBoundingClientRect();
    const mid = frame.top + frame.height/2 - scene.top;
    if (!link.closest('[aria-current]') || Math.abs(left.x + scene.left - frame.left)>2 ||
        Math.abs(left.y-mid)>2 || Math.abs(right.y-mid)>2 || Math.abs(right.x + scene.left - frame.right)>2 ||
        frame.right >= lens.left || lens.right > scene.right)
      throw Error("Map and snapshot should connect to opposite sides of the selected frame");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    if (!document.querySelector('#lens').hidden || link.closest('[aria-current]')) throw Error("Escape should close the memory snapshot");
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
      {...mapping, start:'0x1100', end:'0x1200', pathname:'/pc/two', readable:true, executable:true},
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
    const row = pc => document.querySelector('.instruction-current[data-sampled-pc="'+pc+'"]');
    const viewport = document.querySelector('#scene');
    const button = document.querySelector('#pc-instructions');
    const requests = () => window.pageRequests.filter(path => path.startsWith('/api/processes/memory?')).length;
    const before = requests();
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
    if (list.children.length!==64 || !list.textContent.includes('worker.cc:10') ||
        !list.textContent.includes('caller · main.cc:7') || list.scrollHeight <= list.clientHeight)
      throw Error('Deep stack missing source locations, inline callers or scrolling');
    const firstFrame=list.firstElementChild.getBoundingClientRect();
    const code=row('0x10fd').getBoundingClientRect();
    const trace=viewport.querySelector('#trace path');
    const tip=trace.getPointAtLength(trace.getTotalLength());
    const bounds=viewport.getBoundingClientRect();
    if(firstFrame.left <= bounds.left + Number(viewport.querySelector('#trace circle').getAttribute('cx')) ||
       firstFrame.right >= code.left || code.right > bounds.right ||
       Math.abs(tip.x + bounds.left - firstFrame.left)>2 ||
       Math.abs(tip.y + bounds.top - firstFrame.top - firstFrame.height/2)>2)
      throw Error('The highlighted mapping should point at the first frame with disassembly to its right');
    list.scrollTop=list.scrollHeight;
    send('observation',deep);
    await paint();
    if (!list.scrollTop || list.lastElementChild.getBoundingClientRect().bottom>list.getBoundingClientRect().bottom+1)
      throw Error('Live stack updates should preserve the position at the last frame');
    document.querySelector('.stack-heading button').click();
    const dialog=document.querySelector('#full-stack');
    send('observation',target);
    await paint();
    if (!dialog.open || !dialog.textContent.includes('nested63') || !dialog.textContent.includes('/src/main.cc:7') ||
        !dialog.textContent.includes('capture limit') || list.children.length)
      throw Error('Full stack must retain the complete selected sample while live observations advance');
    dialog.close();
    const sharedSample=target.live_samples[1];
    sharedSample.architecture='x86_64';
    sharedSample.disassembly.previous_instructions=[{address:'0x10fc',bytes:[144],text:'nop',current:false}];
    send('observation', target);
    await paint();
    if (document.querySelectorAll('.instruction-current[data-sampled-pc="0x10fd"]').length !== 1 ||
        !row('0x10fd')?.textContent.includes('latest shared decode') ||
        !row('0x10fe')?.textContent.includes('overlapping decode') ||
        !row('0x1100')?.textContent.includes('other mapping'))
      throw Error('PCs should share one block per address across mappings');
    const shared = [...document.querySelectorAll('.instruction-connectors [data-pc="0x10fd"]')];
    if (shared.length !== 2 || shared[0].style.top !== shared[1].style.top)
      throw Error('Shared PCs should connect to the same row');
    if (!document.querySelector('.thread-card[data-tid="987654"]').textContent.includes('Sample read failed'))
      throw Error('A failed decode should be visible on its thread');
    const prior = document.querySelector('[data-address="0x10fc"]');
    if(prior?.textContent !== 'nop' || prior.getBoundingClientRect().top >= row('0x10fd').getBoundingClientRect().top)
      throw Error('Previous instruction should precede current PC');
    const face = row('0x10fd').getBoundingClientRect();
    if(Math.abs(face.top + face.height/2 - viewport.getBoundingClientRect().top - viewport.clientHeight/2)>1) throw Error('PC should be centered');
    const y = row('0x10fd').getBoundingClientRect().top;
    send('process_scene', {process_id:target.summary.identity, captured_at:target.observation.timestamp + 5,
      pcs:[{tid:main,pc:'0x1100'}], page_faults:{pages:[], unavailable_threads:0, lost:0}});
    target.live_samples[3] = makeSample(987653, '0x1101', 'updated sample');
    send('observation', target);
    await paint();
    if (row('0x1100') || !row('0x1101') || Math.abs(row('0x10fd').getBoundingClientRect().top - y) > 1 ||
        document.querySelector('.instruction-connectors [data-tid="'+main+'"]')?.dataset.pc !== '0x10fd')
      throw Error('Only a full sample should move an instruction block or its PC connector');
    target.observation.threads = target.observation.threads.filter(t => t.tid !== 987652);
    send('observation', target);
    await paint();
    if (row('0x10fe') || requests() !== before || document.querySelector('#memory-window'))
      throw Error('Automatic rows should follow live threads and use only SSE');
    const scrollTarget = '0x11d0';
    const extraTids = Array.from({length: 48}, (_, index) => 988000 + index);
    for (const [index, tid] of extraTids.entries()) {
      const pc = '0x' + (0x1114 + index * 4).toString(16);
      target.observation.threads.push({...thread, tid});
      target.live_samples.push(makeSample(tid, pc, 'more sampled code'));
    }
    send('observation', target);
    await paint();
    if (row(scrollTarget)) throw Error('Off-screen PCs should wait to render');
    if (document.querySelector('.instruction-connectors [data-tid="988047"]'))
      throw Error('Off-screen cards should not obscure visible connections');
    for (let page = 0; page < 5 && !row(scrollTarget); page++) {
      viewport.dispatchEvent(new KeyboardEvent('keydown', {key:'PageDown', bubbles:true, cancelable:true}));
      await paint();
    }
    if (!row(scrollTarget) || requests() !== before)
      throw Error('Keyboard scrolling should show more sampled PCs without a memory read');
    document.querySelector('.thread-card[data-tid="'+main+'"]').click();
    await paint();
    if(!row('0x10fd')) throw Error('Thread card must jump to PC');
    document.querySelector('.thread-card[data-tid="988047"]').click();
    await paint();
    viewport.style.width = '390px';
    await paint();
    const lastRow = row(scrollTarget)?.getBoundingClientRect();
    const scene = viewport.getBoundingClientRect();
    const cards = document.querySelector('.instruction-threads').getBoundingClientRect();
    if (!row(scrollTarget)?.classList.contains("in-focus") || !document.querySelector('.instruction-connectors .selected[data-tid="988047"]'))
      throw Error('The selected thread must highlight its instruction and connector');
    if (!lastRow || lastRow.height < 20 || cards.left <= scene.left || cards.right >= lastRow.left || lastRow.right > scene.right)
      throw Error('Sampled instructions and thread cards should have room at narrow widths');
    viewport.style.width = '';
    const context = makeSample(main, '0x1080', 'nop');
    const instructions = Array.from({length: 12}, (_, i) => ({
      address:'0x' + (0x107c + i).toString(16), text:'nop', bytes:[144], current:i===4,
    }));
    context.disassembly.previous_instructions = instructions.slice(0, 4);
    context.disassembly.instructions = instructions.slice(4);
    context.disassembly.bytes = Array(8).fill(144);
    send('observation', {...target, live_samples:[context]});
    await paint();
    const block = [...viewport.querySelectorAll('[data-sampled-pc="0x1080"]')]
      .sort((a,b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    if (block.length !== 9 || block[4] !== row('0x1080'))
      throw Error('Expected four instructions on either side of the current PC');
  })()`);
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
    const line=document.querySelector('.instruction-connectors span');
    const card=document.querySelector('.thread-panel').getBoundingClientRect();
    if(!line)return false;
    const marker=document.createElement('i');
    marker.style.cssText='position:absolute;left:0;top:0;width:0;height:0';
    line.append(marker);
    const start=marker.getBoundingClientRect();
    marker.remove();
    return r.width < ${face.width} * 0.85 &&
      Math.abs(card.width/${face.cardWidth}-r.width/${face.width})<0.01 &&
      Math.abs(start.left-r.left)<2 && Math.abs(start.top-(r.top+11))<2;
  })()`,
    "drag rotates the instruction surface, cards and PC connector together",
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
  await waitFor(
    `['.instruction-current','.thread-panel'].every((s,i)=>document.querySelector(s).getBoundingClientRect().width > ${JSON.stringify(sizes)}[i]*1.3)`,
    "wheel zooms both surfaces",
  );
  await evaluate("document.querySelector('#reset-camera').click()");
  await waitFor(
    `Math.abs(document.querySelector('.thread-panel').getBoundingClientRect().width-${face.cardWidth})<1`,
    "reset restores card scale",
  );
  assert.equal(
    await evaluate(
      "getComputedStyle(document.querySelector('#target-name')).fontSize",
    ),
    "20px",
  );
  assert.deepEqual(await checkBuildHeader(evaluate), buildRevision);
  await evaluate("document.getElementById('space-link').click()");
  await waitFor("document.querySelector('#world') !== null", "return to Space");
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
  await evaluate(`(() => {
    if(document.querySelector('.thread-card pre') || /RIP|RSP|RAX/.test(document.querySelector('.thread-card').textContent))
      throw Error("Thread cards must omit the register dump");
    const choose = document.querySelector('#thread-select');
    choose.selectedIndex = 1;
    choose.dispatchEvent(new Event('change'));
    if(document.querySelector('.selected .thread-card').dataset.tid !== choose.value)
      throw Error("Thread selector must switch the focused stack");
  })()`);
  await waitFor(
    "document.querySelector('.selected .stack-list li')",
    "second thread stack",
  );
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
