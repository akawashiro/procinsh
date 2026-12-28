# Firefox で YouTube の動画を再生するまでを記録する

[記事](article.md)の実験は 新規に作成した Ubuntu 26.04.1 の KVM ゲスト（4 vCPU、6 GiB RAM、32 GiB ディスク）で実施した。ゲストには marionette_driver 3.8.0 と Ubuntu の apt で導入する Snap 版 Firefox と 最新の main からビルドした ProcInSh、ホストにはGoogle Chrome（/usr/bin/google-chrome）、Python 3、Playwright が必要。以下はこの記事のディレクトリで実行する。

## ゲストの準備

[記事](article.md)の付録に KVM ホストの準備からゲストの起動までのコマンドを掲載した。毎回 create_vm.sh で新しい VM を作成する。install.sh でゲストに ProcInSh、Xvfb、Firefox、Marionette クライアントを入れ、space.sh で Xvfb と ProcInSh を起動する。

## Firefox の導入と記録

```sh
./install.sh
./space.sh
./exec_on_guest.sh 'date +%s%3N'
date +%s%3N
./record.sh
python3 analyze.py
work/env/bin/python screenshot.py
bash destroy_vm.sh
```

ホストとゲストの時計が同期していることを確認する。record.py はゲストに capture.py を送り、ホストで Space の録画開始を確認してからゲストで Firefox を起動する。Firefox の操作とプロファイルの保存には Marionette を使う。

capture.py は空白のタブで 4 秒待ってから[対象動画](https://www.youtube.com/watch?v=MGt25mv4-2Q)を開く。自動再生を制限し、URL 指定から 6 秒以降に停止中のプレーヤーの再生ボタンを押す。録画は約 100 秒間。広告や同意画面などの影響で再生できないことがある。

## 記録の読み方

ホストの work/run に以下のファイルができる。再計測するときはこのディレクトリを退避し、新しいゲストを用意する。

- space.json は ProcInSh の録画、profile.json は Firefox Profiler の記録。
- state.json には URL 指定時刻、計測終了時刻、ページの情報、Firefox 本体の PID が入る。広告表示中と一時停止中のサンプルを除き、対象ページで再生位置とフレーム数の両方が増えたことを確認する。
- analyze.py は space.json と state.json から、Firefox 本体と子孫の数、対象プロセスの名前、Unix ドメインソケットの接続相手、本体の TCP 443 番への接続先を space.tsv に出力する。RDD と Utility との通信量は activity.tsv に出力する。時刻は Space の録画開始からのミリ秒。記事には最初の 16 秒間の[接続](space.tsv)と[通信量](activity.tsv)を掲載した。
- targets.json は場面ごとの PID と録画開始からのミリ秒。screenshot.py が読み込み、startup.png、empty-tab.png、navigation.png、handoff.png、render.png、playback.png を撮影する。録画開始から 50 秒の時点で対象プロセスが動いていれば、記事冒頭の content.png も撮影する。

補足の Firefox Profiler の記録を調べるには `python3 profiler.py` を実行する。対象ページの PID を表示し、送受信 PID、メッセージ名、通し番号が一意に対応した通信を work/run/ipc.tsv に出力する。[記事の抜粋](excerpt.tsv)も同じ形式。

ゲストで Firefox を一つだけ起動し、再生時に UNIX STREAM で直接接続した Isolated Web Co と RDD Process の組が一つに絞れることを前提にしている。再生を確認できない場合は analyze.py が停止する。録画にはアクセス先やコマンドラインなどが含まれるため、共有前に内容を確認する。

destroy_vm.sh はゲストの停止後に work/firefox-vm 内の base.img を残してほかのファイルを削除する。ホストの work/run は残る。
