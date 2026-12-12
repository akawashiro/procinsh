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
import { checkMemoryFloor } from "./process-floor.js";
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
    "document.querySelector('#scene canvas') && /RIP|PC/.test(document.querySelector('.thread-card pre')?.textContent)",
    "3D scene with live registers",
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
    if (button.getAttribute('aria-pressed') !== 'true') throw Error('PC instructions should start enabled');
    send('observation', target);
    await paint();
    if (document.querySelectorAll('[data-sampled-pc="0x10fd"]').length !== 1 ||
        !row('0x10fd')?.textContent.includes('latest shared decode') ||
        !row('0x10fe')?.textContent.includes('overlapping decode') ||
        !row('0x1100')?.textContent.includes('other mapping'))
      throw Error('PCs should share one block per address across mappings');
    const shared = [...document.querySelectorAll('.instruction-connectors [data-pc="0x10fd"]')];
    if (shared.length !== 2 || shared[0].style.top !== shared[1].style.top)
      throw Error('Shared PCs should connect to the same row');
    if (!document.querySelector('.thread-card[data-tid="987654"]').textContent.includes('Sample read failed'))
      throw Error('A failed decode should be visible on its thread');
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
    if (row('0x10fe') || requests() !== before || !document.querySelector('#memory-window').hidden)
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
    viewport.dispatchEvent(new KeyboardEvent('keydown', {key:'PageDown', bubbles:true, cancelable:true}));
    viewport.dispatchEvent(new KeyboardEvent('keydown', {key:'PageDown', bubbles:true, cancelable:true}));
    await paint();
    if (!row(scrollTarget) || requests() !== before)
      throw Error('Keyboard scrolling should show more sampled PCs without a memory read');
    viewport.style.width = '390px';
    await paint();
    const lastRow = row(scrollTarget)?.getBoundingClientRect();
    const scene = viewport.getBoundingClientRect();
    const cards = document.querySelector('.instruction-threads').getBoundingClientRect();
    if (!lastRow || lastRow.height < 20 || lastRow.left < scene.left || lastRow.right >= cards.left)
      throw Error('Sampled instructions and thread cards should have room at narrow widths');
    viewport.style.width = '';
    document.querySelector('#front').click();
    send('observation', original);
    await paint();
    if (button.getAttribute('aria-pressed') !== 'false' || viewport.querySelector('[data-sampled-pc]'))
      throw Error('Front view should return to the full tower');
  })()`);
  assert.equal(
    await evaluate(
      "getComputedStyle(document.querySelector('#target-name')).fontSize",
    ),
    "20px",
  );
  assert.equal(
    await evaluate(
      "getComputedStyle(document.querySelector('.thread-card-anchor')).backfaceVisibility",
    ),
    "visible",
    "thread cards are visible from behind",
  );
  // Use the captured address layout with a deterministic deep stack and ARM registers.
  const deepStack = await evaluate<string>(`(() => {
    const observation = structuredClone(window.lastObservation);
    const sample = observation.live_samples.find(s => s.call_stack.length);
    const original = sample.call_stack[0];
    sample.call_stack = Array(32).fill(original);
    sample.call_stack[1] = {...original, symbol:'sample_caller'};
    sample.call_stack[31] = {...original, address:'0x0', symbol:null};
    const names = [...Array.from({length:31},(_,i)=>'X'+i),'SP','PC','PSTATE'];
    sample.registers = names.map(name=>({...sample.registers[0],name,role:name==='PC'?'pc':'general',value:original.address}));
    const source=window.targetSources.at(-1);
    source.close();
    observation.observation.threads.push({...observation.observation.threads[0],tid:987654});
    observation.live_samples.push({...sample,tid:987654,call_stack:[original]});
    source.dispatchEvent(new MessageEvent('observation',{data:JSON.stringify(observation)}));
    return String(sample.tid);
  })()`);
  await waitFor(
    `document.querySelector('.thread-card[data-tid="${deepStack}"] pre')?.textContent.includes('PSTATE')`,
    "AArch64 register face",
  );
  await waitFor(
    `(() => {
      const card = document.querySelector('.thread-card[data-tid="${deepStack}"]');
      const stack = card.nextElementSibling;
      const frames = stack.querySelector('pre');
      const rows = frames.innerText.split('\\n');
      return stack.offsetLeft >= card.offsetLeft + card.offsetWidth &&
        frames.scrollHeight === frames.clientHeight &&
        frames.scrollWidth === frames.clientWidth &&
        rows.length === 32 && rows[1].includes('sample_caller') && rows[31] === '#31 0x0';
    })()`,
    "all frames fit beside the registers without scrolling",
  );
  await evaluate(`(async()=> {
    const card=tid=>document.querySelector('.thread-card[data-tid="'+tid+'"]');
    const position=tid=>{const m=new DOMMatrix(card(tid).closest('.thread-card-anchor').style.transform.match(/matrix3d[(].*?[)]/)[0]);return [m.m41,m.m42,m.m43]};
    const paint=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    await paint();
    document.querySelector('#front').click();
    await paint();
    const bounds = [card(${deepStack}), card(987654)].map(c => c.parentElement.getBoundingClientRect());
    if (bounds[0].top < bounds[1].bottom && bounds[1].top < bounds[0].bottom)
      throw Error('All thread cards must have space beside the tower');
    const worldPositions=()=>JSON.stringify([position(${deepStack}), position(987654)]);
    const before=worldPositions();
    const next=structuredClone(window.lastObservation);
    const template = next.maps[0];
    next.maps = [
      {...template, pathname:'/demo/libc.so.6', start:'0x8000', end:'0xc000', readable:true, writable:false, executable:true, private:true, rss_bytes:4096},
      {...template, pathname:'/demo/low', start:'0x1000', end:'0x5000', readable:true, writable:true, executable:false, private:true, rss_bytes:8192, pss_bytes:4096},
      {...template, pathname:'/demo/libc.so.6', start:'0xc000', end:'0xd000'},
      {...template, pathname:'/demo/thin.so (deleted)', start:'0x5000', end:'0x5200'},
      {...template, pathname:'[stack]', start:'0xd000', end:'0xe000'},
      {...template, pathname:null, start:'0xe000', end:'0xf000'},
    ];
    next.maps_captured_at += 1;
    const source=window.targetSources.at(-1);
    source.dispatchEvent(new MessageEvent('observation',{data:JSON.stringify(next)}));
    await paint();
    document.querySelector('#front').click();
    await paint();
    const canvas=document.querySelector('#scene canvas');
    const pick=document.querySelector('#pick');
    const viewport=canvas.getBoundingClientRect();
    const hover=(x,y) => canvas.dispatchEvent(new PointerEvent('pointermove', {
      bubbles:true, clientX:x, clientY:y,
    }));
    const captions = () => [...document.querySelectorAll('.mapping-label')]
      .filter(label => label.getBoundingClientRect().height > 0);
    const names = captions().map(label => label.textContent);
    if (names.filter(name => name === 'libc.so.6').length !== 2 ||
        !names.includes('[stack]') || !names.includes('[anonymous]') ||
        names.includes('thin.so (deleted)'))
      throw Error('Readable mapping faces must show their own file or region name');
    const lowLabel = captions().find(label => label.textContent === 'low').getBoundingClientRect();
    const centerX = lowLabel.left + lowLabel.width / 2;
    const thinRow = Array.from({length:Math.floor(viewport.height)}, (_, y) => viewport.top + y)
      .find(y => {
        hover(centerX, y);
        return pick.textContent.includes('/demo/thin.so (deleted)');
      });
    if (thinRow === undefined) throw Error('The thin mapping must be pickable before zooming');
    canvas.dispatchEvent(new WheelEvent('wheel', {
      deltaY:-4000, clientX:centerX, clientY:thinRow, cancelable:true,
    }));
    await paint();
    const thinCaption = captions().find(label => label.textContent === 'thin.so (deleted)');
    if (!thinCaption) throw Error('Zooming must reveal the thin mapping label');
    const thinLabel = thinCaption.getBoundingClientRect();
    if (document.elementFromPoint(thinLabel.left + thinLabel.width / 2, thinLabel.top + thinLabel.height / 2) !== canvas)
      throw Error('Zooming toward a mapping must keep its label in view and allow picking through it');
    document.querySelector('#front').click();
    await paint();
    const findBand=(name) => {
      const rows=[];
      for (let y=12; y<viewport.height-12; y+=4) {
        const hits=[];
        let inBand=false;
        for (let x=4; x<viewport.width-4; x+=4) {
          hover(viewport.left+x,viewport.top+y);
          const over=!pick.hidden && pick.textContent.includes(name);
          if (over && !inBand) hits.push([x,y]);
          inBand=over;
        }
        if (hits.length > 1) throw Error('A memory mapping appears in multiple columns');
        if (hits.length) rows.push(hits[0]);
      }
      if (!rows.length) throw Error('Mapping is missing: '+name);
      return rows[Math.floor(rows.length/2)];
    };
    const low=findBand('/demo/low'), high=findBand('0x8000–0xc000');
    if (high[1] <= low[1]) throw Error('Higher addresses must render below lower addresses');
    const x=viewport.left+low[0]+2, y=viewport.top+low[1];
    hover(x,y);
    if (pick.hidden || !['/demo/low','0x1000–0x5000','rw-p','RSS','PSS'].every(text=>pick.textContent.includes(text)))
      throw Error('Hover must show mapping details');
    const memory = document.querySelector('#memory-window');
    const contents = document.querySelector('#memory-contents');
    const nativeFetch = window.fetch;
    const memoryRequests = [];
    let resolveDelayed;
    let holdRead = false;
    const waitForMemory = async (condition) => {
      const end = performance.now() + 5000;
      while (!condition() && performance.now() < end)
        await new Promise(resolve => setTimeout(resolve, 25));
      if (!condition()) throw Error('Memory panel did not settle ' + JSON.stringify({
        hidden: memory.hidden, status: document.querySelector('#memory-status').textContent,
        requests: memoryRequests.map(request => String(request.query)),
      }));
    };
    const zoomAt = ([left, row]) => {
      const clientX = viewport.left + left + 2;
      const clientY = viewport.top + row;
      hover(clientX, clientY);
      if (pick.hidden) throw Error('Zoom anchor missed the mapping before zoom: ' + [clientX, clientY]);
      canvas.dispatchEvent(new WheelEvent('wheel', {deltaY:-4000, clientX, clientY, cancelable:true}));
    };
    const front = async () => {
      document.querySelector('#front').click();
      await paint();
    };
    window.fetch = async (url, options) => {
      if (!String(url).startsWith('/api/processes/memory?')) return nativeFetch(url, options);
      const query = new URL(url, location.href).searchParams;
      memoryRequests.push({query, signal:options.signal});
      const address = query.get('address');
      const executable = query.get('mapping_start') === '0x8000';
      const base = BigInt(address);
      const instructions = executable ? Array.from({length: 16}, (_, index) => ({
        address: '0x' + (base + BigInt(index * 3)).toString(16),
        bytes: [65, 66, 67], text: 'fixture instruction ' + index,
      })) : [];
      const fixture = {
        process_id:next.summary.identity, address,
        bytes: executable ? instructions.flatMap(row => row.bytes) : [65, 66, 67],
        requested_length: executable ? 48 : 3,
        executable, architecture:executable ? 'x86_64' : null, read_error:null, decode_error:null,
        instructions,
      };
      if (holdRead) await new Promise(resolve => { resolveDelayed = resolve; });
      return Response.json(fixture);
    };
    try {
      if (!memory.hidden || window.pageRequests.some(path => path.startsWith('/api/processes/memory?')))
        throw Error('The overview must leave memory unread');
      zoomAt(high);
      const rows = () => [...document.querySelectorAll('.instruction-row')];
      await waitForMemory(() => rows().length >= 16 && memoryRequests.length >= 2);
      const base = BigInt(memoryRequests[0].query.get('address'));
      if (memoryRequests[0].query.get('pid') !== String(next.summary.identity.pid) ||
          memoryRequests[0].query.get('start_time_ticks') !== String(next.summary.identity.start_time_ticks))
        throw Error('The memory request must pin the current PID and start time');
      if (BigInt(memoryRequests[1].query.get('address')) !== base + 48n)
        throw Error('The next request must start at the end of the last complete instruction');
      const row = (address) => document.querySelector('.instruction-row[data-address="0x' + address.toString(16) + '"]');
      const first = row(base), second = row(base + 3n);
      if (!first.closest('.labels') || !first.style.transform.includes('matrix3d') ||
          first.getBoundingClientRect().top >= second.getBoundingClientRect().top ||
          Math.abs(first.getBoundingClientRect().bottom - second.getBoundingClientRect().top) > 1)
        throw Error('Instructions must be separate consecutive rows on the 3D tower');
      const current = [base + 3n, base + 6n];
      source.dispatchEvent(new MessageEvent('process_scene', {data:JSON.stringify({
        process_id:next.summary.identity, captured_at:Math.max(next.observation.timestamp, ...window.processSceneSamples.map(s=>s.captured_at)) + 1,
        pcs:[{tid:${deepStack},pc:'0x' + current[0].toString(16)}, {tid:987654,pc:'0x' + current[1].toString(16)}],
        page_faults:{pages:[]},
      })}));
      await waitForMemory(() => current.every(at => row(at)?.classList.contains('instruction-current')));
      const sidebar = document.querySelector('.instruction-threads');
      if (!sidebar.contains(card(987654))) throw Error('Expanded mode must dock the thread cards');
      await waitForMemory(() => document.querySelectorAll('.instruction-connectors span').length >= 2);
      const line = document.querySelector('.instruction-connectors [data-tid="987654"]');
      const bounds = row(current[1]).getBoundingClientRect();
      const rowCenter = (bounds.top + bounds.bottom) / 2 - viewport.top;
      if (Math.abs(parseFloat(line.style.top) - rowCenter) > 1)
        throw Error('The PC connector must meet the matching instruction row');
      const count = memoryRequests.length;
      holdRead = true;
      canvas.dispatchEvent(new WheelEvent('wheel', {deltaY:420, clientX:100, clientY:500, cancelable:true}));
      await waitForMemory(() => memoryRequests.length > count && Boolean(resolveDelayed));
      const stationary = rows().find(item => {
        const bounds = item.getBoundingClientRect();
        return bounds.top >= viewport.top + viewport.height * 0.45;
      });
      const station = BigInt(stationary.dataset.address);
      const beforeAppend = stationary.getBoundingClientRect().top;
      holdRead = false;
      resolveDelayed();
      resolveDelayed = undefined;
      await paint();
      if (Math.abs(row(station).getBoundingClientRect().top - beforeAppend) > 1)
        throw Error('Adding instructions must preserve the viewport anchor');

      const forwardCount = memoryRequests.length;
      canvas.dispatchEvent(new WheelEvent('wheel', {deltaY:-1600, clientX:100, clientY:500, cancelable:true}));
      await waitForMemory(() => memoryRequests.length > forwardCount);
      if (BigInt(memoryRequests.at(-1).query.get('address')) !== base - 256n)
        throw Error('Scrolling toward the top must fetch lower addresses');

      const sceneHost = document.querySelector('#scene');
      sceneHost.style.width = '390px';
      await paint();
      const mobile = sceneHost.getBoundingClientRect();
      const mobileCard = sidebar.getBoundingClientRect();
      if (mobileCard.left < mobile.left + mobile.width / 2 || mobileCard.right > mobile.right ||
          sidebar.scrollWidth > sidebar.clientWidth)
        throw Error('The docked cards must stay on the right at a narrow width: ' +
          JSON.stringify({mobile, mobileCard, scroll: sidebar.scrollWidth, width: sidebar.clientWidth}));
      sceneHost.style.width = '';
      await paint();

      const hexButton = document.querySelector('#memory-hex');
      const button = hexButton.getBoundingClientRect();
      if (!hexButton.contains(document.elementFromPoint(button.left + button.width / 2, button.top + button.height / 2)))
        throw Error('The Hex control must be visible and clickable in expanded mode');
      hexButton.click();
      await waitForMemory(() => contents.textContent.includes('|ABC'));
      await front();
      zoomAt(low);
      await waitForMemory(() => !memory.hidden && contents.textContent.includes('|ABC|'));
      if (memoryRequests.at(-1).query.get('mapping_start') !== '0x1000')
        throw Error('The zoom point must select the data mapping');
      holdRead = true;
      document.querySelector('#memory-next').click();
      await waitForMemory(() => Boolean(resolveDelayed));
      await front();
      if (!memory.hidden || !memoryRequests.at(-1).signal.aborted)
        throw Error('Leaving close-up must cancel the memory request');
      resolveDelayed();
      await paint();
      if (!memory.hidden || contents.textContent)
        throw Error('A late memory response rendered after zooming out');
    } finally {
      window.fetch = nativeFetch;
    }
    const stamp=Math.max(next.observation.timestamp + 1,...window.processSceneSamples.map(sample=>sample.captured_at))+1;
    source.dispatchEvent(new MessageEvent('process_scene',{data:JSON.stringify({
      process_id:next.summary.identity, captured_at:stamp, pcs:[{tid:987654,pc:'0x8000'}],
      page_faults:{pages:[
        {tid:${deepStack},page:'0x3000',major:false,count:2,observed_at:stamp},
        {tid:987654,page:'0x3000',major:false,count:3,observed_at:stamp},
      ]},
    })}));
    await paint();
    const midpointY=viewport.top+findBand('/demo/low')[1];
    const faultSeen=[0,-1,1,-2,2,-3,3].some(dy=>
      Array.from({length:50},(_,dx)=> {
        hover(x+dx,midpointY+dy);
        return pick.textContent.includes('Minor fault') && pick.textContent.includes('TID ${deepStack} ×2') && pick.textContent.includes('TID 987654 ×3');
      }).some(Boolean));
    if (!faultSeen) throw Error('The shared page pulse must list both faulting TIDs and their counts');
    for (const control of [card(987654), document.querySelector('#fit'), document.querySelector('#front')]) {
      control.click();
      await paint();
      if (worldPositions() !== before)
        throw Error('PC, mappings and camera updates must preserve card positions');
    }
  })()`);
  const [beforeOrbit, afterOrbit] = await evaluate<string[][]>(`(async () => {
    const panel = document.querySelector('.thread-card[data-tid="${deepStack}"]').parentElement;
    const card = panel.parentElement;
    const shift = new DOMMatrix(getComputedStyle(panel).transform);
    if (panel.offsetTop + panel.offsetHeight !== 0 ||
        Math.abs(panel.offsetLeft + shift.m41 + panel.offsetWidth / 2) > 1)
      throw Error('The card must meet the connector at the center of its bottom edge');
    const transforms = () => {
      const pose = new DOMMatrix(card.style.transform.match(/matrix3d[(].*?[)]/)[0]);
      if (pose.m31 !== 0 || pose.m32 !== 0 || pose.m33 <= 0)
        throw Error('The card must face the world Z axis');
      return [Array.from(pose.toFloat64Array().slice(0, 12)).join(','), card.parentElement.style.transform];
    };
    const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    document.querySelector('#fit').click();
    await paint();
    const before = transforms();
    document.querySelector('#front').click();
    await paint();
    const after = transforms();
    document.querySelector('#fit').click();
    return [before, after];
  })()`);
  assert.notEqual(beforeOrbit[1], afterOrbit[1], "camera changes angle");
  assert.equal(beforeOrbit[0], afterOrbit[0], "card orientation stays fixed");
  const orbit = await evaluate<{
    x: number;
    from: number;
    to: number;
  }>(`(() => {
    document.querySelector('#front').click();
    const canvas = document.querySelector('#scene canvas').getBoundingClientRect();
    return {x: canvas.left + 16, from: canvas.top + canvas.height * 0.65, to: canvas.top + canvas.height * 0.45};
  })()`);
  await cdp("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: orbit.x,
    y: orbit.from,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: orbit.x,
    y: orbit.to,
    buttons: 1,
  });
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: orbit.x,
    y: orbit.to,
    button: "left",
    clickCount: 1,
  });
  await waitFor(
    `new DOMMatrix(getComputedStyle(document.querySelector('.address-bound').parentElement).transform).m32 < -1`,
    "orbit below the memory tower",
  );
  await evaluate("document.querySelector('#fit').click()");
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
  await waitFor(
    `(() => {
      const card = document.querySelector('.thread-card[data-tid="${deepStack}"]');
      const stack = card.nextElementSibling;
      const frames = stack.querySelector('pre');
      return stack.offsetTop >= card.offsetTop + card.offsetHeight &&
        frames.scrollHeight === frames.clientHeight &&
        frames.scrollWidth === frames.clientWidth;
    })()`,
    "the full stack fits below the registers on mobile",
  );
  await evaluate(`(async () => {
    const observation = structuredClone(window.lastObservation);
    const template = observation.observation.threads[0];
    const sample = observation.live_samples[0];
    for (let tid = 987655; tid < 987686; tid++) {
      observation.observation.threads.push({...template, tid});
      observation.live_samples.push({...sample, tid});
    }
    window.targetSources.at(-1).dispatchEvent(new MessageEvent('observation', {
      data: JSON.stringify(observation),
    }));
    document.querySelector('#front').click();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  })()`);
  await waitFor(
    `(() => {
      const scene = document.querySelector('#scene').getBoundingClientRect();
      const labels = Array.from(document.querySelectorAll('.address-bound'), label => label.getBoundingClientRect());
      return document.querySelectorAll('.thread-card').length >= 33 &&
        scene.height >= innerHeight * 0.72 &&
        labels.length === 2 &&
        Math.abs(labels[0].top - labels[1].top) >= scene.height * 0.50;
    })()`,
    "mobile memory view keeps the tower tall with 33 thread cards",
  );
  const tap = await evaluate<{ x: number; y: number }>(`(() => {
    const label = [...document.querySelectorAll('.mapping-label')]
      .find(label => label.textContent === 'low');
    const rect = label.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const canvas = document.querySelector('#scene canvas');
    const hit = document.elementFromPoint(x, y);
    if (rect.height < 12 || hit !== canvas)
      throw Error('Expected a readable mapping label over the canvas on mobile, got ' + JSON.stringify({x, y, height: rect.height, hit: hit?.tagName, className: hit?.className}));
    return {x, y};
  })()`);
  await cdp("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [tap],
  });
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await waitFor(
    "!document.querySelector('#pick').hidden && document.querySelector('#pick').textContent.includes('/demo/low')",
    "tapping a labeled mapping shows its full path",
  );
  await checkMemoryFloor(evaluate);
  assert.deepEqual(await checkBuildHeader(evaluate), buildRevision);
  await evaluate("document.getElementById('space-link').click()");
  await waitFor("document.querySelector('#world') !== null", "return to Space");
  assert.equal(await evaluate("document.getElementById('disassembly')"), null);
  await choose(threads.pid!);
  await waitFor(
    "document.querySelectorAll('.thread-card').length >= 6",
    "simultaneous thread cards",
  );

  await waitFor(
    "Array.from(document.querySelectorAll('.thread-card pre')).filter(p=>/RIP|PC/.test(p.textContent)).length >= 6",
    "register faces for every thread",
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
      const memory = document.querySelector('#memory-window');
      window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: true}));
      window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true}));
      return document.querySelector('#memory-window') === memory &&
        document.querySelector('#scene canvas') !== null;
    })()`),
    true,
    "the memory surface can be remounted when restoring an exited process page",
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
    "Browser checks passed: Space navigation, SSE initialization/direct URLs/stale events, live samples, source lines, sampled PC instructions, on-mapping memory display, mobile layout, thread switching, process exit, graceful shutdown, removed --pid.",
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
