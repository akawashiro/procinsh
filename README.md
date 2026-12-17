# ProcInSh - Process in the Shell

ProcInSh (pronounced "proc-in-shell") is a web-based process inspector for Linux.
Like [Ghost in the Shell](https://en.wikipedia.org/wiki/Ghost_in_the_Shell), you can wander through process space with your ghost.

[Interactive demo](https://akawashiro.github.io/procinsh/main/demo/replay/space/?recording=chromium-ubuntu26&tour=1), [Blog post](https://akawashiro.com/articles/procinsh-en), [Discord](https://discord.gg/aQuNSczpw)

## Screenshots

<img src="./images/procinsh_movie.gif" alt="Animated tour of the Space view" width="800">

<img src="./images/procinsh_space.png" alt="Space view of Linux processes and their connections in the Chromium replay" width="800">

<img src="./images/procinsh_multi_host.png" alt="Space view with multiple connected hosts" width="800">

## Usage

Requires Linux x86-64 or AArch64. Both installation methods compile native code and require
Rust, a C compiler, clang with the BPF backend, bpftool, pkg-config, libelf and
zlib development files, and BTF information at `/sys/kernel/btf/vmlinux`.

Support on WSL2 is very limited, I recommend building procinsh from source rather than installing it from crates.io.

**ProcInSh exposes sensitive information, including process memory and environment variables. Restrict access to trusted users when sharing it beyond localhost.**

### Install from crates.io

Install [procinsh from crates.io](https://crates.io/crates/procinsh) and run it:

(Sorry, we assume you are using Ubuntu, please reinterpret not so)
```sh
sudo apt-get install --yes --no-install-recommends \
         build-essential clang llvm pkg-config libelf-dev zlib1g-dev libcap2-bin python3 \
         linux-tools-common linux-tools-generic
cargo install procinsh --locked
```

Cargo installs two executables. Grant inspection capabilities only to the
helper, then run the main executable as your ordinary user:

ProcInSh should work even if you drop some capability (for example, you may want not to pass `CAP_SYS_ADMIN` because it is very strong).
However, the appearance will be worse comparing to full capabilities.

```sh
sudo setcap \
  cap_sys_ptrace,cap_bpf,cap_perfmon,cap_dac_read_search,cap_sys_admin=ep \
  "$HOME/.cargo/bin/procinsh-privileged-helper"
"$HOME/.cargo/bin/procinsh" --listen 127.0.0.1:9090
```

Open [`/process/active`](http://127.0.0.1:9090/process/active) to inspect the local process that used the most CPU during a short sample.

### Multiple hosts

Run procinsh as an agent on each host and connect it to a hub with `--connect`.
In the hub's Space view, choose **All hosts (layers)** in the host picker to
see each host on its own layer.

```sh
# hub (its own web UI on 127.0.0.1:9090)
echo "$SHARED_SECRET" > ~/procinsh-token
procinsh --listen 127.0.0.1:9090 \
  --accept-agents 100.64.0.1:9190 --allow-non-loopback \
  --agent-token-file ~/procinsh-token

# each agent
procinsh --connect 100.64.0.1:9190 --host-name gpu-node-1 \
  --agent-token-file ~/procinsh-token
```

### Config file

Options can also be kept in a TOML file, read from
`$XDG_CONFIG_HOME/procinsh/config.toml` (usually
`~/.config/procinsh/config.toml`) when it exists, or from `--config PATH`.
Keys are the long option names; options given on the command line override the
file. The HTTP listen address defaults to `127.0.0.1:8080`. A relative
`agent-token-file` is resolved against the file's directory.

```toml
# the hub above
listen = "127.0.0.1:9090"
accept-agents = ["100.64.0.1:9190"]
allow-non-loopback = true
agent-token-file = "/home/me/procinsh-token"
```

### Reading the memory map

Each layer represents one mapping. Height shows its size on a log scale.
Choose **Depth** to switch between the resident fraction (default), PSS,
active pages, threads, sample rate and page offset. In **Page offset**, depth
grows with mapping size on a log scale. Addresses increase evenly from the
front to the back of each layer.
Select a mapping to see its history alongside a memory snapshot.

The last four seconds run from left to right. Bars mark instruction pointers,
loads and stores. Dots mark page faults. Active pages and threads count distinct
pages and threads seen in loads, stores or faults. Sample rate counts sampled
loads and stores per second. Choose **Last 4 s** to check coverage. Load and
store sampling needs supported AMD IBS or Intel PEBS events and is disabled
in privacy mode. RSS and swap changes show net differences between snapshots.

### Stack trace symbols

procinsh uses local debug files to show function names, source lines and inline
calls. For missing names it queries debuginfod in the background by default.
The server receives the module's build ID, which can identify the software
you run. Set `DEBUGINFOD_URLS` to choose servers. Otherwise procinsh uses the
distribution's `/etc/debuginfod/*.urls` files or `https://debuginfod.elfutils.org`
when none are installed.

Use `--no-debuginfod` or `no-debuginfod = true` in the config file to keep
symbol lookup local. Privacy mode also disables downloads. Set the option on
each agent that should stay offline.

### Privacy mode

For screen sharing, screenshots or recordings, start with `--privacy` (or
`privacy = true` in the config file). procinsh then does not read environment
variables or process memory (auxv strings, stacks, instruction bytes), and masks
secrets, IP addresses, user names, host names and machine IDs before anything
leaves the server. A masked value appears as a blurred block; the browser never
receives the original. Values are masked consistently within one run, so
different addresses stay different.

`--privacy-level` (1–4, default 3) chooses how much is masked: 1 credentials,
2 also personal data, 3 also network and device identifiers, 4 also URLs and
long numbers. On a hub, data from agents is masked again; run each agent with
`--privacy` too so that nothing leaves the agent unmasked. Cross-host links
are not matched by address in this mode.

### Self build on Linux

#### Ubuntu

Also requires Node.js 22.12 or newer with npm and Rust via rustup. The Rust version
and components are pinned in `rust-toolchain.toml`; rustup installs them
automatically when needed.

Clone this repository and run the following from its root:

```sh
sudo apt-get install --yes --no-install-recommends \
         build-essential clang llvm pkg-config libelf-dev zlib1g-dev libcap2-bin python3 \
         linux-tools-common linux-tools-generic
npm --prefix web ci
npm --prefix web run build
cargo build --release --locked
```

Then run:

```sh
sudo setcap \
  cap_sys_ptrace,cap_bpf,cap_perfmon,cap_dac_read_search,cap_sys_admin=ep \
  ./target/release/procinsh-privileged-helper
./target/release/procinsh --listen 127.0.0.1:9090
```

#### NixOS

With Rust installed via rustup, create `shell.nix` in the repository root:

```nix
{ pkgs ? import <nixpkgs> { } }:
pkgs.mkShell {
  packages = with pkgs; [ nodejs_22 clang llvm pkg-config elfutils zlib libcap bpftools gnumake ];
  hardeningDisable = [ "all" ];
}
```

Build the web assets and binary inside the Nix shell:

```sh
nix-shell --run 'npm --prefix web ci --no-audit --no-fund && npm --prefix web run build && cargo build --release --locked'
```

The binary links to libraries such as `libelf` in `/nix/store`. Create a GC root
to keep these dependencies from being removed by `nix-collect-garbage`:

```sh
nix-build shell.nix -A inputDerivation -o .nix-gcroot
```

Keep `.nix-gcroot` while using the binary. Then run:

```sh
sudo setcap \
  cap_sys_ptrace,cap_bpf,cap_perfmon,cap_dac_read_search,cap_sys_admin=ep \
  ./target/release/procinsh-privileged-helper
./target/release/procinsh --listen 127.0.0.1:9090
```

### Building on WSL2 (Ubuntu)

Ubuntu's `bpftool` wrapper may fail with `bpftool not found for kernel ...`
because the WSL2 kernel version differs from the Ubuntu tools package. Set
`BPFTOOL` to the packaged executable directly, bypassing the wrapper:

```sh
sudo apt-get update
sudo apt-get install --yes --no-install-recommends \
         build-essential clang llvm pkg-config libelf-dev zlib1g-dev libcap2-bin python3 \
         linux-tools-common linux-tools-generic
for tool in /usr/lib/linux-tools/*/bpftool; do
    if [ -x "$tool" ]; then
        export BPFTOOL="$tool"
        break
    fi
done
"${BPFTOOL:?No packaged bpftool found; install linux-tools-generic}" version
"$BPFTOOL" btf dump file /sys/kernel/btf/vmlinux format c >/tmp/procinsh-vmlinux.h
npm --prefix web ci
npm --prefix web run build
cargo build --release --locked
```

Then run:

```sh
sudo setcap \
  cap_sys_ptrace,cap_bpf,cap_perfmon,cap_dac_read_search,cap_sys_admin=ep \
  ./target/release/procinsh-privileged-helper
./target/release/procinsh --listen 127.0.0.1:9090
```

_Now, where shall I go? The process space is vast._
