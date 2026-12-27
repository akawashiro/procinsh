# ブラウザの中のプロセス分離

## 1. YouTube を開いたのはどのプロセスか

Firefox で空白のタブを一つ開き、[初音ミクが登場する Google Chrome の CM](https://www.youtube.com/watch?v=MGt25mv4-2Q) にアクセスした。タブのタイトルが「Google Chrome : Hatsune Miku (初音ミク) - YouTube」に変わった。

このとき、空白のページを表示していたプロセスは、そのまま YouTube のページを表示しているのだろうか。

Ubuntu 26.04.1 の KVM ゲストで Firefox 162.0.2 と ProcInSh を動かし、ホストから ProcInSh の Space に接続して記録した。今回はページの読み込みを追うため、動画と音声の取得や自動再生を止めている。画像や追加の API 通信も制限した。[計測条件と再現手順](README.md)

まず、空白のページを担当していたプロセスに寄ってみよう。Space では一本の柱が一つのプロセスを表す。中央の白枠がそのプロセスで、右の詳細欄に `Web Content`、PID 172608 とある。

![ページを開いた後も残っている Web Content（PID 172608）。右奥に Isolated Web Co が見える](blank.png)

この時点で、Firefox 本体（PID 172401）から子孫をたどると、本体を含めて **15 個**のプロセスがあった。しかも `Web Content` は何本もある。柱の名前だけで YouTube のページを見つけるのは難しい。

そこで、同時に記録した Firefox Profiler のデータから、各プロセスが扱った文書の URL を探した。指定した YouTube の URL が見つかったのは、白枠のすぐ右奥にある柱だった。同じ時点でそちらを選択してみる。

![YouTube の文書を担当する Isolated Web Co（PID 172709）。左手前に先ほどの Web Content がある](content.png)

こちらは `Isolated Web Co`（PID 172709）。**タブは一つのまま、文書を担当するプロセスが入れ替わっていた。** 元のプロセスもまだ生きている。

## 2. なぜサイトごとにプロセスを分けるのか

今度は、同じ YouTube の動画がニュースサイトの記事に埋め込まれている場合を考えてみる。一つのタブの中に、ニュースサイトの文書と、YouTube が iframe に表示する文書が同時に存在する。

Web には、あるオリジンの JavaScript が別のオリジンの文書を勝手に読めないようにする同一オリジンポリシーがある。ところが、このルールを実装しているブラウザ自体に、プロセス内の任意のメモリを読み出せるバグがあったらどうだろう。

仮に記事とプレーヤーを別々のスレッドで処理しても、同じプロセスに属するスレッドは仮想アドレス空間を共有する。プレーヤー側でそのバグを利用できれば、記事のデータにも手が届いてしまう。

Firefox のサイト分離機構 **Fission** は、異なるサイトの文書を別々のコンテンツプロセスに配置する。こうすると、記事側のプロセスだけに割り当てたメモリは、プレーヤー側のアドレス空間には存在しない。一つのタブの中にも、OS が管理するメモリの境界を引ける。[Mozilla によるサイト分離の解説](https://hacks.mozilla.org/2021/05/introducing-firefox-new-site-isolation-security-architecture/)

冒頭の実験では YouTube を直接開いた。ここで登場した `Isolated Web Co` は、特定のサイトを担当するコンテンツプロセスだ。Firefox はこのほかにも、拡張機能やメディアのデコードなど、仕事の種類に応じてプロセスを分けている。先ほど数えた 15 個すべてが別々のサイトを表すわけではない。[Firefox のプロセスモデル](https://source.firefox.dev/docs/dom/ipc/process_model.html)

さて、読み込みの途中で担当を変えると、一つ困ることがある。元のプロセスのメモリにあるデータを、新しいプロセスからそのまま参照できない。読みかけのページをどう引き継ぐのだろう。

## 3. URL を開いてから 152 ミリ秒後の引き継ぎ

Firefox Profiler にはプロセス間通信（IPC）の送信側と受信側の記録がある。両端の PID、メッセージ名、通し番号を照合して、先ほどの二つの柱と Firefox 本体の間を行き来したメッセージを抜き出した。時刻は Firefox に URL を開くよう指示する直前を 0 とした送信時刻で、単位はミリ秒だ。[送受信の記録](excerpt.tsv)

```mermaid
sequenceDiagram
    participant A as 空白タブ側 172608
    participant P as Firefox 本体 172401
    participant B as YouTube 側 172709
    P->>A: 4.830 LoadURI
    A->>P: 18.524 PDocumentChannelConstructor
    P->>B: 150.478 SetRemoteType
    P->>B: 152.089 ResumeLoad
    P->>A: 152.142 DisconnectChildListeners
    P->>B: 152.680 CrossProcessRedirect
    B-->>P: 155.824 CrossProcessRedirect の返信
    P->>B: 156.361 OnTransportAndData
    B->>P: 787.961 SetDisplayList
```

最初の `LoadURI` の宛先は空白タブ側だ。そこから本体に、文書を読み込むための通信路を作る要求が戻ってくる。

図の中央、**152 ミリ秒台の三本の矢印**に注目してほしい。本体は YouTube 側に読み込みの再開を指示し、空白タブ側には通知の受け取りをやめるよう伝える。続いて YouTube 側に `CrossProcessRedirect` を送っている。

この Redirect はどこを切り替える操作なのだろう。[Firefox の通信定義](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/dom/ipc/PContent.ipdl)を読むと、受け手は新しいプロセス内に HTTP 通信の窓口を作り、本体側にある既存の通信路に識別子を使って接続する。つまり、ページの読み込みを続けたまま、データの渡し先を切り替えられる。

実際に、返信の直後に本体から送られた [OnTransportAndData](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/netwerk/protocol/http/PHttpBackgroundChannel.ipdl) の宛先は 172709 だ。さらに約 788 ミリ秒のところでは、今度は 172709 から本体へ、描画する内容を伝える [SetDisplayList](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/gfx/layers/ipc/PWebRenderBridge.ipdl) が送られている。図は通信の抜粋で、個々のメッセージに含まれるページの中身までは記録していない。

空白だったタブに YouTube のタイトルが付く。その裏で Firefox 本体は、最初に URL を渡した相手とは別のプロセスに HTTP のデータを送り、そこから描画の指示を受け取っていた。二枚のスクリーンショットで隣り合っていた柱が、同じタブの読み込みを途中で引き継いだ二つのプロセスだった。
