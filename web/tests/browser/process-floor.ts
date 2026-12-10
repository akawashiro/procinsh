import type { Evaluate } from "./harness.js";

export async function checkMemoryFloor(evaluate: Evaluate) {
  await evaluate(`(async () => {
    const byId = id => document.getElementById(id);
    const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const until = async (test, label) => {
      const deadline = performance.now() + 5000;
      while (!test()) {
        if (performance.now() >= deadline) throw Error(label + ': ' + byId('floor-status').textContent);
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    };
    const snapshot = structuredClone(window.lastObservation);
    const source = window.targetSources.at(-1);
    const template = snapshot.maps[0];
    snapshot.maps = [
      {...template, start:'0x1000', end:'0x4000', readable:true, pathname:'[heap]'},
      {...template, start:'0x9000', end:'0xa000', readable:false, pathname:'/demo/guard'},
    ];
    snapshot.maps_captured_at += 1;
    source.dispatchEvent(new MessageEvent('observation', {data:JSON.stringify(snapshot)}));
    const tid = snapshot.observation.threads[0].tid;
    let stamp = Math.max(snapshot.observation.timestamp, ...window.processSceneSamples.map(sample => sample.captured_at)) + 1;
    const updatePc = pc => source.dispatchEvent(new MessageEvent('process_scene', {
      data: JSON.stringify({
        process_id:snapshot.summary.identity, captured_at:stamp++, pcs:[{tid,pc}], page_faults:{pages:[]},
      }),
    }));
    const requests = [];
    let outstanding = 0;
    let peak = 0;
    let hold = false;
    const originalFetch = window.fetch;
    window.fetch = async (url, options) => {
      if (!String(url).startsWith('/api/processes/memory?')) return originalFetch(url, options);
      const params = new URL(url, location.href).searchParams;
      requests.push({ params, signal:options.signal });
      if (++outstanding > peak) peak = outstanding;
      try {
        await new Promise((resolve,reject) => {
          const timer = setTimeout(resolve, hold ? 3000 : 55);
          options.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
          }, {once:true});
        });
        return Response.json({
          process_id:snapshot.summary.identity, address:params.get('address'), bytes:Array(256).fill(65),
          instructions:[], architecture:'x86_64', executable:false, read_error:null, decode_error:null,
        });
      } finally { outstanding--; }
    };
    const avatar = () => document.querySelector('.floor-thread-label[data-tid="' + tid + '"]');
    const address = (at) => { byId('floor-address').value = at; byId('floor-address-form').requestSubmit(); };
    try {
      byId('view-floor').click();
      if (new URL(location.href).searchParams.get('view') !== 'floor' || !byId('scene').hidden ||
          byId('view-floor').getAttribute('aria-pressed') !== 'true')
        throw Error('Switching to the floor must preserve the process and expose the active mode');
      await until(() => byId('floor-stage').querySelector('canvas') && byId('floor-range').textContent.includes('2 mapped regions'), 'Mapped floor missing');
      updatePc('0x1100');
      await until(() => avatar()?.dataset.pc.endsWith('1100') && !avatar().hidden, 'Sampled thread missing');
      const before = avatar().style.transform;
      updatePc('0x9300');
      await until(() => avatar().dataset.pc.endsWith('9300') && avatar().style.transform !== before, 'Thread did not move to its new PC');
      if (requests.length !== 0) throw Error('The overview must only use metadata');

      avatar().click();
      await until(() => byId('floor-status').textContent.includes('Unreadable mapping'), 'Unreadable tile missing');
      if (requests.length !== 0) throw Error('Unreadable mappings must not trigger memory reads');

      address('0x1110');
      await until(() => byId('floor-dump').textContent.includes('0x0000000000001ff0'), 'Hex bytes missing');
      if (requests.length !== 16 || peak > 4 || requests.some(({params}) =>
          params.get('mapping_start') !== '0x1000' || Number(params.get('pid')) !== snapshot.summary.identity.pid
      )) throw Error('A floor page must issue bounded reads of the selected identity and mapping');
      const first = byId('floor-dump').textContent.split('\\n')[0];
      if (!first.includes('41 41 41') || !first.includes('|AAAAAAAAAAAAAAAA|'))
        throw Error('Copyable hexdump must show live bytes in hex and ASCII');
      byId('floor-next').click();
      await until(() => byId('floor-range').textContent.includes('0x0000000000002000'), 'Neighboring page missing');
      await until(() => requests.length >= 32 && outstanding === 0, 'Neighboring reads failed');
      hold = true;
      byId('floor-refresh').click();
      const current = requests.slice(-4);
      byId('view-tower').click();
      await paint();
      if (current.length !== 4 || current.some(({signal}) => !signal.aborted))
        throw Error('Changing modes must abort in-flight floor reads');
      await until(() => byId('scene').querySelector('canvas') && byId('floor').hidden, 'Tower did not remount');
      if (new URL(location.href).searchParams.has('view')) throw Error('Tower must be the default URL');
    } finally { window.fetch = originalFetch; }
  })()`);
}
