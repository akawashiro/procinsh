# 初音ミクの Chrome の CM を再生すると、Chromium の内部では何が起きるのか

> 公式 CM の計測に先立ち、無音のテスト映像で通信を記録した。以下の PID、時刻、画像はいずれもこの予備実験のものだ。

## 1. Chromium で初音ミクの Google Chrome の CM を再生する

Linux のデスクトップで Chromium を新しいプロファイルから起動し、[Google Chrome: Hatsune Miku](https://youtube.com/watch?v=MGt25mv4-2Q) を開く。再生ボタンを押すと、スピーカーから音が出て、ウィンドウの中で映像が動き始める。

ここで一度、動画の読み込みが進んだところで一時停止してみよう。画面には最後の絵が残る。再生を再開すると、すでに読み込んだ部分なら、新しいネットワーク応答を待たずに音が出ることもある。ネットワークから受け取る時刻、画面に出す時刻、音を鳴らす時刻はそれぞれ違う。では、その間をつなぐプロセスはどんな指示をやり取りするのだろう。

## 2. ProcInSh の Space で通信相手を探す

最初の手掛かりは Chromium のコマンドラインだ。Space で起動した Browser の PID を控え、子プロセスの引数を開く。

| 探す引数 | 読み取れる役割 |
| --- | --- |
| ブラウザ本体の起動コマンド | Browser がタブやサービスの起動を管理する |
| `--type=renderer` | Renderer がページのスクリプトやレイアウトを処理する |
| `--type=gpu-process` | GPU プロセス。Viz によるフレーム合成の実行先を調べる候補 |
| `--utility-sub-type=audio.mojom.AudioService` | 音声サービスを動かす Utility |
| `--utility-sub-type=network.mojom.NetworkService` | ネットワークサービスを動かす Utility |

同じ引数の Renderer が複数あれば、動画を開いた時点で増えた PID を候補にする。別サイトの埋め込みフレームにも Renderer が割り当てられるため、動画のタブと PID の対応は Chromium のタスクマネージャーの「プロセス ID」列でも確かめる。サービスが Browser 内に同居する構成では、そのサービスだけの PID は現れない。[Network Service の実行形態](https://chromium.googlesource.com/chromium/src/+/main/services/network/README.md)

Space で線を選び、両端の PID、ファイル記述子、ソケットやパイプの種類を読む。線があるだけでは、再生中にデータが流れたかは分からない。記録をリプレイして、同じ端点で読み書きの回数とバイト数が増えた区間を探す。Unix ソケットの両端は異なる inode を持ち得るので、相手を決めるにはスナップショットの端点と peer の組を使う。

### 一つのタブに Renderer はいくつあるか

Ubuntu 26.04.1 LTS の KVM ゲストで、詳細トレース付きの Chromium 162.0.8241.0 を起動した。ゲスト内の HTTP サーバーで 640×360、24 fps の WebM を配信した。映像は動くテストパターンで、音声は無音の Opus。ゲスト内で ProcInSh を動かし、ホスト側のブラウザで Space を記録した。画面の右上寄りに chrome が集まっている。

![無音の WebM を開いたゲストをホストの Space で観測した画面](space-sample.png)

Browser は PID 160228。Renderer には 160296、160304、160354 の三つがあった。このうち 160354 は、ネットワーク応答を受け取り、音声再生を指示し、画面の合成用フレームを渡している。どの呼び出しからそう読めたのか、次の節で追っていく。Network Service は 160271、Audio Service は 160441、GPU は 160268 に分かれていた。Xvfb と仮想音声出力を使ったので、GPU というプロセス名からハードウェアデコードの有無や実際のスピーカー出力は判定できない。

Space の記録開始から約 5.16 秒の集計を見ると、Renderer の FD 629（ソケット inode 715299）と Audio Service の FD 610（715300）が接続していた。Renderer 側で 104 バイトの書き込みと 64 バイトの読み込み、サービス側では逆向きに同じバイト数を記録した。ここまでで通信相手と方向が分かる。次に知りたいのは、その中にどんな指示が含まれていたかだ。

## 3. Mojo のメソッドから通信の意味を読む

Chromium の Mojo は、別のプロセスにあるオブジェクトのメソッドを呼び出せる。どの引数を渡すか、結果を返すかは `.mojom` ファイルが規定する。詳細トレースを有効にしたビルドでは、その呼び出しの引数や返り値まで記録できる場合がある。[公式の抽出スクリプト](https://chromium.googlesource.com/chromium/src/+/HEAD/tools/mojo_messages_log.py)

Perfetto の flow をたどると、低水準の `Send mojo message` から、別の PID の受信メソッドへ矢印が伸びていた。下表はそのうち三件を抜き出したものだ。時刻はホストの Space 記録開始をゼロにそろえた。送信から受信までの差には、受け手が処理を始めるまでの待ち時間も入る。

| 送信時刻 (ms) | 送信 PID → 受信 PID | 受信メソッド | 受信まで (ms) | payload_size (B) |
| ---: | --- | --- | ---: | ---: |
| 2111.435 | 160271 → 160354 | URLLoaderClient.OnReceiveResponse | 0.256 | 2032 |
| 2163.561 | 160354 → 160268 | CompositorFrameSink.SubmitCompositorFrame | 0.197 | 9624 |
| 2594.392 | 160354 → 160441 | AudioOutputStream.Play | 0.352 | 8 |

公式スクリプトのログには最初の応答で `head.mime_type: text/html`、次の応答で `head.mime_type: video/webm` が現れた。同じメソッドがページの読み込みと動画の読み込みの両方に使われている。

### ネットワークから届くのは何か

`URLLoaderClient.OnReceiveResponse` の引数には応答ヘッダーの情報を持つ `head`、本文を読むための `body`、キャッシュ用のメタデータがある。ここで `body` の型に注目したい。受け手が手にするのはデータパイプの読み出し口だ。この通知の時点で動画全体を受信し終えている必要はない。読み込みの終了やエラーは別の `OnComplete` で伝わる。YouTube のページには画像やスクリプトへの要求もあるので、メソッド名だけから動画の断片とは判定できない。[url_loader.mojom](https://chromium.googlesource.com/chromium/src/+/main/services/network/public/mojom/url_loader.mojom)

### 音を出し続けるのに Play は何回必要か

`AudioOutputStream.Play()` は出力ストリームに再生開始を指示する。引数も返信もない。対応する停止指示は `Pause()` だ。音声のサンプルを置く共有メモリと、読み書きのタイミングを知らせるソケットは ReadWriteAudioDataPipe がまとめて渡す。そのため、Play の呼び出し回数から鳴った音の長さを計算することはできない。[audio_output_stream.mojom](https://chromium.googlesource.com/chromium/src/+/main/media/mojo/mojom/audio_output_stream.mojom)・[audio_data_pipe.mojom](https://chromium.googlesource.com/chromium/src/+/main/media/mojo/mojom/audio_data_pipe.mojom)

今回、Renderer 160354 から Audio Service に届いた Play は記録中に一回だった。動画内の時刻は約 10 秒の観測で 0 秒から 7.996 秒まで進んだ。受信側の payload_size は 8 バイト。Space で見た 104 バイトには集計区間内の別の操作も含まれ得るので、その全量を Play のサイズとして扱うことはできない。

### 画面に出すフレームを渡す

`CompositorFrameSink.SubmitCompositorFrame` は、描画先を識別する LocalSurfaceId、合成するフレーム、必要に応じて入力位置の判定に使う情報を渡す。動画の周りのボタンや字幕も画面を構成する。提出されたフレームの数をそのまま動画のデコード枚数として数えると、こうした更新も混ざる。クライアントへの `DidReceiveCompositorFrameAck` は次の提出を制御する手掛かりで、モニターに映った瞬間を示すには別途表示時刻の情報が要る。[compositor_frame_sink.mojom](https://chromium.googlesource.com/chromium/src/+/main/services/viz/public/mojom/compositing/compositor_frame_sink.mojom)

Space に戻ると、一つのソケットに複数の操作が重なったり、共有メモリ上のデータに対して通知だけが流れたりする。二つの記録から言える範囲を判断するには、PID と時間帯に加えて、メソッドの向き、引数の型、応答の有無まで見る必要がある。

実際に 160354 から 160268 へ届いた SubmitCompositorFrame は記録全体で 74 回だった。公式ログでは LocalSurfaceId の親と子のシーケンス番号がそれぞれ 2 と 1。一方、frame の欄には型名だけが出ていた。24 fps の動画が約 8 秒進んだという情報と見比べても、特定の Mojo 呼び出しを数えただけでは再生フレーム数は復元できない。
