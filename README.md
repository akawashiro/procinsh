# ProcInSh - Process in the Shell

ProcInSh (pronounced "proc-in-shell") is a web-based process inspector for Linux.
Like [Ghost in the Shell](https://en.wikipedia.org/wiki/Ghost_in_the_Shell), you can wander through process space with your ghost.

[Interactive demo](https://akawashiro.github.io/procinsh/main/demo/replay/space/?recording=chromium-ubuntu26&tour=1), [Blog post](https://akawashiro.com/articles/procinsh-en), [Discord](https://discord.gg/aQuNSczpw)

## Screenshots

<img src="./images/procinsh_movie.gif" alt="Animated tour of the Space view" width="800">

<img src="./images/procinsh_space.png" alt="Space view of Linux processes and their connections in the Chromium replay" width="800">

<img src="./images/procinsh_process_active.png" alt="Process view of an active Python workload in an Ubuntu virtual machine" width="800">

<img src="./images/procinsh_multi_host.png" alt="Space view with multiple connected hosts" width="800">

## Usage

ProcInSh runs on Linux x86-64 and AArch64. Both installation methods need Rust, a C compiler, clang with BPF support, bpftool, pkg-config, libelf and zlib development files, and kernel BTF at `/sys/kernel/btf/vmlinux`. WSL2 support is limited. Use the [WSL2 source build](#wsl2-ubuntu) there.

**ProcInSh exposes sensitive information, including process memory and environment variables. Restrict access to trusted users when sharing it beyond localhost.**

### Ubuntu prerequisites

Install these packages for either installation method.

```sh
sudo apt-get install --yes --no-install-recommends \
         build-essential clang llvm pkg-config libelf-dev zlib1g-dev libcap2-bin python3 \
         linux-tools-common linux-tools-generic
```

### Install from crates.io

With [Rust](https://rustup.rs/) installed, build and run [procinsh](https://crates.io/crates/procinsh) as your ordinary user. Grant inspection capabilities only to the helper. Omitting a capability such as `CAP_SYS_ADMIN` limits what ProcInSh can display.

```sh
cargo install procinsh --locked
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

Each layer represents one mapping. Height and depth grow logarithmically
with its size. Select a layer or its label to see page activity on top.
Addresses increase evenly from front to back. The last four seconds run
from left to right, with the newest samples on the right.

Bars mark instruction pointers, loads and stores. Dots mark page faults.
Choose **Last 4 s** to check coverage. Load and store sampling needs AMD
IBS or Intel PEBS support and is disabled in privacy mode.

Select a caller in the stack to see instructions around its return address.
Opening a different layer keeps those instructions visible. Choose **Live**
or the top frame to follow the thread again.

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

Clone this repository and run the commands from its root. Install Rust via rustup and Node.js 22.12 or newer with npm. Rustup selects the pinned toolchain automatically.

#### Ubuntu

Install the [Ubuntu prerequisites](#ubuntu-prerequisites), then follow [Build and run](#build-and-run).

#### WSL2 (Ubuntu)

Install the [Ubuntu prerequisites](#ubuntu-prerequisites). If Ubuntu's bpftool wrapper cannot find a matching kernel package, select the packaged executable directly and check that it can read kernel BTF.

```sh
for tool in /usr/lib/linux-tools/*/bpftool; do
    if [ -x "$tool" ]; then
        export BPFTOOL="$tool"
        break
    fi
done
"${BPFTOOL:?No packaged bpftool found}" btf dump file /sys/kernel/btf/vmlinux format c >/dev/null
```

Continue with [Build and run](#build-and-run) in the same shell.

#### NixOS

With Rust installed via rustup, create `shell.nix` in the repository root:

```nix
{ pkgs ? import <nixpkgs> { } }:
pkgs.mkShell {
  packages = with pkgs; [ nodejs_22 clang llvm pkg-config elfutils zlib libcap bpftools gnumake ];
  hardeningDisable = [ "all" ];
}
```

Keep a GC root so `nix-collect-garbage` preserves linked libraries such as libelf. Enter the shell for the following build.

```sh
nix-build shell.nix -A inputDerivation -o .nix-gcroot
nix-shell
```

#### Build and run

```sh
npm --prefix web ci
npm --prefix web run build
cargo build --release --locked
sudo setcap \
  cap_sys_ptrace,cap_bpf,cap_perfmon,cap_dac_read_search,cap_sys_admin=ep \
  ./target/release/procinsh-privileged-helper
./target/release/procinsh --listen 127.0.0.1:9090
```

_Now, where shall I go? The process space is vast._
