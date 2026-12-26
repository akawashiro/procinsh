# 再生ボタンを押していないのに、誰が Chromium に Play を送ったのか

動画の URL を開くと、何も押していないのに再生が始まる。Linux から見ると、同じ名前の `chrome` がいくつも動いている。このうち、どれが再生開始を指示したのだろう。

音声出力に絞って追ってみると、再生開始の指示は **Renderer から Audio Service に一度だけ**届いた。ところが、二つのプロセスを結ぶソケットでは、その後も短い通信が繰り返される。ある区間では、44 回書いて合計 176 バイト。1 回あたり、たった 4 バイトだ。

## 1. URL を開いたとき、どの chrome が動くのか

きっかけは、[Google Chrome: Hatsune Miku](https://youtube.com/watch?v=MGt25mv4-2Q) を開くとそのまま CM が流れ始めることだった。まずこの URL を、Ubuntu 26.04.1 の KVM ゲストでビルドした Chromium 162.0.8241.0 に渡した。ゲスト内の ProcInSh にホストから接続して、Space の記録を取りながら Chromium 自身にも通信を記録させた。

![YouTube のページを担当した Renderer を中心に拡大した Space。右欄に PID 162998 と --type=renderer が見える](space-navigation.png)

中央の白い枠で囲まれた柱が、視聴ページを担当したプロセスだ。右の詳細欄を見ると PID は 162998、起動引数は `--type=renderer`。ほかにも Renderer が三ついた。どれがこのページを開いたかは、Chromium のプロセス間通信に使われる Mojo の記録から特定できる。

最初のアクセスには `youtube.com` が HTTP 301 を返し、`www.youtube.com` への転送後に HTTP 200 が返った。Browser が Renderer に送った `NavigationClient.CommitNavigation` の引数を見ると、`common_params.url` に転送後の URL が入っていた。Perfetto でこのメッセージの送信から受信までをたどると、矢印の先が 162998 だった。[NavigationClient の定義](https://chromium.googlesource.com/chromium/src/+/51804cf4e764e077a99a5c037b4eab70c871fd39/content/common/navigation_client.mojom)

この計測ではページ本体と静的リソースに通信を絞った。動画と楽曲の取得を止めた状態でも、162998 は GPU プロセスに 54 回も `SubmitCompositorFrame` を送った。ページの表示だけでもこれだけ描画が起きる。フレームを数えるだけで動画の自動再生を判定するのは難しい。

## 2. 自動再生が始まる瞬間を捕まえる

そこで、同じゲストに 20 秒の WebM を置き、HTTP で次の一行を配信した。ここからの PID と時刻はすべて、このローカル動画を自動再生したときのものだ。公式 CM の自動再生は未計測だ。

```html
<video autoplay controls src="test.webm"></video>
```

映像は 24 fps のテストパターン。音声には無音の Opus トラックを入れ、プレーヤーのミュートは解除した。こうすれば音声出力の経路も通る。新規プロファイルで毎回同じ動作にするため、起動引数に `--autoplay-policy=no-user-gesture-required` を指定した。この条件での操作は URL を開くだけだ。再生ボタンのクリックも JavaScript の `play()` 呼び出しも行っていない。

ページを開き始めて約 **553 ミリ秒後**、動画要素で `playing` イベントが発生した。その後の確認では再生位置が 3.565 秒まで進み、`paused` と `muted` はどちらも false だった。では、イベントが届く直前まで時計を戻してみよう。

![自動再生したタブの Renderer。選択中の PID 163968 と自動再生の起動引数を右欄で確認できる](space-renderer.png)

このタブの Renderer は 163968。右側の起動引数には先ほど指定した自動再生の設定も見える。Space の記録開始を 0 として、Mojo の送信を順に並べた。URL を渡したのは 163.6 ms、`playing` は 717.0 ms だ。

| 時刻 (ms) | 送信元 → 受信先 | 何を伝えたか |
| ---: | --- | --- |
| 182.4 | Network → Browser | HTML の応答が届いた |
| 187.4 | Browser → Renderer | この文書をタブに読み込む |
| 222.5 | Network → Renderer | WebM の応答が届いた |
| 283.1 | Renderer → GPU | 合成用フレームを提出する |
| 326.4 | Renderer → Browser | 音声出力デバイスの利用を申請する |
| 703.0 | Browser → Renderer | 利用申請への応答を返す |
| 704.4 | Renderer → Browser | 音声出力ストリームを取得する |
| **708.3** | **Renderer → Audio Service** | **再生を開始する** |
| 711.1 | Renderer → GPU | 複数の描画処理をまとめて渡す |

Network Service は PID 163880、Browser は 163841、GPU は 163878。表の最初と三行目は、どちらも `URLLoaderClient.OnReceiveResponse` だ。公式の抽出ツールで `head.mime_type` を読むと、最初は `text/html`、次は `video/webm` だった。応答を受けるプロセスも途中で変わっている。本文は引数 `body` で受け取ったデータパイプから読む。[URLLoaderClient の定義](https://chromium.googlesource.com/chromium/src/+/51804cf4e764e077a99a5c037b4eab70c871fd39/services/network/public/mojom/url_loader.mojom)

音声の利用申請に対する返事には `state: 0` とあった。Chromium の列挙型を開くと、0 は `OUTPUT_DEVICE_STATUS_OK` だ。返事の約 5.3 ms 後、Renderer は Browser を経由せず、Audio Service に直接 `AudioOutputStream.Play()` を送っていた。これが、再生ボタンを押さなかった今回の実験で見つけた Play だ。[利用申請の定義](https://chromium.googlesource.com/chromium/src/+/51804cf4e764e077a99a5c037b4eab70c871fd39/third_party/blink/public/mojom/media/renderer_audio_output_stream_factory.mojom)・[応答値の意味](https://chromium.googlesource.com/chromium/src/+/51804cf4e764e077a99a5c037b4eab70c871fd39/media/base/output_device_info.h)・[9 件のトレース抜粋](excerpt.tsv)

## 3. Play が一回だけなら、その後の 4 バイトは何か

![Audio Service を選択した Space。右欄の PID は 164055、utility-sub-type は audio.mojom.AudioService](space-sample.png)

今度は受け手の 164055 に寄ってみた。右側に `--utility-sub-type=audio.mojom.AudioService` とある。Space で先ほどの Renderer との接続を調べると、両者をつなぐ UNIX STREAM ソケットが二組見つかった。

| Renderer の FD | Audio Service の FD | 観測した読み書き |
| ---: | ---: | --- |
| 628 | 610 | 約 3.13 秒の集計で Renderer が 104 B を書き、64 B を読んだ |
| 627 | 611 | 約 6.15 秒の集計で両者がそれぞれ 176 B を 44 回に分けて書き、同量を 44 回に分けて読んだ |

二組目は、別の区間を取っても 21 回で 84 バイト、43 回で 172 バイト。いずれも平均 4 バイトだ。しかも、両方向で同じように読み書きしている。何を送り合っているのだろう。

Chromium の [audio_data_pipe.mojom](https://chromium.googlesource.com/chromium/src/+/51804cf4e764e077a99a5c037b4eab70c871fd39/media/mojo/mojom/audio_data_pipe.mojom) に、この数字と合う説明がある。音声データを要求する側が、ソケットに 32 ビットの通し番号を書き込む。相手は共有メモリ上のバッファに音声サンプルを書き込み、終わったら同じ番号をソケットに書き戻す。次の要求では番号が一つ進む。

32 ビットはちょうど 4 バイト。ProcInSh で観察した往復のサイズはこの仕組みと合う。記録したのはバイト数と回数までで、通し番号そのものは読んでいない。Space の一つの集計行を個々の Mojo 呼び出しに割り当てることもできない。

それでも、最初の疑問には答えられる。今回の自動再生では、Renderer が音声の利用許可を受け取り、Audio Service に一度だけ Play を送った。[Play の定義](https://chromium.googlesource.com/chromium/src/+/51804cf4e764e077a99a5c037b4eab70c871fd39/media/mojo/mojom/audio_output_stream.mojom)には引数も戻り値もない。再生を続けるための音声サンプルは共有メモリに置き、ソケットでは次のバッファを用意するタイミングを知らせ合える。短い通信が続いていた理由は、音声を置く場所と、準備ができたと知らせる場所が別々だからだ。

---

計測には `extended_tracing_enabled=true` でビルドした Chromium と ProcInSh 0.3.0 を使った。Perfetto の flow で送信元と受信先を対応付け、Space の PID と開始 tick で照合した。[実験手順とスクリプト](README.md)
