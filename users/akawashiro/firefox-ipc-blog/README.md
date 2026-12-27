# Firefox で WebM の自動再生を記録する

[記事](article.md)の実験は Chromium 版と同じ Ubuntu 26.04.1 の KVM ゲストで実施した。ゲストには Mozilla 配布版 Firefox 162.0.2 と ProcInSh 0.3.0、ホストには FFmpeg、Google Chrome（/usr/bin/google-chrome）、Python 3、Playwright が必要。以下はこの記事のディレクトリで実行する。

## ゲストの準備

Chromium 版の VM を再利用する場合は、起動中のゲストに対して既存の work/vm へのリンクを作る。ゲストの Xvfb（:42）と ProcInSh、SSH トンネルが起動していれば、Firefox の導入に進める。

```sh
mkdir -p work
ln -s "$(realpath ../chromium-ipc-blog/work/vm)" work/vm
./guest 'systemctl is-active ipc-space ipc-display'
```

新規に用意する場合は [Chromium 版の VM 手順](https://github.com/akawashiro/procinsh/tree/eda0a419/users/akawashiro/chromium-ipc-blog)から VM 起動用のシェルスクリプトだけを使う。ホストに KVM、QEMU、cloud-localds、Ubuntu cloud image keyring、Node.js、Rust、リポジトリのビルド依存が必要。24 vCPU、40 GiB RAM、最大 290 GiB のスパースディスクを使う。

```sh
git fetch https://github.com/akawashiro/procinsh.git docs/chromium-ipc
for script in vm.sh provision.sh space.sh desktop.sh; do
    git show "eda0a419:users/akawashiro/chromium-ipc-blog/$script" > "$script"
    chmod +x "$script"
done
./vm.sh
# SSH が立ち上がってから実行
./guest 'cloud-init status --wait'
./provision.sh
./desktop.sh
```

## Firefox の導入と記録

```sh
./install.sh
python3 -m venv work/env
work/env/bin/pip install playwright
./sample.sh
./guest 'date +%s%3N'
date +%s%3N
work/env/bin/python record.py
python3 analyze.py
work/env/bin/python screenshot.py
```

sample.sh はホストで無音トラック付きの WebM を作成し、ゲスト内の 127.0.0.1:8425 で配信する。Chromium 版の sample425 がすでに同じ動画を autoplay 付きで配信していればこの手順は省ける。

ホストとゲストの時計が同期していることを確認する。record.py はゲストに capture.py を送り、Firefox の準備ができてからホストで Space の記録を開始する。Marionette で新規プロファイルの Firefox を操作し、特権コンテキストで Services.profiler.dumpProfileToFileAsync を呼ぶため、実験用 Firefox の起動時だけ MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1 を指定している。media.autoplay.default は 0。ブラウザ操作用のポートはゲストのループバックにある。

work/run に Firefox の profile.json、再生位置などの state.json、Space の space.json ができる。ゲスト側の記録先は ff425/run。生データは公開しない。再計測前に両方のディレクトリを退避する。

## 音声なしの比較

```sh
./video-only.sh
mv work/run work/with-audio
./guest 'mv ff425/run ff425/with-audio'
sed -i 's/127.0.0.1:8425/127.0.0.1:8426/' capture.py
work/env/bin/python record.py
python3 analyze.py
sed -i 's/127.0.0.1:8426/127.0.0.1:8425/' capture.py
```

video-only.sh は映像を再圧縮せず音声トラックを外し、双方の映像パケットの SHA-256 を表示する。同じ HTML をゲストの 8426 番で配信する。計測終了後に実験用の配信を停止するには `./guest 'sudo systemctl stop sample425 video425'` を実行する。

## 読み方

- analyze.py は各プロセスの meta.startTime とマーカー時刻を加え、WebDriver の Navigate 直前から再生状態を読み取るまでの endpoint を対象にする。送受信 PID、メッセージ名、通し番号の組で一意に対応したプロセス間通信だけを ipc.tsv に書く。プロセス間の時刻差には時計の誤差も含まれる。
- Space の開始から Navigate までのオフセットを端末に表示する。記事の例では約 190 ms。Space の FD 接続はスナップショットから双方の PID が一致するものを探す。PID は短い記録内で再利用されていない前提。FD と inode は毎回変わる。
- screenshot.py はホストで Space のリプレイを開き、記録の 60% の時点で止める。Decode の送受信 PID を検索し、プロセスごとにカメラを寄せて撮る。記事の画像は content.png と rdd.png。
