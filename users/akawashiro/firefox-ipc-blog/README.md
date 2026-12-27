# Firefox で YouTube のページ読み込みを記録する

[記事](article.md)の実験は 新規に作成した Ubuntu 26.04.1 の KVM ゲスト（4 vCPU、6 GiB RAM、32 GiB ディスク）で実施した。ゲストには marionette_driver 3.8.0 と Ubuntu の apt で導入する Snap 版 Firefox と ProcInSh 0.3.0、ホストには Google Chrome（/usr/bin/google-chrome）、Python 3、Playwright が必要。以下はこの記事のディレクトリで実行する。

## ゲストの準備

[記事の第1章](article.md)に KVM の準備から起動までのコマンドを掲載した。毎回 create_vm.sh で新しい VM を作成する。provision.sh がゲスト内で `cargo install procinsh --version 0.3.0 --locked` を実行し、space.sh が Xvfb と ProcInSh を起動する。

## Firefox の導入と記録

```sh
./install.sh
python3 -m venv work/env
work/env/bin/pip install playwright
./exec_on_guest.sh 'date +%s%3N'
date +%s%3N
work/env/bin/python record.py
python3 analyze.py
work/env/bin/python screenshot.py
bash destroy_vm.sh
```

ホストとゲストの時計が同期していることを確認する。record.py はゲストに capture.py を送り、Firefox の準備ができてからホストで Space の記録を開始する。Firefox の操作とプロファイルの保存には Marionette を使う。

capture.py は media.autoplay.default を 5 に設定し、ページを開く前に http-on-modify-request で通信を制限する。www.youtube.com、i.ytimg.com、fonts.gstatic.com への HTTPS リクエストのうち、文書、スクリプト、スタイルシート、フォントだけを許可し、videoplayback を含むパスも除外する。画像や動画、音声、追加の fetch などを制限しているため、通常の閲覧時とは表示や通信量が異なる。

[指定ページ](https://www.youtube.com/watch?v=MGt25mv4-2Q)を開き、WebDriver の Navigate が戻ってから 5 秒後に状態を調べた。今回の document.readyState は complete、first-contentful-paint はページ側の時計で 832 ms、動画のフレーム数は 0 だった。地域や同意画面の有無などで結果は変わり得る。

work/run に Firefox の profile.json、URL やタイトルなどの state.json、Space の space.json ができる。destroy_vm.sh はゲストの停止後に work/firefox-vm を削除する。再計測前にホストの work/run を退避する。

## プロセスと通信の照合

- analyze.py は Firefox Profiler の pages で指定 URL のトップレベル文書を探す。空白タブ側は about:blank の記録があり、かつ Firefox 本体から LoadURI を受け取ったプロセスを選ぶ。各候補が一つに絞れることを前提とする。
- Space の記録の 60% までに取得した最後のスナップショットで、Firefox 本体の identity と子の parent_id を照合し、子孫をたどる。今回は記録開始から約 3.94 秒で本体を含めて 15 個だった。screenshot.py は同じ再生位置で二つの PID を順に検索し、ホスト側から blank.png と content.png を撮る。
- 各プロセスの meta.startTime とマーカー時刻を加え、Navigate 直前からページ状態を読み取るまでの IPC endpoint を対象にする。送受信 PID、メッセージ名、通し番号の組で一意に対応した通信だけを work/run/ipc.tsv に書く。時刻は Navigate 直前を基準としたミリ秒で、Space の記録開始からこの基準点までは今回約 120 ms。プロセス間の時刻差には時計の誤差も含まれる。[記事の抜粋](excerpt.tsv)は送信時刻順に並べた。
