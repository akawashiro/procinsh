# ブラウザの中のプロセス分離

Google Chrome や Firefox は、複数のプロセスを連携させてウェブブラウザを構成しています。
Google Chrome のプロセス構成は [Inside look at modern web browser (part 1)](https://developer.chrome.com/blog/inside-browser-part1) で紹介されています。
この記事では、Firefox で YouTube にアクセスする場合を例に、各プロセスの役割を観察します。
実験には、[https://www.youtube.com/watch?v=MGt25mv4-2Q](https://www.youtube.com/watch?v=MGt25mv4-2Q)[^chrome-miku] を使います。

[^chrome-miku]: 「Google Chrome : Hatsune Miku (初音ミク)」です。自分はこの動画が好きなので実験のアクセス先によく使います。

## YouTube を開いたときの Firefox のプロセス

[ProcInSh](https://github.com/akawashiro/procinsh) を使うとプロセス間の親子関係やプロセス間通信の様子を可視化することができます。
以下の二枚は、ProcInSh の Space 機能で録画開始から 50 秒後の Firefox のプロセスを表示したものです。
一本の柱が Linux の一つのプロセスを表しています。

![録画開始から 50 秒後の Firefox のプロセス群](blank.png)

| Space での表示 | 主な役割 |
| --- | --- |
| firefox（本体） | ブラウザの画面を管理し、ページの読み込み先を選ぶ |
| Web Content | Web ページの文書や JavaScript を扱う |
| Isolated Web Co | 特定のサイトの文書をほかのサイトから分けて扱う |
| WebExtensions | 拡張機能のバックグラウンドページなどを動かす |
| RDD Process | 動画などのメディアデータをデコードする |
| Utility Process | 処理ごとに必要な権限を絞って補助的な仕事を引き受ける |

Firefox 本体からプロセスの親子関係をたどると、タブを一つだけ開いたこの時点で、本体を含めて 13 個のプロセスが動いていました。
[Firefox のプロセスモデル](https://source.firefox.dev/docs/dom/ipc/process_model.html) をもとに表には主なプロセスの役割をまとめました。

## Firefox を起動してから YouTube の動画を再生するまで

タブを一つしか開いていないのに、これだけのプロセスが何をしているのでしょうか。Firefox を起動するところから順に見てみます。

ここからは、冒頭とは別に、動画を再生するところまで録画したときの様子です。画像の白枠が注目しているプロセスです。右側に表示されるプロセス番号（PID）を手がかりに、Firefox Profiler で記録したプロセス間通信（IPC）と照らし合わせます。時刻はすべて Space の録画開始からの経過時間です。

### Firefox を起動する

![録画開始から約 0.8 秒後。Firefox 本体の PID は 18476](startup.png)

中央の白枠の柱が Firefox 本体（PID 18476）です。左隣の `python` は、実験のために Firefox を起動したプロセスです。右側の起動引数の末尾に、最初に開くページの URL として `about:blank` が見えます。

このあと Firefox 本体が子プロセスの準備を始めます。例えば、1.589 秒に本体が拡張機能を担当する `WebExtensions`（PID 18661）に描画の初期化を指示する `InitRendering` を送り、その直後に `SetProcessSandbox` を送っています。拡張機能は Web ページと同じように HTML や JavaScript を使いますが、拡張機能専用の API も使えるため、通常の Web ページとはプロセスが分かれています。[WebExtensions の役割](https://source.firefox.dev/docs/dom/ipc/process_model.html#webextensions)・[PContent の通信定義](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/dom/ipc/PContent.ipdl)

### 空白のタブを表示する

![約 5.3 秒後。空白のタブを担当する Web Content と周囲のプロセス](empty-tab.png)

まだ YouTube を開いていませんが、すでに `Web Content` という名前の柱が何本もあります。左奥には動画のデコードに使う `RDD Process` も見えます。

白枠の `Web Content`（PID 18711）が空白のタブを担当しています。Firefox Profiler でこのプロセスが扱った文書を調べると、`about:blank` が見つかりました。

空白のタブでも、表示のためのやり取りがあります。1.804 秒に本体からこのプロセスに `InitRendering` が送られ、1.853 秒には逆向きに `SetDisplayList` が送られました。ディスプレイリストは、何をどこに描くかを表すデータです。[PBrowser の通信定義](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/dom/ipc/PBrowser.ipdl)・[PWebRenderBridge の通信定義](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/gfx/layers/ipc/PWebRenderBridge.ipdl)

### YouTube の URL を開く

![約 6.9 秒後。YouTube を開くよう指示した直後の Firefox 本体](navigation.png)

6.845 秒に、空白のタブで冒頭の URL を開くように指示しました。Firefox 本体のネットワークの記録を見ると、6.846 秒に `www.youtube.com/watch?v=MGt25mv4-2Q` への GET リクエストの開始が記録されています。応答のステータスコードは 200 でした。

一方、Firefox 本体が URL を読み込むように指示した相手は、先ほどの空白のタブです。6.850 秒に本体から PID 18711 に `LoadURI` が送られ、6.862 秒には PID 18711 から本体に、文書を読み込むための通信路の作成を依頼する `PDocumentChannelConstructor` が送られています。[DocumentChannel の通信定義](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/netwerk/ipc/PDocumentChannel.ipdl)

このまま PID 18711 が YouTube のページを表示するのでしょうか。

### ページの読み込みを別のプロセスに引き継ぐ

![約 7.5 秒後。YouTube を担当する Isolated Web Co の手前に Web Content が見える](handoff.png)

Firefox Profiler で YouTube の URL を検索すると、この文書を担当していたのは白枠の `Isolated Web Co`（PID 18775）でした。手前にはまだ `Web Content` の柱が見えます。

どこで担当が替わったのか、三つのプロセスの間で送られたメッセージを送信時刻順に並べてみます。図の時刻の単位はミリ秒です。

```mermaid
sequenceDiagram
    participant A as 空白タブ側 18711
    participant P as Firefox 本体 18476
    participant B as YouTube 側 18775
    P->>A: 6850.273 LoadURI
    A->>P: 6861.839 PDocumentChannelConstructor
    P->>B: 6994.416 ResumeLoad
    P->>A: 6994.467 DisconnectChildListeners
    P->>B: 6994.963 CrossProcessRedirect
    B-->>P: 7000.165 CrossProcessRedirect の返信
    P->>B: 7000.540 OnTransportAndData
    B->>P: 7001.056 SetDisplayList
```

URL を指定してから約 150 ミリ秒後、Firefox 本体は YouTube 側に `ResumeLoad` を送り、読み込みの再開を指示しています。続いて空白タブ側に `DisconnectChildListeners` を送り、通知の受け取りをやめさせます。

次の `CrossProcessRedirect` を受け取った YouTube 側は、Firefox 本体にある通信路に接続します。こうして、文書の読み込みを続けながらデータの渡し先を切り替えられます。[Firefox のプロセス選択](https://source.firefox.dev/docs/dom/ipc/process_model.html#content-process)・[DocumentLoadListener の実装](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/netwerk/ipc/DocumentLoadListener.cpp#L2239-L2306)・[PContent の通信定義](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/dom/ipc/PContent.ipdl)

### YouTube のページを描画する

![約 8.6 秒後。HTTP のデータを受け取り、描画内容を送る PID 18775](render.png)

先ほどと同じ PID 18775 に注目します。図の最後の二行を見ると、メッセージの向きが入れ替わっています。

7.001 秒ごろ、本体から YouTube 側に HTTP で受け取ったデータを渡す `OnTransportAndData` が届きます。続いて YouTube 側から本体に、空白のタブでも見かけた `SetDisplayList` が送られます。引き継ぎから上の画像の時点までに、YouTube 側はこのメッセージを 6 回送っていました。[OnTransportAndData の定義](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/netwerk/protocol/http/PHttpBackgroundChannel.ipdl)・[SetDisplayList の定義](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/gfx/layers/ipc/PWebRenderBridge.ipdl)

この記録にはディスプレイリストの中身までは含まれません。例えば、何回目の描画で再生ボタンが表示されたかはわかりません。

### 動画を再生する

![約 15.3 秒後。再生中の RDD Process と右奥の Utility Process](playback.png)

今度は、空白のタブを表示していたときから動いていた `RDD Process`（PID 18669）に注目します。Firefox は動画などのデコーダーを専用のサンドボックスで動かし、デコーダーにバグがあったときの影響を限定しています。[Firefox のデコーダープロセス](https://source.firefox.dev/docs/dom/ipc/process_model.html#data-decoder-rdd-process)

再生ボタンを押す前に、すでに YouTube 側から RDD にデコードの依頼が届いていました。以下は二つのプロセスが直接やり取りしたメッセージの抜粋です。

| 送信時刻 | 送信元 → 受信先 | メッセージ |
| ---: | --- | --- |
| 8.375 秒 | YouTube 側 → RDD | `Init`（初期化の依頼） |
| 8.376 秒 | RDD → YouTube 側 | `Reply_Init` |
| 8.377 秒 | YouTube 側 → RDD | `Decode`（圧縮データのデコードの依頼） |
| 8.378 秒 | RDD → YouTube 側 | `Reply_Decode` |

デコードの依頼があった時点で動画はもう再生されているのでしょうか。YouTube のプレーヤーの `video` 要素から、再生位置とフレーム数も調べてみました。

| 録画開始から | 再生位置 | フレーム数 |
| ---: | ---: | ---: |
| 13.137 秒 | 0 秒 | 0 |
| 13.774 秒 | 0.563 秒 | 17 |
| 14.277 秒 | 1.044 秒 | 32 |

再生ボタンを押す直前の 13.137 秒には、再生位置もフレーム数も 0 でした。ボタンを押したあとは再生位置が進み、フレーム数も増えています。

再生中の 15.233 秒には、YouTube 側から RDD と、画像の右奥にある `Utility Process`（PID 18758）の両方に `Decode` が送られ、両方から返信がありました。映像と音声をそれぞれどのプロセスが処理したかは、メッセージ名だけでは区別できません。[PRemoteDecoder の通信定義](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/dom/media/ipc/PRemoteDecoder.ipdl#L60-L84)

一つのタブで動画を再生するまでに、ページの読み込みを始めたプロセスから、文書を受け取って描画するプロセスに担当が替わりました。さらに、動画のデコードを依頼するときには、ページを担当するプロセスが Firefox 本体を経由せずに別のプロセスと直接通信していました。

[本文で取り上げた通信の記録（TSV）](excerpt.tsv)には、送信時刻と受信時刻をミリ秒単位で載せています。

## 付録　実験環境と録画方法

### Firefox のプロセスを観察する準備

Ubuntu 26.04.1 の KVM ゲストで Firefox 162.0.2 と ProcInSh を動かしました。Space でプロセスの親子関係を、Firefox Profiler でプロセス間通信（IPC）を記録します。Linux のプロセス番号（PID）を使って二つの記録を照合します。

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

Space で記録を再生して Firefox 本体の PID を検索すると、Firefox の起動から YouTube を開くまでのネットワーク通信を追えます。

### 通信を照合し、場面ごとの PID と時刻を調べる（analyze.py）

Firefox Profiler の各プロセスの開始時刻にマーカーの時刻を足し、Space の録画開始からの経過時間にそろえます。送信元と受信先の PID、メッセージ名、通し番号を照合し、送信と受信が一件ずつ対応した通信を残します。空白タブの候補は、URL を指定した後に本体から `LoadURI` を受け取ったプロセスに絞ります。

```python
# analyze.py
import json
from datetime import datetime
from collections import defaultdict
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
pages = defaultdict(set)
pairs = defaultdict(lambda: {"sending": [], "receiving": []})
profiles = [json.loads((run / "profile.json").read_bytes())]
while profiles:
    p = profiles.pop()
    profiles.extend(p["processes"])
    pid = p["threads"][0]["pid"]
    for page in p.get("pages", []):
        if page.get("embedderInnerWindowID") == 0:
            pages[page["url"]].add(pid)

    for thread in p["threads"]:
        table = thread["markers"]
        cols = table["schema"]
        for row in table["data"]:
            m = row[cols["data"]] if len(row) > cols["data"] else None
            if m and m.get("type") == "Network" and m.get("URI") == state["url"]:
                offset = p["meta"]["startTime"] - origin
                print(pid, m["status"], m.get("requestMethod"), m.get("responseStatus"),
                      offset + m["startTime"], offset + m["endTime"])
            if not m or m.get("type") != "IPC" or m["phase"] != "endpoint":
                continue
            t = (p["meta"]["startTime"] - origin) + row[cols["startTime"]]
            if 0 <= t <= end / 1e6 - origin and pid != m["otherPid"]:
                direction = m["direction"]
                a, b = pid, m["otherPid"]
                if direction == "receiving":
                    a, b = b, a
                pairs[a, b, m["messageType"], m["messageSeqno"]][direction].append(t)

events = []
for key, times in pairs.items():
    sent, received = times["sending"], times["receiving"]
    if len(sent) == len(received) == 1:
        events.append((sent[0], received[0], *key))
with (run / "ipc.tsv").open("w") as out:
    print("sent_ms\treceived_ms\tsender_pid\treceiver_pid\tmethod\tsequence", file=out)
    for t, u, a, b, name, seq in sorted(events):
        print(f"{t:.3f}", f"{u:.3f}", a, b, name, seq, sep="\t", file=out)

content, = pages[state["url"]]
blank, = {b for t, _, a, b, name, _ in events if t >= navigate and a == parent
          and name == "PContent::Msg_LoadURI" and b in pages["about:blank"]}
samples = [s for s in state["samples"] if s["url"] == state["url"] and s["title"] == state["title"]
           and s.get("ad") is False and s.get("paused") is False]
playing = next((b for a, b in zip(samples, samples[1:])
                if b["position"] > a["position"] and b["frames"] > a["frames"]), None)
if playing is None:
    raise ValueError("Could not verify playback")
print("Playback", playing["time"] - origin, playing["position"], playing["frames"])
snapshots = [e for e in space["events"] if e["type"] == "snapshot"]

def scene(pid, at):
    for snap in snapshots:
        if snap["at_ms"] < at:
            continue
        for proc in snap["data"]["processes"]:
            if proc["identity"]["pid"] == pid:
                return [pid, snap["at_ms"] + 50]
    raise ValueError((pid, at))

def first(sender, name, after=0, receiver=None):
    return min(e for e in events if e[2] == sender and e[4] == name
               and e[0] >= after and (receiver is None or e[3] == receiver))

load = first(parent, "PContent::Msg_LoadURI", navigate, blank)
resume = first(parent, "PBrowser::Msg_ResumeLoad", navigate, content)
draw = first(content, "PWebRenderBridge::Msg_SetDisplayList", resume[0], parent)
rdd, = {p["identity"]["pid"] for s in snapshots for p in s["data"]["processes"]
        if p["name"] == "RDD Process"}
decode = first(content, "PRemoteDecoder::Msg_Decode", navigate, rdd)
targets = {
    "startup": scene(parent, 0),
    "empty-tab": scene(blank, navigate - 2000),
    "navigation": [parent, load[0] + 50],
    "handoff": scene(content, resume[0]),
    "render": scene(content, draw[0] + 1500),
    "playback": scene(decode[3], playing["time"] - origin),
}
print(targets)
(run / "targets.json").write_text(json.dumps(targets, indent=2))
```

### 各場面の画像を撮る（screenshot.py）

Space の再生を止めて検索欄に PID を入力し、Enter を押すと、該当するプロセスの柱にカメラが寄ります。画像は各場面の前後でプロセスの構成がわかる時点を選びます。画像の時刻と個々のメッセージの送信時刻には少しずれがあります。各場面の時刻と PID は `targets.json` から読み取ります。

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

ホストで以下のコマンドを実行します。通信の一覧は `work/run/ipc.tsv` に、画像は同じディレクトリの 場面ごとの PNG ファイル に保存されます。

```sh
python3 analyze.py
work/env/bin/python screenshot.py
```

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
