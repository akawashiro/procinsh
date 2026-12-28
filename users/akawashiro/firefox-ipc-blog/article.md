# ブラウザの中のプロセス分離

Google Chrome や Firefox は、複数のプロセスを連携させてウェブブラウザを構成しています。
Google Chrome のプロセス構成は [Inside look at modern web browser (part 1)](https://developer.chrome.com/blog/inside-browser-part1) で紹介されています。
この記事では、Firefox で YouTube にアクセスする場合を例に、各プロセスの役割を観察します。
実験には、[https://www.youtube.com/watch?v=MGt25mv4-2Q](https://www.youtube.com/watch?v=MGt25mv4-2Q)[^chrome-miku] を使います。

[^chrome-miku]: 「Google Chrome : Hatsune Miku (初音ミク)」です。自分はこの動画が好きなので実験のアクセス先によく使います。

## YouTube を開いたときの Firefox のプロセス

[ProcInSh](https://github.com/akawashiro/procinsh) を使うとプロセス間の親子関係やプロセス間通信の様子を可視化することができます。
下の画像は、ProcInSh の Space で録画を開始してから 50 秒後の様子です。
一本の柱が Linux の一つのプロセスを表しています。

![録画開始から 50 秒後の Firefox のプロセス群](content.png)

Firefox 本体からプロセスの親子関係をたどると、タブを一つだけ開いたこの時点で、本体を含めて 13 個のプロセスが動いていました。
[Firefox のプロセスモデル](https://source.firefox.dev/docs/dom/ipc/process_model.html) をもとに表には主なプロセスの役割をまとめました。

| Space での表示 | 主な役割 |
| --- | --- |
| firefox（本体） | ブラウザの画面を管理し、ページの読み込み先を選ぶ |
| Web Content | Web ページの文書や JavaScript を扱う |
| Isolated Web Co | 特定のサイトの文書をほかのサイトから分けて扱う |
| WebExtensions | 拡張機能のバックグラウンドページなどを動かす |
| RDD（Remote Data Decoder）Process | 動画などのメディアデータをデコードする |
| Utility Process | 処理ごとに必要な権限を絞って補助的な仕事を引き受ける |

## Firefox を起動してから YouTube の動画を再生するまで

YouTube を開くと、動画を再生するためのプロセスが新しく起動するのでしょうか。ProcInSh の Space で録画を巻き戻して見てみます。

柱を選ぶと白枠が付き、右側にプロセス名やプロセス番号（PID）、起動時の引数が表示されます。時刻は録画開始からの経過時間です。

### Firefox を起動する

![約 0.8 秒後。python の隣に現れた firefox](startup.png)

中央に `firefox`（PID 18476）の柱が一本あります。左隣の `python` は Firefox を起動したプロセスです。右側の起動引数の末尾に、最初に開くページの URL として `about:blank` が見えます。

Space の録画から、Firefox 本体とその子孫を数えてみました。録画開始から 0.8 秒の時点では本体だけですが、1.9 秒で 5 個、3.1 秒で 11 個になりました。

### まだ空白のタブしか開いていないとき

![約 5.3 秒後。白枠の Web Content は PID 18775。左奥には RDD Process がある](empty-tab.png)

`Web Content` という名前の柱がすでに 4 本あります。左奥を見ると、動画などをデコードする `RDD Process`（PID 18669）もあります。YouTube を開く前から動いています。

このうち、白枠の `Web Content`（**PID 18775**）を追いかけてみます。

### YouTube を開く

![約 7.5 秒後。Firefox 本体を選択したところ](navigation.png)

約 6.8 秒後に、空白のタブで冒頭の URL を開くように指示しました。直後の Space の記録を調べると、Firefox 本体に `142.251.154.4:443` への TCP 接続がありました。この記録に残っているのは接続先の IP アドレスとポート番号で、URL は含まれません。

同じ時点で、先ほどの PID 18775 を検索してみます。

![約 7.5 秒後。PID 18775 の表示が Isolated Web Co に変わった](handoff.png)

右側の名前が `Web Content` から `Isolated Web Co` に変わっています。空白のタブを開いていたときと比べると、PID もプロセスの開始時刻も変わっていません。プロセスの数も 11 個のままです。

この名前だけでは担当するページを特定できないので、Firefox Profiler の記録で補いました。PID 18775 が扱った文書の URL は、冒頭の YouTube の URL と一致しました。

### ページを担当するプロセスの通信相手が増える

![約 8.6 秒後。引き続き PID 18775 を選択したところ](render.png)

二枚の画像を見比べても、白枠の柱の周りは線が多くて、どことつながったのか見分けるのが大変です。そこで [Space の録画から抜き出した接続の一覧](space.tsv)で、PID 18775 とほかの Firefox のプロセスをつなぐ Unix ドメインソケット（`UNIX STREAM`）に絞ってみます。

| 録画開始から | PID 18775 の名前 | 接続相手 |
| ---: | --- | --- |
| 5.2 秒 | Web Content | firefox |
| 7.4 秒 | Isolated Web Co | firefox |
| 8.6 秒 | Isolated Web Co | firefox、RDD Process、Utility Process |

8.6 秒の時点で接続相手が二つ増えました。ここでプロセスの親子関係と通信相手を比べてみます。

```mermaid
flowchart TD
    F["firefox 18476"] --> S["forkserver 18649"]
    S --> R["RDD Process 18669"]
    S --> C["Isolated Web Co 18775"]
    S --> U["Utility Process 18758"]
    C -.- R
    C -.- U
    C -.- F
```

実線の矢印は親から子へ、点線は PID 18775 のソケットの接続先を表しています。関係するプロセスだけを載せました。

PID 18775 と、新しくつながった `RDD Process`、`Utility Process` の親は、いずれも `forkserver` です。兄弟同士で直接通信できるようになっています。

### 動画を再生する

![約 15.3 秒後。動画の再生中に RDD Process を選択したところ](playback.png)

再生ボタンを押す前にも通信はありました。録画開始から 8.9 秒の時点で集計された 1 秒間に、PID 18775 は RDD につながるソケットに 10,488 バイト書き込み、6,016 バイト読み込んでいます。

再生ボタンを押すと、録画開始から 14.3 秒の時点で動画の再生位置が 1 秒まで進みました。[Space の読み書きの記録](activity.tsv)から、再生中の 15.9 秒の時点で集計された約 1 秒間の通信量を抜き出しました。読み書きの方向は PID 18775 から見たものです。

| 通信相手 | 書き込んだバイト数 | 読み込んだバイト数 |
| --- | ---: | ---: |
| RDD Process（PID 18669） | 14,040 | 8,400 |
| Utility Process（PID 18758） | 15,400 | 14,600 |

どちらの相手とも双方向に通信しています。このバイト数だけでは、何を依頼したかまではわかりません。補足として Firefox Profiler の[記録の抜粋](excerpt.tsv)を見ると、再生中に PID 18775 から両方のプロセスにデコードを依頼する [`Decode`](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/dom/media/ipc/PRemoteDecoder.ipdl#L60-L84) が送られていました。

最初に気になっていた `RDD Process` は、空白のタブを表示しているときも動画を再生しているときも同じ PID 18669 でした。YouTube を開く前からいた二つのプロセスが、ページを開いたあとにソケットでつながり、動画の再生中にはそのソケットを使ってやり取りしていました。

## 付録　実験環境と録画方法

### Firefox のプロセスを観察する準備

Ubuntu 26.04.1 の KVM ゲストで Firefox 162.0.2 と ProcInSh を動かしました。ProcInSh の Space でプロセスの親子関係、ソケットの接続先、読み書きの量を記録します。ページの URL とメッセージ名を確認するために Firefox Profiler の記録も取ります。

Space を操作する Google Chrome はホストで動かします。こうすると、ゲストのプロセス一覧に計測用の Google Chrome が混ざりません。

```text
ホスト                                     KVM ゲスト（Ubuntu 26.04）
  Google Chrome → 127.0.0.1:9425 ── SSH ──→ ProcInSh → Firefox のプロセスを観察
  record.py     → 127.0.0.1:22425 ─ SSH ──→ capture.py → Firefox を操作
```

以下のスクリプトはホストの同じディレクトリに保存し、そこから実行します。ゲストでコマンドを実行するときは `./exec_on_guest.sh` を使います。

### Ubuntu 26.04 のホストを準備する

KVM が有効な x86-64 マシンで実験します。ホストには Google Chrome（`/usr/bin/google-chrome`）も入れておきます。

```sh
sudo apt update
sudo apt install qemu-system-x86 qemu-utils cloud-image-utils \
  openssh-client curl python3-venv
```

実験ごとに 4 vCPU、メモリ 6 GiB、仮想ディスク 32 GiB の VM を作ります。

### Ubuntu 26.04 の仮想マシンを起動する（create_vm.sh と exec_on_guest.sh）

`create_vm.sh` は Ubuntu のクラウドイメージから仮想ディスクを作り、SSH 公開鍵を cloud-init に渡します。`work/firefox-vm` に `guest.qcow2`、`key`、`vm.pid` のいずれかが残っていると処理を停止します。`base.img` があれば再利用します。

```sh
#!/bin/bash
# create_vm.sh
set -eu
cd "$(dirname "$0")"
umask 077
mkdir -p work/firefox-vm
cd work/firefox-vm
if [ -e guest.qcow2 ] || [ -e key ] || [ -e vm.pid ]; then
    echo "Run destroy_vm.sh before creating another VM" >&2
    exit 1
fi
url=https://cloud-images.ubuntu.com/releases/26.04/release
if [ ! -f base.img ]; then
    curl -fL "$url/ubuntu-26.04-server-cloudimg-amd64.img" -o base.img.part
    mv base.img.part base.img
fi
ssh-keygen -t ed25519 -N '' -f key
echo 'instance-id: firefox425' >meta-data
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
    -nic user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:22425-:22 \
    -display none -serial file:console.log -monitor none -daemonize -pidfile vm.pid
cd ../..
until ./exec_on_guest.sh true 2>/dev/null; do
    echo "Waiting for SSH..."
    sleep 2
done
echo "VM launched. SSH is ready."
```

ホストの 22425 番ポートをゲストの SSH ポートに転送しています。次の `exec_on_guest.sh` を使うと、たとえば `./exec_on_guest.sh uname -r` でゲストのカーネルのバージョンを確認できます。

```sh
#!/bin/bash
# exec_on_guest.sh
set -eu
cd "$(dirname "$0")/work/firefox-vm"
exec ssh -i ./key -o IdentitiesOnly=yes -o UserKnownHostsFile=./known_hosts \
  -o StrictHostKeyChecking=accept-new -p 22425 ubuntu@127.0.0.1 "$@"
```

```sh
chmod +x exec_on_guest.sh
bash create_vm.sh
```

起動ログは `work/firefox-vm/console.log` に出力されます。今回使ったイメージは Ubuntu 26.04.1 LTS です。

### ゲストに ProcInSh と Firefox を入れる（install.sh）

`install.sh` でゲストに Firefox と ProcInSh を入れます。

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
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y firefox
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
env/bin/pip install marionette_driver==3.8.0
firefox --version'
```

```sh
bash install.sh
```

### Xvfb と ProcInSh を起動する（space.sh）

`space.sh` で仮想ディスプレイ `:42` と ProcInSh を起動し、SSH でホストの 9425 番ポートをゲストに転送します。ProcInSh はアクセス先のホスト名とポートを確認するので、転送元と転送先をどちらも `127.0.0.1:9425` にします。

```sh
#!/bin/bash
# space.sh
set -eu
cd "$(dirname "$0")"
./exec_on_guest.sh 'set -e
sudo systemd-run --unit=ipc-display --uid=ubuntu /usr/bin/Xvfb :42 -screen 0 1440x900x24 -nolisten tcp
sudo systemd-run --unit=ipc-space --uid=ubuntu --working-directory=/home/ubuntu "$HOME/.cargo/bin/procinsh" --listen 127.0.0.1:9425'
ssh -fNT -i work/firefox-vm/key -o IdentitiesOnly=yes \
  -o UserKnownHostsFile=work/firefox-vm/known_hosts -o StrictHostKeyChecking=accept-new \
  -o ExitOnForwardFailure=yes -L 127.0.0.1:9425:127.0.0.1:9425 \
  -p 22425 ubuntu@127.0.0.1
```

```sh
bash space.sh
```

ホストのブラウザで `http://127.0.0.1:9425/space` を開くと、ゲストのプロセスが表示されます。

### Firefox で動画を再生し、通信を記録する（capture.py）

Snap 版の Firefox と Python から同じファイルを読めるように、一時プロファイルをゲストの `~/run` の下に作ります。Firefox の起動時に `ipcmessages` を有効にして IPC を記録します。

空白のタブで 4 秒待ってから YouTube を開きます。一時プロファイルで自動再生を制限し、URL を開くよう指示してから 6 秒経過したら、停止中のプレーヤーの再生ボタンを押します。約 0.5 秒ごとにページの URL とタイトル、広告の有無、再生位置、フレーム数を記録します。記録開始から約 100 秒後に Firefox Profiler の記録を JSON に保存します。

```python
# capture.py
import json, os, subprocess, tempfile, time
from pathlib import Path
from marionette_driver.marionette import Marionette

url = "https://www.youtube.com/watch?v=MGt25mv4-2Q"
os.umask(0o077)
run = Path("run").absolute()
run.mkdir()
os.environ.update(DISPLAY=":42", MOZ_REMOTE_ALLOW_SYSTEM_ACCESS="1",
                  MOZ_PROFILER_STARTUP="1",
                  MOZ_PROFILER_STARTUP_FEATURES="ipcmessages,markersallthreads")
deadline = time.monotonic() + 100
with tempfile.TemporaryDirectory(dir=run) as profile:
    Path(profile, "user.js").write_text('user_pref("media.autoplay.default", 5);')
    args = ["firefox", "--profile", profile, "--no-remote",
            "--marionette", "about:blank"]
    with (run / "firefox.log").open("w") as log:
        browser = subprocess.Popen(args, stdout=log, stderr=log)
    try:
        m = Marionette()
        m.start_session({"pageLoadStrategy": "eager"})
        time.sleep(4)
        start = time.time_ns()
        m.navigate(url)
        samples = []
        clicked = False
        while time.monotonic() < deadline:
            sample = m.execute_script("""
                const player = document.querySelector("#movie_player");
                const video = player?.querySelector("video");
                return {time: Date.now(), title: document.title, url: location.href,
                    ad: player?.classList.contains("ad-showing"),
                    paused: video?.paused, position: video?.currentTime,
                    frames: video?.getVideoPlaybackQuality().totalVideoFrames};
            """)
            samples.append(sample)
            if not clicked and sample.get("paused") and sample["time"] > start / 1e6 + 6000:
                buttons = m.find_elements("css selector", "#movie_player .ytp-play-button")
                if buttons and buttons[0].is_displayed():
                    buttons[0].click()
                    clicked = True
            time.sleep(0.5)
        state = {"url": sample["url"], "title": sample["title"], "samples": samples}
        data = [start, time.time_ns(), state, browser.pid]
        (run / "state.json").write_text(json.dumps(data))
        with m.using_context("chrome"):
            error = m.execute_async_script("""
                const [path, done] = arguments;
                Services.profiler.dumpProfileToFileAsync(path).then(() => done(null),
                    e => done(String(e)));
            """, [str(run / "profile.json")])
            if error:
                raise RuntimeError(error)
    finally:
        browser.terminate()
        browser.wait(timeout=15)
```

### ホストから二つの記録を開始する（record.py）

ホストで Space の録画が始まったことを確認してから、ゲストで `capture.py` を実行して Firefox を起動します。録画が終わると、ホストの `work/run` に Space の記録、Firefox のプロファイル、計測時刻とページの情報が保存されます。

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
cmd = ["./exec_on_guest.sh", "env/bin/python capture.py"]
with sync_playwright() as api:
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
    page = browser.new_page()
    page.goto("http://127.0.0.1:9425/space")
    page.click("#record")
    page.locator("#recording-status", has_text="● REC").wait_for()
    subprocess.run(cmd, check=True, timeout=180)
    with page.expect_download() as download:
        page.click("#download-recording")
    download.value.save_as(run / "space.json")
    browser.close()

for name in ["state.json", "profile.json"]:
    with (run / name).open("wb") as out:
        subprocess.run(["./exec_on_guest.sh", "cat run/" + name], stdout=out, check=True)
```

ホストで `record.sh` を実行すると、Python の仮想環境に Playwright をインストールして `record.py` を起動します。前回の記録がある場合は、ホストの `work/run` を別の名前に変更しておきます。

```sh
#!/bin/bash
# record.sh
set -eu
cd "$(dirname "$0")"
python3 -m venv work/env
work/env/bin/pip install playwright
work/env/bin/python record.py
```

```sh
chmod +x record.sh
./record.sh
```

### Space の録画からプロセスと通信相手を調べる（analyze.py）

`space.json` には、プロセスやソケットの状態を記録した `snapshot` と、一定時間の読み書きなどを記録した `activity` があります。動画の再生位置とフレーム数が増えたところで、`RDD Process` と直接つながっている `Isolated Web Co` を探します。次に、PID と開始時刻が同じプロセスを起動直後までさかのぼって調べます。

ソケットは `fd_relations` のうち、接続相手が候補にとどまるものや共有されているものを除きます。通信量は、直前のスナップショットで見つけたソケットと `activity` の `ipc` にある読み書きの記録を、プロセスとソケットの識別情報で照合して集計します。スナップショットの間に開いて閉じた接続は、この方法では拾えません。

```python
# analyze.py
import json
from datetime import datetime
from pathlib import Path

run = Path("work/run")
start, end, state, parent = json.loads((run / "state.json").read_bytes())
if state["url"] != "https://www.youtube.com/watch?v=MGt25mv4-2Q" or "YouTube" not in state["title"]:
    raise ValueError(state["url"])
space = json.loads((run / "space.json").read_bytes())
origin = datetime.fromisoformat(space["started_at"]).timestamp() * 1000
navigate = start / 1e6 - origin
if not 0 <= navigate < end / 1e6 - origin <= space["duration_ms"]:
    raise ValueError("Recording too short")
print("Navigate (ms)", navigate)
samples = [s for s in state["samples"] if s["url"] == state["url"] and s["title"] == state["title"]
           and s.get("ad") is False and s.get("paused") is False]
playing = next((b for a, b in zip(samples, samples[1:])
                if b["position"] > a["position"] and b["frames"] > a["frames"]), None)
if playing is None:
    raise ValueError("Could not verify playback")
print("Playback", playing["time"] - origin, playing["position"], playing["frames"])
snapshots = [e for e in space["events"] if e["type"] == "snapshot"]

def processes(snap):
    ps = snap["data"]["processes"]
    tree = [p for p in ps if p["identity"]["pid"] == parent]
    for p in tree:
        tree.extend(c for c in ps if c["parent_id"] == p["identity"])
    return {p["identity"]["pid"]: p for p in tree}

def streams(snap, ps):
    for r in snap["data"]["fd_relations"]:
        if r["label"] != "UNIX STREAM" or not r["peer"] or r["candidate"] or r["shared"]:
            continue
        a, b = r["endpoint"], r["peer"]
        for x, y in ((a, b), (b, a)):
            i, j = x["process_id"]["pid"], y["process_id"]["pid"]
            if (i != j and x["process_id"] == ps.get(i, {}).get("identity")
                    and y["process_id"] == ps.get(j, {}).get("identity")):
                yield i, j, x["resource"]

def scene(pid, snap):
    return [pid, snap["at_ms"] + 50]

startup = next(s for s in snapshots if parent in processes(s))
before = next(s for s in snapshots if navigate - 2000 <= s["at_ms"] < navigate)
playing_at = playing["time"] - origin
playback = next(s for s in snapshots if s["at_ms"] >= playing_at)
ps = processes(playback)
pairs = {(i, j) for i, j, _ in streams(playback, ps)
         if ps[i]["name"] == "Isolated Web Co" and ps[j]["name"] == "RDD Process"}
if len(pairs) != 1:
    raise ValueError(f"Expected one content/RDD pair, found {pairs}")
content, rdd = pairs.pop()
targets = {"startup": scene(parent, startup), "playback": scene(rdd, playback)}
identity = ps[content]["identity"]
overview = next((s for s in reversed(snapshots) if s["at_ms"] <= 50_000), None)
if overview and space["duration_ms"] >= 50_000:
    if processes(overview).get(content, {}).get("identity") == identity:
        targets["content"] = [content, 50_000]
if processes(before).get(content, {}).get("identity") == identity:
    targets["empty-tab"] = scene(content, before)
else:
    targets["empty-tab"] = scene(parent, before)

with (run / "activity.tsv").open("w") as out:
    print("ms", "window_ms", "pid", "peer", "write_bytes", "read_bytes", sep="\t", file=out)
    links = {}
    for e in space["events"]:
        if e["type"] == "snapshot":
            ps = processes(e)
            links = {}
            for i, j, resource in streams(e, ps):
                if i == content and ps[i]["identity"] == identity:
                    if ps[j]["name"] in ("RDD Process", "Utility Process"):
                        links.setdefault(j, []).append(resource)
        elif e["type"] == "activity":
            for peer, resources in links.items():
                rows = [r for r in e["data"].get("ipc", [])
                        if r["process_id"] == identity and r["resource"] in resources]
                if rows:
                    print(round(e["at_ms"]), e["data"]["window_ms"], content, peer,
                          sum(r["bytes"] for r in rows if r["write"]),
                          sum(r["bytes"] for r in rows if not r["write"]), sep="\t", file=out)

with (run / "space.tsv").open("w") as out:
    print("ms", "processes", "pid", "name", "stream_peers", "tcp_443", sep="\t", file=out)
    for snap in snapshots:
        ps = processes(snap)
        if not ps:
            continue
        t = snap["at_ms"]
        current = ps.get(content, {})
        same = current.get("identity") == identity
        peers = sorted({j for i, j, _ in streams(snap, ps) if same and i == content})
        remote = {sock["remote"]["ip"] for r in snap["data"]["fd_relations"]
                  if r["endpoint"]["process_id"] == ps[parent]["identity"]
                  and (sock := r["socket"]) and sock["protocol"]["kind"] == "tcp"
                  and (sock["state"] or {}).get("kind") == "established"
                  and (sock["remote"] or {}).get("port") == 443}
        print(round(t), len(ps), content if same else "-", current["name"] if same else "-",
              ",".join(map(str, peers)) or "-", ",".join(sorted(remote)) or "-", sep="\t", file=out)
        if t >= navigate:
            targets.setdefault("navigation", scene(parent, snap))
            if same and current["name"] == "Isolated Web Co":
                targets.setdefault("handoff", scene(content, snap))
            if rdd in peers:
                targets.setdefault("render", scene(content, snap))

(run / "targets.json").write_text(json.dumps(targets, indent=2))
```

### 各場面の画像を撮る（screenshot.py）

Space の再生を止めて検索欄に PID を入力し、Enter を押すと、該当するプロセスの柱にカメラが寄ります。冒頭の画像は録画開始から 50 秒後に、ほかの画像は各場面のスナップショットの 50 ミリ秒後に撮ります。各場面の時刻と PID は `targets.json` から読み取ります。

```python
# screenshot.py
import json
from pathlib import Path
from playwright.sync_api import sync_playwright

run = Path("work/run")
targets = json.loads((run / "targets.json").read_text())
with sync_playwright() as api:
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
    for name, (pid, at) in targets.items():
        page = browser.new_page(viewport={"width": 1200, "height": 720})
        page.goto("http://127.0.0.1:9425/replay/space/")
        page.set_input_files("input[type=file]", run / "space.json")
        page.locator("#play:enabled").wait_for(timeout=90000)
        if page.inner_text("#play") == "Pause":
            page.click("#play")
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
        page.screenshot(path=run / f"{name}.png")
        page.close()
    browser.close()
```

ホストで以下のコマンドを実行します。プロセス数と接続相手は `work/run/space.tsv` に、通信量は `work/run/activity.tsv` に保存されます。画像も同じディレクトリに保存されます。

```sh
python3 analyze.py
work/env/bin/python screenshot.py
```

### 補足　Firefox Profiler でページとメッセージ名を確認する

必要に応じて [profiler.py](profiler.py) を保存し、ホストで `python3 profiler.py` を実行します。対象の URL を担当した PID を表示し、送受信の PID、メッセージ名、通し番号が一対一で対応した通信を `work/run/ipc.tsv` に出力します。

### 実験が終わったら VM を削除する（destroy_vm.sh）

スクリーンショットを撮り終えたら、ホストで `bash destroy_vm.sh` を実行します。ゲストをシャットダウンし、QEMU が PID ファイルを消すのを待ってから仮想ディスクと SSH 鍵を削除します。次回使う Ubuntu のイメージ `base.img` と、ホストの `work/run` にある記録や画像は残ります。

```sh
#!/bin/bash
# destroy_vm.sh
set -eu
cd "$(dirname "$0")"
vm=work/firefox-vm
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
