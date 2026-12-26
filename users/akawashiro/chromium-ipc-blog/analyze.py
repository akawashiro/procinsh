import json
import os
import subprocess
import sys
from datetime import datetime
from pathlib import Path

from perfetto.trace_processor import TraceProcessor

os.umask(0o077)
work = Path(__file__).resolve().parent / "work"
run = work / "run"
trace = run / "trace.pb"
space = json.loads((run / "space.json").read_bytes())
started = datetime.fromisoformat(space["started_at"].replace("Z", "+00:00"))
for line in (run / "navigation.tsv").read_text().splitlines():
    ns, marker, position = line.split("\t")
    ms = (int(ns) - round(started.timestamp() * 1e9)) / 1e6
    if not 0 <= ms <= space["duration_ms"]:
        raise RuntimeError("Space 記録の範囲外です")
    print(marker, ms, position)

roles = {}
for line in (run / "pids.tsv").read_text().splitlines():
    pid, ticks, role = line.split("\t")
    roles[int(pid), int(ticks)] = role

with (run / "messages.txt").open("w") as log:
    subprocess.run([sys.executable, work / "src/tools/mojo_messages_log.py", trace],
                   stdout=log, check=True)

with TraceProcessor(trace=str(trace)) as tp:
    clock = next(iter(tp.query("""
        SELECT clock_value - ts AS offset_ns FROM clock_snapshot
        WHERE clock_id = 1 ORDER BY ts LIMIT 1
    """)), None)
    if clock is None:
        raise RuntimeError("REALTIME clock snapshot missing")
    origin = round(started.timestamp() * 1e9) - clock.offset_ns
    tp.query("INCLUDE PERFETTO MODULE slices.with_context")
    with (run / "flows.tsv").open("w") as out:
        for row in tp.query("""
            SELECT tx.ts AS sent, rx.ts AS received, tx.pid AS sender,
                   rx.pid AS receiver, rx.name AS method,
                   EXTRACT_ARG(rx.arg_set_id, 'chrome_mojo_event_info.payload_size') AS payload
            FROM flow
            JOIN thread_slice tx ON tx.id = flow.slice_out
            JOIN thread_slice rx ON rx.id = flow.slice_in
            WHERE tx.name = 'Send mojo message' AND rx.name GLOB 'Receive *'
              AND tx.pid != rx.pid
            ORDER BY tx.ts
        """):
            ms = (row.sent - origin) / 1e6
            if 0 <= ms <= space["duration_ms"]:
                delay = (row.received - row.sent) / 1e6
                print(f"{ms:.3f}", row.sender, row.receiver, row.method,
                      f"{delay:.3f}", row.payload, sep="\t", file=out)
    with (run / "events.tsv").open("w") as out:
        for row in tp.query("""
            SELECT ts, pid, category, name, arg_set_id FROM thread_slice
            WHERE (category GLOB '*mojom*' OR category GLOB '*toplevel*')
              AND (name GLOB 'Send *' OR name GLOB 'Call *' OR name GLOB 'Receive *')
            ORDER BY ts
        """):
            ms = (row.ts - origin) / 1e6
            if 0 <= ms <= space["duration_ms"]:
                print(f"{ms:.3f}", row.pid, row.category, row.name, row.arg_set_id,
                      sep="\t", file=out)
with (run / "peers.tsv").open("w") as out:
    for event in space["events"]:
        if event["type"] != "snapshot":
            continue
        for relation in event["data"]["fd_relations"]:
            if relation["candidate"] or not relation.get("peer"):
                continue
            endpoints = [relation["endpoint"], relation["peer"]]
            fields = []
            for endpoint in endpoints:
                proc = endpoint["process_id"]
                pid = proc["pid"]
                if (pid, proc["start_time_ticks"]) not in roles:
                    break
                fields.extend([pid, endpoint["fd"], endpoint["resource"]["inode"]])
            else:
                print(f"{event['at_ms']:.3f}", relation["label"], *fields,
                      sep="\t", file=out)

with (run / "ipc.tsv").open("w") as out:
    for event in space["events"]:
        if event["type"] != "activity":
            continue
        for item in event["data"].get("ipc", []):
            process = item["process_id"]
            pid = process["pid"]
            role = roles.get((pid, process["start_time_ticks"]))
            if role:
                resource = item["resource"]
                print(event["at_ms"], pid, role, resource["kind"], resource["inode"],
                      "write" if item["write"] else "read", item["bytes"], item["count"],
                      sep="\t", file=out)
for name in ("events.tsv", "ipc.tsv", "flows.tsv"):
    if not (run / name).stat().st_size:
        raise RuntimeError(f"{name} に対応する記録がありません")
