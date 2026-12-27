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
| Web Content | Web ページの文書や JavaScript を扱う |
| Isolated Web Co | 特定のサイトの文書をほかのサイトから分けて扱う |
| WebExtensions | 拡張機能のコードを実行する |
| RDD Process | 動画などのメディアデータをデコードする |
| Utility Process | 処理ごとに必要な権限を絞って補助的な仕事を引き受ける |

このとき Firefox 本体から子孫をたどると、本体を含めて 15 個のプロセスがあった。表は [Firefox のプロセスモデル](https://source.firefox.dev/docs/dom/ipc/process_model.html) に沿って、それぞれが担当する仕事をまとめたものだ。

今回はページの読み込みを追うため、動画と音声の取得や自動再生を止め、画像や追加の API 通信も制限した。`RDD Process` の柱は見えているが、今回の動画をデコードしたわけではない。

### Firefox のプロセスを観察する準備

Ubuntu 26.04.1 の KVM ゲストで Firefox 162.0.2 と ProcInSh を動かし、ホストから Space に接続して記録した。Space でプロセスの親子関係を調べ、Firefox Profiler でブラウザ内部の通信を読む。両方の記録を結び付けるのが、Linux のプロセス番号（PID）だ。

計測する Firefox と、記録を操作するブラウザは別のマシンで動かした。こうすると、Space の画面を描く Google Chrome のプロセスが、ゲストのプロセス一覧に混ざらない。

```text
ホスト                                     KVM ゲスト（Ubuntu 26.04）
  Google Chrome → 127.0.0.1:9425 ── SSH ──→ ProcInSh → Firefox のプロセスを観察
  record.py     → 127.0.0.1:22425 ─ SSH ──→ capture.py → Firefox を操作
```

以下のコマンドはホストで実行する。スクリプトは同じ作業ディレクトリに保存し、ゲストで実行するコマンドには `./guest` を付けた。

### Ubuntu 26.04 のホストで KVM を使えるようにする

x86-64 のマシンで、CPU の仮想化支援機能（Intel VT-x または AMD-V）を有効にしておく。ホストには Google Chrome（`/usr/bin/google-chrome`）も入れておく。

```sh
sudo apt update
sudo apt install qemu-system-x86 qemu-utils cloud-image-utils ubuntu-keyring \
  gpgv openssh-client curl python3-venv
ls -l /dev/kvm
test -r /dev/kvm && test -w /dev/kvm && echo 'KVM OK'
df -h .
```

`/dev/kvm` があり、アクセス権が足りない場合は `sudo usermod -aG kvm "$USER"` を実行してログインし直す。

実験のたびに 4 vCPU、メモリ 6 GiB、仮想ディスク 32 GiB の VM を新しく作る。ディスクは書き込んだ分だけホストの容量を使う。ProcInSh のビルドにもゲストの仮想ディスクを使う。

### Ubuntu 26.04 の仮想マシンを起動する（vm.sh と guest）

`vm.sh` で Ubuntu のクラウドイメージから新しい仮想ディスクを作り、今回の接続に使う SSH 公開鍵を cloud-init に渡す。`work/firefox-vm` がすでにある場合は、そこで処理を止める。

```sh
#!/bin/bash
set -eu
cd "$(dirname "$0")"
umask 077
mkdir -p work
mkdir work/firefox-vm
cd work/firefox-vm
url=https://cloud-images.ubuntu.com/releases/26.04/release
curl -fLO "$url/SHA256SUMS"
curl -fLO "$url/SHA256SUMS.gpg"
curl -fL "$url/ubuntu-26.04-server-cloudimg-amd64.img" -o base.img
gpgv --keyring /usr/share/keyrings/ubuntu-cloudimage-keyring.gpg SHA256SUMS.gpg SHA256SUMS
awk '/ubuntu-26.04-server-cloudimg-amd64.img$/ {print $1," base.img"}' SHA256SUMS | sha256sum -c
ssh-keygen -t ed25519 -N '' -f key
echo 'instance-id: firefox425' >meta-data
cat >user-data <<CLOUD
#cloud-config
ssh_authorized_keys:
  - $(cat key.pub)
CLOUD
cloud-localds seed.img user-data meta-data
qemu-img create -f qcow2 -b base.img -F qcow2 guest.qcow2 32G
exec qemu-system-x86_64 -enable-kvm -cpu host -smp 4 -m 6G \
    -drive file=guest.qcow2,if=virtio,format=qcow2,discard=unmap \
    -drive file=seed.img,if=virtio,format=raw,readonly=on \
    -nic user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:22425-:22 \
    -display none -serial file:console.log -monitor none -daemonize -pidfile vm.pid
```

ホストの 22425 番をゲストの SSH ポートに転送した。次の `guest` を使うと、たとえば `./guest uname -r` でゲストのカーネルのバージョンを調べられる。

```sh
#!/bin/bash
set -eu
cd "$(dirname "$0")/work/firefox-vm"
exec ssh -i ./key -o IdentitiesOnly=yes -o UserKnownHostsFile=./known_hosts \
  -o StrictHostKeyChecking=accept-new -p 22425 ubuntu@127.0.0.1 "$@"
```

```sh
chmod +x guest
bash vm.sh
until ./guest true 2>/dev/null; do sleep 2; done
./guest 'cloud-init status --wait && head -1 /etc/os-release'
```

起動ログは `work/firefox-vm/console.log` に出る。今回使ったイメージは Ubuntu 26.04.1 LTS だった。

### ゲストに cargo install で ProcInSh を入れる（provision.sh と space.sh）

`provision.sh` は SSH でゲストに入り、`cargo install` で crates.io から ProcInSh 0.3.0 をインストールする。ゲストの `~/.cargo/bin` に本体とヘルパーが入る。Firefox を表示する仮想画面には Xvfb を使う。

```sh
#!/bin/bash
set -eu
cd "$(dirname "$0")"
./guest 'set -e
sudo sed -i "s|http://|https://|g" /etc/apt/sources.list.d/ubuntu.sources
sudo apt-get update
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
  xvfb libcap2-bin curl python3-venv build-essential clang llvm pkg-config \
  libelf-dev zlib1g-dev bpftool rustup
rustup set profile minimal
rustup default 1.98.1
cargo install procinsh --version 0.3.0 --locked
sudo setcap cap_sys_ptrace,cap_bpf,cap_perfmon,cap_dac_read_search,cap_sys_admin=ep \
  "$HOME/.cargo/bin/procinsh-privileged-helper"'
```

`space.sh` で仮想ディスプレイ `:42` と ProcInSh を起動し、SSH でホストとゲストの 9425 番をつなぐ。ProcInSh はアクセス先のホスト名とポートを確認するので、転送の両端を同じ `127.0.0.1:9425` にする。

```sh
#!/bin/bash
set -eu
cd "$(dirname "$0")"
./guest 'set -e
sudo systemd-run --unit=ipc-display --uid=ubuntu /usr/bin/Xvfb :42 -screen 0 1440x900x24 -nolisten tcp
sudo systemd-run --unit=ipc-space --uid=ubuntu --working-directory=/home/ubuntu "$HOME/.cargo/bin/procinsh" --listen 127.0.0.1:9425 --privacy'
./guest -fNT -o ExitOnForwardFailure=yes -L 127.0.0.1:9425:127.0.0.1:9425
```

```sh
bash provision.sh
bash space.sh
./guest 'systemctl is-active ipc-display ipc-space'
curl -fsS --retry 5 --retry-all-errors http://127.0.0.1:9425/space -o /dev/null && echo 'Space OK'
```

ホストのブラウザで `http://127.0.0.1:9425/space` を開くと、ゲストのプロセスが見える。

### ゲストに Firefox、ホストに Playwright を入れる（install.sh）

次の `install.sh` でゲストに Firefox と、Firefox を Python から操作する Marionette のクライアントを入れる。

```sh
#!/bin/bash
set -eu
cd "$(dirname "$0")"
./guest 'set -e
mkdir -p ff425
cd ff425
sudo apt-get install -y libgtk-3-0t64 libdbus-glib-1-2 libasound2t64 libx11-xcb1 libxt6t64 xz-utils python3-venv
curl -fSL https://archive.mozilla.org/pub/firefox/releases/162.0.2/linux-x86_64/en-US/firefox-162.0.2.tar.xz -o firefox.tar.xz
echo "3d49013a713e8b3d17782bfc691fc1990f8a29b95c6548b6916b9c7a15106a31  firefox.tar.xz" | sha256sum -c
tar xf firefox.tar.xz
python3 -m venv env
env/bin/pip install marionette_driver==3.8.0
firefox/firefox --version'
```

ホストで次のコマンドを実行する。
```sh
bash install.sh
python3 -m venv work/env
work/env/bin/pip install playwright
```

### Firefox でページを開き、通信を記録する（capture.py）

起動時に `ipcmessages` でプロセス間通信を記録する。ページを開いてから 5 秒待ち、Firefox Profiler の記録を JSON に保存する。

```python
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
with tempfile.TemporaryDirectory() as profile:
    Path(profile, "user.js").write_text('user_pref("media.autoplay.default", 5);')
    args = ["firefox/firefox", "--profile", profile, "--no-remote",
            "--marionette", "about:blank"]
    with (run / "firefox.log").open("w") as log:
        browser = subprocess.Popen(args, stdout=log, stderr=log)
    try:
        m = Marionette()
        m.start_session({"pageLoadStrategy": "eager"})
        with m.using_context("chrome"):
            m.execute_script("""
                const p = Components.interfaces.nsIContentPolicy;
                const types = [p.TYPE_DOCUMENT, p.TYPE_SCRIPT, p.TYPE_STYLESHEET, p.TYPE_FONT];
                const hosts = ["www.youtube.com", "i.ytimg.com", "fonts.gstatic.com"];
                Services.obs.addObserver({observe(req) {
                    const ch = req.QueryInterface(Components.interfaces.nsIHttpChannel);
                    if (ch.URI.scheme != "https" || !hosts.includes(ch.URI.asciiHost)
                        || !types.includes(ch.loadInfo.externalContentPolicyType)
                        || ch.URI.pathQueryRef.includes("videoplayback"))
                        ch.cancel(Components.results.NS_BINDING_ABORTED);
                }}, "http-on-modify-request");
            """)
        print("ready", flush=True)
        if input() != "start":
            raise RuntimeError("Recorder not ready")
        start = time.time_ns()
        m.navigate(url)
        time.sleep(5)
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

ホストで Space の記録を開始してからゲストに `start` を送る。記録が終わると、ホストの `work/run` に Space の記録、Firefox のプロファイル、計測時刻とページの情報がそろう。

```python
import os, subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright

os.umask(0o077)
run = Path("work/run")
run.mkdir()
subprocess.run(["./guest", "cat >ff425/capture.py"], check=True,
               input=Path("capture.py").read_bytes())
cmd = ["./guest", "cd ff425 && env/bin/python capture.py"]
with sync_playwright() as api:
    browser = api.chromium.launch(executable_path="/usr/bin/google-chrome")
    page = browser.new_page()
    page.goto("http://127.0.0.1:9425/space")
    page.locator("#record:enabled").wait_for()
    with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as guest:
        if guest.stdout.readline().strip() != "ready":
            raise RuntimeError("Firefox startup failed")
        page.click("#record")
        guest.communicate("start\n", timeout=60)
        if guest.returncode:
            raise RuntimeError("Profiler capture failed")
    with page.expect_download() as download:
        page.click("#download-recording")
    download.value.save_as(run / "space.json")
    browser.close()

for name in ["state.json", "profile.json"]:
    with (run / name).open("wb") as out:
        subprocess.run(["./guest", "cat ff425/run/" + name], stdout=out, check=True)
```

ホストで次のコマンドを実行すると、空白のタブが開き、Space の記録開始に合わせて YouTube にアクセスする。前回の記録がある場合は、ホストの `work/run` を別の名前に変更しておく。

```sh
work/env/bin/python record.py
```

拡張機能を動かす仕事と動画をデコードする仕事は、ずいぶん違う。では、冒頭の二枚の画像で白枠を付けた `Web Content` と `Isolated Web Co` はどうだろう。どちらも Web ページを扱うのに、なぜプロセスを分けるのだろうか。

## 2. なぜサイトごとにプロセスを分けるのか

今度は、同じ YouTube の動画がニュースサイトの記事に埋め込まれている場合を考えてみる。一つのタブの中に、ニュースサイトの文書と、YouTube が iframe に表示する文書が同時に存在する。

Web には、あるオリジンの JavaScript が別のオリジンの文書を勝手に読めないようにする同一オリジンポリシーがある。ところが、このルールを実装しているブラウザ自体に、プロセス内の任意のメモリを読み出せるバグがあったらどうだろう。

仮に記事とプレーヤーを別々のスレッドで処理しても、同じプロセスに属するスレッドは仮想アドレス空間を共有する。プレーヤー側でそのバグを利用できれば、記事のデータにも手が届いてしまう。

Firefox のサイト分離機構 **Fission** は、異なるサイトの文書を別々のコンテンツプロセスに配置する。こうすると、記事側のプロセスだけに割り当てたメモリは、プレーヤー側のアドレス空間には存在しない。一つのタブの中にも、OS が管理するメモリの境界を引ける。[Mozilla によるサイト分離の解説](https://hacks.mozilla.org/2021/05/introducing-firefox-new-site-isolation-security-architecture/)

冒頭の二枚目に写っていた `Isolated Web Co` が、こうして特定のサイトを受け持つプロセスだ。では、空白のタブから YouTube に移動するとき、Firefox はどの時点でそのプロセスに仕事を渡すのだろう。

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

Firefox Profiler にはプロセス間通信（IPC）の送信側と受信側の記録がある。両端の PID、メッセージ名、通し番号を照合して、二つのコンテンツプロセスと Firefox 本体の間を行き来したメッセージを抜き出した。時刻は Firefox に URL を開くよう指示する直前を 0 とした送信時刻で、単位はミリ秒だ。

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

### 実験が終わったら VM を削除する（destroy.sh）

スクリーンショットを撮り終えたら、ホストで `bash destroy.sh` を実行する。ゲストをシャットダウンし、QEMU が PID ファイルを消すのを待ってから、仮想ディスク、Ubuntu のイメージ、SSH 鍵をまとめて削除する。ホストの `work/run` にある記録と画像は残る。

```sh
#!/bin/bash
set -eu
cd "$(dirname "$0")"
vm=work/firefox-vm
if [ -f "$vm/vm.pid" ]; then
    ./guest 'sudo systemctl poweroff --no-block' || true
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
