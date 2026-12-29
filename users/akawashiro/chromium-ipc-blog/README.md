# Chromium で YouTube の動画を再生するまでを記録する

[記事](article.md)の実験では、Ubuntu 26.04 の KVM ゲスト（4 vCPU、メモリ 6 GiB、ディスク 32 GiB）で Chromium と ProcInSh を動かします。
ホストの準備は[記事の付録](article.md)を参照してください。
以下のコマンドはホストのこのディレクトリで実行します。

## 録画する

```sh
./create_vm.sh
./install.sh
./space.sh
./exec_on_guest.sh 'date +%s%3N'
date +%s%3N
./record.sh
python3 analyze.py
work/env/bin/python screenshot.py
```

`install.sh` は apt で Snap 版 Chromium を入れ、公開リポジトリの最新の `main` からゲスト内で ProcInSh をビルドします。
SSH にはホストの 22426 番、[Space](http://127.0.0.1:9426/space) には 9426 番を使います。
録画前にホストとゲストの時計が合っていることを確認します。

Space の録画を開始してから Chromium を起動し、空白のタブで 4 秒待って[対象動画](https://www.youtube.com/watch?v=MGt25mv4-2Q)を開きます。
URL の指定から 6 秒以降に停止中のプレーヤーの再生ボタンを押します。
録画は約 100 秒間です。
広告や同意画面などで本編の再生を確認できない場合は解析を停止します。

## 記録を読む

ホストの `work/run` に以下のファイルができます。

- `space.json` は ProcInSh の録画です。
  [リプレイ](http://127.0.0.1:9426/replay/space/)で開けます。
- `state.json` は URL を開いた時刻、クリック時刻、ページの情報、再生位置、フレーム数などの記録です。
- `space.tsv` はプロセスの親、起動引数から判別した役割、Unix ドメインソケットの接続相手、443 番ポートへの通信先の一覧です。
- `activity.tsv` は相手を特定できたソケットごとの読み書きの量と回数です。
  両方の TSV の時刻は Space の録画開始からのミリ秒です。
- `targets.json` は各場面で選択する PID と時刻です。
  `screenshot.py` が読み込み、Space の画像を PNG で保存します。

録画や画像にはコマンドラインや通信先が含まれます。
共有する前に内容を確認してください。

[参考用の接続一覧](space.tsv)には最初の 16 秒間と 50 秒時点のスナップショットを、[読み書きの記録](activity.tsv)には最初の 16 秒間の PID 17592 の行を抜き出しました。
撮影する Renderer は、再生を確認した直後に Audio Service と直接つながっていたものを選びます。
この組が一つに絞れない場合、解析は TSV を保存したところで停止します。

## Space のリプレイを撮影する

録画と解析が終わったら、ホストで次のコマンドを実行します。

```sh
sudo apt install ffmpeg
work/env/bin/python connections.py
```

`connections.py` は Space で元の `space.json` を開き、検索欄に `chrome` と入力します。
`targets.json` の PID と時刻をもとに親が上になる向きで 0.5 倍速のリプレイを撮影し、次の GIF を `work/run` に保存します。

- [YouTube を開く前後の Network Service との通信](connections.gif)
- [再生ボタンを押す前の Audio Service との通信](audio-fds.gif)
- [再生ボタンを押す前後の GPU プロセスとの通信](playback-fds.gif)

撮影時刻や視点、線を探す範囲と FD は記事の録画に合わせています。
両端の PID と Renderer 側の FD が一致する線が見つからないときは、Renderer を選択した画面を撮影します。

## ゲストを削除する

```sh
./destroy_vm.sh
```

`work/chromium-vm/base.img` と `work/run` は残ります。
再計測するときは `work/run` を別名に退避し、ゲストを作り直します。
