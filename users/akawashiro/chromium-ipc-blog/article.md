# Chromium の中のプロセス分離

Google Chrome や Firefox は、複数のプロセスを連携させてウェブブラウザを構成しています。
Google Chrome のもとになっている Chromium の各プロセスの役割は、公式ドキュメント [Multi-process Architecture](https://www.chromium.org/developers/design-documents/multi-process-architecture/) で解説されています。
この記事では、Chromium で YouTube にアクセスする場合を例に、各プロセスの役割を観察します。
実験には、[https://www.youtube.com/watch?v=MGt25mv4-2Q](https://www.youtube.com/watch?v=MGt25mv4-2Q)[^chrome-miku] を使います。

[^chrome-miku]: 「Google Chrome : Hatsune Miku (初音ミク)」です。
    自分はこの動画が好きなので実験のアクセス先によく使います。

[ProcInSh](https://github.com/akawashiro/procinsh) を使うとプロセス間の親子関係やプロセス間通信の様子を可視化することができます。
下の画像は、ProcInSh の Space で録画を開始してから 50 秒後の様子です。
一本の柱が Linux の一つのプロセスを表しています。
Chromium 本体からプロセスの親子関係をたどると、タブを一つだけ開いたこの時点で、本体を含めて 14 個のプロセスが動いていました。

![録画開始から 50 秒後の Chromium のプロセス群](overview.png)

## Chromium を起動してから YouTube の動画を再生するまで

柱の上に書いてあるプロセス名を見ると、どれも `chrome` です。
これではどのプロセスが何をしているのかよくわかりません。
そこで、柱を選択すると右側に表示される起動引数を見ながら、録画を最初から再生してみます。

### Chromium を起動する

![約 2 秒後、Python から起動した Chromium 本体を選択した様子](startup.png)

中央の白枠の `chrome`（PID 17333）が Chromium 本体です。
手前の `python` は Chromium を起動したプロセスです。
右側の起動引数の末尾に、最初に開くページの URL として `about:blank` が見えます。

### まだ空白のタブしか開いていないとき

![約 5.2 秒後、起動引数に --type=renderer がある PID 17592](empty-tab.png)

今度は別の `chrome`（PID 17592）を選択しました。
起動引数に `--type=renderer` とあります。
ウェブページの HTML を解釈したり、レイアウトを計算したりする Renderer です。
まだ空白のタブしか開いていないのに、同じ引数を持つプロセスがすでに 5 個ありました。

このうち、動画の再生中に音声を扱うプロセスと直接つながっていた Renderer は PID 17592 だけでした。
ここからはこのプロセスを追いかけてみます。

### YouTube を開く

録画開始から約 5.3 秒後に、Python スクリプトから Chromium に、空白のタブで冒頭の URL を開くように指示しました。

![約 6.3 秒後、Network Service を選択した様子](navigation.png)

中央の `chrome`（PID 17522）の起動引数に `--utility-sub-type=network.mojom.NetworkService` とあります。
HTTP やソケットを扱う [Network Service](https://chromium.googlesource.com/chromium/src/+/main/services/network/README.md) です。
Space の録画を調べると、このプロセスの UDP ソケットの通信先に、先ほどまでなかった `142.251.154.4:443`[^google-ip] が加わっていました。

[^google-ip]: [ARIN の登録情報](https://rdap.arin.net/registry/ip/142.251.154.4)によると、`142.251.154.4` を含むアドレス範囲 `142.250.0.0/15` は Google LLC に割り当てられています。

では、先ほどの Renderer はどうなったでしょうか。

[同じ時刻に PID 17592 を選択した画面](renderer.png)では、線が重なっていて通信相手を見分けるのが大変です。
そこで、Space の録画から Renderer と通信相手の計 5 プロセスを抜き出し、真上から見てみます。
柱には起動引数からわかった役割と PID を表示し、線は PID 17592 につながる Unix ドメインソケット（`UNIX STREAM`）だけを残しました。
YouTube を開く前後の 5 秒間を半分の速さで再生します。

![真上から見た Renderer と通信相手の変化、YouTube を開くと左上の Storage と右下の Network にも白い粒が行き交う](connections.gif)

上の中央にあるのが Renderer（PID 17592）です。
空白のタブを開いているときは、左下の Chromium 本体（Browser）と真下の GPU プロセスにつながっています。
上の表示が `about:blank` から `YouTube` に切り替わったあと、左上の Storage Service と右下の Network Service にも線が伸びます。

右下の線を見てください。
Renderer から Network Service に向かう白い粒と、逆向きに動く白い粒が見えます。
先ほど外部への通信が見えた Network Service と、Renderer が双方向にやり取りしています。

白い粒の動きはソケットの読み書きの向きを表しています。
Space は約 1 秒間の集計をもとに粒を描くので、粒の数を数えても読み書きの回数やバイト数はわかりません。
ここで、同じ録画の集計値を見てみます。
録画開始から 6.8 秒の時点で集計された約 1 秒間に、PID 17592 は Network Service につながるソケットに 23,920 バイト書き込み、202,688 バイト読み込んでいました。

### 再生ボタンを押す前に Audio Service が現れる

![約 7.4 秒後、Audio Service を選択した様子](audio.png)

録画を約 7.4 秒のところで止めると、起動引数に `--utility-sub-type=audio.mojom.AudioService` とあるプロセス（PID 17700）が見えます。
音声を扱う Audio Service です。
ここで、関係するプロセスだけを抜き出して親子関係と通信相手を比べてみます。
実線の矢印は親から子へ、点線は PID 17592 のソケットの接続先を表しています。

```mermaid
flowchart TD
    B["Chromium 本体 17333"] --> Z1["zygote 17483"]
    Z1 --> G["GPU 17520"]
    B --> Z2["zygote 17484"]
    Z2 --> Z3["zygote 17486"]
    Z3 --> R["Renderer 17592"]
    Z3 --> S["Storage Service 17525"]
    B --> N["Network Service 17522"]
    B --> A["Audio Service 17700"]
    R -.- B
    R -.- G
    R -.- N
    R -.- S
    R -.- A
```

Renderer の親は `--type=zygote` で起動した PID 17486 で、Audio Service の親は Chromium 本体です。
親の異なる二つのプロセスが直接つながっています。

プレーヤーを調べると、録画開始から 7.7 秒の時点では一時停止中で、再生位置は 0 秒でした。
このとき、Renderer と Audio Service はもう通信していたのでしょうか。

二つのプロセスの間には Unix ドメインソケットが 2 組ありました。
先ほどと同じように真上から見てみます。
上段は Renderer 側のファイルディスクリプター（FD）が 41 のソケット、下段は FD 42 のソケットです。
どちらも左が Renderer、右が Audio Service です。

![再生ボタンを押す前の Renderer と Audio Service の通信、上段の FD 41 では白い粒の往復が続き、下段の FD 42 では途切れる](audio-fds.gif)

最初は上下とも白い粒が両方向に動きます。
しばらくすると、下段の粒は見えなくなりますが、上段では何度も行き交っています。
まだ再生ボタンを押していません。

各段の下に、Space が直近の約 1 秒間に集計した Renderer 側の書き込み（`WRITE`）と読み込み（`READ`）の回数とバイト数を表示しました。
録画開始から 7.84 秒の集計を見ると、下段の FD 42 では 1 回で 104 バイト書き込み、1 回で 64 バイト読み込んでいます。
上段の FD 41 では、読み書きともに 44 回で 176 バイトです。
1 回あたり平均 4 バイトのやり取りが、再生前から繰り返されています。

### 動画を再生する

録画開始から約 11.6 秒後に、Python スクリプトが再生ボタンを押しました。
12.6 秒の時点で再生位置は約 1 秒まで進み、動画のフレーム数は 35 になりました。

![約 12.7 秒後、動画再生中の GPU プロセスを選択した様子](playback.png)

白枠の `chrome`（PID 17520）の起動引数には `--type=gpu-process` とあります。
空白のタブのときから Renderer とつながっていた、描画を担当する GPU プロセスです。

今度は、再生ボタンを押す少し前まで録画を巻き戻します。
上段は Renderer と GPU プロセスをつなぐソケット（Renderer 側の FD 28）、下段は先ほど白い粒の往復が続いていた Audio Service とのソケット（FD 41）です。

![再生ボタンを押す前後の Renderer の通信、上段は GPU プロセスとのやり取り、下段は Audio Service とのやり取り](playback-fds.gif)

`Before click` から `After click` に切り替わる前後で、各段の `WRITE` を見比べてみてください。
上段では、10.77 秒の集計で 71 回、629,152 バイトだった書き込みが、13.81 秒の集計では 97 回、2,305,928 バイトに増えました。
この二つの区間で比べると、書き込んだ量は 3 倍以上です。

一方、下段ではどちらも 47 回で 188 バイトです。
動画を再生しても、Audio Service への書き込みは 1 回あたり平均 4 バイトのままでした。
これだけでどうやって音声を送っているのでしょうか。

Chromium の [audio_data_pipe.mojom](https://chromium.googlesource.com/chromium/src/+/refs/tags/159.0.8154.112/media/mojo/mojom/audio_data_pipe.mojom#9) に、音声を再生するときの仕組みが説明されています。
音声データを要求する側が、ソケットに 32 ビットの通し番号を書き込みます。
相手は共有メモリに音声データを書き終えると、同じ番号をソケットに書き戻します。

32 ビットはちょうど 4 バイトです。
Space で観察した読み書きの大きさは、この説明と合います。
ソケットを流れた値までは記録していないので、実際にこの番号をやり取りしたかどうかはわかりません。

今回おもしろかったのは、再生ボタンを押す前から、この短いやり取りが繰り返されていたことです。
プレーヤーの再生位置が 0 秒のままでも、Renderer と Audio Service はすでに双方向に通信していました。

## 付録　実験環境と録画方法

### Chromium のプロセスを観察する準備

Ubuntu 26.04.1 の KVM ゲストで Chromium 159.0.8154.112 と ProcInSh を動かしました。
ゲストの Chromium で YouTube を開き、ホストの Google Chrome で ProcInSh の Space を操作します。

以下のスクリプトはホストの同じディレクトリに保存し、そこから実行します。
ゲストでコマンドを実行するときは `./exec_on_guest.sh` を使います。

### Ubuntu 26.04 のホストを準備する

KVM が有効な x86-64 マシンで実験します。
ホストには Google Chrome（`/usr/bin/google-chrome`）も入れておきます。

```sh
sudo apt update
sudo apt install qemu-system-x86 qemu-utils cloud-image-utils ubuntu-keyring \
  openssh-client curl python3-venv
```

実験ごとに 4 vCPU、メモリ 6 GiB、仮想ディスク 32 GiB の VM を作ります。

### Ubuntu 26.04 の仮想マシンを起動する（create_vm.sh と exec_on_guest.sh）

`create_vm.sh` は Ubuntu のクラウドイメージから仮想ディスクを作り、SSH 公開鍵を cloud-init に渡します。
`work/chromium-vm` に `guest.qcow2`、`key`、`vm.pid` のいずれかが残っていると処理を停止します。
`base.img` があれば再利用します。

```sh
#!/bin/bash
# create_vm.sh
set -eu
cd "$(dirname "$0")"
umask 077
mkdir -p work/chromium-vm
cd work/chromium-vm
if [ -e guest.qcow2 ] || [ -e key ] || [ -e vm.pid ]; then
    echo "Run destroy_vm.sh before creating another VM" >&2
    exit 1
fi
url=https://cloud-images.ubuntu.com/releases/26.04/release
if [ ! -f base.img ]; then
    curl -fLO "$url/SHA256SUMS"
    curl -fLO "$url/SHA256SUMS.gpg"
    gpgv --keyring /usr/share/keyrings/ubuntu-cloudimage-keyring.gpg SHA256SUMS.gpg SHA256SUMS
    curl -fL "$url/ubuntu-26.04-server-cloudimg-amd64.img" -o base.img.part
    awk '/ubuntu-26.04-server-cloudimg-amd64.img$/ {print $1," base.img.part"}' SHA256SUMS | sha256sum -c
    mv base.img.part base.img
fi
ssh-keygen -t ed25519 -N '' -f key
echo 'instance-id: chromium426' >meta-data
cat >user-data <<CLOUD
#cloud-config
ssh_authorized_keys:
  - $(cat key.pub)
CLOUD
cloud-localds seed.img user-data meta-data
qemu-img create -f qcow2 -b base.img -F qcow2 guest.qcow2 32G
qemu-system-x86_64 -enable-kvm -cpu host -smp 4 -m 6G \
    -drive file=guest.qcow2,if=virtio,format=qcow2,discard=unmap \
    -drive file=seed.img,if=virtio,format=raw,readonly=on \
    -nic user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:22426-:22 \
    -display none -serial file:console.log -monitor none -daemonize -pidfile vm.pid
cd ../..
until ./exec_on_guest.sh true 2>/dev/null; do
    echo "Waiting for SSH..."
    sleep 2
done
echo "VM launched. SSH is ready."
```

ホストの 22426 番ポートをゲストの SSH ポートに転送しています。
次の `exec_on_guest.sh` を使うと、たとえば `./exec_on_guest.sh uname -r` でゲストのカーネルのバージョンを確認できます。

```sh
#!/bin/bash
# exec_on_guest.sh
set -eu
cd "$(dirname "$0")/work/chromium-vm"
exec ssh -i ./key -o IdentitiesOnly=yes -o UserKnownHostsFile=./known_hosts \
  -o StrictHostKeyChecking=accept-new -p 22426 ubuntu@127.0.0.1 "$@"
```

```sh
chmod +x exec_on_guest.sh
bash create_vm.sh
```

起動ログは `work/chromium-vm/console.log` に出力されます。

### ゲストに ProcInSh と Chromium を入れる（install.sh）

Ubuntu 26.04 で [`chromium-browser`](https://packages.ubuntu.com/resolute/chromium-browser) を apt でインストールすると、Snap 版の Chromium が入ります。

```sh
#!/bin/bash
# install.sh
set -eu
cd "$(dirname "$0")"
./exec_on_guest.sh 'set -e
cloud-init status --wait
sudo sed -i "s|http://|https://|g" /etc/apt/sources.list.d/ubuntu.sources
sudo apt-get update --error-on=any
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
  xvfb libcap2-bin curl python3-venv build-essential clang llvm pkg-config \
  libelf-dev zlib1g-dev bpftool rustup git nodejs npm
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y chromium-browser xdg-utils
rustup set profile minimal
rustup default 1.98.1
src=$(mktemp -d)
trap "rm -rf -- $src" EXIT
git clone --depth 1 --branch main https://github.com/akawashiro/procinsh.git "$src"
cd "$src"
npm --prefix web ci
npm --prefix web run build
cargo install --path . --locked --force
cd "$HOME"
sudo setcap cap_sys_ptrace,cap_bpf,cap_perfmon,cap_dac_read_search,cap_sys_admin=ep \
  "$HOME/.cargo/bin/procinsh-privileged-helper"
python3 -m venv env
env/bin/pip install playwright
chromium-browser --version'
```

```sh
bash install.sh
```

### Xvfb と ProcInSh を起動する（space.sh）

仮想ディスプレイ `:42` と ProcInSh を起動し、SSH でホストの 9426 番ポートをゲストに転送します。

```sh
#!/bin/bash
# space.sh
set -eu
cd "$(dirname "$0")"
./exec_on_guest.sh 'set -e
sudo systemd-run --unit=ipc-display --uid=ubuntu /usr/bin/Xvfb :42 -screen 0 1440x900x24 -nolisten tcp
sudo systemd-run --unit=ipc-space --uid=ubuntu --working-directory=/home/ubuntu "$HOME/.cargo/bin/procinsh" --listen 127.0.0.1:9426'
ssh -fNT -i work/chromium-vm/key -o IdentitiesOnly=yes \
  -o UserKnownHostsFile=work/chromium-vm/known_hosts -o StrictHostKeyChecking=accept-new \
  -o ExitOnForwardFailure=yes -L 127.0.0.1:9426:127.0.0.1:9426 \
  -p 22426 ubuntu@127.0.0.1
```

```sh
bash space.sh
```

ホストのブラウザで `http://127.0.0.1:9426/space` を開くと、ゲストのプロセスが表示されます。

### Chromium で動画を再生する（capture.py）

ゲストで一時プロファイルを作り、Playwright で Chromium を操作します。
空白のタブで 4 秒待ってから YouTube を開きます。
自動再生を制限し、URL を開くよう指示してから 6 秒以上経過したら、停止中のプレーヤーの再生ボタンを押します。
約 0.5 秒ごとにページの URL とタイトル、広告の有無、再生位置、フレーム数を記録します。
ページの状態を読み取る操作がユーザーによる操作として扱われないように、`Runtime.evaluate` の `userGesture` に `False` を指定します。

```python
# capture.py
import json, os, subprocess, tempfile, time
from pathlib import Path
from playwright.sync_api import sync_playwright

url = "https://www.youtube.com/watch?v=MGt25mv4-2Q"
os.umask(0o077)
run = Path("run").absolute()
run.mkdir()
os.environ["DISPLAY"] = ":42"
with sync_playwright() as api, tempfile.TemporaryDirectory(dir=run) as profile:
    deadline = time.monotonic() + 100
    args = ["chromium-browser", "--user-data-dir=" + profile, "--no-first-run",
            "--no-default-browser-check", "--remote-debugging-port=9222",
            "--autoplay-policy=document-user-activation-required", "about:blank"]
    with (run / "chromium.log").open("w") as log:
        process = subprocess.Popen(args, stdout=log, stderr=log)
    try:
        for _ in range(120):
            if process.poll() is not None:
                raise RuntimeError("Chromium exited. See run/chromium.log")
            if "DevTools listening on" in (run / "chromium.log").read_text(errors="replace"):
                break
            time.sleep(0.25)
        browser = api.chromium.connect_over_cdp("http://127.0.0.1:9222")
        page = browser.contexts[0].pages[0]
        session = page.context.new_cdp_session(page)
        time.sleep(4)
        navigate = time.time_ns() // 1_000_000
        page.goto(url, wait_until="domcontentloaded")
        clicked = None
        samples = []
        while time.monotonic() < deadline:
            sample = session.send("Runtime.evaluate", {
                "userGesture": False, "returnByValue": True, "expression": """(() => {
                const player = document.querySelector("#movie_player");
                const video = player?.querySelector("video");
                return {time: Date.now(), title: document.title, url: location.href,
                    ad: player?.classList.contains("ad-showing"),
                    paused: video?.paused, ended: video?.ended, position: video?.currentTime,
                    frames: video?.getVideoPlaybackQuality().totalVideoFrames};
            })()"""})["result"]["value"]
            samples.append(sample)
            if (clicked is None and sample.get("paused") and not sample.get("ended")
                    and sample["time"] >= navigate + 6000):
                button = page.locator("#movie_player .ytp-play-button")
                if button.is_visible():
                    button.click()
                    clicked = time.time_ns() // 1_000_000
            time.sleep(0.5)
        state = {"navigate": navigate, "clicked": clicked, "samples": samples,
                 "end": time.time_ns() // 1_000_000, "version": browser.version}
        (run / "state.json").write_text(json.dumps(state))
        browser.close()
    finally:
        if process.poll() is None:
            process.terminate()
        process.wait(timeout=15)
```

### ホストから録画を開始する（record.py と record.sh）

`record.py` はゲストに `capture.py` を転送します。
Space で録画が始まったのを確認してから、ゲストで `capture.py` を実行します。

```python
# record.py
import os, subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright

os.umask(0o077)
run = Path("work/run")
run.mkdir()
subprocess.run(["./exec_on_guest.sh", "cat >capture.py"], check=True,
               input=Path("capture.py").read_bytes())
with sync_playwright() as api:
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
    page = browser.new_page()
    page.goto("http://127.0.0.1:9426/space")
    page.click("#record")
    page.locator("#recording-status", has_text="● REC").wait_for()
    subprocess.run(["./exec_on_guest.sh", "env/bin/python capture.py"],
                   check=True, timeout=180)
    with page.expect_download(timeout=90000) as download:
        page.click("#download-recording")
    download.value.save_as(run / "space.json")
    browser.close()

with (run / "state.json").open("wb") as out:
    subprocess.run(["./exec_on_guest.sh", "cat run/state.json"], stdout=out, check=True)
```

```sh
#!/bin/bash
# record.sh
set -eu
cd "$(dirname "$0")"
python3 -m venv work/env
work/env/bin/python -m pip install playwright
work/env/bin/python record.py
```

ホストとゲストの時計が合っていることを確認し、約 100 秒間録画します。

```sh
./exec_on_guest.sh 'date +%s%3N'
date +%s%3N
bash record.sh
```

Space の録画はホストの `work/run/space.json` に、再生状態の記録は `work/run/state.json` に保存されます。
再計測するときはホストの `work/run` を退避し、新しいゲストを用意します。

### Space の録画からプロセスと通信相手を調べる（analyze.py）

Space の録画開始を 0 ミリ秒として、ゲストで記録した操作や再生の時刻と照らし合わせます。
広告や一時停止中のサンプルを除き、対象の動画の再生位置とフレーム数が両方とも増えたことを確認します。

```python
# analyze.py
import json
from datetime import datetime
from pathlib import Path

run = Path("work/run")
state = json.loads((run / "state.json").read_text())
space = json.loads((run / "space.json").read_bytes())
origin = round(datetime.fromisoformat(space["started_at"]).timestamp() * 1000)
navigate = state["navigate"] - origin
if not 0 < navigate < state["end"] - origin <= space["duration_ms"]:
    raise ValueError("Check the recording duration and the two clocks")

def playing(s):
    return (s["url"] == "https://www.youtube.com/watch?v=MGt25mv4-2Q"
            and "YouTube" in s["title"] and s.get("ad") is False
            and s.get("paused") is False)

samples = state["samples"]
first = next((b for a, b in zip(samples, samples[1:]) if playing(a) and playing(b)
              and b["position"] > a["position"] and b["frames"] > a["frames"]), None)
if first is None:
    raise ValueError("Could not verify YouTube playback")
playback = first["time"] - origin
print("Navigate (ms)", navigate, "Click (ms)", state["clicked"] and state["clicked"] - origin)
print("Playback (ms)", playback, "Position (s)", first["position"], "Frames", first["frames"])

def role(p):
    args = " ".join(p["command_line"] or []).split()
    for prefix in ("--utility-sub-type=", "--type="):
        for arg in args:
            if arg.startswith(prefix):
                return arg[len(prefix):]
    if "--remote-debugging-port=9222" in args and p["name"] in ("chrome", "chromium"):
        return "browser"
    return p["name"]

def processes(data):
    ps = data["processes"]
    tree = [p for p in ps if role(p) == "browser"]
    for p in tree:
        tree.extend(c for c in ps if c["parent_id"] == p["identity"])
    return {p["identity"]["pid"]: p for p in tree}

def connections(data, ps):
    for r in data["fd_relations"]:
        a, b = r["endpoint"], r["peer"]
        if r["label"] not in ("UNIX STREAM", "UNIX SEQPACKET") or not b:
            continue
        if r["candidate"] or r["shared"]:
            continue
        for x, y in ((a, b), (b, a)):
            i, j = x["process_id"]["pid"], y["process_id"]["pid"]
            if (i != j and x["process_id"] == ps.get(i, {}).get("identity")
                    and y["process_id"] == ps.get(j, {}).get("identity")):
                yield i, j, x["resource"], x["fd"], y["fd"]

snapshots = []
links = {}
with (run / "space.tsv").open("w") as out, (run / "activity.tsv").open("w") as activity:
    print("ms", "processes", "pid", "parent", "role", "unix_peers", "remote_443",
          sep="\t", file=out)
    print("ms", "window_ms", "pid", "fd", "peer", "peer_fd", "write_bytes", "writes",
          "read_bytes", "reads", sep="\t", file=activity)
    for event in space["events"]:
        data, t = event["data"], round(event["at_ms"])
        if event["type"] == "snapshot":
            ps = processes(data)
            links = list(connections(data, ps))
            if not ps:
                continue
            roles = {i: role(p) for i, p in ps.items()}
            snapshots.append((t, roles, links))
            for i, p in ps.items():
                peers = sorted({j for pid, j, *_ in links if i == pid})
                remote = {s["protocol"]["kind"] + "/" + s["remote"]["ip"]
                          for r in data["fd_relations"]
                          if r["endpoint"]["process_id"] == p["identity"]
                          and (s := r["socket"]) and (s["remote"] or {}).get("port") == 443}
                print(t, len(ps), i, (p["parent_id"] or {}).get("pid", "-"), roles[i],
                      ",".join(map(str, peers)) or "-", ",".join(sorted(remote)) or "-",
                      sep="\t", file=out)
        else:
            for i, j, resource, fd, other in links:
                rows = [r for r in data.get("ipc", []) if r["process_id"] == ps[i]["identity"]
                        and r["resource"] == resource]
                if rows:
                    totals = [sum(r[k] for r in rows if r["write"] == write)
                              for write in (True, False) for k in ("bytes", "count")]
                    print(t, data["window_ms"], i, fd, j, other, *totals, sep="\t", file=activity)

def find_pid(snap, role_name):
    return next(i for i, name in snap[1].items() if name == role_name)

def scene(snap, pid):
    return [pid, snap[0] + 50]

if not snapshots or space["duration_ms"] < 50_000:
    raise ValueError("Expected at least 50 seconds of Space data with Chromium")
before = next(s for s in reversed(snapshots) if s[0] + 50 < navigate)
during = next(s for s in snapshots if s[0] >= playback)
overview = next(s for s in reversed(snapshots) if s[0] <= 50_000)
browser = find_pid(during, "browser")
pairs = {(i, j) for i, j, *_ in during[2]
         if during[1][i] == "renderer" and during[1][j] == "audio.mojom.AudioService"}
if len(pairs) != 1:
    raise ValueError(f"Expected one Renderer/Audio Service pair, found {pairs}")
renderer, audio = pairs.pop()
network = find_pid(during, "network.mojom.NetworkService")
after = next(s for s in snapshots if s[0] >= navigate
             and any(i == renderer and j == network for i, j, *_ in s[2]))
connected = next(s for s in snapshots if s[0] >= navigate
                 and any(i == renderer and j == audio for i, j, *_ in s[2]))
targets = {
    "startup": scene(snapshots[0], browser),
    "empty-tab": scene(before, renderer if renderer in before[1] else browser),
    "navigation": scene(after, network),
    "renderer": scene(after, renderer),
    "audio": scene(connected, audio),
    "playback": scene(during, find_pid(during, "gpu-process")),
    "overview": [renderer if renderer in overview[1] else browser, 50_000],
}
(run / "targets.json").write_text(json.dumps(targets, indent=2))
```

```sh
python3 analyze.py
```

`work/run/space.tsv` には各プロセスの親、役割、Unix ドメインソケットの接続相手と、相手のポートが 443 番の通信先を出力します。
`work/run/activity.tsv` には、直前のスナップショットで相手を特定できたソケットの読み書きの量と回数を出力します。

今回の録画では、再生を確認した直後に Audio Service と直接つながっていた Renderer が一つだけだったので、これを撮影対象にしました。
この組が一つに絞れない場合は、TSV を出力したところで解析を停止します。

### 各場面の画像を撮る（screenshot.py）

`analyze.py` が出力した `work/run/targets.json` に従って、Space のリプレイで時刻を指定し、PID を検索して撮影します。

```python
# screenshot.py
import json
from pathlib import Path
from playwright.sync_api import sync_playwright

run = Path("work/run")
targets = json.loads((run / "targets.json").read_text())
with sync_playwright() as api:
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
    page = browser.new_page(viewport={"width": 1200, "height": 720})
    page.goto("http://127.0.0.1:9426/replay/space/")
    page.set_input_files("input[type=file]", run / "space.json")
    page.locator("#play:enabled").wait_for(timeout=90000)
    if page.inner_text("#play") == "Pause":
        page.click("#play")
    for name, (pid, at) in targets.items():
        page.locator("#timeline").evaluate("""(el, at) => {
            const duration = parseFloat(el.getAttribute("aria-valuetext").split("/")[1])
            el.value = at / 1000 / duration
            el.dispatchEvent(new Event('input'))
        }""", at)
        page.wait_for_timeout(800)
        search = page.locator("#search")
        search.fill(str(pid))
        search.press("Enter")
        search.fill("")
        search.blur()
        page.wait_for_timeout(900)
        page.locator("#pid", has_text=f"PID {pid} ·").wait_for()
        page.screenshot(path=run / f"{name}.png")
    browser.close()
```

```sh
work/env/bin/python screenshot.py
```

画像は `work/run` に保存されます。
録画や画像にはコマンドラインや通信先が含まれるので、共有する前に内容を確認してください。

### Renderer の通信を真上から見る（connections.py）

[connections.py](connections.py) は、`space.json` から対象のプロセス、ソケット、読み書きの記録を抜き出して Space のリプレイで開きます。
起動引数で見分けた役割と PID を柱の名前にし、親子関係の線を省きます。
カメラを真上に移動し、時刻と操作を表示した画面を 50 ミリ秒おきに撮影し、毎秒 10 枚で再生します。

白い粒は [Space の描画処理](https://github.com/akawashiro/procinsh/blob/ab465a32/web/src/space/renderer.ts#L57-L78)によるものです。
上下に並べた画像の右上は録画開始からの時間で、下の行は直近の集計時刻と Renderer 側の読み書きの記録です。
その集計に該当する読み書きがない場合は `—` と表示しています。

<details>
<summary>connections.py を表示する</summary>

```python
# connections.py
import json, subprocess, tempfile
from datetime import datetime
from pathlib import Path
from playwright.sync_api import sync_playwright

run = Path("work/run")
space = json.loads((run / "space.json").read_bytes())
state = json.loads((run / "state.json").read_text())
targets = json.loads((run / "targets.json").read_text())
origin = round(datetime.fromisoformat(space["started_at"]).timestamp() * 1000)
navigate = state["navigate"] - origin
if state["clicked"] is None:
    raise ValueError("Expected a click before playback")
click = state["clicked"] - origin
renderer = targets["renderer"][0]
gpu = targets["playback"][0]
audio, audio_start = targets["audio"]
labels = {renderer: "Renderer", targets["startup"][0]: "Browser",
          gpu: "GPU", targets["navigation"][0]: "Network"}

def snapshot(t):
    return next(e["data"] for e in reversed(space["events"])
                if e["type"] == "snapshot" and e["at_ms"] <= t)

def streams(data):
    for r in data["fd_relations"]:
        if not r["peer"] or r["label"] != "UNIX STREAM" or r["shared"] or r["candidate"]:
            continue
        a, b = r["endpoint"], r["peer"]
        if b["process_id"]["pid"] == renderer:
            a, b = b, a
        if a["process_id"]["pid"] == renderer and b["process_id"]["pid"] != renderer:
            yield r, a, b

def extract(names, start, end, socket=None):
    ids = {p["identity"]["pid"]: p["identity"] for p in snapshot(start)["processes"]
           if p["identity"]["pid"] in names}
    if ids.keys() != names.keys():
        raise ValueError("A process is missing at the start of the clip")
    events = []
    for event in space["events"]:
        t, data = event["at_ms"], event["data"]
        if t > end + 1500:
            break
        if event["type"] == "snapshot":
            nodes = [dict(p, name=f"{names[i]} {i}", parent_id=None)
                     for p in data["processes"]
                     if ids.get(i := p["identity"]["pid"]) == p["identity"]]
            if len(nodes) != len(ids):
                if t > start:
                    break
                continue
            sockets, resources = [], []
            for r, a, b in streams(data):
                if a["process_id"] not in ids.values() or b["process_id"] not in ids.values():
                    continue
                if socket and a["resource"] != socket["resource"]:
                    continue
                sockets.append(r)
                resources.extend([a["resource"], b["resource"]])
            frame = {"processes": nodes, "fd_relations": sockets}
        elif events:
            rows = [r for r in data.get("ipc", []) if r["resource"] in resources
                    and r["process_id"] in ids.values()]
            frame = {"window_ms": data["window_ms"], "status": data["status"], "ipc": rows}
        else:
            continue
        events.append(dict(event, data=frame))
    if not events or events[-1]["at_ms"] < end:
        raise ValueError("Incomplete recording")
    return dict(space, initial_snapshot=events[0]["data"], events=events,
                duration_ms=events[-1]["at_ms"])

def stats(clip, t):
    sample = next((e for e in reversed(clip["events"])
                   if e["type"] == "activity" and e["at_ms"] <= t), None)
    if not sample:
        return ""
    rows = [r for r in sample["data"]["ipc"] if r["process_id"]["pid"] == renderer]
    values = []
    for write in (True, False):
        total = sum(r["bytes"] for r in rows if r["write"] == write)
        count = sum(r["count"] for r in rows if r["write"] == write)
        values.append(f"{count} × / {total:,} B" if count else "—")
    return f'{sample["at_ms"]/1000:.2f} s   Renderer   WRITE  {values[0]}     READ  {values[1]}'

def capture(browser, folder, key, clip, start, count, title=None, flip=False):
    source = run / f"{key}.json"
    source.write_text(json.dumps(clip))
    page = browser.new_page(viewport={"width": 1440, "height": 800})
    page.goto("http://127.0.0.1:9426/replay/space/")
    page.set_input_files("input[type=file]", source)
    page.locator("#play:enabled").wait_for()
    if page.inner_text("#play") == "Pause":
        page.click("#play")
    page.click("#reset")
    page.mouse.move(400, 240)
    page.mouse.down()
    # Top view, with the Renderer on the left for both socket comparisons.
    page.mouse.move(877 if flip else 477, 490, steps=10)
    page.mouse.up()
    page.wait_for_timeout(1700)
    if title:
        page.keyboard.press(",")
    page.add_style_tag(content="""
        #world { filter: brightness(1.5) }
        #stamp, #stats { position: fixed; left: 391px; width: 658px; color: #97fbe3;
                 font: bold 16px monospace; }
        #stamp { display: flex; justify-content: space-between; padding-bottom: 12px;
                 border-bottom: 1px solid #295459 }
        #stats { top: 492px; color: #e5f4ff; font-size: 14px; white-space: pre }
    """)
    page.evaluate("""top => {
        document.body.insertAdjacentHTML('beforeend',
          '<div id="stamp"><span></span><span></span><span></span></div><div id="stats"></div>')
        document.querySelector('#stamp').style.top = top + 'px'
    }""", 290 if title else 147)
    for n in range(count):
        t = start + n * 50
        phase = ("Before click" if t < click else "After click") if title else (
            "about:blank" if t < navigate else "YouTube")
        page.locator("#timeline").evaluate("""(el, [fraction, text, stats]) => {
            el.value = fraction
            el.dispatchEvent(new Event('input'))
            document.querySelectorAll('#stamp span').forEach((s,i) => s.textContent = text[i])
            document.querySelector('#stats').textContent = stats
        }""", [t / clip["duration_ms"], [title or "procinsh · SPACE REPLAY", phase,
                f"{t/1000:.2f} s"], stats(clip, t) if title else ""])
        page.screenshot(path=folder / f"{key}-{n:03}.png",
                        clip={"x": 360, "y": 265 if title else 122,
                              "width": 720, "height": 270 if title else 506})
    page.close()

def encode(folder, name, *keys):
    inputs = []
    for key in keys:
        inputs.extend(["-framerate", "10", "-i", folder / f"{key}-%03d.png"])
    stack = "vstack," if len(keys) == 2 else ""
    subprocess.run(["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex",
                    stack + "split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=none",
                    "-loop", "0", run / f"{name}.gif"], check=True)

storage = next(p for p in snapshot(navigate)["processes"]
               if "--utility-sub-type=storage.mojom.StorageService" in " ".join(p["command_line"] or []))
labels[storage["identity"]["pid"]] = "Storage"
pairs = [(a, b) for _, a, b in streams(snapshot(audio_start)) if b["process_id"]["pid"] == audio]
def writes(pair):
    return sum(r["bytes"] for e in space["events"] if e["type"] == "activity"
               and audio_start <= e["at_ms"] <= click + 3000 for r in e["data"].get("ipc", [])
               if r["resource"] == pair[0]["resource"] and r["write"])
primary, other = sorted(pairs, key=writes, reverse=True)
graphics = max(((a, b) for _, a, b in streams(snapshot(click)) if b["process_id"]["pid"] == gpu),
               key=writes)

if click - audio_start < 1000:
    raise ValueError("Expected at least one second of audio activity before the click")

with tempfile.TemporaryDirectory() as tmp, sync_playwright() as api:
    folder = Path(tmp)
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
    clip = extract(labels, navigate - 1500, navigate + 3500)
    capture(browser, folder, "connections", clip, navigate - 1500, 100)
    encode(folder, "connections", "connections")
    for name, start, count, rows in [
        ("audio-fds", audio_start, min(80, (click - audio_start) // 50), [primary, other]),
        ("playback-fds", click - 1600, 100, [graphics, primary]),
    ]:
        keys = []
        for a, b in rows:
            pid = b["process_id"]["pid"]
            peer = "GPU" if pid == gpu else "Audio"
            title = f'Renderer FD {a["fd"]} ↔ {peer} FD {b["fd"]}'
            key = f'{name}-{a["fd"]}'
            keys.append(key)
            clip = extract({renderer: "Renderer", pid: peer}, start, start + count * 50, a)
            capture(browser, folder, key, clip, start, count, title, flip=pid < renderer)
        encode(folder, name, *keys)
    browser.close()
```

</details>

```sh
sudo apt install ffmpeg
work/env/bin/python connections.py
```

`work/run` に YouTube を開く前後の `connections.gif`、音声用のソケットを比較する `audio-fds.gif`、再生前後を比較する `playback-fds.gif` が保存されます。

### 実験が終わったら VM を削除する（destroy_vm.sh）

```sh
#!/bin/bash
# destroy_vm.sh
set -eu
cd "$(dirname "$0")"
vm=work/chromium-vm
if [ -f "$vm/vm.pid" ]; then
    ./exec_on_guest.sh 'sudo systemctl poweroff --no-block' || true
    for i in {1..60}; do
        [ -f "$vm/vm.pid" ] || break
        sleep 1
    done
    [ ! -f "$vm/vm.pid" ] || { echo "QEMU is still running" >&2; exit 1; }
fi
if [ -d "$vm" ]; then
    find "$vm" -mindepth 1 -maxdepth 1 ! -name base.img -exec rm -rf -- {} +
fi
```

```sh
bash destroy_vm.sh
```

ゲストを停止してから、`work/chromium-vm` の中の `base.img` 以外を削除します。
ホストの `work/run` に保存した録画や画像は残ります。
