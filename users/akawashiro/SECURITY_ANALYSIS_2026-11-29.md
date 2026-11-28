# ProcInSh の観測処理・公開範囲・権限に関するセキュリティ分析

分析日 2026-11-29（JST）。著者 OpenAI Codex。対象は調査開始時に GitHub の main と照合した [edbd61e9（v0.2.1）](https://github.com/akawashiro/procinsh/tree/edbd61e9081b222861076b3c7ea6ccda0b7f113c)。比較対象は [2026-10-24 の分析](SECURITY_ANALYSIS_2026-10-24.md)。

## 結論と優先度

**最初に確認したいのは、hub の HTTP に誰が到達でき、その hub にどの agent が接続しているかである。** hub の閲覧者は接続先のプロセス情報も取得し、詳細観測を開始できる。単一ホストでも、詳細観測は対象スレッドを一時停止する。観測処理の遅延は対象と同じホストの他の閲覧者にも波及しうる。

| 対策の優先度 | 条件と主な影響 | 判断の根拠 |
|---|---|---|
| 高 | HTTP に到達できる利用者へ、ローカルおよび接続中の agent の観測情報が開示される | 利用者認証・対象別認可がない。実際の到達範囲は配備に依存 |
| 高 | 信頼できない通信路で agent を接続すると、観測データと共有トークンの機密性を失いうる | アプリ内の接続は TCP。暗号化と hub 自身の認証は通信路に依存 |
| 高 | 詳細観測で対象の応答が遅れ、既に停止中の対象では停止状態にも影響しうる | 停止待ちに期限がなく、group-stop の種別を保存しない。停止時間と状態変化は未測定 |
| 高 | 遅い取得で同一ホストの観測がまとめて停止しうる | 初回取得は同期的で、期限超過時に共有 IPC を閉じる |
| 中〜高 | 多数の TID、agent 接続、大きな観測応答により CPU・メモリ・FD が不足しうる | 個別上限はあるが、同時に保持する資源の総量は別途評価が必要 |
| 中〜高 | helper や配備アカウントに問題が生じたとき、影響がホストに及びうる | 特権で動く収集コードと file capability を付与できる更新経路がある |
| 中 | 画面共有や録画から業務内容やホストを推定できる | privacy のマスクは設定・フィールド・検出規則に依存し、保存した観測内容は後から閲覧可能 |

優先度は対策を検討する順序を示す。以下では実装で確認した条件と、実際の配備や負荷に依存する影響を区別する。

## 1. 閲覧者・hub・agent の信頼境界

HTTP の既定待受は 127.0.0.1:8080。非 loopback 待受には明示的な許可が必要で、設定ファイルからも有効になる。Host・Origin・Fetch Metadata の検査、CSP、no-store はブラウザ経由の意図しないアクセスやキャッシュを抑える。一方、HTTP は利用者を認証せず、同じマシンの別ユーザーも区別しない。通常モードの API には環境変数、メモリマップ、FD、スレッドの詳細が含まれる。プロセス詳細の購読には ptrace と perf の開始も伴う。[起動設定](../../src/http_server/entry.rs)、[HTTP middleware](../../src/http_server/middleware.rs)、[API 一覧](../../src/http_server/api/router.rs)

agent の非 loopback 待受には公開許可と共有トークンの両方が必要である。hub は参加時にトークンを照合する。agent は接続先へホスト情報とトークンを送り、hub からの観測要求を自ホストで処理する。リンクごとに購読を管理し、他のリンクやローカル閲覧者のセッションの poll・close を拒む。共有トークンの効力は agent の参加までで、hub の HTTP 閲覧者には別途アクセス制御が必要である。複数ホストを運用するときは、hub の閲覧者を全参加ホストの観測者として扱い、agent の接続先を認証し通信を暗号化できる経路に限定する。[hub 側](../../src/http_server/hosts/listener.rs)、[agent 側](../../src/http_server/hosts/connector.rs)、[配備設定](../../README.md#multiple-hosts)

## 2. privacy モードと録画の持ち出し

privacy を有効にすると、helper は環境変数とプロセスメモリの直接読み取りを拒み、ptrace でのスタック取得を省き、perf のユーザースタック採取量をゼロにする。HTTP 側では一部の識別子全体を仮名化し、その他の文字列には選択したレベルの検出規則を適用する。レジスタ取得と対象スレッドの停止自体は続く。数値フィールド、検出対象外の独自識別子、同一実行内での値の対応関係から、作業内容を推定できる余地がある。[環境変数](../../src/privileged_helper/process/env.rs)、[メモリ取得](../../src/privileged_helper/process/memory.rs)、[perf 設定](../../src/privileged_helper/process/snapshot/perf.rs)、[応答のマスク](../../src/http_server/privacy.rs)

hub は agent の応答にもマスクを適用できるが、hub に届くまでのデータは agent 側の設定で決まる。各 agent でも privacy を有効にし、明示的なホスト名には共有できる値を使う。SPACE 録画には開始時のスナップショットと以後のイベントが保存される。再生時の入力・展開サイズ制限はブラウザの資源保護に役立つが、録画を受け取った人は保存済みの内容を閲覧できる。共有前に録画自体のプロセス名・引数・パスなどを確認する。[応答処理](../../src/http_server/client.rs)、[ホスト名の扱い](../../src/http_server/hosts/identity.rs)、[録画形式](../../web/src/space/recording.ts)、[再生入力](../../web/src/space/recording-input.ts)

## 3. 観測対象への停止と対象の同一性

詳細観測では開始時と前回の取得完了から 10 秒後以降に、TID ごとに割り込みをかけ、レジスタと通常時は最大 16 KiB のスタックを読む。確認した本番コードには対象のメモリやレジスタへの書き戻し操作は見当たらない。一方、ロックを保持するスレッドの停止は、同じロックを使う処理にも影響する。停止を待つ waitpid と停止中のメモリ読み取りには期限がない。エラー時には guard が detach を試みるが、停止未確認なら guard の解放中にも待機する。[サンプリング](../../src/privileged_helper/process/snapshot/capture.rs)、[停止・復帰処理](../../src/privileged_helper/process/snapshot/ptrace.rs)

Linux では割り込みによる停止と group-stop の両方で PTRACE_EVENT_STOP が返りうる。実装は通常の signal-delivery-stop でシグナルを保存するが、この二種類のイベント停止を区別していない。既に停止している対象が観測後にもその状態を保つかは未検証である。また、PID と開始時刻の再検査や TID の開始時刻による追跡は混同を抑えるが、検査と数値 TID に対する操作は別々に行われる。短命スレッドの取り違えは実測していない。停止を許容しないワークロード向けには、停止を伴う取得の無効化と、停止時間・detach 後の状態の検証を優先する。[対象検証](../../src/privileged_helper/process/validate_process_id.rs)、[Linux ptrace(2)](https://man7.org/linux/man-pages/man2/ptrace.2.html)

## 4. 観測サービスの可用性と資源予算

helper は要求を直列処理し、プロセスの初回スナップショットを採取してから購読開始を返す。HTTP 側ではキュー投入後 30 秒で個々の IPC 応答を打ち切り、その際に共有ソケットの両方向を閉じる。遅延した対象以外の観測要求も同じ接続を使うため、画面の再読込だけではローカル helper との接続は復旧しない。agent と hub の TCP 再接続とは別の障害である。初回採取を直列処理から分離し、要求単位の期限と helper の復旧手順を設けることが対策になる。[helper の要求処理](../../src/privileged_helper/helper_service.rs)、[初回採取](../../src/privileged_helper/process/monitoring/service.rs)、[IPC クライアント](../../src/http_server/client.rs)

プロセス観測には 32 購読の上限と未 poll 時の 15 秒の lease がある。購読終了は worker にキャンセルを伝えるが、実際の終了までに時間差があり、TID ごとの perf FD とリングも保持される。システム観測は収集を共有するが、稼働中の sched・file・IPC・signal センサーはホスト上のイベントを処理する。例えば sched の per-CPU map は最大 65,536 エントリで、値領域の規模は possible CPU 数に比例する。実稼働 worker 数、FD 数、対象の遅延とイベント欠落を同時に測る必要がある。[購読管理](../../src/privileged_helper/process/monitoring/service.rs)、[lease 定義](../../src/ipc/schema.rs)、[システム観測](../../src/privileged_helper/system/service.rs)、[sched の map](../../src/privileged_helper/system/sched.bpf.c)

hub の agent 待受にはハンドシェイク期限とフレーム長・展開長の上限がある。観測応答を想定した共通のサイズ上限は接続受付時の小さなホスト情報に対しても大きく、並行接続全体のメモリを制限する仕組みにはならない。受付段階専用の小さな上限、同時受付数、展開中の合計バイト数を制限することが対策になる。今回、サービス停止やメモリ枯渇は実測していない。[接続受付](../../src/http_server/hosts/listener.rs)、[フレーム処理](../../src/http_server/hosts/wire.rs)

## 5. 特権の分離、ELF 解析、配備

HTTP 本体は capability を消去し、helper の起動後に no_new_privs を設定する。helper は専用 socketpair の相手の PID・UID と実親 PID を確認し、利用可能な capability を SYS_PTRACE、BPF、PERFMON、DAC_READ_SEARCH、SYS_ADMIN の範囲に絞る。HTTP 側の欠陥から直接これらを行使する範囲は狭まるが、許可済みの観測操作は引き続き HTTP 側から要求できる。起動ユーザーの通常のファイルアクセス権も残る。[HTTP 起動](../../src/http_server/launch.rs)、[helper 起動](../../src/privileged_helper/launch.rs)、[helper の権限](../../src/privileged_helper/privileges.rs)

ELF/DWARF 解析、unwind、逆アセンブルは HTTP 側で行う。helper は対象プロセスの実行可能マッピングを再取得し、通常ファイルの device・inode を照合して FD を固定する。単一ファイルは 128 MiB、1 要求は最大 60 範囲・合計 64 MiB で、読み取り後にも同一性を検査する。これにより、対象ファイルの複雑な構造を解析するコードが特権プロセスから外れている。[マッピング選択](../../src/privileged_helper/process.rs)、[範囲読み取り](../../src/privileged_helper/process/mapped_file.rs)、[上限定義](../../src/ipc/elf.rs)、[逆アセンブル](../../src/http_server/disasm.rs)

HTTP 側のシンボルキャッシュには 64 ファイルと入力ファイルサイズ合計 128 MiB の予算があり、セクション展開量・シンボル数にも検査がある。キャッシュ用の入力サイズと、展開後の構造体、解析中の一時領域、unwinder が保持するモジュールの実メモリ量は異なる。可用性の判断には実際のピーク RSS が必要である。[キャッシュ](../../src/http_server/analysis/snapshot/symbol/cache.rs)、[unwinder](../../src/http_server/analysis/snapshot/unwind.rs)

配備手順では helper だけに file capability を付ける。固定パスへの setcap を許す場合、そのファイルを用意するビルドアカウントと入力が信頼境界に入る。稼働サービスの実行ユーザー、配備先の書込権限、旧版に残る capability、および用途に必要な権限集合を配備先ごとに確認する。[プレビュー配備手順](PREVIEW.md)、[起動スクリプト](../../scripts/dev_run.sh)

## 検証範囲

上記は対象コミットのソースと設定例を読んだ評価である。稼働ホストの ACL・sudoers・通信路、カーネルと依存ライブラリの全 advisory は監査していない。停止競合、枯渇時の挙動、最大負荷、マスクの検出率は未測定である。

対象コミットで `bash scripts/docker_test.sh --network host ordinary` を実行し、終了コード 0 を確認した。Rust は合計 203 件成功（失敗・ignore・filter は各 0）、Web は 30 ファイル・221 件成功、listen policy 検査も成功した。既存テストには購読の解放、capture エラー後の detach、マッピングの同一性・読取範囲、他リンクのセッション操作拒否が含まれる。今回のローカル検証では kernel・browser suite と負荷試験を実行していない。
