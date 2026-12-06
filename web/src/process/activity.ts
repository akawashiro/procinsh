import type {
  HistoryPoint,
  ProcessObservation,
  Target,
} from "../shared/api-types.js";

const windowMs = 60_000;
const maxSamples = 601;
const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function bytes(value: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${Number(value.toFixed(unit ? 1 : 0))} ${units[unit]}`;
}

type ActivitySample = HistoryPoint & { rates?: ProcessObservation["rates"] };
interface Series {
  label: string;
  color: string;
  value: (sample: ActivitySample) => number | null;
}
interface Metric {
  name: string;
  series: Series[];
  format: (value: number) => string;
  axis?: (value: number) => string;
  scaleStep: number;
  retained?: boolean;
}
const rate =
  (key: keyof ProcessObservation["rates"]) => (sample: ActivitySample) =>
    sample.rates?.[key] ?? null;
const count = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 1,
});
const storage = (value: number) => `${bytes(value)}/s`;
const frequency = (value: number) => `${count.format(value)}/s`;
const percent = (value: number) => `${value.toFixed(1)}%`;
const metrics: Metric[] = [
  {
    name: "CPU",
    series: [{ label: "", color: "#72efd2", value: (s) => s.cpu_percent }],
    format: percent,
    axis: (value) => `${value}%`,
    scaleStep: 100,
    retained: true,
  },
  {
    name: "Resident memory",
    series: [{ label: "", color: "#9bbdff", value: (s) => s.rss_bytes }],
    format: bytes,
    scaleStep: 1024,
    retained: true,
  },
  {
    name: "Storage I/O",
    series: [
      { label: "Read", color: "#72efd2", value: rate("read_bytes") },
      { label: "Write", color: "#f9bc80", value: rate("write_bytes") },
    ],
    format: storage,
    scaleStep: 1024,
  },
  {
    name: "Page faults",
    series: [
      { label: "Minor", color: "#9bbdff", value: rate("minor_faults") },
      { label: "Major", color: "#f9bc80", value: rate("major_faults") },
    ],
    format: frequency,
    scaleStep: 1,
  },
  {
    name: "Context switches",
    series: [
      {
        label: "Voluntary",
        color: "#72efd2",
        value: rate("voluntary_context_switches"),
      },
      {
        label: "Involuntary",
        color: "#cbb0fa",
        value: rate("nonvoluntary_context_switches"),
      },
    ],
    format: frequency,
    scaleStep: 1,
  },
];

interface PlotSample {
  sample: ActivitySample;
  segment: number;
}

function drawPlot(
  canvas: HTMLCanvasElement,
  metric: Metric,
  samples: PlotSample[],
  end: number,
) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const pixelRatio = Math.min(devicePixelRatio, 2);
  if (!width || !height) return null;
  const pixelWidth = Math.round(width * pixelRatio);
  const pixelHeight = Math.round(height * pixelRatio);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  context.clearRect(0, 0, width, height);
  const values = metric.series.map((series) =>
    samples.map(({ sample }) => series.value(sample)),
  );
  const hasValues = values.some((line) => line.some((value) => value != null));
  const peak = Math.max(0, ...values.flat().map((value) => value ?? 0));
  const max =
    metric.scaleStep *
    2 ** Math.ceil(Math.log2(Math.max(1, peak / metric.scaleStep)));
  const inset = 3;
  const plotWidth = Math.max(0, width - 2 * inset);
  const plotHeight = height - 2 * inset;
  context.strokeStyle = "#263742";
  context.lineWidth = 1;
  context.beginPath();
  for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
    const x = inset + fraction * plotWidth;
    context.moveTo(x, inset);
    context.lineTo(x, height - inset);
  }
  for (const fraction of [0, 0.5, 1]) {
    const y = inset + fraction * plotHeight;
    context.moveTo(inset, y);
    context.lineTo(width - inset, y);
  }
  context.stroke();

  // Draw the primary series last so an idle secondary series cannot cover it.
  for (let index = metric.series.length - 1; index >= 0; index--) {
    const { color } = metric.series[index];
    context.strokeStyle = color;
    context.fillStyle = color;
    context.lineWidth = 1.5;
    context.beginPath();
    let last: { x: number; y: number; segment: number } | null = null;
    const endpoints: { x: number; y: number }[] = [];
    values[index].forEach((value, sampleIndex) => {
      if (value == null) {
        if (last) endpoints.push(last);
        last = null;
        return;
      }
      const { sample, segment } = samples[sampleIndex];
      const x = inset + (1 - (end - sample.timestamp) / windowMs) * plotWidth;
      const y = inset + (1 - value / max) * plotHeight;
      if (last?.segment === segment) context.lineTo(x, y);
      else {
        if (last) endpoints.push(last);
        context.moveTo(x, y);
      }
      last = { x, y, segment };
    });
    if (last) endpoints.push(last);
    context.stroke();
    for (const { x, y } of endpoints) {
      context.beginPath();
      context.arc(x, y, 2.25, 0, 2 * Math.PI);
      context.fill();
    }
  }
  return hasValues ? max : null;
}

function createMetricView(metric: Metric) {
  const card = document.createElement("article");
  card.className = "activity-metric";
  const title = document.createElement("h3");
  title.textContent = metric.name;
  const values = document.createElement("div");
  values.className = "activity-values";
  const readings = metric.series.map(({ label, color }) => {
    const item = document.createElement("span");
    item.className = "activity-value";
    const reading = document.createElement("strong");
    reading.style.setProperty("--series-color", color);
    reading.textContent = "—";
    if (label) item.append(label, " ");
    item.append(reading);
    values.append(item);
    return reading;
  });
  const plot = document.createElement("div");
  plot.className = "activity-plot";
  plot.setAttribute("aria-hidden", "true");
  const canvas = document.createElement("canvas");
  const scale = document.createElement("div");
  scale.className = "activity-scale";
  const upper = document.createElement("span");
  const lower = document.createElement("span");
  scale.append(upper, lower);
  plot.append(canvas, scale);
  card.append(title, values, plot);
  return { card, canvas, readings, upper, lower, metric };
}

export function createProcessActivity(section: HTMLElement) {
  const container = section.querySelector(".activity-metrics")!;
  const time = section.querySelector("#activity-time")!;
  const views = metrics.map(createMetricView);
  container.append(...views.map(({ card }) => card));
  let observations: PlotSample[] = [];
  let history: PlotSample[] = [];
  let latest: ProcessObservation | null = null;
  let segment = 0;
  function draw() {
    for (const { canvas, metric, upper, lower } of views) {
      const samples = metric.retained ? history : observations;
      const max = drawPlot(canvas, metric, samples, latest?.timestamp ?? 0);
      upper.textContent =
        max === null ? "" : (metric.axis ?? metric.format)(max);
      lower.textContent = max === null ? "" : "0";
    }
  }
  const resize = new ResizeObserver(draw);
  for (const { canvas } of views) resize.observe(canvas);
  function refresh() {
    for (const { metric, readings } of views) {
      metric.series.forEach((series, index) => {
        const value = latest && series.value(latest);
        readings[index].textContent =
          value == null ? "—" : metric.format(value);
      });
    }
    draw();
  }
  return {
    reset() {
      observations = [];
      history = [];
      latest = null;
      segment = 0;
      time.textContent = "Waiting for measurements";
      refresh();
    },
    disconnect() {
      segment++;
      if (latest)
        time.textContent = `Last measured ${clock.format(latest.timestamp)}`;
    },
    update({ observation, history: retained, exited }: Target) {
      if (
        observation &&
        (!latest || observation.timestamp > latest.timestamp)
      ) {
        const end = observation.timestamp;
        latest = observation;
        const { cpu_percent, rss_bytes, vms_bytes, rates } = observation;
        observations.push({
          sample: { timestamp: end, cpu_percent, rss_bytes, vms_bytes, rates },
          segment,
        });
        const cutoff = end - windowMs;
        observations = observations
          .filter(({ sample }) => sample.timestamp >= cutoff)
          .slice(-maxSamples);
        history = retained
          .filter(({ timestamp }) => timestamp >= cutoff && timestamp < end)
          .map((sample) => ({ sample, segment: 0 }));
        history.push({ sample: observation, segment: 0 });
        refresh();
      }
      if (latest)
        time.textContent = `${exited ? "Last measured" : "Updated"} ${clock.format(latest.timestamp)}`;
    },
  };
}
