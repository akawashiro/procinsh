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

![中央の白枠は Web Content。左に RDD Process、Utility Process、WebExtensions が並ぶ](blank.png)

中央の白枠で囲んだプロセスの名前は `Web Content` です。奥にも同じ名前のプロセスが複数あります。左には `RDD Process`、`Utility Process` と `WebExtensions` が見えます。

次の画像では、再生時刻を変えずに別のプロセスに視点を移しました。

![中央の白枠は Isolated Web Co。周囲には Web Content や Utility Process が見える](content.png)

白枠の中に `Isolated Web Co` と表示されています。これも Firefox のプロセスです。

| Space での表示 | 主な役割 |
| --- | --- |
| firefox（本体） | ブラウザの画面を管理し、ページの読み込み先を選ぶ |
| Web Content | Web ページの文書や JavaScript を扱う |
| Isolated Web Co | 特定のサイトの文書をほかのサイトから分けて扱う |
| WebExtensions | 拡張機能のバックグラウンドページなどを動かす |
| RDD Process | 動画などのメディアデータをデコードする |
| Utility Process | 処理ごとに必要な権限を絞って補助的な仕事を引き受ける |

Firefox 本体からプロセスの親子関係をたどると、タブを一つだけ開いたこの時点で、本体を含めて **13 個**のプロセスが動いていました。表には主なプロセスの役割をまとめました。[Firefox のプロセスモデル](https://source.firefox.dev/docs/dom/ipc/process_model.html)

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

### Firefox でページを開き、通信を記録する（capture.py）

Snap 版の Firefox と Python から同じファイルを読めるように、一時プロファイルをゲストの `~/run` の下に作ります。Firefox の起動時に `ipcmessages` を有効にして IPC を記録します。

空白のタブで 4 秒待ってから YouTube を開きます。ページの読み込みを観察するため、動画本体の取得はスクリプトで止めています。記録開始から約 100 秒後に Firefox Profiler の記録を JSON に保存します。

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
    args = ["firefox", "--profile", profile, "--no-remote",
            "--marionette", "about:blank"]
    with (run / "firefox.log").open("w") as log:
        browser = subprocess.Popen(args, stdout=log, stderr=log)
    try:
        m = Marionette()
        m.start_session({"pageLoadStrategy": "eager"})
        with m.using_context("chrome"):
            m.execute_script("""
                const p = Components.interfaces.nsIContentPolicy;
                Services.obs.addObserver({observe(req) {
                    const ch = req.QueryInterface(Components.interfaces.nsIHttpChannel);
                    const host = ch.URI.asciiHost;
                    if (ch.loadInfo.externalContentPolicyType == p.TYPE_MEDIA
                        || host == "googlevideo.com" || host.endsWith(".googlevideo.com")
                        || ch.URI.pathQueryRef.includes("videoplayback"))
                        ch.cancel(Components.results.NS_BINDING_ABORTED);
                }}, "http-on-modify-request");
            """)
        time.sleep(4)
        start = time.time_ns()
        m.navigate(url)
        time.sleep(max(0, deadline - time.monotonic()))
        state = m.execute_script("""
            return {url: location.href, title: document.title, ready: document.readyState,
                    paint: performance.getEntriesByType("paint").map(p => [p.name,p.startTime]),
                    frames: document.querySelector("video")?.getVideoPlaybackQuality().totalVideoFrames}
        """)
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

## Firefox のプロセスごとの役割

YouTube を開くと、アドレスバーに URL が表示され、その下に動画のタイトルや再生ボタンが表示されます。アドレスバーを管理するのは Firefox 本体です。動画のタイトルや再生ボタンを含むウェブページは、コンテンツプロセスが扱います。[Firefox のプロセスモデル（Parent Process と Content Process）](https://source.firefox.dev/docs/dom/ipc/process_model.html#parent-process)

### 処理に応じてプロセスの権限を分ける

冒頭の一枚目の画像で、`Web Content` の左にある `RDD Process` は、動画などのメディアデータをデコードします。Firefox はデコーダーを専用のサンドボックスで動かし、デコーダーにバグがあったときの影響を限定しています。[Firefox のプロセスモデル（Data Decoder）](https://source.firefox.dev/docs/dom/ipc/process_model.html#data-decoder-rdd-process)

プロセスを分けると、OS が許可する操作をプロセスごとに絞れます。たとえば、別のプロセスが動画のデータを取得してデコーダーに渡せば、デコーダー自身が配信元に接続する必要はありません。Firefox には、処理に応じてサンドボックスの制限を設定できる `Utility Process` もあります。[Firefox のプロセスモデル（Utility Process）](https://source.firefox.dev/docs/dom/ipc/process_model.html#utility-process)

同じ画像の左奥にある `WebExtensions` は、拡張機能のバックグラウンドページなどを実行します。ここでは通常のウェブページには公開されていない拡張機能用の API を使えます。Firefox は同じ HTML や JavaScript を扱う場合でも、利用できる API に応じてプロセスを分けています。[Firefox のプロセスモデル（WebExtensions）](https://source.firefox.dev/docs/dom/ipc/process_model.html#webextensions)

### コンテンツプロセスとデコーダーの通信

Firefox Profiler で、YouTube のページを担当するコンテンツプロセスから RDD への要求と、その返信を調べました。

このときの PID は、YouTube 側が 16509、RDD が 16354 でした。以下の表では、Firefox に YouTube の URL を開くよう指示する直前を 0 として、各メッセージの送信時刻と受信時刻を示しています。

| メッセージ | 送信元 → 受信先 | 送信時刻 | 受信時刻 |
| --- | --- | ---: | ---: |
| `PRemoteDecoder::Msg_Init` | YouTube 側 → RDD | 855.436 ms | 855.509 ms |
| `PRemoteDecoder::Reply_Init` | RDD → YouTube 側 | 857.595 ms | 857.696 ms |

Firefox 本体は子プロセスを起動し、プロセス同士の通信路を用意します。通信路ができると、表のようにコンテンツプロセスと RDD が直接やり取りできます。[Firefox のプロセスモデル（Parent Process）](https://source.firefox.dev/docs/dom/ipc/process_model.html#parent-process)

今回のスクリプトでは動画本体の取得を止めています。それでも、YouTube 側から RDD に `Init` が送られ、RDD から返信がありました。

Firefox の通信定義を見ると、`Init` はデコーダーの初期化を依頼するメッセージです。圧縮データを渡してデコードを依頼するときには `Decode` を使います。この二つの PID の間で `Decode` の要求は見つかりませんでした。ページから取得した動画のフレーム数も 0 でした。[Firefox 162.0.2 の PRemoteDecoder.ipdl](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/dom/media/ipc/PRemoteDecoder.ipdl#L60-L84)

### ページを担当するプロセスの選択

冒頭の画像で白枠を付けた `Web Content` と `Isolated Web Co` は、どちらもコンテンツプロセスです。`Isolated Web Co` は特定のサイトを担当します。Firefox のサイト分離機構（Fission）を使うと、たとえばニュース記事と、そこに埋め込まれた別サイトの動画プレーヤーを、一つのタブの中でも別々のプロセスで扱えます。[Mozilla によるサイト分離の解説](https://hacks.mozilla.org/2021/05/introducing-firefox-new-site-isolation-security-architecture/)

Firefox 本体は、読み込み先のサイトや応答ヘッダーをもとに、受け取った文書をどのプロセスに渡すかを決めます。ページの読み込みを始めたプロセスから、途中で別のプロセスに処理を引き継ぐことがあります。[Firefox のプロセス選択の解説](https://source.firefox.dev/docs/dom/ipc/process_model.html#content-process)・[Firefox 162.0.2 の DocumentLoadListener.cpp](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/netwerk/ipc/DocumentLoadListener.cpp#L2239-L2306)・[ProcessIsolation.cpp](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/dom/ipc/ProcessIsolation.cpp#L1039-L1054)

## URL を開いてから 148 ミリ秒後の引き継ぎ

### 空白のページと YouTube の PID を比べる

冒頭の二枚の画像の右側に表示されている PID は、`Web Content` が 16393、`Isolated Web Co` が 16509 です。Firefox Profiler の記録から、それぞれが担当したページを調べます。

プロファイルの `pages` には文書の URL、`threads` にはスレッドが属するプロセスの PID が記録されています。以下のコードでは `p` が一つのプロセスの記録です。トップレベルの文書に絞り、URL ごとに PID を集めます。

```python
for page in p.get("pages", []):
    if page.get("embedderInnerWindowID") == 0:
        pages[page["url"]].add(p["threads"][0]["pid"])
```

YouTube の URL が見つかったのは PID 16509 です。空白ページを表す `about:blank` は複数のプロセスに記録されていました。そのうち Firefox 本体（PID 16165）から URL の読み込みを指示する `LoadURI` を受け取ったのは PID 16393 でした。

**空白のタブで読み込みを始めたのは PID 16393、YouTube の文書を受け取ったのは PID 16509 です。** 二枚の画像は同じ時刻の記録なので、引き継ぎのあとも両方のプロセスが動いていたことがわかります。

### プロセス間のメッセージを追う

Firefox Profiler には IPC の送信側と受信側の記録があります。送信元と受信先の PID、メッセージ名、通し番号を照合して、二つのコンテンツプロセスと Firefox 本体の間でやり取りしたメッセージを抜き出します。

`pid` は記録を取ったプロセス、`otherPid` は通信相手の PID です。受信側の記録では `otherPid` が送信元なので、二つの PID の順序を入れ替えます。こうすると、同じメッセージの送信時刻と受信時刻を辞書の同じキーで参照できます。

```python
direction = m["direction"]
a, b = pid, m["otherPid"]
if direction == "receiving":
    a, b = b, a
pairs[a, b, m["messageType"], m["messageSeqno"]][direction].append(t)
```

送信と受信が一件ずつ見つかった組だけを残します。

### 通信を照合し、二つの PID を特定する（analyze.py）

各プロセスの開始時刻にマーカーの時刻を足し、URL を開くよう指示する直前からの経過時間を求めます。空白ページの候補は、Firefox 本体から `LoadURI` を受け取った PID に絞ります。最後に Space の録画開始から 50 秒までに取得した最後のスナップショットで親子関係をたどり、Firefox 本体とその子孫を数えます。

```python
# analyze.py
import json
from datetime import datetime
from collections import defaultdict
from pathlib import Path

run = Path("work/run")
start, end, state, parent = json.loads((run / "state.json").read_bytes())
if state["url"] != "https://www.youtube.com/watch?v=MGt25mv4-2Q" or "YouTube" not in state["title"]:
    raise ValueError(state)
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
            if not m or m.get("type") != "IPC" or m["phase"] != "endpoint":
                continue
            t = (p["meta"]["startTime"] - start / 1e6) + row[cols["startTime"]]
            if 0 <= t <= (end - start) / 1e6 and pid != m["otherPid"]:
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
    for t, u, a, b, name, seq in sorted(events):
        print(f"{t:.3f}", f"{u:.3f}", a, b, name, seq, sep="\t", file=out)

content, = pages[state["url"]]
blank, = {b for _, _, a, b, name, _ in events if a == parent
          and name == "PContent::Msg_LoadURI" and b in pages["about:blank"]}
targets = {"blank": blank, "content": content}
print(parent, targets)
(run / "targets.json").write_text(json.dumps(targets))

space = json.loads((run / "space.json").read_bytes())
origin = datetime.fromisoformat(space["started_at"]).timestamp() * 1000
if not space["events"] or space["events"][-1]["at_ms"] < 50_000:
    raise ValueError("Recording ends before 50 seconds")
if not origin <= start / 1e6 < end / 1e6 <= origin + space["duration_ms"]:
    raise ValueError("Recording too short")
snap = max((e for e in space["events"] if e["type"] == "snapshot"
            and e["at_ms"] <= 50_000), key=lambda e: e["at_ms"])
ps = snap["data"]["processes"]
root, = [p for p in ps if p["identity"]["pid"] == parent]
tree = [root]
for proc in tree:
    tree.extend(p for p in ps if p.get("parent_id") == proc["identity"])
print(snap["at_ms"], len(tree), [(p["identity"]["pid"], p["name"]) for p in tree])
if not {blank, content} <= {p["identity"]["pid"] for p in tree}:
    raise ValueError("Missing Firefox process")
```

### 冒頭の二枚の画像を撮る（screenshot.py）

Space の再生を止めて検索欄に PID を入力し、Enter を押すと、該当するプロセスの柱にカメラが寄ります。録画開始から 50 秒の位置で二つの PID を順に検索し、それぞれのスクリーンショットを撮ります。

```python
# screenshot.py
import json
from pathlib import Path
from playwright.sync_api import sync_playwright

run = Path("work/run")
targets = json.loads((run / "targets.json").read_text())
with sync_playwright() as api:
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
    for name, pid in targets.items():
        page = browser.new_page(viewport={"width": 1200, "height": 720})
        page.goto("http://127.0.0.1:9425/replay/space/")
        page.set_input_files("input[type=file]", run / "space.json")
        page.locator("#play:enabled").wait_for(timeout=90000)
        if page.inner_text("#play") == "Pause":
            page.click("#play")
        page.locator("#timeline").evaluate("""el => {
            const duration = parseFloat(el.getAttribute("aria-valuetext").split("/")[1])
            el.value = 50 / duration
            el.dispatchEvent(new Event('input'))
        }""")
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

ホストで以下のコマンドを実行します。通信の一覧は `work/run/ipc.tsv` に、画像は同じディレクトリの `blank.png` と `content.png` に保存されます。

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

### 通信の順序をたどる

ページの引き継ぎに関係する九件のメッセージを送信時刻順に並べました。図の数値は、Firefox に URL を開くよう指示する直前からの経過時間をミリ秒で表しています。

```mermaid
sequenceDiagram
    participant A as 空白タブ側 16393
    participant P as Firefox 本体 16165
    participant B as YouTube 側 16509
    P->>A: 4.588 LoadURI
    A->>P: 17.221 PDocumentChannelConstructor
    P->>B: 146.833 SetRemoteType
    P->>B: 148.388 ResumeLoad
    P->>A: 148.472 DisconnectChildListeners
    P->>B: 148.763 CrossProcessRedirect
    B-->>P: 152.377 CrossProcessRedirect の返信
    P->>B: 152.970 OnTransportAndData
    B->>P: 153.407 SetDisplayList
```

Firefox 本体が最初に `LoadURI` を送った相手は、空白のタブを担当していた PID 16393 です。PID 16393 は本体に、文書を読み込むための通信路の作成を要求します。

**148 ミリ秒台に Firefox 本体が三つのメッセージを送っています。** まず `ResumeLoad` で YouTube 側に読み込みの再開を指示します。次に `DisconnectChildListeners` で空白タブ側に通知の受け取りをやめるよう伝え、続いて YouTube 側に `CrossProcessRedirect` を送ります。

`CrossProcessRedirect` を受け取ったプロセスは、HTTP 通信の窓口を作り、識別子を使って Firefox 本体にある既存の通信路に接続します。これでページの読み込みを続けながら、データの渡し先を切り替えられます。[Firefox の通信定義](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/dom/ipc/PContent.ipdl)

`CrossProcessRedirect` への返信の直後、Firefox 本体は PID 16509 に `OnTransportAndData` を送っています。URL を開くよう指示してから約 153 ミリ秒後には、PID 16509 から本体に描画する内容を伝える `SetDisplayList` が送られています。今回の記録からわかるのはメッセージの種類と送受信の時刻、通信相手です。メッセージに含まれるページの内容までは記録していません。[OnTransportAndData](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/netwerk/protocol/http/PHttpBackgroundChannel.ipdl)・[SetDisplayList](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/gfx/layers/ipc/PWebRenderBridge.ipdl)

今回の計測では、Firefox 本体が空白のタブを担当するプロセスに URL を渡してから、YouTube のページを担当するプロセスに読み込みを引き継ぐまでの様子を観察できました。冒頭の二枚の画像で白枠を付けたのが、この二つのプロセスです。
