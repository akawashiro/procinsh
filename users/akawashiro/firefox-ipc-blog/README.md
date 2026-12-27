# Firefox で YouTube のページ読み込みを記録する

[記事](article.md)の実験は Chromium 版と同じ Ubuntu 26.04.1 の KVM ゲストで実施した。ゲストには marionette_driver 3.8.0 と Mozilla 配布版 Firefox 162.0.2 と ProcInSh 0.3.0、ホストには Google Chrome（/usr/bin/google-chrome）、Python 3、Playwright が必要。以下はこの記事のディレクトリで実行する。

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
./guest 'date +%s%3N'
date +%s%3N
work/env/bin/python record.py
python3 analyze.py
work/env/bin/python screenshot.py
```

ホストとゲストの時計が同期していることを確認する。record.py はゲストに capture.py を送り、Firefox の準備ができてからホストで Space の記録を開始する。Marionette で新規プロファイルの Firefox を操作し、特権コンテキストで Services.profiler.dumpProfileToFileAsync を呼ぶため、実験用 Firefox の起動時だけ MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1 を指定している。ブラウザ操作用のポートはゲストのループバックにある。

capture.py は media.autoplay.default を 5 に設定し、ページを開く前に http-on-modify-request で通信を制限する。www.youtube.com、i.ytimg.com、fonts.gstatic.com への HTTPS リクエストのうち、文書、スクリプト、スタイルシート、フォントだけを許可し、videoplayback を含むパスも除外する。画像や動画、音声、追加の fetch などを制限しているため、通常の閲覧時とは表示や通信量が異なる。

[指定ページ](https://www.youtube.com/watch?v=MGt25mv4-2Q)を開き、WebDriver の Navigate が戻ってから 5 秒後に状態を調べた。今回の document.readyState は complete、first-contentful-paint はページ側の時計で 785 ms、動画のフレーム数は 0 だった。地域や同意画面の有無などで結果は変わり得る。

work/run に Firefox の profile.json、URL やタイトルなどの state.json、Space の space.json ができる。ゲスト側の記録先は ff425/run。生データには閲覧情報などが含まれるため公開しない。再計測前に両方のディレクトリを退避する。

## プロセスと通信の照合

- analyze.py は Firefox Profiler の pages で指定 URL のトップレベル文書を探す。空白タブ側は about:blank の記録があり、かつ Firefox 本体から LoadURI を受け取ったプロセスを選ぶ。各候補が一つに絞れることを前提とする。
- Space の記録の 60% までに取得した最後のスナップショットで、Firefox 本体の identity と子の parent_id を照合し、子孫をたどる。今回は記録開始から約 4.70 秒で本体を含めて 15 個だった。screenshot.py は同じ再生位置で二つの PID を順に検索し、ホスト側から blank.png と content.png を撮る。
- 各プロセスの meta.startTime とマーカー時刻を加え、Navigate 直前からページ状態を読み取るまでの IPC endpoint を対象にする。送受信 PID、メッセージ名、通し番号の組で一意に対応した通信だけを work/run/ipc.tsv に書く。時刻は Navigate 直前を基準としたミリ秒で、Space の記録開始からこの基準点までは今回約 148 ms。プロセス間の時刻差には時計の誤差も含まれる。[記事の抜粋](excerpt.tsv)は送信時刻順に並べた。
