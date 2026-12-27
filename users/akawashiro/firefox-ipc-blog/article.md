# Firefox で動画を自動再生すると、なぜ二つのプロセスに Decode が届くのか

動画を一つ開いた。Firefox の通信記録を眺めていると、同じタブがほとんど同じ時刻に、二つの相手にデコードを頼んでいた。しかも、どちらの依頼にも同じ番号が付いている。

```text
171.804 ms   169368 → 169219   PRemoteDecoder::Msg_Decode   -5
185.235 ms   169368 → 169313   PRemoteDecoder::Msg_Decode   -5
```

同じものを二度デコードしているのだろうか。Linux から見える通信相手と、Firefox の中でやり取りされるメッセージを突き合わせてみた。

## 1. 配布版 Firefox のまま IPC を記録する

前回、Chromium の詳細トレースを有効にするために、ビルドだけで 1 時間 29 分 36 秒かかった。今回は Mozilla が配布している Linux 版 Firefox 162.0.2 を展開して、そのまま使えた。Firefox Profiler にプロセス間通信を記録する機能が入っていたからだ。

```bash
export MOZ_PROFILER_STARTUP=1
export MOZ_PROFILER_STARTUP_FEATURES=ipcmessages,markersallthreads
```

舞台は Ubuntu 26.04.1 の KVM ゲスト。Chromium の自動再生実験と同じ 20 秒の WebM をゲスト内で HTTP 配信した。映像は 640×360、毎秒 24 フレームの動くテストパターンで、無音の Opus トラックも付いている。ページに書いたのはこの一行だ。

```html
<video autoplay controls src="test.webm"></video>
```

新規プロファイルで自動再生を許可し、URL を開く。再生ボタンには触れない。約 5.2 秒後に動画要素を調べると、再生位置は 3.148 秒。ミュートも一時停止もオフで、動画要素が報告した総フレーム数は 75 だった。

ここで Firefox Profiler の記録をローカルに保存した。記録中はホストのブラウザで ProcInSh の Space を開き、ゲスト内のプロセスと IPC を同時に記録している。実験中に Firefox のビルドは一度もしていない。[再現手順とスクリプト](README.md)

## 2. タブから伸びる二本のソケット

![Space で動画のタブに寄った画面。選択中の PID は 169368、右に親 PID 169061 が読める](content.png)

白い枠で囲まれているのが冒頭の送信元、PID 169368 だ。Space の表示は `Isolated Web Co`。Firefox Profiler では `Isolated Web Content` という名前が付いている。周りにも Web Content がいくつもあるので、名前だけで動画のタブを選ぶのは難しい。

この PID には、ページを開く操作から約 50 ミリ秒後に、親プロセス 169061 から `PHttpBackgroundChannel::Msg_OnTransportAndData` が届いた。その後、同じ PID から二つの相手に `PRemoteDecoder` の作成要求が出ている。ここで Firefox Profiler から Space に戻り、PID 169368 を検索して接続先をたどった。

| タブ側の FD | 相手のプロセス | 相手側の FD | ソケットの inode（タブ側 / 相手側） |
| ---: | --- | ---: | --- |
| 25 | RDD Process（169219） | 24 | 806066 / 806065 |
| 46 | Utility Process（169313） | 24 | 806063 / 806064 |

どちらも UNIX STREAM ソケットだ。相手側の FD は二つとも 24 だが、FD の番号はプロセスごとに割り当てられる。表の一行目を見ると、Space の記録開始から約 1.14 秒の集計で、タブが 15 回に分けて 3,996 バイトを書き、RDD 側が 15 回に分けて同じ量を読んでいた。

![RDD Process にカメラを移した Space。右側の起動引数の末尾が rdd になっている](rdd.png)

RDD は Remote Data Decoder。名前からしてデコードを頼まれそうなプロセスだ。では、もう一方の Utility Process は何をしているのだろう。

## 3. 同じ番号の依頼に、それぞれ返事が来た

Firefox はプロセス間で交わすメッセージを IPDL という言語で定義している。冒頭の Decode を Firefox 162.0.2 のソースで探すと、次の一行が見つかった。[PRemoteDecoder.ipdl](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/dom/media/ipc/PRemoteDecoder.ipdl)

```text
async Decode(ArrayOfRemoteMediaRawData data) returns (DecodeResultIPDL result);
```

渡すのは圧縮されたメディアデータの配列。処理が終わると、デコード結果かエラーを非同期で返す。そこで、送信側と受信側の両方に残る記録から、要求と返信を拾ってみた。

| URL を開く操作から | 送信元 → 受信先 | メッセージ | 通し番号 |
| ---: | --- | --- | ---: |
| 171.804 ms | タブ → RDD | Decode | −5 |
| 172.277 ms | RDD → タブ | Reply_Decode | −5 |
| 185.235 ms | タブ → Utility | Decode | −5 |
| 185.754 ms | Utility → タブ | Reply_Decode | −5 |

二つの相手はそれぞれ返事をしていた。通し番号だけでログを検索すると、この四行が混ざる。そこで送受信 PID、メッセージ名、通し番号を組み合わせ、送信と受信が一件ずつ見つかったものだけを数えた。転送途中にもマーカーが出るので、両端の `endpoint` に絞っている。[送信・受信時刻を含む抜粋](excerpt.tsv)

すると、同じ観測区間に RDD へは **87 件**、Utility へは **278 件**の Decode が届いていた。回数が大きく違う。動画要素の 75 フレームとも一致しない。先ほどの定義どおり、一つの要求は配列を受け取れるし、まだ画面に出ていない分も先に処理できる。

### 映像の手掛かりは、デコードの次にあった

最初の RDD の返信から約 1.4 ミリ秒後、RDD は親プロセスへ `PVideoBridge::Msg_PTextureConstructor` を送っていた。IPDL を読むと、描画に使う表面を記述する `SurfaceDescriptor` などを渡してテクスチャを作る操作だ。映像の経路に RDD が参加していることが、プロセス名以外からも分かる。[PVideoBridge.ipdl](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/gfx/layers/ipc/PVideoBridge.ipdl)

続いて 186.030 ms にタブから親へ `PImageBridge::Msg_Update`、206.674 ms に親からタブへ `Msg_DidComposite` が飛んだ。前者は合成に必要な操作をまとめて渡し、後者は合成の通知を返す。これらが同じ一枚の絵に対応するかどうかは、時刻だけでは判定できない。[PImageBridge.ipdl](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/gfx/layers/ipc/PImageBridge.ipdl)

### 音声トラックを外したら、片方の Decode が消えた

ここで最初の WebM に戻る。無音の Opus トラックも、圧縮された音声データを持っている。もし Utility がそれをデコードしているなら、音声トラックを丸ごと外したとき、Utility 宛ての Decode も消えるはずだ。

FFmpeg に `-an -c:v copy` を指定して映像だけを残した。両ファイルから映像パケットを取り出して SHA-256 を計算すると一致した。もう一度、新しいプロファイルの Firefox で同じ HTML を開いた。

| 自動再生した WebM | 再生位置 | 動画要素の総フレーム数 | RDD 宛ての Decode | Utility 宛ての Decode |
| --- | ---: | ---: | ---: | ---: |
| 映像 ＋ 無音の Opus | 3.148 秒 | 75 | 87 件 | 278 件 |
| 同じ映像のみ | 4.982 秒 | 120 | 132 件 | **0 件** |

二度目も RDD への依頼は続いた。消えたのは Utility 宛ての依頼だ。二回の再生位置に差があるので、回数の増減から処理速度を比較するのは難しい。ここで注目したいのは、映像だけでも残った経路と、音声トラックがあるときだけ現れた経路だ。

配布版 Firefox の IPC マーカーでは、Decode の引数に入ったコーデック名や、返信の中身までは読めなかった。それでも、この二回の計測と RDD からのテクスチャ作成要求を合わせると、この環境では RDD が映像、Utility が音声のデコードを担当したと考えるのが自然だ。

冒頭の二つの −5 は、それぞれ別の相手に出した依頼だった。Space で見つけた二本のソケットのうち、片方が何を運ぶかを調べるために役立ったのは、無音の動画から、さらに音声を取り除くことだった。
