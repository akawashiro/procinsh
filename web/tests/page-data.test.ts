import { test } from "vitest";
import assert from "node:assert/strict";
import { ProcessDataStore } from "../src/process/data.js";
import { errorMessage } from "../src/shared/api.js";
import {
  processSummary,
  threadSample,
  threadObservation,
  processObservation,
  targetInfo,
} from "./support/fixtures.js";
import { deferred, mockApi, TestEventSource } from "./support/mocks.js";

test("process identity and observation lifecycle", async () => {
  const id = { pid: 10, start_time_ticks: 100 };
  const processes = [processSummary({ identity: id, name: "main" })];
  const sources: TestEventSource[] = [],
    events: [string, ...unknown[]][] = [],
    reads: string[] = [];
  const data = new ProcessDataStore(
    {
      identity: (id) => events.push(["identity", id]),
      reset: () => events.push(["reset"]),
      snapshot: () => events.push(["snapshot"]),
      scene: (sample) => events.push(["scene", sample]),
      loading: (show) => events.push(["loading", show]),
      error: (e) => events.push(["error", e]),
    },
    mockApi(async (path) => {
      reads.push(path);
      return processes;
    }),
    (url) => {
      const source = new TestEventSource(url);
      sources.push(source);
      return source.asEventSource();
    },
  );
  assert.equal(sources.length, 0);
  await data.start("/process/10", "?start_time_ticks=99");
  assert.equal(sources.length, 0, "PID reuse prevents connection");
  assert.match(errorMessage(events.at(-1)![1]), /PID was reused/);
  await data.start("/process/10", "");
  assert.match(
    sources[0].url,
    /^\/api\/processes\/events\?pid=10&start_time_ticks=100&scene=true$/,
  );
  const sample = threadSample({ tid: 10, sample_age_ms: 5 });
  const target = targetInfo({
    summary: processes[0],
    observation: processObservation({
      threads: [threadObservation({ tid: 10 }), threadObservation({ tid: 11 })],
    }),
    live_samples: [sample],
    exited: false,
  });
  sources[0].emit("observation", {
    ...target,
    summary: {
      ...target.summary,
      identity: { ...id, start_time_ticks: 101 },
    },
  });
  assert.equal(data.target, null, "SSE cannot switch process identity");
  sources[0].emit("observation", target);
  assert.equal(data.target!.summary.name, "main");
  const scene = {
    process_id: id,
    captured_at: 100,
    pcs: [{ tid: 10, pc: "0x1234" }],
    page_faults: { pages: [], unavailable_threads: 0, lost: 0 },
  };
  const accepted = events.length;
  sources[0].emit("process_scene", {
    ...scene,
    process_id: { ...id, start_time_ticks: 101 },
  });
  assert.equal(
    events.length,
    accepted,
    "scene events cannot switch process identity",
  );
  sources[0].emit("process_scene", scene);
  assert.deepEqual(events.slice(accepted), [["scene", scene]]);
  assert.deepEqual(
    data.target,
    target,
    "scene events leave the latest observation intact",
  );
  data.stop();
  assert.equal(sources[0].readyState, 2);
  const stoppedEvents = events.length;
  sources[0].emit("observation", target);
  sources[0].emit("process_scene", scene);
  sources[0].error();
  assert.equal(events.length, stoppedEvents);
  const lookups = reads.filter((path) => path === "/api/processes").length;
  data.resume("/process/10", "");
  assert.equal(sources.length, 2);
  assert.equal(
    reads.filter((path) => path === "/api/processes").length,
    lookups,
    "resume reconnects the pinned identity",
  );
  sources[1].error();
  assert.match(errorMessage(events.at(-1)![1]), /same process identity/);
  sources[1].emit("observation", target);
  assert.ok(events.some(([kind, value]) => kind === "error" && value === null));
  sources[1].emit("observation", { ...target, exited: true });
  assert.equal(sources[1].readyState, 2);
  data.resume("/process/10", "");
  assert.equal(sources.length, 2, "exited processes do not reconnect");
  data.stop();

  const startup = deferred(),
    lateSources: string[] = [];
  const stopped = new ProcessDataStore(
    undefined,
    mockApi(() => startup.promise),
    (url) => {
      lateSources.push(url);
      return new TestEventSource(url).asEventSource();
    },
  );
  const starting = stopped.start("/process/10", "");
  stopped.stop();
  startup.resolve(processes);
  await starting;
  assert.deepEqual(
    lateSources,
    [],
    "old identity lookup cannot open SSE after pagehide",
  );
});
