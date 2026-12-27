# ブラウザの中のプロセス分離

## 1. YouTube を開くと Firefox はいくつものプロセスを立ち上げる

Firefox を起動して、[初音ミクが登場する Google Chrome の CM](https://www.youtube.com/watch?v=MGt25mv4-2Q) を YouTube で開いた。画面には Firefox のウィンドウが一つ。タブも一つだけだ。

では、Linux からはどう見えるだろう。ProcInSh の Space で、Firefox が起動したプロセスに寄ってみた。一本の柱が一つのプロセスを表す。

![中央の白枠は Web Content。左に RDD Process、右に Utility Process と WebExtensions が並ぶ](blank.png)

中央の白枠には `Web Content` とある。そのすぐ奥にも、右奥にも、同じ名前の柱が見える。さらに左には `RDD Process`、右には `Utility Process` や `WebExtensions` がある。

同じ時点で、別の柱に視点を移してみよう。

![中央の白枠は Isolated Web Co。周囲には Web Content や Utility Process が見える](content.png)

今度は `Isolated Web Co` と書いてある。これも Firefox の一部だ。**タブを一つ開いているだけでも、Firefox の中ではいくつものプロセスが仕事を分担している。**

| Space での表示 | 主な役割 |
| --- | --- |
| firefox（本体） | ブラウザの画面を管理し、ページの読み込み先を選ぶ |
| Web Content | Web ページの文書や JavaScript を扱う |
| Isolated Web Co | 特定のサイトの文書をほかのサイトから分けて扱う |
| WebExtensions | 拡張機能のバックグラウンドページなどを動かす |
| RDD Process | 動画などのメディアデータをデコードする |
| Utility Process | 処理ごとに必要な権限を絞って補助的な仕事を引き受ける |

このとき Firefox 本体から子孫をたどると、本体を含めて 15 個のプロセスがあった。表は [Firefox のプロセスモデル](https://source.firefox.dev/docs/dom/ipc/process_model.html) に沿って、それぞれが担当する仕事をまとめたものだ。

### Firefox のプロセスを観察する準備

Ubuntu 26.04.1 の KVM ゲストで Firefox 162.0.2 と ProcInSh を動かし、ホストから Space に接続して記録した。Space でプロセスの親子関係を調べ、Firefox Profiler でブラウザ内部の通信を読む。両方の記録を結び付けるのが、Linux のプロセス番号（PID）だ。

計測する Firefox と、記録を操作するブラウザは別のマシンで動かした。こうすると、Space の画面を描く Google Chrome のプロセスが、ゲストのプロセス一覧に混ざらない。

```text
ホスト                                     KVM ゲスト（Ubuntu 26.04）
  Google Chrome → 127.0.0.1:9425 ── SSH ──→ ProcInSh → Firefox のプロセスを観察
  record.py     → 127.0.0.1:22425 ─ SSH ──→ capture.py → Firefox を操作
```

以下のコマンドはホストで実行する。スクリプトは同じ作業ディレクトリに保存し、ゲストで実行するコマンドには `./exec_on_guest.sh` を付けた。

### Ubuntu 26.04 のホストを準備する

KVM が有効な x86-64 マシンで実験する。ホストには Google Chrome（`/usr/bin/google-chrome`）も入れておく。

```sh
sudo apt update
sudo apt install qemu-system-x86 qemu-utils cloud-image-utils \
  openssh-client curl python3-venv
```

実験のたびに 4 vCPU、メモリ 6 GiB、仮想ディスク 32 GiB の VM を新しく作る。ディスクは書き込んだ分だけホストの容量を使う。ProcInSh のビルドにもゲストの仮想ディスクを使う。

### Ubuntu 26.04 の仮想マシンを起動する（create_vm.sh と exec_on_guest.sh）

`create_vm.sh` で Ubuntu のクラウドイメージから新しい仮想ディスクを作り、今回の接続に使う SSH 公開鍵を cloud-init に渡す。`work/firefox-vm` がすでにある場合は、そこで処理を止める。

```sh
#!/bin/bash
# create_vm.sh
set -eu
cd "$(dirname "$0")"
umask 077
mkdir -p work
mkdir work/firefox-vm
cd work/firefox-vm
url=https://cloud-images.ubuntu.com/releases/26.04/release
curl -fL "$url/ubuntu-26.04-server-cloudimg-amd64.img" -o base.img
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

ホストの 22425 番をゲストの SSH ポートに転送した。次の `exec_on_guest.sh` を使うと、たとえば `./exec_on_guest.sh uname -r` でゲストのカーネルのバージョンを調べられる。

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

起動ログは `work/firefox-vm/console.log` に出る。今回使ったイメージは Ubuntu 26.04.1 LTS だった。

### ゲストに ProcInSh と Firefox を入れる（install.sh）

`install.sh` でゲストに Firefox と ProcInSh を入れる。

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

`space.sh` で仮想ディスプレイ `:42` と ProcInSh を起動し、SSH でホストとゲストの 9425 番をつなぐ。ProcInSh はアクセス先のホスト名とポートを確認するので、転送の両端を同じ `127.0.0.1:9425` にする。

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

ホストのブラウザで `http://127.0.0.1:9425/space` を開くと、ゲストのプロセスが見える。

### Firefox でページを開き、通信を記録する（capture.py）

Snap 版の Firefox と Python から同じファイルを読めるよう、一時プロファイルをゲストの `~/run` の下に作る。起動時に `ipcmessages` でプロセス間通信を記録する。Firefox の起動後、空白のタブで 4 秒待ってから YouTube を開く。記録開始から約 100 秒後に、Firefox Profiler の記録を JSON に保存する。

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

ホストで Space の記録を開始してから録画中の表示を確認し、ゲストで `capture.py` を実行して Firefox を起動する。記録が終わると、ホストの `work/run` に Space の記録、Firefox のプロファイル、計測時刻とページの情報がそろう。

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

ホストで `record.sh` を実行すると、Playwright を仮想環境にインストールして `record.py` を起動する。前回の記録がある場合は、ホストの `work/run` を別の名前に変更しておく。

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

Space で記録を再生し、Firefox 本体の PID を検索する。Firefox の起動から YouTube を開くまでのネットワーク通信を追える。

## 2. Firefox はどんな仕事を別のプロセスに任せるのか

YouTube のページを開くと、アドレスバーに URL が表示され、その下に動画のタイトルや再生ボタンが現れる。どれも同じウィンドウの中にあるが、アドレスバーは Firefox 本体が管理し、ページの中身はコンテンツプロセスが扱う。では、再生ボタンの先にある、圧縮された動画を映像に戻す処理はどこで動くのだろう。[Firefox のプロセスモデル（Parent Process と Content Process）](https://source.firefox.dev/docs/dom/ipc/process_model.html#parent-process)

### 動画をデコードするコードに、どんな権限が必要か

冒頭の一枚目で、白枠の左にあった柱を思い出してほしい。`RDD Process` は、メディアのデコーダーを専用のサンドボックスで動かすプロセスだ。デコーダーは外から届いた複雑な形式のデータを読み解く。その処理にバグがあっても、影響が Firefox のほかの部分に及ぶのを抑えるため、プロセスを分けている。[Firefox のプロセスモデル（Data Decoder）](https://source.firefox.dev/docs/dom/ipc/process_model.html#data-decoder-rdd-process)

仕事を分けると、プロセスごとに OS が許可する操作を絞れる。たとえば、デコーダーに渡すデータを別のプロセスが用意すれば、デコーダー自身が配信元に接続して動画を取りに行く必要はない。`Utility Process` も、処理に合わせてサンドボックスの制限を変えたいときに使う仕組みだ。[Firefox のプロセスモデル（Utility Process）](https://source.firefox.dev/docs/dom/ipc/process_model.html#utility-process)

一方、右奥に見えた `WebExtensions` は、拡張機能のバックグラウンドページなどを実行する。ここでは通常の Web ページには公開されていない拡張機能用の API を使える。Firefox は同じ HTML や JavaScript を扱うプロセスでも、どの API を使わせるかに応じて実行場所を分けている。[Firefox のプロセスモデル（WebExtensions）](https://source.firefox.dev/docs/dom/ipc/process_model.html#webextensions)

### ページからデコーダーへの依頼を追う

仕事を別のプロセスに任せると、依頼と返事がプロセス間通信（IPC）として観察できる。そこで、Firefox の起動前から約 100 秒間記録した別の回で、YouTube の文書を担当したプロセス（PID 16509）と RDD（PID 16354）の間の通信を探した。以下は Firefox Profiler の記録から抜き出した一往復だ。時刻は YouTube の URL を開くよう指示する直前を 0 とした。

| メッセージ | 送信元 → 受信先 | 送信時刻 | 受信時刻 |
| --- | --- | ---: | ---: |
| `PRemoteDecoder::Msg_Init` | YouTube 側 → RDD | 855.436 ms | 855.509 ms |
| `PRemoteDecoder::Reply_Init` | RDD → YouTube 側 | 857.595 ms | 857.696 ms |

Firefox 本体は子プロセスを起動し、プロセス同士が通信できるように仲立ちする。通信路ができると、表のようにコンテンツプロセスと RDD が直接やり取りできる。[Firefox のプロセスモデル（Parent Process）](https://source.firefox.dev/docs/dom/ipc/process_model.html#parent-process)

ここで気になるのは、今回のスクリプトでは動画本体の取得を止めていたことだ。Firefox の通信定義を読むと、デコーダーを初期化する `Init` と、圧縮データを渡して処理を頼む `Decode` は別のメッセージになっている。この二つの PID の間には `Init` とその返信があり、`Decode` の要求は見つからなかった。ページから取得した動画のフレーム数も 0 だった。[Firefox 162.0.2 の PRemoteDecoder.ipdl](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/dom/media/ipc/PRemoteDecoder.ipdl#L60-L84)

### ページを担当するプロセスは誰が選ぶのか

冒頭の二枚の画像で白枠を付けた `Web Content` と `Isolated Web Co` は、どちらもページを扱う。後者は特定のサイトを受け持つコンテンツプロセスだ。Firefox はサイト分離機構（Fission）によって、たとえばニュース記事と、そこに埋め込まれた別サイトの動画プレーヤーを、一つのタブの中でも別々のプロセスに置ける。[Mozilla によるサイト分離の解説](https://hacks.mozilla.org/2021/05/introducing-firefox-new-site-isolation-security-architecture/)

今回の実験では、空白のタブから YouTube に移動した。Firefox 本体は、読み込み先のサイトや応答ヘッダーをもとに、届いた文書をどのプロセスに渡すかを判断する。最初に URL を開く指示を受けたプロセスから、途中で別のプロセスに引き継ぐこともある。冒頭の二枚を撮ったときの記録に戻って、その瞬間を探してみよう。[Firefox のプロセス選択の解説](https://source.firefox.dev/docs/dom/ipc/process_model.html#content-process)・[Firefox 162.0.2 の DocumentLoadListener.cpp](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/netwerk/ipc/DocumentLoadListener.cpp#L2239-L2306)・[ProcessIsolation.cpp](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/dom/ipc/ProcessIsolation.cpp#L1039-L1054)

## 3. URL を開いてから 169 ミリ秒後の引き継ぎ

### 空白のページと YouTube の PID を比べる

冒頭の二枚の画像で、右の詳細欄に表示されていた PID は、一枚目の `Web Content` が 4527、二枚目の `Isolated Web Co` が 4582 だった。どちらがどのページを担当していたか、Firefox Profiler の記録を使って調べてみよう。

プロファイルの `pages` には文書の URL、`threads` にはスレッドが属するプロセスの PID が入っている。変数 `p` は一つのプロセスの記録だ。トップレベルの文書に絞って、URL ごとに PID を集める。

```python
for page in p.get("pages", []):
    if page.get("embedderInnerWindowID") == 0:
        pages[page["url"]].add(p["threads"][0]["pid"])
```

YouTube の URL が見つかったのは PID 4582 だった。一方、空白ページを表す `about:blank` は複数のプロセスに登場する。そこで、Firefox 本体（PID 4375）から URL の読み込みを指示する `LoadURI` を受け取ったものに絞ると、PID 4527 が残った。

**空白のタブで読み込みを始めたプロセスと、YouTube の文書を受け取ったプロセスが違う。** しかも、二枚の画像は同時点の記録なので、引き継ぎを終えたあとも両方が生きていたことがわかる。

### プロセス間のメッセージを追う

Firefox Profiler には IPC の送信側と受信側の記録がある。両端の PID、メッセージ名、通し番号を照合して、二つのコンテンツプロセスと Firefox 本体の間を行き来したメッセージを抜き出した。時刻は Firefox に URL を開くよう指示する直前を 0 とした送信時刻で、単位はミリ秒だ。

送信側から見た通信相手は受信側で、受信側から見た通信相手は送信側だ。そこで受信の記録だけ PID の順序をひっくり返す。これで同じメッセージの送信時刻と受信時刻が、辞書の同じキーに集まる。

```python
direction = m["direction"]
a, b = pid, m["otherPid"]
if direction == "receiving":
    a, b = b, a
pairs[a, b, m["messageType"], m["messageSeqno"]][direction].append(t)
```

送信と受信が一件ずつ見つかった組だけを残した。

### 通信を照合し、二つの PID を特定する（analyze.py）

各プロセスの開始時刻にマーカーの時刻を足し、URL を開く直前からの経過時間に直す。空白ページは複数あるため、本体から `LoadURI` を受け取った PID に絞る。最後に Space の記録の 60% 地点で親子関係をたどり、Firefox 本体と子孫を数える。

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
if not origin <= start / 1e6 < end / 1e6 <= origin + space["duration_ms"]:
    raise ValueError("Recording too short")
snap = max((e for e in space["events"] if e["type"] == "snapshot"
            and e["at_ms"] <= 0.6 * space["duration_ms"]), key=lambda e: e["at_ms"])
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

Space のリプレイを同じ位置で止め、検索欄に PID を入れて Enter を押すと、その柱までカメラが寄る。これを二つの PID について繰り返した。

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
        page.locator("#play:enabled").wait_for()
        if page.inner_text("#play") == "Pause":
            page.click("#play")
        page.locator("#timeline").evaluate("""el => {
            el.value = '0.6'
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

ホストで次のように実行する。通信の一覧は `work/run/ipc.tsv` に、画像は同じディレクトリの `blank.png` と `content.png` に保存される。

```sh
python3 analyze.py
work/env/bin/python screenshot.py
```

### 実験が終わったら VM を削除する（destroy_vm.sh）

スクリーンショットを撮り終えたら、ホストで `bash destroy_vm.sh` を実行する。ゲストをシャットダウンし、QEMU が PID ファイルを消すのを待ってから、仮想ディスク、Ubuntu のイメージ、SSH 鍵をまとめて削除する。ホストの `work/run` にある記録と画像は残る。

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
rm -rf -- "$vm"
```

### 通信の順序をたどる

一覧から、ページの引き継ぎがわかる九件を送信時刻順に並べてみよう。

```mermaid
sequenceDiagram
    participant A as 空白タブ側 4527
    participant P as Firefox 本体 4375
    participant B as YouTube 側 4582
    P->>A: 4.833 LoadURI
    A->>P: 17.849 PDocumentChannelConstructor
    P->>B: 168.078 SetRemoteType
    P->>B: 169.415 ResumeLoad
    P->>A: 169.447 DisconnectChildListeners
    P->>B: 169.682 CrossProcessRedirect
    B-->>P: 173.331 CrossProcessRedirect の返信
    P->>B: 173.669 OnTransportAndData
    B->>P: 833.524 SetDisplayList
```

最初の `LoadURI` の宛先は空白タブ側だ。そこから本体に、文書を読み込むための通信路を作る要求が戻ってくる。

図の中央、**169 ミリ秒台の三本の矢印**に注目してほしい。本体は YouTube 側に読み込みの再開を指示し、空白タブ側には通知の受け取りをやめるよう伝える。続いて YouTube 側に `CrossProcessRedirect` を送っている。

この Redirect はどこを切り替える操作なのだろう。[Firefox の通信定義](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/dom/ipc/PContent.ipdl)を読むと、受け手は新しいプロセス内に HTTP 通信の窓口を作り、本体側にある既存の通信路に識別子を使って接続する。つまり、ページの読み込みを続けたまま、データの渡し先を切り替えられる。

実際に、返信の直後に本体から送られた [OnTransportAndData](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/netwerk/protocol/http/PHttpBackgroundChannel.ipdl) の宛先は 4582 だ。さらに約 834 ミリ秒のところでは、今度は 4582 から本体へ、描画する内容を伝える [SetDisplayList](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/gfx/layers/ipc/PWebRenderBridge.ipdl) が送られている。図は通信の抜粋で、個々のメッセージに含まれるページの中身までは記録していない。

空白だったタブに YouTube のタイトルが付く。その裏で Firefox 本体は、最初に URL を渡した相手とは別のプロセスに HTTP のデータを送り、そこから描画の指示を受け取っていた。二枚のスクリーンショットで白枠を付けた柱が、同じタブの読み込みを途中で引き継いだ二つのプロセスだった。
