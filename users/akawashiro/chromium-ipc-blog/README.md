# 動画が自動再生されるときの IPC を記録する

[記事](article.md)と同じ構成でゲストの Chromium と ProcInSh をホストから同時に記録する。この記事のディレクトリで作業する。生のトレースやリプレイには URL、Cookie、ほかのプロセスの情報が含まれ得る。work/ は公開しない。

## Ubuntu 26.04 を KVM で起動する

ホストは Linux x86-64、KVM、QEMU、cloud-localds、Ubuntu の cloudimage keyring、SSH、Git、Node.js、Rust とリポジトリ README のビルド依存を用意する。24 vCPU、40 GiB RAM、最大 290 GiB のスパースディスクを割り当てる。ゲストに書き込むとホスト側の qcow2 ファイルも大きくなる。両方の空き容量を `df -h work/` と `./guest "df -h /"` で確認する。以下のコマンドはすべてこの記事のディレクトリから実行する。

```bash
./vm.sh
./guest 'cloud-init status --wait && cat /etc/os-release'
./provision.sh
./start-build.sh
./guest 'tail -f build.log'
```

初回起動時は SSH が応答するまで待つ。ゲストの SSH ポートはホストの 127.0.0.1:22425 に転送する。鍵とディスクは work/vm/resolute に保存される。provision.sh はホストで ProcInSh をビルドしてゲストに転送する。ゲスト内の特権ヘルパーに capability を設定し、サーバーを一般ユーザーで起動する。ホストから [Space](http://127.0.0.1:9425/space) を開くと、ゲスト内のプロセスだけを観測できる。再起動後は ./space.sh でサービスと SSH 転送を開始する。

start-build.sh はゲストの systemd で Chromium の取得とビルドを開始する。SSH を切っても続く。ビルドログの末尾と `./guest 'systemctl show ipc-build -p Result -p ExecMainStatus'` を確認する。成功後は次の手順でゲスト側のデスクトップとホスト側の観測画面を準備する。

```bash
./desktop.sh
python3 -m venv work/env
work/env/bin/pip install playwright perfetto
```

## 自動再生を記録する

第1章の視聴ページの読み込みには[前回の計測コード](https://github.com/akawashiro/procinsh/tree/d70449ec/users/akawashiro/chromium-ipc-blog)を使った。以下は第2章以降のローカル WebM の実験を再現する手順。ホストに ffmpeg と /usr/bin/google-chrome が必要。

Ubuntu 26.04 の AppArmor で「No usable sandbox!」が出た場合は `./guest` でゲストに入り、次の設定を適用する。対象はゲストの実験用バイナリのみ。再起動後は再適用する。

```sh
sed -e 's|profile chrome /opt/google/chrome/chrome|profile ipc425-chromium /home/ubuntu/work/src/out/IPC/chrome|' \
    -e '/include if exists/d' /etc/apparmor.d/chrome | sudo apparmor_parser -r
```


```bash
./sample.sh
./guest 'date +%s%3N'
date +%s%3N
work/env/bin/python record.py
```

sample.sh は無音トラック付きのテスト映像と autoplay 属性を付けた HTML をゲストに置き、ループバックで配信する。両方の時計が同期していることを確かめる。record.py は Space の記録を開始してゲストの capture.py に合図を送り、Chromium でテストページを開く。再生ポリシーは実験用にユーザー操作を不要にしている。playing のあとに再生位置、フレーム数、ミュートと一時停止の状態を検証する。

ホストの work/src に同じ Chromium のソースがない場合は、解析前に公式ツールをコピーする。

```bash
mkdir -p work/src/tools
./guest 'cat work/src/tools/mojo_messages_log.py' > work/src/tools/mojo_messages_log.py
```

```bash
work/env/bin/python analyze.py
work/env/bin/python screenshot.py
```

screenshot.py は flows.tsv で Play の送受信 PID を特定し、リプレイを 60% の位置で止める。対象 PID を検索してカメラを寄せ、chrome で絞り込んだ画面を renderer.png と audio.png に保存する。再計測の前にゲストとホストの work/run を別名に退避する。配信の停止は `./guest 'sudo systemctl stop sample425'`、ゲストの停止は `./guest 'sudo poweroff'` で行う。

## 二つの記録を照合する

出力先はホストの work/run。space.json は Space の Load file で開く。

- navigation.tsv の時刻はゲストの実時刻（ns）。request は遷移直前、playing は最初の再生イベント、position は動画内の秒数、frames は totalVideoFrames。pids.tsv は PID、開始 tick、役割。
- Space の started_at を原点とし、Perfetto の REALTIME スナップショットで trace.pb の時刻を実時刻に換算する。ホストとゲストの時計の差や配送の遅れがある。細かな時間差は同じ Perfetto 記録の中で計算する。
- flows.tsv は送信時刻（ms）、送信 PID、受信 PID、受信メソッド、受信までの時間（ms）、受信側の payload_size（B）。flow が送信と受信を直接結ぶプロセス間の通信だけを抽出する。events.tsv には個々のイベントと arg_set_id を残す。公式ツールの messages.txt で PID とメソッド、引数を確認する。公式ログの時刻はトレース開始からの秒。
- peers.tsv はスナップショット時刻（ms）、種類、両端の PID・FD・inode。相手側の端点が明示され、両方の PID と開始 tick が一致するものに絞る。ipc.tsv は活動記録の受信時刻（ms）、PID、役割、種類、inode、方向、バイト数、回数。ソケットの両端で照合する。
