<!-- After updating this file, run `npx doctoc DEVELOPMENT.md` from the repository root. -->

<!-- START doctoc generated TOC please keep comment here to allow auto update -->
<!-- DON'T EDIT THIS SECTION, INSTEAD RE-RUN doctoc TO UPDATE -->
**Table of Contents**  *generated with [DocToc](https://github.com/thlorenz/doctoc)*

- [ProcInSh Development Guide](#procinsh-development-guide)
  - [Build and runtime environment](#build-and-runtime-environment)
    - [Verification before publishing to crates.io](#verification-before-publishing-to-cratesio)
    - [Releases](#releases)
      - [Install release tools on Ubuntu 26.04](#install-release-tools-on-ubuntu-2604)
      - [Publish a release](#publish-a-release)
  - [Implementation structure](#implementation-structure)
    - [Frontend processing](#frontend-processing)
      - [Process details `/process/{pid}`](#process-details-processpid)
      - [SPACE `/` and `/space`](#space--and-space)
    - [HTTP API](#http-api)
      - [`GET /api/processes/events`](#get-apiprocessesevents)
      - [`GET /api/system/events`](#get-apisystemevents)
    - [Backend processing](#backend-processing)
      - [Analysis, caches, and session state](#analysis-caches-and-session-state)
      - [Hardware interpretation](#hardware-interpretation)
      - [Observation lifetimes](#observation-lifetimes)
      - [Multiple hosts (hub and agent)](#multiple-hosts-hub-and-agent)
      - [Privacy mode](#privacy-mode)
    - [IPC between backend and privileged helper](#ipc-between-backend-and-privileged-helper)
      - [Launch, protocol and lifetime](#launch-protocol-and-lifetime)
      - [Encoding and validation](#encoding-and-validation)
      - [Mapped-file acquisition](#mapped-file-acquisition)
    - [Privileged helper](#privileged-helper)
      - [FDs and peers](#fds-and-peers)
      - [RDMA queue pairs](#rdma-queue-pairs)
      - [Environment variables and auxiliary vectors](#environment-variables-and-auxiliary-vectors)
      - [Ptrace snapshots and live perf sampling](#ptrace-snapshots-and-live-perf-sampling)
      - [Hardware acquisition limits](#hardware-acquisition-limits)
      - [System-wide eBPF collection](#system-wide-ebpf-collection)
      - [Installation, upgrades and containers](#installation-upgrades-and-containers)
  - [SPACE recording and replay](#space-recording-and-replay)
    - [Recording JSON contract](#recording-json-contract)
    - [Static replay site and Cloudflare Pages size limit](#static-replay-site-and-cloudflare-pages-size-limit)
    - [Recording browser demos](#recording-browser-demos)
    - [Recording the Linux kernel build demo](#recording-the-linux-kernel-build-demo)
  - [Permissions](#permissions)
  - [Logging](#logging)
  - [Verification](#verification)
    - [Documentation builds](#documentation-builds)
    - [Browser tests](#browser-tests)
    - [Generating communication/IPC load with Chromium](#generating-communicationipc-load-with-chromium)
    - [Live sensor tests](#live-sensor-tests)
  - [API documentation](#api-documentation)
  - [Related links](#related-links)

<!-- END doctoc generated TOC please keep comment here to allow auto update -->

# ProcInSh Development Guide

This guide describes the implementation, behavior, APIs, and development and verification procedures. Run the commands below from the repository root.

## Build and runtime environment

The project uses Rust edition 2024 and rustup. `rust-toolchain.toml` pins the Rust version, rustfmt, and Clippy. Local development and CI use the same configuration; rustup installs the required toolchain automatically. To update Rust, edit this file and rerun formatting, Clippy, and tests. Building requires Node.js 22.12 or later, npm, a C compiler, `ar`, clang with a BPF backend, bpftool, pkg-config, libelf and zlib development files, and the running kernel's `/sys/kernel/btf/vmlinux`.

`build.rs` uses bpftool to generate `vmlinux.h` from BTF, then `libbpf-cargo` to build BPF objects for CPU/IPC, file I/O, and signals. Regular `cargo build` runs this step too, so these build dependencies are required even when the UI does not use BPF.

```sh
npm --prefix web ci
npm --prefix web run build
cargo build --locked
./scripts/dev_run.sh --listen 127.0.0.1:9090

# Release build
cargo build --release --locked
```

Open http://127.0.0.1:9090 in a browser. The web UI uses vanilla TypeScript in the separate `web/` project. `npm --prefix web run build` checks types, then uses Vite's multipage build to generate process and space HTML, CSS, and JavaScript in `web/dist/`. It bundles shared modules and Three.js from npm (revision 180), with hashed asset names. Generated files are not tracked in Git, and Cargo does not run npm automatically. If the generated files are missing, the Cargo build fails with preparation instructions.

### Verification before publishing to crates.io

The package includes generated `web/dist/**` through `include` in `Cargo.toml`. Integration tests and C fixtures in `tests/` are excluded; unit tests in `src/` are included as part of the source. Generated files are not tracked in Git. Before publishing, refresh them and verify that the package builds on its own:

```sh
npm --prefix web ci
npm --prefix web run build
python3 scripts/check_web_package.py
cargo publish --dry-run
```

`scripts/check_web_package.py` verifies that the crate contains all dist files, excludes `tests/`, and builds from an extracted crate without Git metadata while node/npm/npx are forced to fail. `cargo publish --dry-run` does not publish anything. `cargo install procinsh --locked` uses bundled JavaScript, so the installation machine needs no Node.js or npm. Rust and the native/BPF build dependencies are still required.

### Releases

#### Install release tools on Ubuntu 26.04

On an x86-64 Ubuntu 26.04 release machine, install the CLI, frontend, native build, and packaging tools.

```sh
sudo apt update
sudo apt install git gh curl python3 nodejs npm build-essential clang llvm \
  bpftool pkg-config libelf-dev zlib1g-dev zip
```

Use Node.js 22.12 or later. Install Rust and Cargo with rustup if needed. Run `cargo --version` from the checkout to select the toolchain pinned in `rust-toolchain.toml`. The running kernel must provide a readable `/sys/kernel/btf/vmlinux`. [Rust installation guide](https://rust-lang.org/install)

```sh
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
. "$HOME/.cargo/env"
cargo --version
test -r /sys/kernel/btf/vmlinux
```

Install the .NET 10 SDK to cross-build the Windows app. If it is already installed, check that `dotnet --list-sdks` lists a 10.0.x SDK. [Microsoft's Ubuntu .NET installation guide](https://learn.microsoft.com/en-us/dotnet/core/install/linux-ubuntu-install)

```sh
sudo apt install dotnet-sdk-10.0
dotnet --list-sdks
```

The Android build uses JDK 17–25, Android SDK Platform 36, and Build Tools 36.0.0. If `multiverse` is disabled, enable it with `sudo add-apt-repository multiverse` and refresh the package lists with `sudo apt update`. The installer packages download the SDK from Google during setup. The release script defaults to the Ubuntu package location, `/usr/lib/android-sdk`. If you installed the SDK elsewhere, set `ANDROID_HOME` to that directory before running the script. [Ubuntu's Android Build Tools package](https://packages.ubuntu.com/resolute/google-android-build-tools-36.0.0-installer)

```sh
sudo apt install openjdk-21-jdk-headless \
  google-android-platform-36-installer google-android-build-tools-36.0.0-installer
java --version
test -r /usr/lib/android-sdk/platforms/android-36/android.jar
test -x /usr/lib/android-sdk/build-tools/36.0.0/apksigner
```

Authenticate GitHub CLI and Cargo before running the release script. Use `gh auth login` if `gh auth status` reports that you are signed out. Use `cargo login --registry crates-io` to configure a crates.io publishing token if needed. [GitHub CLI authentication](https://docs.github.com/en/github-cli/github-cli/authenticating-with-github-cli) · [Cargo login](https://doc.rust-lang.org/cargo/commands/cargo-login.html)

#### Publish a release

From a checkout of this repository, run the command that matches the version bump.

```sh
./scripts/release.sh patch  # 0.1.13 -> 0.1.14
./scripts/release.sh minor  # 0.1.13 -> 0.2.0
./scripts/release.sh major  # 0.1.13 -> 1.0.0
```

The script builds and verifies the Android APK, Windows x64 ZIP, and KDE Plasma 6 ZIP from the merged release commit before publishing the crate. Gradle signs the Android APK with its local debug key. If that key changes, uninstall the previous app before installing the new APK.

The script verifies the crates.io publication, pushes the version tag, and creates a GitHub Release titled `v<version>` with the three wallpaper apps attached. The notes start with a link to that version on crates.io and direct download links for the apps, followed by the merged pull requests and a comparison link since `v<previous-version>`. If GitHub Release creation fails, the published crate, tag, release worktree, and app files are retained for manual inspection.

## Implementation structure

| Location | Responsibility |
|---|---|
| `src/http_server/` | Unprivileged HTTP, helper supervision, IPC client and SSE formatting |
| `src/privileged_helper/` | Privileged acquisition, collectors and IPC request dispatch |
| `src/ipc/` | Message schema and bounded transport shared by both executables |
| `web/src/` | TypeScript pages, SPACE, rendering models, and CSS (HTML entry points: `web/{process,space}/index.html`) |
| `tests/`, `web/tests/` | Rust integration tests, live sensors, C fixtures, Vitest and browser tests |

### Frontend processing

Vite bundles separate pages for process details and SPACE. Each owns its state and SSE connection. The [HTTP server](src/http_server/web.rs) embeds the built pages and assets. See [API documentation](#api-documentation) for module dependencies and [Verification](#verification) for tests.

#### Process details `/process/{pid}`

[Process startup](web/src/process/app.ts) connects the [observation stream](web/src/process/data.ts) to the memory tower, thread cards and stack. The page resolves PID and start time once and keeps that identity across page-cache restores. Navigation preserves the host.

The selected thread supplies the live PC. Selecting a caller pins the stack and asks the [frame inspector](web/src/process/frame-inspector.ts) for instructions at its return address. Changing frames or threads cancels pending reads. Exit, a new identity or a replaced mapping invalidates the selection. Exploring the tower leaves the pinned instructions intact. Frame 0, Live or Escape returns to the latest sample.

The [tower](web/src/process/tower.ts) orders mappings by address. Height and depth grow logarithmically with size. Picking and page plots share a linear address scale within each layer. The first activity opens the mapping with the most distinct load, store or fault pages. Until then the tower uses the PC or first mapping.

[Page history](web/src/process/page-history.ts) uses source timestamps and the browser's monotonic clock. The four-second window freezes on exit. A change in range, backing file, offset or permissions discards that mapping's history. RSS and Swap deltas compare consecutive `smaps` readings and cannot identify individual transfers.

The browser keeps up to 2,048 activity groups, 32,768 activity samples and 65,536 latest fault entries. Full and scene events can repeat a fault. The plot deduplicates these and shows at most 2,048 dots, retaining the open layer's history beyond that limit.

#### SPACE `/` and `/space`

[SPACE startup](web/src/space/app.ts) connects [SpaceDataStore](web/src/space/data.ts), [scene construction](web/src/space/scene.ts), selection and [rendering](web/src/space/renderer.ts). The store keeps plain coordinates and delegates [snapshot merging](web/src/space/snapshot-merge.ts) and layout. The scene owns Three.js resources. Rebuilds dispose geometry immediately but keep old materials until the next render so replacements can reuse shaders. Final disposal releases pending materials.

- **Structure** — Each host has its own sequence and baseline. A merge failure triggers immediate reconnection. A gap clears particles before the next full snapshot. [Process layout](web/src/space/process-layout.ts) groups leaf siblings and centers processes with more distinct verified local peers. Ordinary updates preserve positions and place new processes near parents. Rearrange recomputes the tree.
- **Resources** — [Network peers and files](web/src/space/resource-layout.ts) sit above and below processes respectively. File activity expires after 30 seconds or process exit, with limits of 32 files per process and 512 overall. [RDMA](web/src/space/rdma.ts) attaches queue pairs to processes or device plates. [Hardware](web/src/space/hardware.ts) places the PCIe tree beside the processes and groups open handles by process and device.
- **Activity** — CPU glow fades over 500 ms. IPC particles follow read/write direction when there is a unique peer. Otherwise only the source port glows. SPACE retains up to 256 signals with visible endpoints and shows at most 12 labels. Travel time is illustrative. Reduced motion shortens it and omits trails.
- **Rendering** — Labels use a separate 2D canvas. The renderer samples FPS roughly once per second. Three readings below 24 FPS reduce pixel ratio by 10%. Five at 45 FPS or higher restore it toward the initial ratio, capped at 1.5. The floor is 0.5 or the initial ratio if lower.
- **Lifecycle** — Hiding the page closes SSE, cancels retries and resets transient activity and FPS measurements. Redisplay reconnects. Connection errors retry after three seconds while visible. Callbacks from stale sources are ignored.

### HTTP API

A process identity in JSON is `{ "pid": 123, "start_time_ticks": 456 }`. Addresses are hexadecimal strings to preserve precision in JavaScript.

APIs operating on a target require its identity on every request. No prior selection or SSE connection is necessary. Below, “identity query” means the required `pid` and `start_time_ticks` parameters.

Every process and system API also takes an optional `host` parameter naming a remote host (see [Multiple hosts](#multiple-hosts-hub-and-agent)). Without it, or with the hub's own name, the request goes to this machine. An unknown host is 404, an offline host 503, and `host=all` outside `GET /api/system/events` 400.

| Method / path | Arguments | Return value |
|---|---|---|
| `GET /api/config` | None | Version, update interval `interval_ms`, history duration `history_seconds` |
| `GET /api/hosts` | None | `local` (this server's host name) and `hosts`: name, `local`, `status` (`{state: "online" \| "offline", since}`), machine_id, version, kernel, arch. The local host is first |
| `GET /api/processes` | None | List of process identities, names, users, CPU/RSS, and other information |
| `GET /api/processes/observation` | Identity query | On-demand process observation; CPU usage and per-second rates are null |
| `GET /api/processes/threads` | Identity query | Array of on-demand thread observations; CPU usage is null |
| `GET /api/processes/disassembly` | Identity query, `mapping_start`, `mapping_end`, `address` | The selected instruction and up to four instructions on each side |
| `GET /api/processes/maps` | Identity query | `process_id`, maps/smaps, rollup, capture time, capture error |
| `GET /api/processes/fds` | Identity query | FDs, candidate peers, shared owners, scan warnings |
| `GET /api/processes/environment` | Identity query | Environment variable names/values and retrieval information |
| `GET /api/processes/auxv` | Identity query | Auxiliary vector tags/values and resolved references |
| `GET /api/processes/events` | Identity query | SSE `observation`: target summary, latest observation, threads, history, maps, exit state |
| `GET /api/system/events` | Optional `host` | SSE `snapshot`, `activity`, `gap`: structure, CPU/IPC/file I/O/signal activity, delivery gaps. `host=all` merges every host |

Missing or malformed identity queries return 400. PID must be a positive integer. Single GET requests, including observation/threads/maps, return 410 when they detect target exit or PID reuse. Other observation failures generally return 422; blocking task failures return 500.

Disassembly requires a readable executable mapping. Supply the exact live mapping bounds and the selected instruction address as `0x`-prefixed virtual addresses. The helper checks the mapping and process identity before and after reading. A mapping change returns 409 and a mapping without read or execute permission returns 422.

The response identifies the selection with `process_id`, `address` and `architecture` (x86-64 or AArch64 when recognized). `instructions` starts at the selected address and contains up to five instructions. `previous_instructions` contains up to four contiguous instructions ending immediately before that address. Both arrays are in ascending address order. Each instruction contains `address`, `bytes` and `text`. The x86-64 decoder searches for a sequence ending at the selected boundary. Missing or incomplete preceding bytes do not affect forward decoding. `read_error` reports partial reads and `decode_error` reports unsupported architectures or interrupted decoding.

Instruction bytes can contain secrets. Responses use `Cache-Control: no-store`, and privacy mode on either hub or agent rejects requests before acquisition. Remote disassembly requires the agent's `process_disassembly` capability. Agents without it can still serve observations and the hub returns 501 for disassembly.

SSE keeps a connection open with `Content-Type: text/event-stream`, using `event:` for the event name and `data:` for JSON. Immediately after connecting, `GET /api/processes/events` sends `observation` and `GET /api/system/events` sends `snapshot`. Keep-alive messages are not data updates.

#### `GET /api/processes/events`

This endpoint sends SSE `observation` events. Supply an identity query such as `?pid=123&start_time_ticks=456`. The connection starts with an initial observation, then sends the entire target state below on each periodic observation (one second by default). Events include history and retained maps every time, rather than deltas. The entire event is never null.

The endpoint also sends `process_scene` about every 100 ms. Each event contains `process_id`, `captured_at` (source-host Unix milliseconds), `memory_activity` and `page_faults`. Slow clients may miss scene events. Full observations include the page-fault batch for their own interval. Per-thread perf events supply at most 1,024 distinct (TID, page, kind) fault entries per batch, each with a count and latest Unix timestamp in milliseconds. Older agents can omit `memory_activity` or the entire scene stream.

`memory_activity.samples` holds up to 512 distinct (TID, virtual page, kind) entries per interval. Each entry has `tid`, `page` (hex), `kind` (`pc`, `load`, `store`), `count` and `observed_at` (latest Unix ms). Counts measure samples. `threads`, `load_threads` and `store_threads` report the thread total and the number with each type of hardware event open. `lost` reports data-event ring losses, throttling or parse failures and samples dropped at the interval cap. No hardware coverage and a zero count have different meanings.

Each connection collects independently and retains the latest 60 seconds of history starting at connection time. Multiple tabs for the same process do not share observations or history. Reconnecting starts a new history. Detail SSE allows at most 32 connections; excess connections return 429 and new connections during shutdown return 503.

| Field | Contents |
|---|---|
| `summary` | `identity` (PID/start time), name, executable, command line, real/effective users, state, CPU usage, RSS, thread count |
| `observation` | Latest `timestamp`, `process_id`, `cpu_percent`, `rss_bytes`, `vms_bytes`, cumulative minor/major faults and context switches, cumulative read/write bytes in `io`, per-second increments in `rates`, `threads`, CPU number, nice, priority; null if unavailable |
| `observation.threads` | TID, name, state, CPU number/usage, priority, nice, scheduler, affinity, cumulative context switches |
| `live_samples`, `sampling_error` | Latest registers, stack, instructions, sample age, loss counts per TID, and sampler errors |
| `page_faults` | Per-page minor and major fault counts, latest observation times, losses, and count of threads with unavailable sensors |
| `history` | Array of `timestamp`, `cpu_percent`, `rss_bytes`, `vms_bytes` for the last 60 seconds |
| `maps` | Virtual memory region start/end, permissions, file offset, device/inode, path and optional `rss_bytes`, `pss_bytes`, `swap_bytes` |
| `maps_captured_at`, `maps_error` | Map capture time and error; time is null before capture, error is null when there is no error |
| `rollup` | Aggregated RSS, PSS, private bytes; null if unavailable |
| `exited`, `error` | Target exit flag and observation error; error is null when absent |

Times are milliseconds since the Unix epoch, memory sizes are bytes, and 100% CPU means one core. In `rates`, faults and context switches are counts/second; reads and writes are bytes/second. Initial CPU usage without a prior observation, uncomputable rates, and unavailable optional values are null, distinct from zero. `summary` describes the process when the connection starts; continuously updated values are in `observation`.

Maps are captured about every five seconds, so their capture time differs from the latest observation time. On target exit, the server sends a final state with `exited: true` and ends the stream. Registers, call stacks, and disassembly arrive in `live_samples`. FD details, environment variables, and auxv use separate APIs.

#### `GET /api/system/events`

This endpoint sends the SSE events below. `captured_at` is milliseconds since the Unix epoch; `window_ms` is the aggregation window in milliseconds.

The connection itself is a viewing session. At most 32 simultaneous connections are allowed; excess connections return 429 and new connections after application shutdown return 503.

| Event | Contents and timing |
|---|---|
| `snapshot` | Retained structure immediately after connection, structure updates separated by about a one-second wait, and resynchronization after delivery loss; apply as a full replacement or delta according to `kind` |
| `activity` | Activity aggregation about every second: `captured_at`, `window_ms`, `cpu`, `ipc`, `files`, `signals`, `status` |
| `gap` | `{dropped_frames: count}` when a subscriber falls behind, followed by the latest `snapshot`; lost activity is not resent |

A per-connection `SnapshotEncoder` converts `SystemSnapshot` from `system/snapshot.rs` to JSON. `ProcessSnapshot` represents a process; `FdEndpoint` a process FD endpoint; `FdRelation` a socket, pipe, or shared-ownership relationship; `RdmaRelation` an RDMA queue pair (QP); and `HardwareDevice`, `HardwarePath`, and `DeviceHandle` hardware information.

Top-level `snapshot` fields include `kind`, `sequence`, `captured_at`, `processes`, `warnings`, `inspected_processes`, `inspected_fds`, FD relations, RDMA data, and hardware data. `kind` is `full` or `delta`; `sequence` increases with each delivery within a connection. A `delta` includes the preceding `sequence` as `base_sequence`. Structure may be empty before the first collection.

The first update, resynchronization after a `gap`, and structure updates at least 60 seconds after the previous `full` send a `full` snapshot, replacing the entire structure including all maps and FD relations. Other updates use `delta`. Receivers check `base_sequence` against their retained structure's `sequence` before applying a delta. See SPACE's [mergeSnapshot](web/src/space/snapshot-merge.ts).

- `processes`: always includes every current process's `identity`, `parent_id`, name, real/effective users, `maps_epoch`, and `maps_error`. Remove identities absent from the list. `parent_id` is null if unknown; map retrieval failures include an error.
- Maps: `maps` replaces a process's maps; `maps_delta` applies `upsert` additions/updates and `remove` deletions keyed by start address. If both are omitted in a `delta`, retain maps and `maps_epoch` for the same process identity. New identities include `maps`.
- FD relations: `fd_relations` replaces all relations; `fd_relations_delta` applies `upsert` and `remove` keyed by connection ID. For both maps and FD relations, replacement is used when full JSON is smaller than a delta.
- Each FD relation: connection ID, endpoints `endpoint`/`peer`, label, socket information, `candidate`, `shared`. Endpoints contain process identity, FD, FD count, resource, kind, and access. `peer` is null without a local peer. `candidate` denotes a possible connection; `shared` denotes resource sharing, distinct from a uniquely identified communication peer.
- `socket`: protocol, state, local/remote addresses, network_peer, remote_hostname, remote_gid. Socket information and unavailable addresses/names may be null. `remote_gid` is the peer InfiniBand port's GID when the destination is an IPoIB neighbor in the collection thread's network namespace (same format as sysfs `gids/N`). The neighbor table is read with rtnetlink `RTM_GETNEIGH` only when an IPoIB interface and destination exist. IPoIB hardware addresses are 20 bytes; the final 16 bytes are the GID. `/proc/net/arp` is not used because it truncates the address. Expired neighbor entries and sockets in other network namespaces yield null.
- RDMA relations: `rdma_relations` replaces all relations; `rdma_relations_delta` applies `upsert` and `remove` keyed by ID, using replacement when the full JSON is smaller, like FD relations. `rdma_ports` is small and sent in full each time. Older servers omit both fields; receivers treat them as empty.
- Each RDMA relation: ID (`rdma:<device>/<port>:<qpn>`; a QP pair on one host joins both IDs with `/`), endpoints `endpoint`/`peer`, `remote_qpn`, `cm`, `remote_gid`, `remote_hostname`, and label. An endpoint has its owner `owner` (`{kind: "process", process_id}`, `{kind: "kernel", name}`, or `{kind: "unknown", pid}`), device, port, qpn, and `qp_type`/`state` (`{kind, code?}`; unknown kernel values keep `unknown` and their code). `peer` is set only when a connected QP on the same host is found. `cm` is the RDMA CM ID bound to the QP: ID, consumer `owner`, state, `port_space`, and `source`/`destination` addresses (`{kind: "inet", ip, port}`, `{kind: "ib", gid, service_id, pkey}`, or `{kind: "unknown", family}`).
- `rdma_ports`: device, port, link_layer, state, LID, GID (`gids/0`), and rate. Unassigned LIDs and GIDs are null.
- `warnings` and scan counts: warnings for unavailable data, truncated scans, and similar conditions, plus numbers of processes/FDs inspected.
- Hardware: `hardware_devices` and `hardware_paths` are small and sent in full each time. Handles use either full `device_handles` or `device_handles_delta` keyed by ID. Older servers omit these fields; receivers treat them as empty.
- Each `hardware_devices` entry: `address` (PCI address such as `0000:85:00.0`, or host bridge such as `pci0000:80`), `parent`, `role` (`host_bridge`, `root_port`, `switch_port`, `endpoint`), `kind` (`gpu`, `rdma`, `accelerator`, `nv_switch`; null for bridges), `label`, class/vendor_id/device_id as hexadecimal strings, driver, `numa_node`, `link` (`current`/`max` values of `{speed_gts, width}`), power_state/runtime_status, iommu_group, memory BAR `bars`, GPU `gpu` (vendor, model, uuid, NVIDIA device minor, DRM nodes), RDMA device `rdma`, and `netdevs`.
- Each `hardware_paths` entry: device pair `a`/`b`, `class` (`pix`, `pxb`, `phb`, `node`, `sys`, as in `nvidia-smi topo -m`), intermediate nodes `via`, and slowest negotiated link `bottleneck`.
- Each `device_handles` entry: ID, `process_id`, `device` (PCI address), `kind` (`nvidia`, `drm_render`, `drm_card`, `uverbs`, `umad`, `accel`), lowest FD number `fd`, and FD count `fd_count`.

Arrays in `activity` describe the current aggregation window, not the entire history.

| Field | Entry contents |
|---|---|
| `cpu` | `process_id`, `runtime_ns` (runtime in nanoseconds), `switches` (count), `running_threads` (count), `cpus` (running CPU numbers) |
| `ipc` | `process_id`, `resource`, `write`, `bytes`, `count`; true for send/write, false for receive/read; no payload |
| `files` | `process_id`, `file: {device: {major, minor}, inode, generation}`, `path`, `write`, `bytes`, `count`; inode is a decimal string, path is null if unavailable |
| `signals` | `timestamp_ns` (monotonic nanoseconds), `src_pid`, `dst_pid`, `signal` (number), `source_id`, `destination_id` (process identities including start times); observes `signal_generate`, not actual delivery or handler execution |
| `status` | `active`, CPU/IPC/files/signals sensor states, observation coverage descriptions, collection statistics such as `lost`, `files_lost`, `signals_lost`, `unresolved` |

Identifiers are structured. IPC activity and system snapshot FD `resource` values are `{kind: "pipe" | "socket", device: {major, minor}, inode: "…"}`; a memory map's `device` is `{major, minor}`. All inodes are decimal strings.

Socket protocol is `{kind: "tcp" | "udp", family: "ipv4" | "ipv6"}` or `{kind: "unix", socket_type: {kind, code?}}`; state is `{kind, code?}`. Unknown codes retain their numeric values. INET local/remote addresses are `{ip, port}`; UNIX paths use a separate `path`. FD access is `read`, `write`, `read_write`, or `unknown`; kind is `pipe`, `socket`, or `fifo`.

Thread scheduler is `{kind, code?}`; affinity is an array of inclusive `{start, end}` ranges, or null if unavailable.

Register mapping is `{pathname, readable, writable, executable, private}` or null; offset is a hexadecimal string or null; kind is the classification enum's snake_case name. Memory map permissions are booleans `readable`, `writable`, `executable`, and `private`, from which the UI constructs permission text.

Sensor status is `{state: "idle" | "observing"}` or `{state: "unavailable" | "error", message: "…"}`. Log levels are determined by the sensor state enum.

Activity arrays are empty when there is no matching activity or when a sensor is unavailable. An empty array alone does not establish that no activity occurred; also check sensor `state` values in `status` (observing, unavailable, error).

### Backend processing

[HTTP handlers](src/http_server/api.rs) validate queries and dispatch requests through [MonitorClient](src/http_server/client.rs). A bounded queue feeds the local IPC worker. [ObservationProcessor](src/http_server/processing.rs) interprets replies under a mutex before masking and serialization. For process listings, it computes CPU usage from consecutive `/proc` scans. The first reading is null.

#### Analysis, caches, and session state

Main first reads the ELF header and file identity. A previously cached identity
requires no further data transfer. Otherwise, main reads the program/section
headers and section-name table, then selects symbol and string tables, unwind
sections, build ID notes and DWARF. A sparse reader exposes only the selected
ranges, with a 64 MiB budget per image. Each reply must retain the same file
identity throughout acquisition. The parser limits expanded sections to 32 MiB
each and 64 MiB in total. Missing, oversized or unsupported DWARF leaves usable
symbols and unwind information intact. Only executable segments determine the
load bias of instruction mappings.

For frames without embedded debug information or a function name, main looks up
`/usr/lib/debug/.build-id/xx/rest.debug` using the module's GNU build ID. A local
miss can trigger an HTTP(S) `GET /buildid/<hex>/debuginfo` for a missing name.
The configured server prefix comes from `DEBUGINFOD_URLS` (an empty value disables
requests), then the distribution's `/etc/debuginfod/*.urls` files, with
`https://debuginfod.elfutils.org` as the default when neither is configured.
`--no-debuginfod` and `--privacy` disable the client. Each agent resolves its own
frames. Requests never follow redirects. A response must fit in 64 MiB and match
the mapped ELF's build ID, architecture, class and byte order. A companion can
supply symbols and DWARF. The mapped file remains the source of unwind rules.

Two local lookups and two downloads can run concurrently outside the observation
lock. Subsequent observations pick up the results without a mapping change.
The in-memory mapped ELF and debug file caches each retain up to 64 files and
budget 128 MiB for section bytes, names and tables. Failed lookups are cached for
five minutes. There is no on-disk download cache.

Main owns per-session rates, histories, CPU deltas and analysis caches. Closing an
observation releases that session's state. Mapping epochs travel with captured
stack/register samples so a retained sample uses its original mapping context.
Observation leases release abandoned helper collectors; lagged system subscribers
receive a current typed snapshot for resynchronization.

#### Hardware interpretation

The privileged helper acquires fixed read-only sysfs/procfs hardware attributes, directory entries and resolved links using [hardware_capture](src/privileged_helper/system/hardware_capture.rs). IPC carries these bounded raw values. The HTTP server interprets them entirely in memory using [analysis/hardware](src/http_server/analysis/hardware.rs) to identify GPUs, RDMA NICs, accelerators, NVSwitches, their upstream PCIe bridges and device holders. It never opens sysfs/procfs files.

- Discovery: upstream chains come from each device's real path under `/sys/bus/pci/devices`, such as `/sys/devices/pci0000:80/0000:80:03.4/0000:85:00.0`. Devices with `infiniband/` or class 0x0c06 are RDMA NICs; classes 0x0300/0x0302 are GPUs (excluding ASPEED/Matrox BMCs); class 0x12 denotes accelerators; NVIDIA class 0x0680 denotes NVSwitch. Only their upstream bridges are included.
- Attributes: reads class, vendor, device, driver, numa_node, `current/max_link_speed`, `current/max_link_width`, power_state, `power/runtime_status`, iommu_group, and BARs from `resource`. It does not open `config` or BAR resize files, which could trigger runtime resume. Link speeds are not read for runtime-suspended devices. NVIDIA GPU model, UUID, and device minor come from `/proc/driver/nvidia/gpus/<address>/information`; vendor libraries such as NVML are not used.
- Paths: device pairs are classified from common upstream nodes as in `nvidia-smi topo -m`. Different host bridges yield `node` on the same NUMA node or `sys` otherwise (unknown NUMA counts as the same node when only one NUMA node is online). A shared host bridge ancestor yields `phb`; traversing at most one PCIe switch (upstream port and its downstream ports) yields `pix`, otherwise `pxb`. The negotiated link with the lowest bandwidth after encoding across all hops is the `bottleneck`.
- Processes: FD scans record character device rdev and derive PCI address/type (`drm/renderD*`, `drm/card*`, `infiniband_verbs`, `infiniband_mad`, `accel`) from `/sys/dev/char/<major>:<minor>` symlink targets. `/dev/nvidiaN` has no sysfs node, so GPUs are matched using the `nvidia` major number in `/proc/devices` and device minor. Control devices such as `nvidiactl` are excluded. FDs with the same process, device, and type are grouped.
- Traffic: GPU/NIC DMA is not observed, so PCIe links have no particles.

#### Observation lifetimes

The response guard releases its viewing slot and closes the IPC session even if the stream is dropped unread. Both SSE endpoints send keep-alives every 10 seconds. Network failures can delay detection of disconnection indefinitely.

- Each process stream owns a helper thread and a watch channel. Slow readers see the latest observation. Cancellation takes effect after the current collection. Shutdown joins the collectors.
- System viewers share snapshot and activity workers. The first viewer starts collection. After the last one leaves, workers pause and release sensors on the next check. They remain available until shutdown. The snapshot worker waits about one second between scans. It limits global FD scans to four seconds and 100,000 FDs, mappings to 4,096 per PID and the graph to about 20,000 connections.

See [HTTP API](#http-api) for event contents, timing, viewer limits and recovery from delivery gaps.

#### Multiple hosts (hub and agent)

A hub accepts agent TCP links on `--accept-agents`. An agent links to a hub with `--connect` and answers the hub's requests with its own privileged helper. The hub forwards the same closed helper requests (`MonitorRequest`) it sends its own helper, so every process and system API works for a remote host with `host=<name>`, including observation sessions. Browsers connect only to the hub, under the same Origin and CSP rules.

- Frames ([wire.rs](src/http_server/hosts/wire.rs)): a `u32` big-endian length, one encoding byte (1 JSON, 2 gzip JSON for messages over 1 KiB), then a message: `hello` (protocol, host, machine_id, version, kernel, arch, token), `welcome`, `reject`, `request` (`id`, `MonitorRequest`), `response` (`id`, `WireResponse`), `ping`, `pong`. Messages are at most the helper response limit plus 64 KiB, compressed or not.
- Link: the agent sends `hello` first; the hub answers within 5 seconds with `welcome` or `reject` and a reason. Tokens are compared in constant time. Both sides ping every 10 seconds and close a link without messages for 30 seconds. Agents reconnect with exponential backoff from 1 to 30 seconds plus up to 20% jitter.
- Requests ([link.rs](src/http_server/hosts/link.rs), [connector.rs](src/http_server/hosts/connector.rs)): at most 64 requests per agent are in flight, each with the helper deadline plus 5 seconds. Responses may arrive out of order. The agent polls and closes only observation sessions the link started, never those of its own viewers, and closes them when the link ends. Agents collect only while the hub keeps their sessions open.
- Host names ([registry.rs](src/http_server/hosts/registry.rs)): names are unique. A reconnect from the same machine_id replaces the previous link. A name used by another online machine, the hub's own name, `all`, and more than 64 hosts are rejected. A disconnected host stays listed as offline for 10 minutes.
- Merged stream (`host=all`, [merged.rs](src/http_server/api/merged.rs)): `hosts` first (as `/api/hosts`, resent when hosts change), then each host's `snapshot`, `activity`, and `gap` with `"host"` added; each host has its own sequence and delta baseline. A host that comes online joins the stream. About once a second the hub matches connections between hosts and sends `links` when they change: `sockets` and `rdma` entries with `a` and `b` as `{host, relation}`; RDMA entries add `evidence: {gid, cm}`.
- Cross-host matching ([correlate.rs](src/http_server/hosts/correlate.rs)): an external TCP/UDP connection without a local peer matches when exactly one connection on another host has the reversed `(local, remote)` tuple. Loopback and unspecified addresses, and tuples duplicated by NAT or otherwise, stay unmatched. RDMA QPs match when connected QPs on two hosts have swapped QPNs and remote QPNs. A remote GID equal to the other end's port GID, or swapped CM addresses, is evidence; any contradicting address rejects the match. Without evidence, a swap matches only when it is unique among all hosts and both ports have the same link layer.
- Limits: the link is not encrypted. Non-loopback `--accept-agents` requires `--allow-non-loopback` and a token. Run hubs and agents only on a secure network; an agent trusts whichever hub answers at its `--connect` address.

#### Privacy mode

`--privacy` passes `--privacy` to the helper, which then refuses `/proc/PID/environ` and every `process_vm_readv` (auxv strings, ptrace stacks, instruction bytes) and requests no user stack from perf. In the unprivileged process, [privacy.rs](src/http_server/privacy.rs) masks each reply in `request_monitor_client`, after analysis and before HTTP or agent-link output, so SSE, REST, recordings and replies to a hub are covered by one path. Identifying fields (`ip` other than loopback/unspecified, `remote_hostname`, `gid`, `remote_gid`, `uuid`, `serial`) are replaced whole. Other strings are scanned by logblur-core at the configured level, with this machine's host name, machine/boot IDs and login users (UID ≥ 1000) preloaded; string arrays such as argv are scanned as one space-joined text so options and values in separate arguments are seen together. A match becomes `░` + 8 hex digits of SHA-256 over a random per-run key and the value + `░`. Results are cached by text. A privacy-enabled hub replaces remote host names and machine IDs before registering agents, using the same anonymous name for host lists, request routing, SSE labels and connection lifecycle tracking. A hub also masks agent replies; host names default to `host-<pseudonym>` and the advertised machine ID is a pseudonym. [privacy.ts](web/src/shared/privacy.ts) watches each page's DOM and wraps pseudonyms in blurred `.masked` spans.

### IPC between backend and privileged helper

The private local protocol connects the HTTP process to its helper. It is separate from the [hub/agent TCP protocol](#multiple-hosts-hub-and-agent).

#### Launch, protocol and lifetime

[Startup](src/http_server/launch.rs) closes inherited descriptors except stdio and clears main's effective, permitted, inheritable and ambient capabilities before starting threads. It resolves `procinsh-privileged-helper` beside `current_exe()` and requires a regular file. The invoking user and sibling binary are trusted. Both processes keep the caller's UID, GID and supplementary groups, including for root. They ignore `SUDO_UID` and `SUDO_GID` and disable dumps.

Main executes the helper with null stdin, inherited output, only `RUST_LOG` in the environment and a private socketpair endpoint at FD 3. The helper checks the parent's PID and real UID with `SO_PEERCRED`, sets `PDEATHSIG`, checks the parent again and reports its PID and capability mask. Main checks the child PID within five seconds. After helper startup, main sets `no_new_privs` before starting Tokio. Setting it earlier would suppress the helper's file capabilities. There is no public socket or descriptor passing.

Requests cover discovery, specific process resources, instruction windows, mapped ELF ranges and observation sessions. The helper verifies PID and start time before and after resource reads and validates pinned namespaces. Callers cannot supply paths, syscall numbers, acquisition limits or arbitrary memory ranges.

A single dispatcher and a 64-entry client queue bound concurrent work. Each kind of monitor admits 32 viewers. Dropping a session queues `Close`. Leases expire 15 seconds after the last poll, covering cancelled setup and full queues. Procfs maps/status text is capped at 16 MiB and inspection at 1,024 threads per process. Oversized targets report an error.

A missing or crashed helper leaves the UI and configuration available. Inspection returns 503 until main restarts. HTTP input cannot select or launch a replacement executable.

Normal shutdown closes IPC, cancels subscriptions, joins collectors and reaps
the helper; a 10-second parent guard bounds this. Parent death/disconnection
independently stops the helper. Process termination releases kernel tracing,
perf and BPF resources. Kernel calls/third-party parsers have no general hard
wall-clock bound; deadlines isolate HTTP and ptrace guards/process exit cleanup
remain essential.

#### Encoding and validation

A four-byte native-endian length prefixes each frame. Requests are limited to 1 KiB and replies to 1 GiB, including encoding allocation. The codec writes fields individually using native-endian numbers, explicit enum tags, length-prefixed UTF-8 strings and collections, and raw ELF bytes. Neither padding nor pointers cross IPC. Both executables are built together and do not negotiate versions.

Malformed or truncated frames and 30-second frame I/O or exchange timeouts close IPC. Oversized replies produce bounded errors.

#### Mapped-file acquisition

A mapped-file request selects a process identity, the start address of a current
executable mapping and up to 60 file ranges. It cannot select a pathname or an
arbitrary process-memory range. The helper pins and verifies a regular file against
the mapping's device/inode, checks the ranges against the file length, reads at
most 64 MiB per request, and rechecks the file metadata before replying.
The read limit applies to the selected ranges regardless of the backing file's
size. Descriptors remain inside the helper.

<a id="privileged-helper-boundary"></a>

### Privileged helper

The [helper](src/privileged_helper/root.rs) owns protected procfs, namespace, pidfd, perf, ptrace and BPF resources. It intersects acquired capabilities with DAC_READ_SEARCH, SYS_PTRACE, SYS_ADMIN, PERFMON and BPF, clears inheritable and ambient sets, and sets `no_new_privs`. Missing capabilities reduce coverage. Kernel and namespace policy still apply. Privilege separation does not authenticate HTTP. A compromised main can invoke any allowed helper operation.

[Process collection](src/privileged_helper/process.rs) reads account names from `/etc/passwd` and checks identity on each request. On-demand observations, threads and maps use independent procfs reads without stopping the target. Fields can reflect slightly different instants. Use SSE for rates and history.

[System collection](src/privileged_helper/system.rs) shares workers across viewers. The HTTP process interprets raw observations, resolves names, unwinds stacks and encodes per-viewer deltas. See [IPC](#ipc-between-backend-and-privileged-helper) for startup and lifetime guarantees.

#### FDs and peers

`GET /api/processes/fds` verifies identity and liveness, then collects pipe/FIFO/socket FDs, access direction, candidate peers, and owners sharing the same resource. UNIX domain socket peers are discovered with socket diagnostics. TCP/UDP candidates are found using information from the target process's network namespace. Shared owners and communication peers are distinct; no reads consume data. Scans are limited to three seconds, 100,000 FDs, and 8,192 matching FDs; results report truncation and similar conditions.

See [fds.rs](src/privileged_helper/process/fds.rs) for FD collection, candidate matching, and searches for processes/FDs owning candidates. UNIX domain socket peer inode retrieval is in [socket diagnostics](src/privileged_helper/process/sockets.rs).

Socket types are collected independently of peer identification and shown in SPACE connection details and the process FD API. Collection uses Netlink, RAW, and packet procfs tables as well as TCP, UDP, and UNIX tables. [SocketMetadataReader](src/privileged_helper/process/socket_metadata.rs) temporarily duplicates socket FDs with `pidfd_open`/`pidfd_getfd` and reads `SO_DOMAIN`, `SO_TYPE`, `SO_PROTOCOL`, `SO_ACCEPTCONN`, and `getpeername`. Type, listening status, and peer presence are handled separately. Successful direct observations are shared within each collection by device/inode. Process start times and socket device/inode are validated; pidfds are retained per process during a scan. Duplicated FDs are closed immediately. Collection does not send/receive data, alter socket settings, or stop targets. Pidfd duplication requires ptrace permission; on insufficient permission or unsupported kernels, types obtained through procfs are retained.

The process FD list shows known types even for unconnected sockets, such as `TCP`, `NETLINK KOBJECT_UEVENT`, or `VSOCK STREAM`. API protocols other than TCP, UDP, and UNIX use `kind: "other"` and Linux `family`, `socket_type`, and `protocol` numbers, retaining unrecognized values. The Netlink procfs table alone does not identify socket type, so `socket_type` is null in that case. Unknown connection state is `state: null`; neither state nor peer PID is inferred from type. A socket with unknown type appears as `Socket · Type unavailable` and is included in scan warnings.

FDs at both ends of system snapshot relations and entries in the process FD API return `connection_status`. For sockets this is `listening` (nonzero `SO_ACCEPTCONN`), `unconnected` (not listening and `getpeername` returns `ENOTCONN`), `peer_present` (successful peer query), or `unknown` (unavailable/unsupported); non-sockets use null. The existing `state` independently retains TCP/UNIX state. When direct observation is unknown, only positive evidence from an explicit table LISTEN, peer inode, or meaningful TCP/UDP peer address supplements it. Zero peer addresses, CLOSE, or UNIX state names alone do not establish an unconnected socket. `peer_present` includes unnamed UNIX sockets and Netlink default destinations; it does not identify a peer process.

SPACE excludes relations when either socket FD is `listening` or `unconnected`, including shared-FD lines. IPC events for excluded sockets produce neither particles nor source-port glow. Sockets remain excluded during connection establishment while peer queries return `ENOTCONN`; communication through `sendto`/`sendmsg` on unconnected UDP is also absent from SPACE. `unknown` and missing fields from older servers remain visible. APIs and received raw snapshots retain all FDs; state changes update selection, particles, and retained Netlink displays.

UNIX diagnostics use a network namespace FD opened after checking the target PID and start time. For a different namespace, a short-lived dedicated thread calls `setns(CLONE_NEWNET)`, creates a diagnostic Netlink socket, returns its FD to the caller, and exits. Requests and responses use the socket belonging to that namespace; HTTP and collection threads keep their own namespaces. SPACE groups discovered namespaces by device/inode and diagnoses each once per scan. The total diagnostic budget across namespaces is 500 ms. The process FD list uses the shorter of 750 ms and its overall three-second deadline. If diagnostics fail, existing procfs information is retained and warnings include the target PID and failure reason.

Switching network namespaces requires `CAP_SYS_ADMIN`. [dev_run.sh](scripts/dev_run.sh) also grants this capability. Only the helper receives capabilities; see the [deployment guide](#privileged-helper). The application does not modify sudoers or kernel settings.

#### RDMA queue pairs

The system snapshot uses [system/rdma](src/privileged_helper/system/rdma.rs) to read RDMA resources visible in the helper's network and PID namespaces.

- Gate: RDMA netlink is opened only when `/sys/class/infiniband` lists a device, so a host without RDMA never autoloads `ib_core`.
- Queue pairs and CM IDs: [nldev.rs](src/privileged_helper/system/rdma/nldev.rs) dumps devices (`RDMA_NLDEV_CMD_GET`), then queue pairs (`RES_QP_GET`) and connection manager IDs (`RES_CM_ID_GET`) per device index. Resources of processes outside the PID namespace are omitted by the kernel; kernel-owned resources are always reported with their kernel name. At most 4,096 QPs are kept per snapshot; a per-device failure becomes a warning while other devices are still reported.
- Ports: [ports.rs](src/privileged_helper/system/rdma/ports.rs) reads link layer, state, LID, `gids/0`, and rate under `ports/` of each device.
- Remote GIDs: an IB CM destination carries the remote port GID. For an IP destination, the IPoIB neighbor table is read once with the same [ipoib.rs](src/privileged_helper/system/ipoib.rs) dump used for sockets.
- Local pairs ([relations.rs](src/privileged_helper/system/rdma/relations.rs)): two connected QPs (RC, UC, XRC) whose QPN and remote QPN are swapped form one relation when the match is unique in both directions. QPNs are unique per device only, so QPs on different devices also need agreeing addresses: a remote GID equal to the other port's GID, or swapped CM addresses. Any contradicting address rejects the pair.
- Names: reverse DNS of the IP CM destination fills `remote_hostname` after collection, like socket destinations.
- Traffic: verbs data transfers bypass the kernel, so queue pairs carry no per-QP traffic observation or particles.

#### Environment variables and auxiliary vectors

The helper reads these resources on demand after checking process identity.

- [Environment](src/privileged_helper/process/env.rs) reads up to 1 MiB of `/proc/<pid>/environ`, usually the environment at exec. [Parsing](src/http_server/analysis/details.rs) splits NUL-delimited entries at the first `=`, preserving duplicate names, empty values and embedded `=` characters.
- [Auxv](src/privileged_helper/process/auxv.rs) uses the executable's ELF header to select 32- or 64-bit little-endian pairs. It reads up to 64 KiB of `/proc/<pid>/auxv` and resolves `AT_EXECFN`, `AT_PLATFORM` and `AT_BASE_PLATFORM` through `process_vm_readv` (4,096 bytes each). Unknown tags and unresolved numeric values survive.

#### Ptrace snapshots and live perf sampling

Thread snapshots support native little-endian 64-bit x86-64 and AArch64 processes. The HTTP process classifies the helper's acquired executable header before interpreting register or stack data. 32-bit compatibility processes are unsupported.

Process subscribers get a PC mark when a poll accepts a new CPU-clock or switch-out sample. Retained PCs and ptrace snapshots do not create marks. Outside privacy mode, the helper also checks [kernel PMU descriptions](src/privileged_helper/process/snapshot/perf/pmu.rs) for x86-64 data address events. It requests 500 samples per running second for AMD IBS Op with `swfilt`, or 250 per event for Intel PEBS `mem-loads` and `mem-stores`. The latter requires direct events on the CPU PMU. Hybrid and auxiliary-group events are unsupported. An unavailable PMU or event leaves software sampling in place.

The [perf reader](src/privileged_helper/process/snapshot/perf.rs) requests user-space events with virtual addresses and operation type. It checks the PID, TID, privilege level and load/store bits. The [collector](src/privileged_helper/process/snapshot/capture.rs) checks the address against its current mapping snapshot, rounds it down to the host page size and aggregates the result. New mappings may be missing until the next snapshot. The helper does not clear referenced or soft-dirty bits.

Before delivering the initial watch value, each SSE collector enumerates threads, opens ordinary perf events, then independently stops each TID with `PTRACE_SEIZE` → `PTRACE_INTERRUPT` → `waitpid(__WALL)`. It captures registers with `PTRACE_GETREGSET(NT_PRSTATUS)` and up to 16 KiB of stack from the sampled SP (bounded by the containing mapping) with `process_vm_readv`, then detaches on both success and failure. Initial/10-second ptrace captures and continuous perf share `RawSample`, unwinding, symbol resolution, and register classification. Ptrace CPU is null. In addition to the initial capture, ptrace recaptures all TIDs 10 seconds after capture completion, including TIDs receiving perf updates. Delays do not trigger catch-up captures; failures also wait 10 seconds before retrying. Unavailable TIDs retain their previous samples while perf monitoring continues. Periodic results are delivered on the regular observation cycle.

Each SSE collector opens a software CPU-clock event per TID with `perf_event_open(pid=tid, cpu=-1)`, following CPU migration. The initial interval is 10 ms of running user CPU time (about 100 Hz), with a 16,384-byte user stack dump. Transitions to waiting use an additional `PERF_COUNT_SW_CONTEXT_SWITCHES` event (period 1, stack dump 16,384 bytes). With `context_switch` and `sample_id_all` enabled, the following SWITCH_OUT record in the same ring is checked for TID, CPU, time, and PREEMPT flag to distinguish voluntary/preempted switches. Associations are discarded without a matching sample or on loss, throttle, or switch-in. The latest samples from both events are compared by monotonic time; only newer samples are accepted. TID/TIME/CPU/REGS_USER/STACK_USER are read from the ring buffer, retaining only the latest values. Rings are drained and thread additions/exits checked about every 50 ms. TID and start time detect reuse, and process identity is validated before and after capture.

x86-64 keeps its 24-slot `PERF_REG_X86_*` layout and exposes 18 registers in the sample API. AArch64 ptrace captures X0–X30, SP, PC and PSTATE; perf supplies `PERF_REG_ARM64_*` indices 0–32 (X0–X29, LR, SP and PC). Perf does not provide PSTATE, so the API returns 34 registers for ptrace snapshots and 33 for perf samples. The private IPC register value carries native values, flags availability and an optional code pointer-authentication mask; IPC and internal JSON decoding validate the native register count.

When available, `NT_ARM_PAC_MASK` identifies instruction-pointer authentication bits. The helper retains this metadata per thread for perf analysis, and TID reuse creates a new thread state. An unavailable mask does not fail register capture. The AArch64 unwinder starts with PC, SP, X29 and X30 and strips only bits identified by the kernel; it does not infer an address width or guess a mask.

Registers and stack come from the same perf sample or ptrace stop. Framehop unwinds up to 256 frames using only sampled PC/SP/FP (plus LR on AArch64) and captured bytes. Main retains module and rule caches, rebuilding them when executable mappings change. ELF retrieval uses helper-side device/inode validation and main-side caching, correcting load bias for PIE, non-PIE, and shared libraries. It reads `.eh_frame`/`.eh_frame_hdr` (a CFI index if the header is missing) and `.debug_frame`; when metadata is unavailable, framehop falls back to frame pointers. ELF files with `.debug_frame` prefer it to avoid application CFI being hidden by CRT-only `.eh_frame`. Symbol, source and inline-frame resolution runs after unwinding.

`unwind_stop` reports normal completion, the 256-frame limit, insufficient stack snapshot coverage, out-of-range addresses, failed module retrieval, or missing module metadata. The last two note fallback use. Even with a section present, missing/unsupported CFI for a particular PC can trigger framehop's internal fallback, which cannot be distinguished in that detail. Unwinding does not read additional live stack data or stop the target with ptrace. ELF acquisition is retried when the captured maps epoch changes; unwinder modules are rebuilt when executable mappings change.

Each `live_samples` entry reports TID, `sampled_at` (Unix ms), `sample_age_ms` (monotonic), CPU, `lost_samples`, registers, call stack, disassembly, `unwind_stop` and error. Sleeping threads retain their last user state between ptrace attempts. Thread samples are asynchronous. The API omits capture source and switch cause. Per-thread errors and collector-level `sampling_error` leave ordinary observations available.

The helper independently reads up to 120 preceding bytes within the same mapping. The server adds up to eight `previous_instructions` to the sampled disassembly. For both samples and pinned callers, the decoder keeps the final instructions of the longest continuous decode ending exactly at the selected address. On x86-64 the inferred instruction boundaries are estimates. Disassembly is best effort, reading after sampling from the sampled PC using `process_vm_readv`. From the PC the helper captures up to 256 bytes; the unprivileged HTTP process uses Capstone to decode up to 32 native x86-64 or AArch64 instructions. The build enables only the x86 and ARM64 engines and statically links the bundled C library. x86-64 uses Intel syntax; AArch64 requires aligned four-byte A64 instructions. The decoder uses runtime addresses for relative references and stops on invalid or unsupported bytes without skipping data. Capstone cannot reliably distinguish invalid x86 encodings from truncated instructions, so the diagnostic names both possibilities. Capture errors are retained alongside decode errors. JIT/self-modifying code bytes may not match the sampled PC's state.

PERF_RECORD_LOST, ring overruns, and invalid records count as loss. RAII releases FDs/mmap mappings on thread exit, target exit, SSE disconnection, and server shutdown. CAP_SYS_PTRACE and process_vm_readv are used for ptrace snapshots, auxv, and live disassembly.

Tests cover both decoders on either architecture. Native tests exercise ptrace, perf, blocked threads, shared libraries, omitted frame pointers and source resolution. See [Verification](#verification).

#### Hardware acquisition limits

Hardware acquisition reads fixed attribute names only, never PCI config space or
BAR memory, and caps raw records at 16 MiB, directory lists at 4096 entries and
individual text reads at 64 KiB. A truncated capture adds a snapshot warning.

#### System-wide eBPF collection

Each CO-RE program loads independently. Scheduler events aggregate in kernel maps. IPC, file and signal events use ring buffers.

| Sensor | Backend observations and limits | eBPF source |
|---|---|---|
| CPU | Aggregates runtime and running CPUs with `sched_switch` | [sched.bpf.c](src/privileged_helper/system/sched.bpf.c) |
| IPC | Observes pipe read/write and socket send/receive results; no payload reads or MSG_PEEK counts; excludes splice/sendfile, some io_uring, and workers without known attribution | [ipc.bpf.c](src/privileged_helper/system/ipc.bpf.c) |
| File I/O | Observes successful byte/count results of VFS read/write and vectored I/O, including page-cache access; excludes mmap, io_uring, splice/sendfile, and physical disk transfer volume | [files.bpf.c](src/privileged_helper/system/files.bpf.c) |
| Signals | `raw_tp/signal_generate` reports thread group leaders. A 256 KiB ring feeds up to 1,024 events per window. Overflow increments `signals_lost`. The server matches both start times against current processes. | [signals.bpf.c](src/privileged_helper/system/signals.bpf.c) |

File paths are captured at operation time; unavailable paths use identifiers such as device/inode. Unavailable BPF hooks produce per-sensor reasons in the status API and logs while collection of available information continues. Required kernel features and permissions vary by sensor.

#### Installation, upgrades and containers

Follow the [installation instructions](README.md#usage). Cargo installs both binaries together and grants no capabilities. Reapply `setcap` after rebuilding or replacing the helper. Remove any grants on main with `sudo setcap -r /path/to/old/procinsh`. For debug builds, `./scripts/dev_run.sh` runs `sudo -n setcap` on the helper and launches main.

Container images must include both executables. Grant required file capabilities
only to helper, with matching container bounding capabilities, BTF access and
security policy. Container `no-new-privileges` before exec prevents
file-capability acquisition; main sets its own restriction after helper startup.
Tests retain default seccomp/AppArmor, configure the built helper with `setcap`
inside Docker and directly execute the built main. Do not weaken kernel security
settings to enable inspection.

[Verification](#verification) covers IPC deadlines, cancellation, per-thread capabilities, descriptor ownership, executable separation and parent/helper crashes.

## SPACE recording and replay

On live `/space`, choose **Record**, continue observing, then choose **Stop & Download** to download one UTF-8 `.json` file. Recording stays in memory; nothing is uploaded or saved on the server. The initial full snapshot includes maps retained from earlier deltas.

Recordings can contain process arguments, usernames, paths, and IP addresses; review them before sharing. Each bundled demo covers 10 seconds. **Chromium** and **Firefox** show real browser activity in Ubuntu 26.04 VMs. Both open the same eight sites in [`scripts/browser_sites.txt`](scripts/browser_sites.txt). **Linux kernel build** shows actual clang compilation in a dedicated Ubuntu 26.04 QEMU/KVM guest.

A stream gap, reconnection, hidden tab, or page departure ends recording. The UI shows the reason and does not resume recording across gaps. Retained recordings can be saved with **Download recording** after redisplaying the tab. Navigating away or reloading with an unsaved recording triggers a browser confirmation. Memory is not persistent storage; save before closing the tab. Recording stops at 1 GiB and retains the completed portion. Local replay uses the same size limit; live display continues independently.

**Open recording** opens `/replay/space/`. Select or drop downloaded JSON or a `.json.gz` file compressed with standard gzip. The browser streams it through the File API without uploading. Input and decompressed data each have a 1 GiB limit; invalid gzip or recording data is rejected. Detection uses gzip magic bytes, so data already decompressed through HTTP `Content-Encoding: gzip` is not decompressed twice. Another file can be selected on the same page.

After loading, playback starts automatically with **Loop** enabled, including bundled demos opened by URL. Play/pause, timeline seeking, and speeds of 0.1×, 0.25×, 0.5×, 1×, and 2× share a virtual clock with SPACE activity animations. Rotation/panning/zooming work while paused. Hiding the tab pauses playback. Disable **Loop** to stop at the end; opening another recording re-enables looping. Process-detail links are disabled during replay.

### Recording JSON contract

Version 1 is a single JSON object with these fields:

- `format_version: 1`, `view_type: "space"`, ISO-formatted `started_at`.
- `duration_ms` and `end_reason`.
- `initial_snapshot`: a full `SystemSnapshot`, including complete process maps and FD relations; no earlier SSE messages are needed.
- `events`: chronologically ordered `{ at_ms, type, data }` entries. Times are milliseconds from recording start; equal-time entries preserve array order. `type` is `snapshot` (a full `SystemSnapshot` after merging deltas) or `activity` (`SpaceActivity`).

Payload types are in [api-types.ts](web/src/shared/api-types.ts); the shared runtime parser is in [recording.ts](web/src/space/recording.ts). Unknown versions, other view types, invalid nested values, out-of-order times, and times outside the recording duration are rejected before rendering. Local files and published recordings use the same parser and replay engine.

Playback, seeking, and looping end at the last event time, or zero for snapshot-only recordings. The timeline accepts fractional milliseconds and reaches the exact endpoint at its right edge. `duration_ms` retains actual elapsed recording time, potentially including time between the last event and recording stop. Seeking reconstructs state from the initial snapshot, keeping the format simple but potentially taking time for large recordings.

### Static replay site and Cloudflare Pages size limit

The replay site needs only Node.js 22.12 or later and npm to build:

```sh
npm --prefix web ci
npm --prefix web run build:replay
```

Publish **`web/dist-replay/`** as-is. Output includes `replay/space/index.html`, shared SPACE assets, and bundled `.json`/`.json.gz` recordings, excluding process details and live SPACE. Directory `index.html` files support direct navigation and reloads. `/replay/` is reserved for a future selection page. Replay makes no SSE connections or live API calls.

Choose a recording in the live SPACE or replay menu and press **Open demo** for automatic looping playback. The selector and URL allowlist share `bundledRecordings` in [session-controls.ts](web/src/space/session-controls.ts). When adding recordings to `web/replay-public/recordings/`, also add their IDs, labels, and asset paths there.

Open the Chromium demo at `/replay/space/?recording=chromium-ubuntu26` on the published site. `recording` is an allowlisted ID, not an arbitrary user-supplied fetch URL. Firefox uses `?recording=firefox-ubuntu26`. Embedded and static builds share bundled recordings. Synthetic data exists only in private test fixtures outside published assets.

For larger recordings, pass an absolute HTTPS URL in the separate `url` parameter. The viewer fetches the recording directly in the browser without credentials or a referrer. The host must allow CORS from the viewer origin, including on redirects. Use a public URL since it appears in browser history. Pass the unescaped source URL to `searchParams.set` so nested query parameters survive.

```js
const replay = new URL("https://akawashiro.github.io/procinsh/main/demo/replay/space/");
replay.searchParams.set("url", "https://example.org/recordings/build.json.gz");
console.log(replay.href);
```

Opening the link loads and validates the entire recording before playback. The local replay limits apply. If both parameters are present, `recording` wins. Choosing a bundled demo or local file cancels an outstanding remote fetch and removes `url`. If the host blocks browser access, download the recording and drop it onto the viewer.

To meet [Cloudflare Pages Free limits](https://developers.cloudflare.com/pages/platform/limits/), the build fails if any static asset, including a published demo, exceeds 25 MiB. No conversion into a split format or sidecar files is required.

For deployment under a path prefix, build with `PROCINSH_REPLAY_BASE=/prefix/ npm --prefix web run build:replay` and serve output under that prefix. Asset URLs and demo fetches follow the base path.

Regular `npm --prefix web run build` writes `web/dist/` for Rust embedding, providing live `/space` and `/replay/space/` as separate pages.

### Recording browser demos

VM scripts require a Linux x86-64 host with read/write access to `/dev/kvm`, QEMU (`qemu-system-x86`, `qemu-utils`), `cloud-image-utils`, curl, and Python 3. If necessary, add your user to `kvm` with `sudo usermod -aG kvm "$USER"` and log in again.

```sh
# The guest clones the current checkout's published commit.
# WORKLOAD is chromium (default) or firefox.
WORKLOAD=firefox VM_DIR=/tmp/space-demo scripts/recording-vm/run.sh prepare
VM_DIR=/tmp/space-demo scripts/recording-vm/run.sh run
```

The guest installs procinsh and the selected browser, then starts the collector and browser workload. Both browsers use the same Puppeteer WebDriver BiDi calls for tab creation, cache disabling, navigation, and reloads, with fresh profiles and the shared site list in `scripts/browser_sites.txt`.

Wait for `SPACE recording ready on guest port 10090` in `/tmp/space-demo/console.log`, then open `http://127.0.0.1:10090/space` and use **Record**/**Stop & Download**. Host and guest share port 10090. Set `HOST_PORT` during `prepare` to use a different port; `run` preserves it. `VM_CPUS`, `VM_MEMORY_MIB`, and `VM_DISK_GIB` configure VM resources.

To record automatically using the same browser interactions:

```sh
(cd web && WORKLOAD=firefox HOST_PORT=10090 RECORD_SECONDS=15 \
  RECORD_OUTPUT=/tmp/firefox-vm.json.gz node --import tsx scripts/capture-vm-recording.ts)
```

The host needs Chromium and `npm --prefix web ci`. `CHROMIUM` sets the executable path. The capture script saves gzip and verifies activity, file size, and replay. Compress manual downloads with `gzip -n -9 recording.json`. Copy demos to `web/replay-public/recordings/` and add entries in `web/src/space/session-controls.ts`.

Connect to the guest console with `VM_DIR=/tmp/space-demo python3 scripts/recording-vm/console.py` (Ctrl-] disconnects). Inspect the workload with `journalctl -u browser-demo`. The `browser-demo` systemd service accepts `TAB_COUNT`, `INTERVAL_SECONDS`, and `SITE_LIST`. Stop the VM with `VM_DIR=/tmp/space-demo scripts/recording-vm/run.sh stop` and wait for QEMU to exit before restarting.

### Recording the Linux kernel build demo

The kernel workload uses the same VM tools and browser recording features as browser workloads. `WORKLOAD` accepts `chromium` (default), `firefox`, or `kernel-build`. Kernel guests neither install browsers nor run browser workloads.

```sh
WORKLOAD=kernel-build VM_DIR=/tmp/kernel-demo HOST_PORT=10191 \
  scripts/recording-vm/run.sh prepare
VM_DIR=/tmp/kernel-demo scripts/recording-vm/run.sh run
# Wait for the ready message in /tmp/kernel-demo/console.log.
(cd web && WORKLOAD=kernel-build HOST_PORT=10191 \
  RECORD_OUTPUT=/tmp/linux-build-ubuntu26.json.gz \
  node --import tsx scripts/capture-vm-recording.ts)
```

The guest shallow-clones pinned tag `v7.0` of `torvalds/linux`. Following the [reference article](https://akawashiro.com/articles/linux-build-script), it sets `CC=clang`, applies `defconfig` then `kvm_guest.config`, and compiles with separate source/output trees and `max(1, nproc - 2)` parallel jobs. Source is in `/home/demo/linux`, output in `/home/demo/linux-build`. The guest kernel version does not select or override the build target. The built kernel is neither installed nor used to reboot the guest.

Defaults are four vCPUs, 8,192 MiB RAM, and a 40 GiB disk. The workload service starts after downloading/configuring source. Inspect the build from the serial console with `journalctl -u kernel-build-demo` or `/home/demo/kernel-build.log`.

The capture command waits for running clang processes and positive compiler CPU deltas in the live stream, then records 30 seconds by default. It verifies compiler CPU/file activity across all snapshots in the recording. Interrupted recordings are rejected; gzip replay is verified before saving. `RECORD_SECONDS` changes duration. Browser workloads default to 15 seconds.

Record during the initial build. For another clean recording, prepare a new VM with empty output. If JSON exceeds 128 MiB or gzip exceeds 25 MiB, reduce `VM_CPUS` in a fresh guest and record another 30 seconds.

Copy verified gzip to `web/replay-public/recordings/`. Bundled demo ID `linux-build-ubuntu26` is available through the demo menu, static site's landing page, and `/replay/space/?recording=linux-build-ubuntu26`. After capture, stop the disposable VM with `VM_DIR=/tmp/kernel-demo scripts/recording-vm/run.sh stop`.

The bundled recording compiles upstream Linux `v7.0` in an Ubuntu 26.04 guest with Ubuntu clang 21.1.8 and two parallel jobs. It contains 41 compiler identities with real CPU/file activity; the gzip asset is about 6 MiB.

Use the `ordinary`, `checks` and `browser` suites in [Verification](#verification) to check recordings and replay.

## Permissions

`process_vm_readv` is constrained by ownership, dumpable attributes, Yama, `CAP_SYS_PTRACE`, seccomp, and other restrictions. BPF additionally requires kernel support and observation permissions. The application does not automatically change permissions/kernel settings or run sudo.

ProcInSh binds one HTTP address. The default is `127.0.0.1:8080` for both CLI and TOML. Set `listen` to a string in TOML, or use a one-element array for compatibility. For IPv6 loopback, use `--listen '[::1]:9090'`. LAN addresses and wildcards require `--allow-non-loopback`.

For local access and tailnet HTTPS access, substitute your node's full MagicDNS name in both the startup command and the URL you open:

```sh
./scripts/dev_run.sh --listen 127.0.0.1:9090 \
  --public-origin https://node.tailnet.ts.net:9090
# In another terminal:
tailscale serve --https=9090 http://127.0.0.1:9090
```

Direct HTTP access exposes process memory and environment variables to anyone who can connect. Restrict direct bind and Serve access to trusted users. Serve terminates TLS and enforces tailnet access policy. ProcInSh validates Host, Origin, and Fetch Metadata and sets `Cache-Control: no-store`. Links from other sites can open top-level inspector pages at the configured public origin. API requests still require the inspector's origin.

## Logging

Logging uses `log` and `env_logger`, writing timestamps, levels, source file paths, and line numbers (for example, `src/privileged_helper/system/service.rs:123`) to stderr. Default level is `info`. `RUST_LOG` filters still use module names.

- `info`: startup/shutdown, observation start/stop, target exit, collection state/recovery.
- `warn`: observation failures, unavailable sensors; repeated identical states/errors are suppressed.
- `error`: fatal execution failures, worker failures, HTTP 5xx.
- `debug`: HTTP method/path/status/response-generation time, API error details, structure collection counts, SSE event emission. SSE logs API path/event name per connection; `/api/system/events` also logs `payload_bytes` (UTF-8 JSON body bytes, excluding SSE line framing and HTTP headers). Process observations include identity; delivery gaps include dropped counts. Payloads and keep-alives are not logged. Emission logs mean the server handed an event to the stream, not that a client finished receiving it.

```sh
RUST_LOG=debug ./scripts/dev_run.sh --listen 127.0.0.1:9090
RUST_LOG=info,procinsh_privileged_helper::privileged_helper::system=debug ./scripts/dev_run.sh --listen 127.0.0.1:9090
```

To filter only HTTP access logs, use `RUST_LOG=info,procinsh::http_server::middleware=debug`. Existing subsystem filters also apply to child modules.

`RUST_LOG=off` suppresses application logs. Access logs exclude queries, tokens, bodies, observed memory, and environment values. SSE response timing measures only the initial connection response.

## Verification

The host needs Linux x86-64 or AArch64, Docker Engine, and Docker daemon access from a regular account. Tests, test builds, and fixture preparation all run inside containers. Host-side Rust, Node.js, sudo, and setcap are unnecessary.

```sh
# Ordinary tests, formatting/static analysis, kernel/live sensor verification
bash scripts/docker_test.sh

# Individual suites
bash scripts/docker_test.sh ordinary
bash scripts/docker_test.sh checks
bash scripts/docker_test.sh kernel
bash scripts/docker_test.sh browser

# Select distribution and tests
bash scripts/docker_test.sh --distro fedora:44 ordinary
bash scripts/docker_test.sh rust live_threads_churn_sleep_and_exit --nocapture
bash scripts/docker_test.sh web src/space/process-layout.ts
```

On hosts restricting Docker bridge DNS or outbound traffic, `bash scripts/docker_test.sh --network host` uses host networking for builds and execution. The default is bridge networking without exposing test ports on the host.

Every suite installs web dependencies, checks types and builds the UI. Tests fail on missing permissions or kernel features. CI runs `ordinary` on Ubuntu 24.04, Ubuntu 26.04 and Fedora 44 using the runner's kernel and BTF.

| Suite | Coverage |
|---|---|
| `ordinary` | All Rust tests including perf, pidfd and network namespaces, Vitest, listen policy and Vite integration. HTTP tests use the production router with scripted IPC peers and real helpers. |
| `checks` | Formatting, Clippy, rustdoc links, TypeDoc, TypeScript dependency graphs and crate packaging without Node |
| `kernel` | [Live CPU, IPC, file and signal sensors](#live-sensor-tests) |
| `browser` | [Chromium tests](#browser-tests) for process details, SPACE and replay |
| `rust`, `web` | Pass selected filters to Cargo or Vitest. Frontend tests live in [web/tests](web/tests) and `import.meta.vitest` blocks in [web/src](web/src). |

The kernel needs BTF (`CONFIG_DEBUG_INFO_BTF=y` and `/sys/kernel/btf/vmlinux`), eBPF, perf, ptrace, network namespaces, pidfd_getfd, and the application's BPF hooks. Docker Desktop VM kernels, rootless Docker, user namespace remapping, and daemons with strong LSM restrictions may not provide the required access. `ordinary`, `kernel`, `rust`, and `browser` explicitly add `BPF`, `PERFMON`, `SYS_PTRACE`, `DAC_READ_SEARCH`, and `SYS_ADMIN`. These suites also raise the memlock limit for concurrent perf rings. Only `kernel` and `browser` use `--pid=host` to align BPF event PIDs with procfs PIDs. Every suite mounts kernel BTF read-only and retains Docker's default seccomp and AppArmor. Neither `--privileged` nor unrestricted profiles are used.

The checkout is mounted read-only and source copied to `/work` inside the container. Fixtures and web output operate on that copy. Rust build caches use per-distro Docker volumes named `procinsh-test-target-*`; dependencies use `procinsh-test-registry`. No root-owned output is written to the checkout. Suites for the same distro share build caches and must run sequentially. Caches survive container exit; remove them with `docker volume rm <volume-name>` when no longer needed.

TypeScript sources, tests, and configuration (`web/src/**/*.ts`, `web/tests/**/*.ts`, `web/*.ts`) use [Prettier](https://prettier.io/docs/install). The version is pinned in [package.json](web/package.json); [.prettierrc.json](web/.prettierrc.json) specifies standard formatting and LF line endings. [.prettierignore](web/.prettierignore) excludes generated files and node_modules. Local development and CI use the same check commands.

```sh
npm --prefix web run format
npm --prefix web run format:check
```

`format` rewrites files; `format:check` makes no changes and fails on formatting differences. Format TypeScript changes before committing.

C sources/headers, including BPF and test programs, follow `.clang-format`. clang-format is pinned to **21.1.8** in `requirements-format.txt`; local development and CI use the same `scripts/format_c.py`. The script checks the executable version and fails on mismatch.

```sh
python3 -m venv .venv-format
.venv-format/bin/python -m pip install -r requirements-format.txt
CLANG_FORMAT="$PWD/.venv-format/bin/clang-format" python3 scripts/format_c.py
CLANG_FORMAT="$PWD/.venv-format/bin/clang-format" python3 scripts/format_c.py --check
```

`--check` does not rewrite files and fails on formatting differences. It checks tracked and untracked `.c`/`.h` files, excluding ignored generated files such as `vmlinux.h`. Format C changes before committing. Updating clang-format combines changing the pinned version with reformatting all C files.

### Documentation builds

Documentation is published at [main](https://akawashiro.github.io/procinsh/main/)
and at `/procinsh/pr/<number>/` for open, same-repository pull requests, including
drafts. [The version index](https://akawashiro.github.io/procinsh/) lists published
versions. Each version contains rustdoc (including private items), TypeDoc and
Rust/TypeScript dependency graphs. Source links and the version heading identify
the exact commit; navigation stays within that version.

[Build documentation](.github/workflows/docs-build.yml) runs on main pushes and
PR creation/updates with read-only permissions. It checks out the resolved head
SHA. Manual dispatch accepts an optional positive PR number; empty means main.
This also builds PRs that predate the workflow, using build helpers from main.
Fork PRs are excluded. The main build includes the static SPACE replay at
`/procinsh/main/demo/`; PR documentation links to that shared main demo. Relative
replay assets support this deployment prefix.

[Publish documentation and replay demo](.github/workflows/docs.yml) runs trusted
main code after build completion or PR closure. It never executes PR code or
artifact scripts. Only this workflow receives Pages, snapshot-write and PR-comment
permissions. The `github-pages` environment remains restricted to main. Publication
is serialized; each run reconciles all current versions so concurrent builds do
not discard another PR. Artifact paths, regular-file types and the total
1,000,000,000-byte site limit are checked before deployment.

The generated `docs-site` branch stores `site/main/`, `site/pr/<number>/` and a
non-public `state.json`. It holds one snapshot commit, replaced with a lease to
avoid accumulating generated-file history. Only `site/` is uploaded to Pages.
Successful snapshots survive build-artifact expiry. A failed build retains the
previous preview and its commit label. PR closure removes that preview; stale
builds cannot restore it. One bot comment per PR reports the public URL, commit
and build/publication status. No private preview address is posted.

Legacy HTML documentation and demo entry points redirect to `/main/`, preserving
query parameters and fragments. The top-level index is the version selector.

To rebuild main or an older PR after these workflows are installed on main:

```bash
gh workflow run docs-build.yml --ref main
gh workflow run docs-build.yml --ref main -f pr=288
```

To reconcile existing artifacts or retry publication without rebuilding:

```bash
gh workflow run docs.yml --ref main
```

TypeScript docs use [typedoc.json](web/typedoc.json) to recursively expand `web/src/` as entry points. They cover exported types/functions in process, SPACE, and shared modules, excluding external library docs. Locally, run `npm --prefix web ci` then `npm --prefix web run docs` and open `target/doc/typescript/index.html`.

[module-dependencies.ts](web/scripts/module-dependencies.ts) uses the TypeScript compiler API to analyze imports/re-exports in `web/src/` and draws SVG dependency graphs with Graphviz. This includes type-only imports, `import("...")` type references, and string-literal dynamic imports. External packages, `web/tests/`, and test blocks inside `if (import.meta.vitest)` are excluded. Arrows point from consumers to dependencies; the overview groups by directories directly under the source root, and detail diagrams show files.

Install Graphviz's `dot` locally and run:

```sh
npm --prefix web run docs:architecture
```

Open generated output at `target/doc/typescript-architecture/index.html`.

### Browser tests

Docker images include native Chromium packages on Ubuntu and Fedora. `browser` verifies process details and SPACE inside containers. Browsers use temporary profiles and are cleaned up with test servers on exit. SPACE builds the test web fixture through [vite.browser-test.config.ts](web/vite.browser-test.config.ts), embeds it in the Cargo binary, then runs it. Generated files stay inside the container.

### Generating communication/IPC load with Chromium

`scripts/chromium_load.mjs` reloads Chromium tabs about every 10 seconds, bypassing cache. It requires Node.js 22.12 or later, Chromium, and `npm --prefix web ci`. By default, it opens the first 20 sites in `scripts/chromium_sites.txt`. Without a graphical session (`DISPLAY`/`WAYLAND_DISPLAY`), it runs headless.

```sh
node scripts/chromium_load.mjs

# 100 sites, 10-second interval
TAB_COUNT=100 INTERVAL_SECONDS=10 node scripts/chromium_load.mjs

# Specify Chromium executable and URL to observe
CHROMIUM=/usr/bin/chromium node scripts/chromium_load.mjs http://127.0.0.1:8080/

# Custom site list (one URL per line; ignore blank lines and lines starting with #)
SITE_LIST=/path/to/sites.txt TAB_COUNT=5 node scripts/chromium_load.mjs
```

`TAB_COUNT` ranges from 1 to 1,000; `INTERVAL_SECONDS` must be at least one second. The list repeats if there are more tabs than URLs. Loading times, redirects, and access restrictions vary by site; logged reload completion means a DevTools command succeeded, not that all content finished loading.

Chromium uses a separate temporary profile and loopback DevTools port; controller/Chromium PIDs are logged. Ctrl+C or SIGTERM to the controller stops Chromium and removes the profile. `PID_FILE=/path/to/load.pid` saves the controller PID and removes it on exit. Existing PID files are not overwritten.

Use tmux to keep running after an interactive session ends. Run from the repository root:

```sh
tmux new-session -d -s procinsh-load \
  "exec env PID_FILE=/tmp/procinsh-chromium-load.pid node '$PWD/scripts/chromium_load.mjs' >> /tmp/procinsh-chromium-load.log 2>&1"
tail -f /tmp/procinsh-chromium-load.log

# Stop load generation
kill -TERM "$(cat /tmp/procinsh-chromium-load.pid)"
```

### Live sensor tests

Inside the container, a temporary server and sensors start before fixtures are created. [space-live.py](tests/space-live.py), [space-files-live.py](tests/space-files-live.py), and [space-signals-live.py](tests/space-signals-live.py) verify CPU/IPC, file I/O, and signals once observation is ready. Unavailable sensors cause failure; the server stops and logs are printed on both success and failure.

C fixtures in `tests/targets/` cover computation, sleep, thread churn, memory allocation, recursion, mmap, IPC, and activity measurement. For manual observation:

```sh
tests/targets/bin/recursive --allow-inspector
```

`--allow-inspector` is a test-only option granting ptrace access to that fixture. It does not alter system-wide Yama settings.

## API documentation

Rust type names express responsibilities. Data and values describe their contents (`ProcessId`, `ProcessSummary`, `ProcessSnapshot`); types managing operations, state, or resources describe their roles (`ProcessMonitor`, `FileActivityCollector`, `PerfEventReader`, `PtraceGuard`). Helper methods alone do not determine this distinction, and types do not all require mechanical suffixes.

[API Documentation](https://akawashiro.github.io/procinsh/) links to the Rust API, [TypeScript API](https://akawashiro.github.io/procinsh/main/typescript/), [Rust dependency graph](https://akawashiro.github.io/procinsh/main/rust-architecture/), and [TypeScript dependency graph](https://akawashiro.github.io/procinsh/main/typescript-architecture/).
Each module root's `//!` documentation explains its responsibility and entry points used outside that module, including interfaces for parents and siblings as well as any external interfaces.
`//! # Interface` lists the types and functions the root exposes or re-exports in normal builds, including types, visibility, function signatures, and definition links. Update it whenever an entry point changes. Link to definitions of supporting types used in signatures where necessary.
Do not exhaustively copy child module internals, fields, enum variants, or test-only items. Document public type methods, JSON representation and fallback contracts, and ownership, locking, or ordering requirements at their definitions. Comments describe current behavior rather than change history.
This manual list compensates for the pinned rustdoc's inability to show restricted re-exports as façade interfaces in this module arrangement.
Name links open the defining rustdoc page, whose **Source** link opens the implementation.
CI treats `rustdoc::broken_intra_doc_links` as an error to catch broken links, but does not check that signatures written in comments match the code.

## Related links

- [Rust module dependencies](https://akawashiro.github.io/procinsh/main/rust-architecture/)
- [TypeScript module dependencies](https://akawashiro.github.io/procinsh/main/typescript-architecture/)
- [Rust doc](https://akawashiro.github.io/procinsh/main/procinsh/index.html)
