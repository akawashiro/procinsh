# YouTube の視聴ページを開くときの IPC を記録する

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
work/env/bin/python screenshot.py
```

## ページを開いて計測する

ホストでは /usr/bin/google-chrome を使用する。ゲストの新規プロファイルで指定の URL を開き、ページ本体と指定ホストの JavaScript、CSS、フォントだけを許可する。Service Worker、メディア、画像、XHR、fetch などは止めている。公式 CM の音源や映像は取得しない。

```bash
./guest 'date +%s%3N'
date +%s%3N
work/env/bin/python record.py
work/env/bin/python analyze.py
```

ホストとゲストで時計が同期していることを確認する。record.py が capture.py をゲストに転送し、Chromium の起動を待つ。Space が記録を開始すると、ホストから SSH の標準入力を通じてトレースの開始を指示する。ブラウザが最終応答を受け入れた約 3 秒後に Space を撮影する。端末には HTTP ステータス、約 6 秒後のページタイトル、文書の状態、Paint Timing が出る。地域や同意画面の有無によってリダイレクト先が変わり得るので、記事と同じタイトルが出たか確認する。

初回の解析には Perfetto trace processor の取得とホストの work/src/tools/mojo_messages_log.py が必要。ゲストだけにソースがある場合は analyze.py の実行前に同じ版を転送する。

```bash
mkdir -p work/src/tools
./guest 'cat work/src/tools/mojo_messages_log.py' > work/src/tools/mojo_messages_log.py
```

再試行時はゲストとホスト両方の work/run を別名に退避する。Space は記録が 128 MiB に達すると停止する。実験後は `./guest 'sudo poweroff'` で停止し、次回は ./vm.sh、./space.sh、./desktop.sh の順で起動する。

## 二つの記録を照合する

出力先はホストの work/run。space.json は Space の Load file で開く。

- navigation.tsv にはゲストの実時刻（ns）、イベント名、数値を記録する。request は遷移直前、commit は HTTP ステータス、end は要求の総数（ブロックを含む）。pids.tsv は PID、開始 tick、役割。
- Space の started_at を原点とし、Perfetto の REALTIME スナップショットで trace.pb の時刻を実時刻に換算する。ホストとゲストの時計の差や配送の遅れがある。細かな時間差は同じ Perfetto 記録の中で計算する。
- flows.tsv は送信時刻（ms）、送信 PID、受信 PID、受信メソッド、受信までの時間（ms）、受信側の payload_size（B）。flow が送信と受信を直接結ぶプロセス間の通信だけを抽出する。events.tsv には個々のイベントと arg_set_id を残す。公式ツールの messages.txt で PID とメソッド、引数を確認する。公式ログの時刻はトレース開始からの秒。
- peers.tsv はスナップショット時刻（ms）、種類、両端の PID・FD・inode。相手側の端点が明示され、両方の PID と開始 tick が一致するものに絞る。ipc.tsv は活動記録の受信時刻（ms）、PID、役割、種類、inode、方向、バイト数、回数。ソケットの両端で照合する。

## 音声サービスの対照実験

./sample.sh はホストの ffmpeg で 640×360、24 fps のテストパターンと無音の Opus トラックを生成し、ゲストのループバックで 20 秒の WebM を配信する。記事末尾の独立した計測用。再現する場合は capture.py の URL を http://127.0.0.1:8425/ に変更し、フィルターを `url.hostname == "127.0.0.1" and url.port == 8425` に差し替える。ゲストでページを開いた直後に video 要素を再生し、観測時間を 10 秒に延ばす。その分 record.py 側も 4 秒延長する。VNC はホストの 127.0.0.1:5942。配信を停止するには `./guest 'sudo systemctl stop sample425'` を実行する。

Ubuntu 26.04 の AppArmor で「No usable sandbox!」が出た場合は `./guest` でゲストに入り、次の設定を適用する。対象はゲストの実験用バイナリのみ。再起動後は再適用する。

```sh
sed -e 's|profile chrome /opt/google/chrome/chrome|profile ipc425-chromium /home/ubuntu/work/src/out/IPC/chrome|' \
    -e '/include if exists/d' /etc/apparmor.d/chrome | sudo apparmor_parser -r
```
