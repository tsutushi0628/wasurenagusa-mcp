# wasurenagusa-mcp

**wasurenagusa**（忘れな草） — 「私を忘れないで」という花言葉を持つ花。

**Claude Code に記憶を与える MCP サーバー。同じミスは、もう繰り返さない。**

> 「ポートは3000って言ったよね？」「さっき決めたでしょ？」
>
> Claude Code との会話で、同じことを何度も説明した経験はありませんか。
> wasurenagusa は、AI アシスタントに「記憶」を与える MCP サーバーです。
> 設定情報、やってはいけないこと、過去の決定事項を自動で記録・自動で注入。
> あなたは普段通りに会話するだけ。裏側で LLM が会話を分析し、重要な情報を蓄積していきます。

wasurenagusa はただ記憶するだけでなく、**学習する**。

1. **ミスを自動検出** — リトライパターン、ユーザーのフラストレーション、繰り返しの失敗を捕捉
2. **教訓を原則に蒸留** — LLM が数百件の生エントリを少数の実行可能なルールに圧縮
3. **否定形を肯定形に変換** — 各原則に `positiveRule` を生成。「〜するな」を「〜する」に変換。LLM は否定形指示より肯定形指示の遵守率が高いことが研究で示されている（[Pink Elephant 問題](https://arxiv.org/abs/2404.15154)）
4. **設定をテーマ別に圧縮** — LLM が散在する設定を一貫したサマリーにグループ化（ポート・パス等の事実は保持）
5. **必要なものだけ注入** — 統合された知見 + アクティブな設定のみ。テンプレートの肥大化も重複もなし
6. **ハイブリッド検索（全文検索＋意味検索）** — SQLiteストレージ＋ローカル推論による埋め込み生成（外部API不要）。日本語対応の全文検索＋ベクトル意味検索をマージ・重複排除。完全オフライン動作可能
7. **Smart Tag Retrieval** — 保存時にLLMがタグを自動拡張・重み付け。鮮度・タグ重み・アクセス頻度の複合スコアリングで検索精度を最適化
8. **ファイル退避（memory_stash / memory_restore）** — 記憶を一時的にアクティブコンテキストから退避し、コンテキスト窓を節約。必要時に復元。長時間セッションやサブエージェント運用に最適

**Claude Code Hooks で完全自動化 — セットアップ後の設定はゼロ。**

---

## wasurenagusa が解決する3つの「忘れる」

### 1. プロジェクトの知識

Claude Code はセッションが変わるたびに、すべてを忘れる。
API の URL、ポート番号、「ログを読んでから質問して」というルール、先週決めたアーキテクチャ。

wasurenagusa は **Hooks 連携で完全自動化** されている。
セッション開始時に設定とルールが自動注入され、会話終了時に重要な情報が自動保存される。
ユーザーが手動で何かする必要は、一切ない。

### 2. ドキュメントの最新化

コードは毎日変わるのに、Spec ドキュメントは書いた日のまま放置される。
wasurenagusa は夜間にコード変更を検知し、ドキュメントを自動で更新する。

### 3. トークン枠を使い切り

Claude Code の 5 時間レート制限。寝ている間の枠は、普通なら無駄になる。
wasurenagusa のスケジューラは、アイドル時間を使って自律タスクを自動実行する。
Spec ドキュメントの更新、リファクタリング、テスト追加 ── `task_submit` で投入したタスクを Claude が 24/365 で処理し、LLM が完了条件を評価してリトライまでやる。

---

## 仕組み

```
[セッション開始]
    │  SessionStart Hook
    ▼
wasurenagusa-context 実行
  → 統合データの鮮度チェック（dont + config）
  → 古ければバックグラウンドで LLM 圧縮ワーカーを起動（非ブロッキング）
  → Embedding バックフィルワーカーをバックグラウンド起動（非ブロッキング）
  → 統合済み config + 行動原則（层1）+ critical 永続エントリ（层2）+ 直近 30 日エントリ（层3）+ Owner Profile を注入
  → ベクトル検索で意味的に関連する短期記憶を注入（层4）
  → 他のアクティブプロジェクトからクロスプロジェクトベクトル検索で関連記憶を注入（层5）
  → カスタマイズ済みの設定のみ注入（デフォルト値は除外）
    │
    ▼
[会話中] ─── AIが必要に応じて memory_search → memory_get_detail を自律呼び出し
         ─── memory_save 時にローカル推論で埋め込みを自動生成（外部API不要）
         ─── memory_save 時に LLM がタグを自動拡張・重み付与（高重み: 固有名詞、低重み: 汎用カテゴリ）
         ─── 新テーマ検出時にバックグラウンドで過去エントリを再タグ付け
         ─── memory_search でキーワード + ベクトル意味検索を統合
         ─── アクセスカウント蓄積 → 閾値超過で critical 自動昇格
    │
    ▼
[Claude 応答完了]
    │  Stop Hook
    ▼
wasurenagusa-analyze 実行
  → LLM で会話を自動分析
  → ミス・フラストレーション・リトライパターンを検出
  → 学んだ教訓を自動保存
  → 保存前に既存エントリとの重複を排除
  → アクティブプロジェクトトラッカーを更新（直近5プロジェクト）
```

**ユーザーの操作: ゼロ。**

---

## 実績

作者が 8 つの本番プロジェクトで日常的に使用した結果（プロジェクト間の記憶共有あり）:

```
1,581 件の dont エントリ  →  プロジェクトあたり 5-9 原則  (LLM 統合)
  各原則に positiveRule   →  肯定形のみで注入             (Pink Elephant 対策)
29 件の config エントリ   →  4-5 テーマ別サマリー         (LLM 統合)
21,800 文字の生データ     →  6,200 文字の注入データ       (71% 削減)
```

---

## 他のメモリ MCP との違い

| | wasurenagusa | claude-mem | mcp-memory-service | CLAUDE.md |
|---|---|---|---|---|
| ミス自動検出 | あり（リトライ + 感情） | なし | なし | なし |
| LLM 自動統合 | あり（dont→原則, config→テーマ） | なし | あり（減衰ベース） | なし |
| ベクトル意味検索 | あり（ローカル推論、オフライン動作） | なし | あり（ChromaDB） | なし |
| 記憶層（短期/中期/長期） | あり（コサイン距離閾値） | なし | なし | なし |
| critical 自動昇格 | あり（アクセス回数ベース） | なし | なし | なし |
| Hooks で完全自動化 | あり | あり | なし | なし |
| 人間が読める保存形式 | なし（SQLite — v1 Markdownから自動移行） | なし（SQLite） | なし（ChromaDB） | あり |
| マルチ LLM 対応 | Gemini / OpenAI / Anthropic（埋め込みはローカル — APIキー不要） | Claude のみ | ローカル埋め込み | N/A |
| トークン効率的な取得 | あり（index→detail, 70-90%削減） | あり（3層） | N/A | なし |
| クロスプロジェクト記憶 | あり（直近5プロジェクト） | なし | なし | なし |
| ライセンス | MIT | AGPL-3.0 | Apache-2.0 | N/A |

---

## 出力モード（Output Mode）

SessionStart Hook の出力形式をプロジェクトごとに切り替えられます。`.wasurenagusa/config.json` で設定します。

| モード | 説明 | 推奨環境 |
|--------|------|----------|
| **injection**（デフォルト） | 記憶の全文をセッション開始時に注入 | サブエージェント非対応環境（Cursor、Windsurf 等） |
| **agent** | 関係する過去の指摘と短い案内だけを注入。記憶はサブエージェント経由で `memory_get_detail` を使って取得 | Claude Code + Agent Teams |

### 設定方法

プロジェクトの `.wasurenagusa/config.json` に `outputMode` を追加:

```json
{
  "outputMode": "agent"
}
```

ファイルが存在しない場合や `outputMode` が未設定の場合は `"injection"`（完全な後方互換性）。

### agent モード利用時の推奨 CLAUDE.md ルール

```markdown
- 記憶操作はサブエージェント経由で読み書きする（memory_search / memory_get_detail / memory_save）
- メインコンテキストに記憶の生データを持ち込まない
```

---

## 主要機能

### 自動記憶（Hooks 連携）

- **SessionStart Hook**: セッション開始時に config（設定）と dont（やってはいけないこと）を自動注入
- **Stop Hook**: 会話終了時に LLM で分析し、重要情報を自動保存

### 感情検知

ユーザーの怒り・悲しみ・失望・諦めを検知し、「❌何をした → 💡なぜダメか → ✅どうすべきか」の 3 点セットで記録。
テキストパターンだけでなく、メッセージ長の急減少やポジティブ反応の長期不在といったメタ情報でも検出する。

### AI リトライパターン検出

同じ API を 3 回以上実行、同じエラーが 3 回以上発生 ── AI 自身の失敗パターンも自動で学習し、「正しいやり方」を記録する。

### 段階的開示（トークン最適化）

検索結果はインデックス（ID・タイトル・タグ）のみ返し、必要な項目だけフル取得する 2 段階設計。
従来の全件返却と比較して **トークン消費を 70-90% 削減**。

### 重複検出

LLM ベースのセマンティック重複検出。同じテーマの新しい情報は既存エントリを自動で置換する。

### ベクトル記憶層（Vector Memory Tiers）

生物の記憶を模倣した意味検索システム。ローカル推論で埋め込みを生成し（外部API不要）、SQLite + sqlite-vec でベクトルインデックスを管理。キーワードでは見つからない「意味的に近い記憶」を呼び起こせる。

**コサイン距離による 3 層アーキテクチャ:**

| 記憶層 | 閾値 | 用途 |
|--------|------|------|
| **短期（short）** | ≤ 0.2 | 高関連 — セッション開始時に自動注入 |
| **中期（medium）** | ≤ 0.45 | 文脈関連 — `memory_search` 時に浮上 |
| **長期（long）** | ≤ 0.7 | 緩い関連 — 検索可能だが能動的には表示されない |

**自動昇格:** ベクトル検索でヒットするたびにアクセスカウントが +1。5 回を超えると自動的に `importance: "critical"` に昇格し、毎セッション永続注入される。長期に眠っていた記憶も、関連性によって「揺り起こされ」、繰り返しアクセスされることで critical に昇格する。

**仕組み:**

```
memory_save
  → テキスト → ローカル推論（Hugging Face Transformers）→ 埋め込み → SQLite（sqlite-vec）

memory_search "認証の設定"
  → 全文検索（FTS5、日本語対応）         ─┐
  → クエリ埋め込み → ベクトル類似度検索   ─┤→ マージ・重複排除 → 結果
                                           └→ アクセスカウント++
                                              → 閾値超過で critical 昇格

SessionStart Hook
  → プロジェクト名を埋め込み → 短期層検索 → 関連記憶を注入
```

**外部API不要** — 埋め込みは `@huggingface/transformers` によるローカル推論で生成。データは SQLite + `sqlite-vec` で管理。完全オフライン動作可能。

**v1からの自動マイグレーション** — 既存のMarkdownベースの記憶ファイルは初回起動時にSQLiteへ自動移行される。手動操作は不要。

### Smart Tag Retrieval（タグ拡張＋複合スコアリング）

記憶の検索精度を3つのアプローチで改善する。データの削除や忘却は一切行わない。全記憶を保持したまま、「取り出しの優先順位」のみを最適化する設計。

1. **保存時のタグ拡張+重み付け**: `memory_save` 時に Gemini LLM がタグを自動生成（7〜15個）。各タグに重み（0.0〜1.0）を付与 — 具体的な事実値（ポート番号、API名）は高重み、汎用カテゴリ（API、設定）は低重み
2. **テーマ変動時の再タグ付け**: 新しいテーマが検出されると、バックグラウンドワーカーが関連する過去エントリのタグを自動更新
3. **複合スコアリング**: freshness（鮮度）× タグ重み × アクセス頻度を組み合わせた検索結果ランキング。最近の記憶、重要なタグを持つ記憶、頻繁にアクセスされる記憶が上位に浮上する

### クロスプロジェクト記憶

wasurenagusa は直近で使用した上位 5 プロジェクトを自動追跡し、それらの記憶から関連コンテキストを横断検索する。

**仕組み:**

1. **Stop Hook** がセッションごとに `~/.wasurenagusa/scheduler/active-projects.json` を更新
2. **SessionStart** で他のアクティブプロジェクトのベクトルストアを検索（短期層 ≤ 0.2、高関連のみ）
3. **`memory_search`** で `project: "active"` を指定すると、全アクティブプロジェクトを横断検索（キーワード + ベクトル）

**例:** `project-a` で作業中、以前 `project-b` で認証について議論していた場合。`project-a` のセッション開始時にトピックが関連していれば、wasurenagusa が `project-b` の認証に関する記憶を自動的に浮上させる。

設定不要 — 2 つ以上のプロジェクトを使用した時点で自動的に機能する。

### LLM 統合（Consolidation）

メモリエントリが蓄積されると、LLM が自動的にコンパクトなサマリーに圧縮する:

- **dont エントリ** → 5-9 個の行動原則にスコアリング（`sourceCount × maxIntensity`）。各原則は `rule`（❌→💡→✅形式）と `positiveRule`（肯定形のみ）の両方を持つ。注入時は `positiveRule` を優先使用 — [Pink Elephant問題](https://arxiv.org/abs/2404.15154)の研究に基づく。
- **config エントリ** → 4-5 個のテーマ別サマリーに統合（例: 29 件 → 5 テーマ。ポート・パス・URL 等の事実情報は保持）

統合はセッション開始時にバックグラウンドで非同期実行され、遅延は発生しない。結果は JSON にキャッシュされ、次回セッションから利用される。ファイル更新日時とエントリ数で staleness を検出する。

元エントリは常に保持。統合版がセッション開始時に注入され、元データは `memory_search` で随時検索可能。

#### 肯定形変換（Positive Rule Conversion）

統合された各原則は2つの形式を保持する:

| フィールド | 形式 | 用途 |
|-----------|------|------|
| `rule` | ❌ 問題行動 → 💡 理由 → ✅ 正しい行動 | `memory_get_detail` での詳細確認 |
| `positiveRule` | 肯定形のみの行動指示（「〜する」「〜を使う」） | LLMコンテキストへの注入 |

**なぜ？** LLMのAttention機構は否定文中の概念も活性化してしまう — 「innerHTMLを使うな」は「innerHTML」を活性化する。肯定形指示（「textContentを使う」）は望ましい行動のみを活性化する。ユーザーの生のフィードバック（`dont.md`）はそのまま保持し、変換は統合レイヤーでのみ行う。

#### 記憶の強弱（importance）

dont エントリには強弱をつけられる:

| importance | 意味 | 統合 | 注入 |
|-----------|------|------|------|
| `critical` | 強い禁止・激怒・反復指摘など | **除外（永続保持）** | 毎回具体的に注入 |
| `normal` | 通常の学習記録 | 統合対象 | 統合原則として注入 |

`memory_save` で手動指定可能。自動保存時は LLM が感情強度と表現の強さから判定する。

### 自律タスク実行

`task_submit` でタスクを投入すると、スケジューラが Claude CLI をサブプロセスとして起動し自動実行する。
LLM が実行結果を完了条件と照合し、未達ならリトライする。Spec 更新、リファクタリング、テスト追加など汎用的に使える。

### Spec 自動更新（スケジューラ）

自律タスクの代表的なユースケース。夜間の 5 時間ウィンドウで、変更されたコードに対応する Spec ドキュメントを自動更新。
タスクがない場合は keep-alive ping でレート制限枠をリセットする。

### Owner Profile

MCP サーバー初回起動時に `.wasurenagusa/owner-profile.md` が自動生成される。
優先順位、設計方針、コミュニケーションスタイルなど 20 の質問に答えておくと、AI が自律タスク実行時にその基準で判断する。

実際にカスタマイズしたセクションのみが注入される。デフォルトのままの選択肢・空欄のテーブル行・テンプレート文は自動除外され、注入を最小限に保つ。

### 自動アーカイブ

各メモリカテゴリにはエントリ上限（デフォルト: 100）がある。超過すると古いエントリがアーカイブファイル（`*-archive.md`）に自動移動される。ログは別途 30 日ローテーション。データは削除されず、アクティブな検索パスから外れるだけ。

### 場面の注意

場面ごとに決めた注意の行を、発言やサブエージェントへの依頼文がその場面に当たるときだけ差し込む。
デフォルトでは、場面の `keywords` の語が本文に入っているかで選ぶ。このとき、場面を選ぶために本文を外へ送ることはない。
判定役（`WASURENAGUSA_SCENE_JUDGE=jev`）を使うと、当たるかどうかを外の判定役の API に聞く。場面に関係する言葉が入っているだけでは出なくなる。
差し込む文は、見出し「場面の注意（今回関係）」の下に、場面の `title` と注意の行を並べたものになる。

#### 場面の書き方

場面は、保存先（`MEMORY_DIR`、デフォルトは `.wasurenagusa/`）の直下の `scenes.json` に書く。
`MEMORY_DIR` のデフォルトはプロジェクトからの相対パスのため、場面はプロジェクトごとに持つ。
別の場所に置くときは、`WASURENAGUSA_SCENES_PATH` にファイルのパスを渡す。
`scenes.json` は利用者のデータで、git には入らない（セットアップの5で、保存先を `.gitignore` に入れてあるため）。
場面を足すときも直すときも、このファイルを直接書き換える。

```json
{
  "version": 1,
  "scenes": [
    {
      "id": "db-migration",
      "title": "データベースの移行",
      "applies": "本番のデータベースの表や列を変える作業をする、または移行の手順を書く",
      "not_applies": "移行の仕組みについて質問するだけで、作業はしない",
      "keywords": ["マイグレーション", "migration"],
      "notes": [
        "移行の前に本番のバックアップを取る",
        "同じ手順を先にステージングで流す"
      ],
      "enabled": true
    }
  ]
}
```

| 欄 | 必須 | 中身 |
|----|------|------|
| `id` | 必須 | 場面の名前。1行で書く。同じ `id` が2つあると、先の1つだけを読む |
| `title` | 必須 | 差し込むときに出す場面の題。1行で書く |
| `applies` | 必須 | 当たる場面の文。判定役に渡す |
| `not_applies` | 任意 | 当たらない場面の文。判定役に渡す |
| `keywords` | 任意 | 判定役が使えないときに照合する語（デフォルト: 空） |
| `notes` | 必須 | 差し込む注意。1件を1行で書き、1件以上 |
| `enabled` | 任意 | `false` にすると、その場面を使わない（デフォルト: `true`） |
| `covers` | 任意 | この場面の注意に中身を入れた指摘の束のキー。`WASURENAGUSA_GRADUATION=on` のとき、夜のジョブ（`graduation-export`）がここに載った指摘を発言ごとの差し込みから外す。同じ指摘をまた記録すると、その場で差し込みに戻る。判定役には送らない（デフォルト: 空） |

ファイル全体は `{"version": 1, "scenes": [...]}` で包む。
形が合わない場面は読み込まれず、ファイルが読めないときは場面が0件になる。どちらもエラーは出ない。
書き換えたら、`wasurenagusa-rules scene-list` で読み込まれた場面を確かめる。

#### 注意が差し込まれるとき

- 発言のとき: `UserPromptSubmit` フックの `wasurenagusa-context` が、発言の本文で場面を選ぶ（フックの設定はセットアップの4）
- サブエージェントへ依頼を出すとき: `wasurenagusa-rules inject-sub --query "<依頼文>"` が、関係する記録済みの規則と場面の注意を標準出力に出す

`inject-sub` は、依頼を出すスクリプトやフックから呼び、その出力を依頼文に足す。

判定役を使うときは、どちらの場合も、有効な場面を全部まとめて判定役に1回で聞く。
当たる確からしさが `WASURENAGUSA_SCENE_THRESHOLD`（デフォルト: `0.55`）以上の場面の注意だけを差し込む。

発言のときは、同じセッションで同じ場面を1回だけ出す。
そのセッションで出し済みの場面は、判定役に聞かず、語の照合にもかけない。有効な場面が全部出し済みなら、判定役を呼ばず、本文も送らない。
SessionStart と PreCompact のフックがその記録を消すので、セッションが始まったときと会話を圧縮したあとには、同じ場面がまた出る。
`inject-sub` にはこの制限が無く、当たれば毎回出す。

発言のときの場面の処理は、`wasurenagusa-context` のほかの処理（記憶や指摘の注入）と並行して走る。
フックの持ち時間に間に合わなければ、場面の注意だけを出さず、ほかの注入はそのまま出す。

#### 判定役が使えないとき

次のときは、場面の `keywords` の語が本文に入っているかの照合に切り替える（英字の大文字と小文字は区別しない）。

- 判定役が `off`（デフォルト）のとき
- 判定役の URL が `https` でないとき（鍵を暗号化せずに送らないよう、`http` は `127.0.0.1` と `localhost` だけを通す）
- 鍵が無いとき
- 判定役の API がエラーを返したとき
- 判定役の答えに、使える確からしさが1つも無いとき
- 時間内に答えが返らないとき

判定役が使えなくても、`keywords` を書いた場面の注意は照合で出る。`keywords` が空の場面は、照合では出ない。
判定役を使わない場合は、`keywords` だけで場面を選ぶ使い方になる。

答えを待つ時間の上限は `WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS`（デフォルト: `1200` ミリ秒）。
100 から 3000 の範囲の外の値を入れると、1200 ミリ秒になる。
次のときは、この上限より早く打ち切る。

- 発言のとき: フック全体の残り時間が短ければ、それに合わせて打ち切る
- `inject-sub` のとき: コマンドを始めてから 2.5 秒で打ち切る

#### 判定役に送られるもの

判定役を `jev` にすると、次のものが判定役の API（デフォルト: `https://api.typesafe.ai/v1/systemone`）に送られる。

- 発言かサブエージェントへの依頼文の、先頭 4000 字
- 有効な場面それぞれの `id` と `applies` と `not_applies`（発言のときは、そのセッションで出し済みの場面を除く）

場面の `title` と `keywords` と `notes` は送らない。`scene-check` で試した文も、同じように送られる。

次の2つも、同じ判定役に文を送る。

- `wasurenagusa-scene-feedback`（夜の採点）: 記録された指摘1件ごとに、指摘の原文と、次回の行動と、場面の1行を送る。送る前に、鍵の形をした文字列は `[REDACTED]` に置き換える
- `wasurenagusa-rules scene-score`: 正解表に入っている文を1件ずつ送る

#### 判定役の鍵

鍵はリポジトリに入れない。置き方は次のどちらか。

1. `~/.wasurenagusa/.env` に `WASURENAGUSA_SCENE_JUDGE_API_KEY` を書く
2. 鍵を1行だけ書いたファイルを作り、そのパスを `WASURENAGUSA_SCENE_JUDGE_API_KEY_FILE` に渡す

ソースからビルドした場合は、1の `.env` の代わりに、clone したディレクトリ直下の `.env` を使ってもよい（この `.env` は `.gitignore` 済み）。

```bash
# ~/.wasurenagusa/.env の例（2の置き方）
WASURENAGUSA_SCENE_JUDGE=jev
WASURENAGUSA_SCENE_JUDGE_API_KEY_FILE=/path/to/scene-judge.key
```

両方を設定したときは、`WASURENAGUSA_SCENE_JUDGE_API_KEY` を使う。
鍵を替えるときは、置いた1か所を書き換えるだけでよい。
場面の記録（下の `scene-judge-*.jsonl`）には、鍵も発言の本文も書かれない。

#### 確かめ方と記録

プロジェクトのディレクトリで打つ（保存先をそこから決めるため）。

```bash
# 文がどの場面に当たるかを試す（--kind のデフォルトは prompt）
wasurenagusa-rules scene-check --text "本番のマイグレーションを流して"
wasurenagusa-rules scene-check --text "README を直して" --kind delegation --json

# 読み込まれた場面の一覧
wasurenagusa-rules scene-list
```

判定役が `off` のときの `scene-check` の出力:

```
fallback
db-migration	true
selectedSceneIds	["db-migration"]
```

1行目は経路で、判定役に聞いたときは `judge`、照合に切り替えたときは `fallback` になる。
続く行は場面ごとの結果で、`judge` なら当たる確からしさ、`fallback` なら語が入っていたか（`true` か `false`）を出す。
最後の行は、注意を出す場面の `id`。
`scene-check` には、セッションで1回だけにする制限をかけない。`--json` を付けると、同じ中身を JSON 1行で出す。
`scene-list` は、場面ごとに `id` と `title` と注意の行数と `enabled` を、タブ区切りで1行に出す。

#### 注意が効いたかを確かめる

`wasurenagusa-scene-feedback` は、前の日のセッションで記録された指摘（`correction_record` と `correction_recur`）を1件ずつ見て、次の4つに分ける。

| 分け方 | 意味 | 直す所 |
|---|---|---|
| `not_shown` | 当たる場面はあるのに、その注意は指摘より前に出ていなかった | 場面の `applies` と `not_applies` |
| `shown_not_followed` | 注意は出ていたのに、同じ場面で指摘を受けた | 注意の文（`notes`） |
| `no_scene` | 当たる場面が無い | 新しい場面を足すかどうか |
| `unjudged` | 判定役に聞けなかった | 鍵と通信 |

結果は、保存先の `scene-feedback/YYYY-MM-DD.json` に書く。`--dry-run` を付けると、ファイルには書かずに結果を stdout に出す。
`not_shown` になった指摘は、その1つ前の発言を、当たるはずの場面と組にして正解表（保存先の `scenes-regression.json`）に足す。正解表が壊れているときは、書き足さずにそのまま残す。
正解表には発言の本文が入る。保存先ごと git の管理から外しておく。

場面を書き直したら `wasurenagusa-rules scene-score` を流し、書き直す前より逃した数と余分に出た数が増えていないことを確かめる。
`wasurenagusa-rules scene-report` の「出した回数」は、人の発言に出した分だけを数える。

夜のジョブ（`wasurenagusa-scheduler install` で登録する毎晩の統合）が、判定役が `jev` のとき、最後にこの採点を流す。登録を足す必要は無い。

1回ごとの記録は、保存先の `logs/scene-judge-YYYY-MM-DD.jsonl` に1行ずつ残る。1行に入るのは次のもの。

- 発言か依頼文かの別
- 経路（場面が無いときや、場面が全部出し済みのときは `none`）
- かかった時間
- 判定役に聞いた場面の数
- 出した場面の `id`
- 発言の行だけ: セッションの ID、transcript のパス、そのセッションで出し済みだった場面の `id`

発言や依頼文の本文は、この記録に入らない。

---

## セットアップ

> **💡 おすすめ:** この README を Claude Code に読ませて「wasurenagusa をセットアップして」と頼んでみてください。以下の手順をすべて自動でやってくれます。

### 前提条件

- Node.js 18+
- Claude Code（CLI）
- **外部APIキー不要**（コア機能の埋め込みはローカル実行）
- オプション: LLM統合・分析用のAPIキー — [Gemini](https://aistudio.google.com/) / [OpenAI](https://platform.openai.com/) / [Anthropic](https://console.anthropic.com/)

### 1. インストール

```bash
npm install -g wasurenagusa-mcp
```

ソースからビルドする場合:

```bash
git clone https://github.com/tsutushi0628/wasurenagusa-mcp.git
cd wasurenagusa-mcp
npm install && npm run build
npm link
```

> `npm run build` で CLI エントリポイントに `chmod +x` が自動適用される。手動での権限設定は不要。

### 2. 環境変数の設定

`~/.wasurenagusa/.env` を作成:

```bash
# 以下のいずれか1つの API キーを設定
GEMINI_API_KEY=your-key-here
# OPENAI_API_KEY=your-key-here
# ANTHROPIC_API_KEY=your-key-here
```

| 変数 | 必須 | 説明 |
|------|------|------|
| `GEMINI_API_KEY` | 任意 | Google Gemini API キー（LLM統合・分析用） |
| `OPENAI_API_KEY` | 任意 | OpenAI API キー（LLM統合・分析用） |
| `ANTHROPIC_API_KEY` | 任意 | Anthropic API キー（LLM統合・分析用） |
| `LLM_PROVIDER` | 任意 | `gemini`（デフォルト）, `openai`, `anthropic` |
| `LLM_MODEL` | 任意 | プロバイダのデフォルトモデルを上書き |
| `LLM_FALLBACK_MODEL` | 任意 | `LLM_PROVIDER=anthropic` で、Anthropic がクレジット切れ（400 の credit balance）を返したときに、続きを任せる OpenAI のモデル。切り替えるのは `OPENAI_API_KEY` も設定してあるときだけ（デフォルト: OpenAI のデフォルトモデル） |
| `MEMORY_DIR` | 任意 | メモリ保存先ディレクトリ（デフォルト: `.wasurenagusa`） |
| `MAX_ENTRIES_PER_CATEGORY` | 任意 | カテゴリ別エントリ上限（デフォルト: `100`） |
| `LOG_RETENTION_DAYS` | 任意 | ログ保持日数（デフォルト: `30`） |
| `SLACK_WEBHOOK_URL` | 任意 | 自律タスクの完了/失敗を Slack に通知 |
| `WASURENAGUSA_SCENE_JUDGE` | 任意 | 場面の判定役。`jev` で使い、`off` で使わない（デフォルト: `off`） |
| `WASURENAGUSA_SCENE_JUDGE_URL` | 任意 | 判定役の API の URL（デフォルト: `https://api.typesafe.ai/v1/systemone`） |
| `WASURENAGUSA_SCENE_JUDGE_MODEL` | 任意 | 判定役のモデル（デフォルト: `jev-latest`） |
| `WASURENAGUSA_SCENE_JUDGE_API_KEY` | 任意 | 判定役の鍵。`WASURENAGUSA_SCENE_JUDGE_API_KEY_FILE` より先に使う |
| `WASURENAGUSA_SCENE_JUDGE_API_KEY_FILE` | 任意 | 判定役の鍵を1行で書いたファイルのパス |
| `WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS` | 任意 | 判定役の答えを待つ上限のミリ秒（デフォルト: `1200`） |
| `WASURENAGUSA_SCENE_THRESHOLD` | 任意 | 注意を出す確からしさの下限。0 から 1（デフォルト: `0.55`） |
| `WASURENAGUSA_SCENES_PATH` | 任意 | 場面のファイルのパス（デフォルト: 保存先の `scenes.json`） |

場面の変数の使い方は、「主要機能」の「場面の注意」にある。

### 3. Claude Code に MCP サーバーを登録

```bash
claude mcp add wasurenagusa -- wasurenagusa-mcp
```

### 4. Hooks の設定

> **⚠️ 必須** — このステップを省略すると、メモリはセッション開始時に注入されない。セットアップで最も見落とされやすい手順。

`~/.claude/settings.json`（または hooks を別ファイルで管理したい場合は `settings.local.json`）に以下を追加:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "wasurenagusa-context",
            "timeout": 5
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "wasurenagusa-context",
            "timeout": 5
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "wasurenagusa-analyze",
            "timeout": 30
          }
        ]
      }
    ],
    "PreCompact": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "wasurenagusa-context",
            "timeout": 15
          }
        ]
      }
    ]
  }
}
```

### 5. 動作確認

Claude Code を起動する。初回は `.wasurenagusa/` ディレクトリが自動作成され、`owner-profile.md` のテンプレートが配置される。

```
.wasurenagusa/
├── owner-profile.md    ← 初回自動生成。編集するとAIの自律判断に反映
├── config.md           ← 会話から自動蓄積
├── dont.md             ← 会話から自動蓄積
├── decisions.md        ← 会話から自動蓄積
├── snippets.md         ← 会話から自動蓄積
├── memory.db           ← SQLiteデータベース（記憶・ベクトル・全文検索インデックス）
└── logs/               ← 日付別ログ
```

最初の会話を終えると、Stop Hook が起動して LLM が会話を分析し、重要情報が自動保存される。
2 回目以降のセッションでは、蓄積された情報が SessionStart Hook で自動注入される。

> **重要**: `.wasurenagusa/` にはプロジェクト固有の記憶データが保存される。あなたのプロジェクトの `.gitignore` に追加しておくこと。
>
> ```bash
> echo '.wasurenagusa/' >> .gitignore
> ```

### 6. （オプション）プロジェクト初期設定

自律タスク機能（Spec 自動更新など）を使う場合は、Claude Code 上で `project_init` ツールを実行する。
プロジェクトの品質基準・フェーズ・判断基準を選択式で登録できる。

### 7. （オプション）Spec 自動更新スケジューラ

夜間にドキュメントを自動更新するには、cron や launchd で `wasurenagusa-spec-update` を定期実行する。

```bash
# 例: 毎日深夜1時に実行（cron）
0 1 * * * cd /path/to/your-project && wasurenagusa-spec-update
```

---

## メモリカテゴリ

| カテゴリ | 説明 | 保存先 |
|---------|------|--------|
| **config** | API URL、ポート番号、認証情報の場所 | `.wasurenagusa/memory.db` |
| **dont** | やってはいけないこと、過去のミス | `.wasurenagusa/memory.db` |
| **decision** | 技術選定、アーキテクチャ決定 | `.wasurenagusa/memory.db` |
| **log** | 実装完了、エラー解決の記録 | `.wasurenagusa/memory.db` |
| **snippet** | よく使うコマンド、クエリ | `.wasurenagusa/memory.db` |

---

## MCP ツール

| ツール名 | 実行方式 | 説明 |
|---------|---------|------|
| `memory_get_context` | AI 自律 | config + dont を一括取得 |
| `memory_search` | AI 自律 | 軽量インデックス検索（ID・タイトル・タグのみ）。`project: "active"` でクロスプロジェクト検索 |
| `memory_get_detail` | AI 自律 | 指定 ID のフル詳細を取得 |
| `memory_save` | 手動（オプション） | 明示的な記憶保存 |
| `memory_stash` | AI 自律 | 記憶を一時退避しコンテキスト窓を節約 |
| `memory_restore` | AI 自律 | 退避した記憶をアクティブコンテキストに復元 |
| `memory_delete` | 手動 | エントリ削除（ID 指定、複数一括可） |
| `task_submit` | AI 自律 | 自律タスクの投入 |
| `task_status` | AI 自律 | タスク状態の確認 |
| `task_action_list` | AI 自律 | 実行可能アクション一覧 |
| `project_init` | 手動 | プロジェクト初期設定 |

---

## CLI コマンド

| コマンド | 用途 | 呼び出し元 |
|---------|------|-----------|
| `wasurenagusa-context` | config + dont + ベクトル関連記憶をstdoutに出力 | SessionStart Hook / UserPromptSubmit Hook / PreCompact Hook |
| `wasurenagusa-analyze` | 会話を LLM 分析し自動保存 | Stop Hook |
| `wasurenagusa-backfill` | ベクトル未生成エントリの embedding を生成 | バックグラウンド（自動起動） |
| `wasurenagusa-rebuild` | 壊れたメモリデータの修復（重複排除・ログ再配置） | 手動 |
| `wasurenagusa-spec-update` | Spec ドキュメント自動更新 | cron / systemd timer |
| `wasurenagusa-rules inject-sub --query <依頼文> [--project <名前>] [--limit <件数>]` | 記録済みの規則のうち依頼文に関係するもの（デフォルト: 5件）と、場面の注意を stdout に出力 | 依頼を出すスクリプトやフック |
| `wasurenagusa-rules record --rule <規則> --scene <規則が要る状況> [--quote <原文>] [--project <名前>]` | 規則を1件記録する。同じ規則文があれば原文だけを足す（`--scene` は規則に付ける1行で、`scenes.json` の場面とは別） | 手動 |
| `wasurenagusa-rules list [--query <語>] [--project <名前>] [--limit <件数>]` | 記録済みの規則の一覧（デフォルト: 20件） | 手動 |
| `wasurenagusa-rules scene-check --text <文> [--kind prompt\|delegation] [--json]` | 文がどの場面に当たるかを試す | 手動 |
| `wasurenagusa-rules scene-list` | 読み込まれた場面の一覧 | 手動 |
| `wasurenagusa-rules scene-score [--json]` | 正解表（`scenes-regression.json`）の文を今の場面に流し、正しく出た数・逃した数・余分に出た数を出す | 手動（場面を書き直したあと） |
| `wasurenagusa-rules scene-report [--json]` | 週ごと・場面ごとに、注意を出した回数と、指摘を受けた回数を出す | 手動 |
| `wasurenagusa-scene-feedback [--days <日数>] [--dry-run]` | 前の日に記録された指摘を、場面の注意が出ていたかどうかで分ける（デフォルト: 1日ぶん） | 毎日（夜のジョブの最後） |

---

## 現在の制限事項

- **Claude Code 専用** — Hook ベースの自動注入は Claude Code が必要。MCP サーバー自体は MCP 対応クライアントで動作するが、自動注入は行われない。

---

## 開発

```bash
# ビルド
npm run build

# テスト
npm test

# テスト（ウォッチモード）
npm run test:watch
```

---

## 設計思想

- **自律自動が基本、手動はオプション** — ユーザーに手動操作を強いない。Hooks で完全自動化
- **コンテキスト効率** — LLM 統合 + スマートフィルタリングで注入データ 71% 削減。2段階取得（index→detail）でオンデマンド消費もさらに削減
- **SQLiteストレージ** — すべてのメモリは SQLite + sqlite-vec で保存。v1のMarkdown形式からは自動移行
- **プロンプト外部化** — `prompts/` に LLM プロンプトをテキストファイルとして配置。リビルドなしで改善可能

---

## ライセンス

MIT

---

[English README](./README.md)

---

## Support

[![Ko-fi](https://img.shields.io/badge/Ko--fi-support-FF5E5B?style=flat&logo=ko-fi)](https://ko-fi.com/tsutushi0628)
