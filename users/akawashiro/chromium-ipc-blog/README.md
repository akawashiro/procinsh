# CM 再生時の IPC を記録する

単一マシンで実験する場合は Linux x86-64 の GUI セッションで、このディレクトリから実行する。Chromium 用に十分な空き容量のあるディスクを使う。作業領域は `work/`。ビルドとブラウザ起動は一般ユーザーで行う。[Linux ビルドの前提条件](https://chromium.googlesource.com/chromium/src/+/main/docs/linux/build_instructions.md)

1. `bash build.sh` で取得・ビルドする。依存パッケージの導入には sudo が必要。初回はその時点の main を使う。実験時のコミットは `work/revision` に保存する。GN が引数を未使用と報告したら先に設定を確認する。
2. リポジトリの README に従って現行の ProcInSh と helper に権限を設定し、`procinsh --listen 127.0.0.1:9090 --privacy` を実行する。別のブラウザで http://127.0.0.1:9090/ を開き、IPC センサーが有効なのを確認する。引数が伏せられている場合は Chromium のタスクマネージャーと後述の pids.tsv を併用する。
3. `work/env/bin/python capture.py` を実行する。空のプロファイルで Chromium が開く。Space の記録を開始して端末で Enter を押す。記事冒頭のリンクを開き、同意画面などを処理して本編を音声ありで再生する。CM のタイトルと音を確認し、残りが十分ある段階で再び Enter を押す。10 秒間そのまま再生する。Chromium が閉じたら Space の記録を停止し、ダウンロードした JSON を `work/run/space.json` に保存する。再試行時は先に work/run を別名に移す。
4. `work/env/bin/python analyze.py` を実行する。初回は Perfetto の trace processor の取得にネットワークを使う。公式スクリプトの出力は messages.txt。全ファイルは work/run にある。

## 突き合わせ方

- pids.tsv の PID、起動 tick、種別を Space のプロセス詳細と照合する。対象は再生区間の終わりに Chromium が列挙できたプロセス。途中で終了したものは Space のスナップショットで確認する。
- 解析時に表示される start と end の単位は Space 開始からのミリ秒と動画内の秒。events.tsv は同じ基準のミリ秒、PID、カテゴリ、イベント名、arg_set_id の順。Perfetto の REALTIME スナップショットでトレース時刻を実時刻に換算する。同じホストで記録し、途中で時計が飛んだ記録は使わない。
- ipc.tsv は Space 受信時刻（ミリ秒）、PID、役割、種類、inode、方向、バイト数、回数。受信までに集計と配送の遅れがある。リプレイで同じ時間帯を選び、端点を確認し、動画の領域を外して Space だけを撮影する。
- messages.txt で記事の候補名を検索し、実際に出たメソッドを選ぶ。Perfetto UI で trace.pb を開き、該当スライスの引数と flow の矢印を確認する。SQL では `SELECT key, display_value FROM args WHERE arg_set_id = 123` の 123 を置き換える。flow が欠ける場合は送受信の対応を保留する。公式スクリプトの時刻はトレース開始基準なので Space 時刻との直接比較には events.tsv を使う。
- `work/src` の同じリビジョンで mojom 定義を読み、引数が記録されていない部分は定義上の型と明記する。ネットワークの URL、ヘッダー、Cookie、パス、別タブの情報などが残り得る。公開用には確認済みのメソッド名と必要な数値だけを抜粋し、スクリーンショットも目視で点検する。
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

ホストの VNC ビューアから 127.0.0.1 の TCP 5942 番へ接続する。Xvfb と仮想音声出力を使うため、GPU と音声出力先は実機と異なる。Space だけを撮影した画像は work/space.png に保存される。

1. ホストの端末 A で `./guest -t 'pulseaudio --start && DISPLAY=:42 work/env/bin/python capture.py'` を実行する。
2. 端末 B で `work/env/bin/python record.py` を実行し、Space の記録開始のメッセージを待つ。端末 A で Enter を押し、VNC から対象ページを開いて再生する。
3. CM 本編の再生中に端末 A、続けて B の順で Enter を押す。3 秒後にホストが Space を撮影する。ゲストのトレースとホストの Space 記録は work/run に集まる。ゲストとホストの時計は両方で `date +%s%3N` を実行してずれを確認する。
4. ゲスト内で解析するには `./guest 'cat >work/run/space.json' <work/run/space.json`、続けて `./guest 'cat >analyze.py && work/env/bin/python analyze.py' <analyze.py` を実行する。再試行時は両方の work/run を退避する。
5. 実験後は `./guest 'sudo poweroff'` で停止する。ディスクを残したまま ./vm.sh で再起動できる。

## 無音の WebM で配線を確認する

ホストに ffmpeg を用意し、`./sample.sh` を実行する。色と模様が動く 640×360、24 fps、20 秒のテスト映像と、ゼロ値の音声サンプルをゲスト内の HTTP サーバーから配信する。両方の記録を開始してからゲストの VNC で `http://127.0.0.1:8425/` を開く。音量ボタンはミュートにしない。初回のバッファリングが落ち着いて再生時間が増えてから測定を始める。

flows.tsv は Space 開始からの送信時刻（ms）、送信 PID、受信 PID、受信メソッド、送信から受信までの時間（ms）、受信側の payload_size（バイト）の順。Perfetto の flow が Send mojo message と受信スライスを直接結ぶプロセス間の行だけを抽出する。events.tsv の Send はメソッド呼び出しを囲むため、flows.tsv の送信時刻と少しずれる。公式ログの起点を調べるには Perfetto の trace_bounds.start_ts を使う。

Ubuntu 26.04 の AppArmor で「No usable sandbox!」が出た場合は `./guest` でゲストに入り、次の設定を適用する。対象はゲストの実験用バイナリのみ。再起動後は再適用する。

```sh
sed -e 's|profile chrome /opt/google/chrome/chrome|profile ipc425-chromium /home/ubuntu/work/src/out/IPC/chrome|' \
    -e '/include if exists/d' /etc/apparmor.d/chrome | sudo apparmor_parser -r
```

Space は記録が 128 MiB に達すると停止する。広告や同意画面で時間がかかったときは記録の終了理由を確認する。WebM の配信を停止するには `./guest 'sudo systemctl stop sample425'` を実行する。
