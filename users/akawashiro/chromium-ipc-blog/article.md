# 初音ミクの Chrome の CM を開くと、最初の 1.5 秒に何が起きるのか

## 1. Chromium に YouTube の URL を渡す

[Google Chrome: Hatsune Miku](https://youtube.com/watch?v=MGt25mv4-2Q) を開く。普段の環境なら、そのまま自動再生が始まることもある。このとき Chromium は、どのプロセスにページを任せ、いつ画面に出すのだろうか。

今回、アドレスを渡してから約 **282 ミリ秒**で Chromium は新しいページの応答を受け入れた。最初のコンテンツが描かれたのは、ナビゲーション開始から **1.5 秒**後だった。その間、ブラウザ本体は何をほかのプロセスに頼んでいたのか。Linux の側と Chromium の側から同じ操作を追ってみた。

KVM 上の Ubuntu 26.04.1 LTS で、[Chromium 162.0.8241.0 のソース](https://chromium.googlesource.com/chromium/src/+/51804cf4e764e077a99a5c037b4eab70c871fd39/)を詳細トレース付きでビルドした。新しいプロファイルで URL を開き、HTML の応答を受け入れてから 6 秒間記録した。ここではページ本体、スクリプト、スタイルシート、フォントだけを許可した。映像と音声は取得していない。自動再生を含む通常のアクセスとは、この条件が違う。

最初に返ってきたのは HTML ですらなかった。ホスト名が一度変わっている。

```text
301 youtube.com application/binary
200 www.youtube.com text/html; charset=utf-8
```

最終応答を受け入れた約 6 秒後、ページのタイトルは「Google Chrome : Hatsune Miku (初音ミク) - YouTube」で、文書の状態は `complete` だった。Chromium の Paint Timing では最初の描画が 1,044 ms、最初のコンテンツ描画が 1,500 ms だ。後者には文字の描画も含まれる。動画の最初の絵が出た時刻はこの値からは分からない。

計測に使った[スクリプトと実験手順](README.md)も公開している。

## 2. Space で Chromium の通信相手を探す

ゲスト内に ProcInSh を立ち上げ、ホストのブラウザから SSH トンネルで Space を開いた。こうすると、記録画面を描くブラウザ自身が観測対象のプロセス群に紛れ込まない。

![指定 URL を開いている間にホストで撮影したゲストの Space](space-navigation.png)

画面上部に chrome が集まっている。Space で PID を検索し、ゲスト内で採取した起動引数と照合した。PID は再利用されるので、Linux の `/proc/PID/stat` にあるプロセス開始 tick も一致するものを選んだ。

| 役割 | PID | 見分ける手掛かり |
| --- | ---: | --- |
| Browser | 162875 | ブラウザ本体。ナビゲーションの進行を管理する |
| Network Service | 162916 | `--utility-sub-type=network.mojom.NetworkService` |
| Renderer | 162998 | `--type=renderer`。今回の URL を受け取ったプロセス |
| GPU / Viz | 162914 | `--type=gpu-process`。合成用フレームの受け手 |

Renderer はほかに 162941、163103、163105 もいた。なぜこの中から 162998 を選べたのか。次の節で見る `CommitNavigation` の引数に、指定した動画 ID を含む URL があり、その宛先が 162998 だったからだ。今回の記録終了時には Audio Service 専用の PID は見当たらなかった。

### ソケットの両端で数を合わせる

記録開始から約 2.12 秒後の Space のスナップショットで、Renderer と GPU の間に UNIX STREAM ソケットが見つかった。約 2.28 秒の活動記録には、次のように両端の読み書きが残った。

| プロセス | FD | ソケットの inode | 書き込み | 読み込み |
| --- | ---: | ---: | ---: | ---: |
| Renderer 162998 | 612 | 752757 | 104 B（1 回） | 64 B（1 回） |
| GPU 162914 | 631 | 752758 | 64 B（1 回） | 104 B（1 回） |

同じ接続の両端に別々の inode が付いている。Space が記録した相手側の FD をたどって初めて、この二行が同じ接続だと分かる。では、この接続を持つ Renderer は GPU にどんな仕事を頼んでいたのだろう。

## 3. Mojo のトレースで呼び出しを読む

Chromium はプロセスをまたぐ操作を Mojo のメソッドとして定義する。ビルド時に `extended_tracing_enabled=true` を指定し、`mojom`、`toplevel`、`mojom.flow`、`toplevel.flow` を記録した。[公式の抽出スクリプト](https://chromium.googlesource.com/chromium/src/+/51804cf4e764e077a99a5c037b4eab70c871fd39/tools/mojo_messages_log.py)で引数を読み、Perfetto の flow で `Send mojo message` と受信イベントを結んだ。

下表は[トレースから抜き出した6件](excerpt.tsv)を Space の記録開始からの時刻で並べた。URL を渡したのは 181.181 ms、Playwright が新しい文書の取り込みを確認したのは 463.119 ms だ。右端は受信時の Mojo ペイロード長で、受信までの時間にはスレッドが実行されるのを待つ時間も入る。

| 送信時刻 (ms) | 送信 PID → 受信 PID | 受信メソッド | 受信まで (ms) | B |
| ---: | --- | --- | ---: | ---: |
| 287.875 | 162916 → 162875 | `URLLoaderClient.OnReceiveRedirect` | 0.853 | 62896 |
| 295.608 | 162875 → 162916 | `URLLoader.FollowRedirect` | 0.097 | 416 |
| 427.855 | 162916 → 162875 | `URLLoaderClient.OnReceiveResponse` | 0.611 | 65400 |
| 442.831 | 162875 → 162998 | `NavigationClient.CommitNavigation` | 12.857 | 112448 |
| 1114.272 | 162998 → 162914 | `CompositorFrameSink.SubmitCompositorFrame` | 0.199 | 1832 |
| 1114.747 | 162914 → 162998 | `CompositorFrameSinkClient.DidReceiveCompositorFrameAck` | 0.053 | 24 |

### 301 を受け取ってから誰が次の要求を出すのか

Network Service が Browser に `OnReceiveRedirect` を送り、約 7.7 ms 後に Browser が `FollowRedirect` を送り返した。最初の通知の引数 `redirect_info` はログに型名だけが残った。そこで、HTTP のステータスとホスト名はブラウザの応答ログで確かめた。[url_loader.mojom](https://chromium.googlesource.com/chromium/src/+/51804cf4e764e077a99a5c037b4eab70c871fd39/services/network/public/mojom/url_loader.mojom)

続く `OnReceiveResponse` の送信側を公式ツールで読むと、次の行があった。

```text
head.mime_type: text/html
```

この応答を受け取ったのは Browser だ。本文を読むためのデータパイプのハンドルが一緒に渡る。表の 65,400 バイトはこの Mojo メッセージのペイロード長で、HTML 本文のダウンロード量を得るには別途転送量を調べる必要がある。

### どの Renderer がページを担当したのか

約 15 ms 後、Browser は `NavigationClient.CommitNavigation` を送った。ログの `common_params.url` はリダイレクト先の www 付き URL だった。Renderer 162998 に届いたこの呼び出しには応答があり、465.875 ms に逆方向の `Receive reply` へ向かう送信を確認した。ここで決まるのは新しい文書の扱いだ。描画の準備はまだ続く。[navigation_client.mojom](https://chromium.googlesource.com/chromium/src/+/51804cf4e764e077a99a5c037b4eab70c871fd39/content/common/navigation_client.mojom)

### GPU に渡すフレームは動画の一コマなのか

162998 が GPU に初めて `SubmitCompositorFrame` を送ったのは記録開始から 1,114.272 ms。続いて GPU が `DidReceiveCompositorFrameAck` を返している。フレームを受け付けたという通知で、モニターに表示された時刻はここからは決められない。[compositor_frame_sink.mojom](https://chromium.googlesource.com/chromium/src/+/51804cf4e764e077a99a5c037b4eab70c871fd39/services/viz/public/mojom/compositing/compositor_frame_sink.mojom)

今回、動画を受信しない条件でも、この Renderer から GPU へのフレーム提出は **54 回**あった。ページの文字やボタン、読み込み中の表示を描き直すだけでもフレームは生まれる。しかも最初の提出のペイロードは 1,832 バイトで、先ほどのソケットで数えた 104 バイトとは大きく違う。Space の集計には配送の遅れがあり、Mojo のメッセージは共有メモリや複数の経路も使える。この二つを一件の通信だと断定する根拠はない。

### 音声の開始指示はどこに現れるか

指定 URL の記録には `AudioOutputStream.Play` が出てこなかった。そこで同じゲストで、動くテストパターンに無音の Opus トラックを付けた WebM をローカル配信して、音声出力を有効にした場合と比べた。以下はこの別の実験の PID だ。

`AudioOutputStream.Play()` は出力ストリームに再生開始を指示する。引数も返信もない。対応する停止指示は `Pause()` だ。音声のサンプルを置く共有メモリと、読み書きのタイミングを知らせるソケットは ReadWriteAudioDataPipe がまとめて渡す。そのため、Play の呼び出し回数から鳴った音の長さを計算することはできない。[audio_output_stream.mojom](https://chromium.googlesource.com/chromium/src/+/main/media/mojo/mojom/audio_output_stream.mojom)・[audio_data_pipe.mojom](https://chromium.googlesource.com/chromium/src/+/main/media/mojo/mojom/audio_data_pipe.mojom)

今回、Renderer 160354 から Audio Service（PID 160441）に届いた Play は記録中に一回だった。動画内の時刻は約 10 秒の観測で 0 秒から 7.996 秒まで進んだ。受信側の payload_size は 8 バイト。この対照実験で Renderer と Audio Service の間に見つかったソケットでは、一集計区間に Renderer が 104 バイトを書き込んだ。こちらも合計バイト数から Play の呼び出しを直接識別することはできない。

この比較で、ページを開くだけで発生する通信と、音声ストリームの再生指示を区別できた。Space の線を手掛かりに通信相手を絞り、Mojo の引数と返信を読む。そうすると、同じ Chromium のウィンドウを見ていても、ネットワーク応答、文書の切り替え、描画、音声出力を別々の出来事として追える。
