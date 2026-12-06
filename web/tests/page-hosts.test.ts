import { test } from "vitest";
import assert from "node:assert/strict";
import { ProcessDataStore } from "../src/process/data.js";
import { hostUrl, readHostParam, withHost } from "../src/shared/hosts.js";
import { processUrl, query } from "../src/shared/navigation.js";
import { processSummary, targetInfo } from "./support/fixtures.js";
import { mockApi, TestEventSource } from "./support/mocks.js";

test("host parameters and links name only remote hosts", () => {
  assert.equal(readHostParam("http://x/space"), null);
  assert.equal(readHostParam("http://x/space?host="), null);
  assert.equal(readHostParam("http://x/space?host=node-b"), "node-b");
  assert.equal(
    hostUrl("node-b", "http://x/space?a=1"),
    "http://x/space?a=1&host=node-b",
  );
  assert.equal(hostUrl(null, "http://x/space?host=node-b"), "http://x/space");
  assert.equal(withHost("/api/processes", null), "/api/processes");
  assert.equal(withHost("/api/processes", "a b"), "/api/processes?host=a+b");
  assert.equal(withHost("/space?x=1", "b"), "/space?x=1&host=b");
  const id = { pid: 7, start_time_ticks: 9 };
  assert.equal(processUrl(id), "/process/7?start_time_ticks=9");
  assert.equal(processUrl(id, "b"), "/process/7?start_time_ticks=9&host=b");
  assert.equal(
    processUrl({ ...id, host: "c" }, "b"),
    "/process/7?start_time_ticks=9&host=c",
    "a host-qualified identity names its own host",
  );
  assert.equal(query(id), "pid=7&start_time_ticks=9");
  assert.equal(query(id, "b"), "pid=7&start_time_ticks=9&host=b");
});

test("a remote process page resolves and observes the target on its host", async () => {
  const id = { pid: 10, start_time_ticks: 100 };
  const paths: string[] = [];
  const sources: TestEventSource[] = [];
  const store = new ProcessDataStore(
    undefined,
    mockApi(async (path) => {
      paths.push(path);
      if (path.startsWith("/api/processes?"))
        return [processSummary({ identity: id })];
      return { process_id: id, entries: [], warnings: [] };
    }),
    (url) => {
      const source = new TestEventSource(url);
      sources.push(source);
      return source.asEventSource();
    },
  );
  await store.start("/process/10", "?start_time_ticks=100&host=node-b");
  assert.equal(store.host, "node-b");
  assert.equal(
    sources[0].url,
    "/api/processes/events?pid=10&start_time_ticks=100&host=node-b&scene=true",
  );
  sources[0].emit(
    "observation",
    targetInfo({ summary: processSummary({ identity: id }) }),
  );
  assert.deepEqual(paths, ["/api/processes?host=node-b"]);
  store.stop();
});
