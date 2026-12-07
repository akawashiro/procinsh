// Own process identity resolution, SSE observations, and SSE lifecycle.
import { api } from "../shared/api.js";
import { same, query } from "../shared/navigation.js";
import { readHostParam, withHost } from "../shared/hosts.js";
import type {
  ProcessId,
  ProcessMemoryWindow,
  ProcessSceneSample,
  ProcessSummary,
  Target,
} from "../shared/api-types.js";

export interface ProcessDataEvents {
  identity(id: ProcessId): void;
  reset(): void;
  snapshot(): void;
  scene?(sample: ProcessSceneSample): void;
  loading(show: boolean): void;
  error(error: unknown | null): void;
}
const quietEvents: ProcessDataEvents = {
  identity() {},
  reset() {},
  snapshot() {},
  loading() {},
  error() {},
};

function processRequest(pathname: string, search: string) {
  const match = /^\/process\/(\d+)$/.exec(pathname);
  const pid = Number(match?.[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0)
    throw new Error("Invalid process PID");
  const ticks = new URLSearchParams(search).getAll("start_time_ticks");
  if (
    ticks.length > 1 ||
    (ticks.length &&
      (!/^\d+$/.test(ticks[0]) || !Number.isSafeInteger(Number(ticks[0]))))
  )
    throw new Error("Invalid process start time");
  return {
    pid,
    startTime: ticks.length ? Number(ticks[0]) : null,
    host: readHostParam(`http://page${search}`),
  };
}

export class ProcessDataStore {
  target: Target | null = null;
  /** The remote host of the process; null is this machine. */
  host: string | null = null;
  private requestedId: ProcessId | null = null;
  private active = false;
  private startupGeneration = 0;
  private source: EventSource | null = null;
  private sourceGeneration = 0;

  constructor(
    private readonly events: ProcessDataEvents = quietEvents,
    private readonly read = api,
    private readonly openEvents: (url: string) => EventSource = (url) =>
      new EventSource(url),
  ) {}

  private identity() {
    return this.target?.summary.identity;
  }
  private closeSource() {
    this.sourceGeneration++;
    this.source?.close();
    this.source = null;
  }
  private connect(id: ProcessId) {
    this.closeSource();
    this.target = null;
    this.events.reset();
    this.events.loading(true);
    this.events.error(null);
    const generation = this.sourceGeneration;
    const events = this.openEvents(
      `/api/processes/events?${query(id, this.host)}&scene=true`,
    );
    this.source = events;
    let disconnected = false;
    events.addEventListener("observation", (event) => {
      if (this.source !== events || generation !== this.sourceGeneration)
        return;
      try {
        const next = JSON.parse(event.data) as Target;
        if (!same(id, next.summary.identity)) return;
        if (disconnected) {
          this.events.error(null);
          disconnected = false;
        }
        this.acceptTarget(next);
        if (next.exited) {
          events.close();
          this.source = null;
        }
      } catch (e) {
        this.events.error(e);
      }
    });
    events.addEventListener("process_scene", (event) => {
      if (
        this.source !== events ||
        generation !== this.sourceGeneration ||
        !this.target
      )
        return;
      try {
        const sample = JSON.parse(event.data) as ProcessSceneSample;
        if (same(id, sample.process_id)) this.events.scene?.(sample);
      } catch (e) {
        this.events.error(e);
      }
    });
    events.onerror = () => {
      if (this.source !== events || generation !== this.sourceGeneration)
        return;
      disconnected = true;
      this.events.loading(false);
      this.events.error(
        new Error(
          "Process observation disconnected. Retrying the same process identity…",
        ),
      );
    };
  }
  private acceptTarget(next: Target) {
    if (!same(this.identity(), next.summary.identity)) this.events.reset();
    this.target = next;
    this.events.loading(false);
    this.events.snapshot();
  }
  readMemory(
    id: ProcessId,
    start: bigint,
    end: bigint,
    address: bigint,
    signal: AbortSignal,
  ) {
    const range = new URLSearchParams({
      mapping_start: `0x${start.toString(16)}`,
      mapping_end: `0x${end.toString(16)}`,
      address: `0x${address.toString(16)}`,
    });
    return this.read<ProcessMemoryWindow>(
      `/api/processes/memory?${query(id, this.host)}&${range}`,
      { signal },
    );
  }
  stop() {
    this.active = false;
    this.startupGeneration++;
    this.closeSource();
  }
  resume(pathname: string, search: string) {
    this.active = true;
    if (this.target?.exited) return;
    if (this.requestedId) this.connect(this.requestedId);
    else void this.start(pathname, search);
  }
  async start(pathname: string, search: string) {
    this.active = true;
    const generation = ++this.startupGeneration;
    try {
      const { pid, startTime, host } = processRequest(pathname, search);
      this.host = host;
      const all = await this.read<ProcessSummary[]>(
        withHost("/api/processes", host),
      );
      if (!this.active || generation !== this.startupGeneration) return;
      const process = all.find((p) => p.identity.pid === pid);
      if (
        !process ||
        (startTime !== null && process.identity.start_time_ticks !== startTime)
      )
        throw new Error("Process exited or PID was reused");
      this.requestedId = process.identity;
      this.events.identity(this.requestedId);
      this.connect(this.requestedId);
    } catch (e) {
      if (this.active && generation === this.startupGeneration) {
        this.events.loading(false);
        this.events.error(e);
      }
    }
  }
}

if (import.meta.vitest) {
  const { test } = import.meta.vitest;
  test("process URL validation", async () => {
    const assert: typeof import("node:assert/strict") = (
      await import("node:assert/strict")
    ).default;
    assert.deepEqual(processRequest("/process/10", "?start_time_ticks=100"), {
      pid: 10,
      startTime: 100,
      host: null,
    });
    assert.deepEqual(
      processRequest("/process/10", "?start_time_ticks=100&host=node-b"),
      { pid: 10, startTime: 100, host: "node-b" },
    );
    for (const [path, search] of [
      ["/process/0", ""],
      ["/space", ""],
      ["/process/9007199254740992", ""],
      ["/process/10", "?start_time_ticks=-1"],
      ["/process/10", "?start_time_ticks=1&start_time_ticks=2"],
      ["/process/10", "?start_time_ticks=9007199254740992"],
    ])
      assert.throws(() => processRequest(path, search));
  });
}
