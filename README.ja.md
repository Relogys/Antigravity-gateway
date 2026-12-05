<div align="center">

[English](README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | **日本語** | [한국어](README.ko.md)

<p align="center">
  <img src="docs/assets/logo.png" width="96" height="96" alt="Antigravity Gateway Logo" />
</p>

# Antigravity Gateway

### どのチャットアプリからでも、手元の Google Antigravity エージェントを操作。

セルフホストの 1 プロセスで、あなた自身の **`agy acp`** を **21 のメッセージングプラットフォーム**（iMessage、Telegram、Discord、Slack、Feishu、DingTalk、QQ、WeChat、WeCom、Matrix など）につなぎます。ツール承認、ライブ進捗、セッション管理、スケジュール実行に対応し、ほとんどのチャネルは**公開ドメイン、ポート転送、リバースプロキシが不要**です。

<p>
  <a href="https://github.com/Relogys/Antigravity-gateway/actions/workflows/ci.yml"><img src="https://github.com/Relogys/Antigravity-gateway/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/Relogys/Antigravity-gateway/actions/workflows/security.yml"><img src="https://github.com/Relogys/Antigravity-gateway/actions/workflows/security.yml/badge.svg" alt="Security" /></a>
  <a href="https://github.com/Relogys/Antigravity-gateway/releases"><img src="https://img.shields.io/github/v/release/Relogys/Antigravity-gateway?color=0A84FF" alt="Release" /></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/TypeScript-ESM-3178C6?logo=typescript&logoColor=white" alt="TypeScript ESM" />
  <img src="https://img.shields.io/badge/ACP-v1-6E56CF" alt="ACP v1" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux%20%7C%20Windows-supported-111827" alt="macOS | Linux | Windows" />
  <img src="https://img.shields.io/badge/license-MIT-10B981" alt="MIT" />
</p>

<p>
  <a href="#compliance"><b>⚖️ 利用規約とコンプライアンス</b></a> ·
  <a href="#quick-start"><b>クイックスタート</b></a> ·
  <a href="docs/QUICKSTART.md">3 分ガイド</a> ·
  <a href="#channels">対応チャネル</a> ·
  <a href="#commands">コマンド</a> ·
  <a href="#configuration">設定</a> ·
  <a href="#security">セキュリティ</a> ·
  <a href="CHANGELOG.md">変更履歴</a>
</p>

<p align="center">
  <img src="docs/assets/banner.webp" width="100%" alt="Antigravity Gateway Banner" />
</p>

</div>

---

<a id="compliance"></a>

## ⚖️ 利用規約とコンプライアンス

> [!TIP]
> **設計段階からコンプライアンスに準拠。** ゲートウェイは**改変していない** `agy` を Agent Client Protocol とヘッドレスモードで実行します。これは改訂後の [Antigravity 規約](https://antigravity.google/terms)第 6 条が明示的に認めている使い方です。個人の Google アカウント（無料、AI Pro、AI Ultra）でも API キーでも利用できます。

> [!IMPORTANT]
> 守るべき 3 つのルール：
> - **自分専用にする。** アカウントを共有・プール・転売しないでください。個人アカウントでは `ALLOWED_SENDERS` とペアリングは自分だけにします。
> - **モデル API にしない。** Webhook / HTTP API を他のエージェントのモデルバックエンドとして接続しないでください。
> - **承認を省略しない。** 特に Gemini API キーでは `APPROVAL_MODE=interactive` のままにしてください。
>
> 本ソフトウェアは非公式で、Google とは提携していません。アカウントと各チャットプラットフォームの規約については利用者自身が責任を負います。

<details>
<summary><b>📜 規約・データ・責任の詳細</b></summary>

### このプロジェクトについて

- **独立した非公式プロジェクトです。** コミュニティによるオープンソースプロジェクトであり、Google、Apple、Photon、いずれのチャットプラットフォームによって作られたものでも、提携、後援、推奨されたものでも**ありません**。「Google」「Gemini」「Antigravity」は Google LLC の商標です。その他の名称はそれぞれの所有者に帰属します。
- **あなた自身の `agy` 用の、単一ユーザー向けセルフホストクライアントです。** ゲートウェイは、**あなた**が**自分のマシン**にインストールしてサインインした公式 Antigravity CLI を、ローカルのサブプロセスとして起動します（`agy acp`、Agent Client Protocol v1、stdio 上の JSON-RPC。Google がエディタ向けに公開しているものと同じインターフェースです）。クォータ確認では `agy -p /usage --output-format json` を実行します。認証は `agy` 側の設定そのままです：あなた本人の対話型サインイン、またはあなた自身の `GEMINI_API_KEY`。

### 行わないこと、また利用・改変によって行わせてはならないこと

- ❌ **リバースプロキシや中継は行いません。** OpenAI 互換その他のモデル API を公開せず、Google のモデルエンドポイントを直接呼び出すこともありません。
- ❌ **OAuth トークンの抽出・中継は行いません。** `agy` がキャッシュした認証情報や OAuth トークンを読み取り、コピー、保存、更新、転送することは一切ありません。
- ❌ **アカウントやクォータの共有、プール、ローテーション、転売は行いません。** 1 つのゲートウェイに 1 人の所有者、所有者本人のアカウントのみです。
- ❌ **クォータ、レート制限、安全フィルター、人による確認プロンプトの回避は行いません。**
- ❌ **個人アカウントを使った多人数向け公開サービスにはしません。** `ALLOWED_SENDERS` とペアリングは自分自身だけにしてください。他人（グループメンバー、友人、顧客）に自分の個人アカウントを操作させることは、本プロジェクトのサポート対象外です。

> [!IMPORTANT]
> 上記のいずれかを追加するフォークや改変は本プロジェクトの目的外であり、その作者と利用者がすべての結果を負います。

### 改訂後の Antigravity 規約における本プロジェクトの位置づけ

2026 年 11 月末、Google は **[Google Antigravity 追加利用規約](https://antigravity.google/terms)** の第 6 条を改訂しました。新しい条文は *「改変していない Antigravity ハーネスを、サポートされたインターフェースを通じて実行すること（たとえばサードパーティ製 UI でラップすること（Agent Client Protocol 経由など）、別のハーネスからツールやサブエージェントとして呼び出すこと、Antigravity CLI をヘッドレスモードで使うこと、サポートされたカスタマイズ・拡張の仕組みで構成すること……）は許可される」* と明記しています。**[Antigravity FAQ](https://antigravity.google/docs/faq)** も同じ内容です。

本ゲートウェイが行うのはまさにこれです。チャット UI の背後で、改変していない `agy` を [Agent Client Protocol](https://antigravity.google/docs/cli/acp)（`agy acp`）で実行し、`/usage` のために `agy -p` を[ヘッドレスモード](https://antigravity.google/docs/cli/headless)で呼び出します。そのため、`GEMINI_API_KEY`、Gemini Enterprise、Gemini Enterprise Agent Platform の認証情報だけでなく、**個人の Google アカウント（無料版、Google AI Pro、Google AI Ultra）** でも利用できます。

第 6 条は引き続き次の 3 つを禁止しており、本ゲートウェイはそのすべてを避けるよう設計されています。設定やフォークの際もこれを守ってください：

- **(a) Antigravity の利用権や認証情報（OAuth トークンなど）を、公式ランタイムの外でサードパーティ製ソフトウェアに直接使うこと。** ゲートウェイは `agy` の認証情報を読み取らず、コピーも転送もしません。サインインは `agy` 自身が行います。
- **(b) Antigravity ランタイムを改変・回避すること、またはハーネスを外部のエージェントループや推論バックエンド向けの生のモデルプロキシとして転用すること。** ゲートウェイは `agy` を改変せずに起動し、モデル API を一切公開しません。Webhook / HTTP API を別のエージェントのモデルバックエンドとして接続しないでください。
- **(c) 個人の利用権を複数のユーザー間で共有、プール、再販すること。** 個人アカウントでは、`ALLOWED_SENDERS`、ペアリング、グループへのアクセスを自分だけに限定してください。

> [!WARNING]
> 改訂後の規約によると、違反は *「Antigravity へのアクセスの停止につながる可能性があり、再有効化のための異議申し立ての手段がある。これはより広い Google アカウントには影響しない」* とされています。Gemini Enterprise、Google Workspace のサブスクリプション、または Gemini for business の API キー経由で Antigravity を使う場合は、管理者が同意した規約が代わりに適用されます。

（上記の規約の引用は日本語訳です。英語の原文が優先します。）

### Gemini API キーを使う場合

**[Gemini API 追加利用規約](https://ai.google.dev/gemini-api/terms)** が適用されます。主な内容：18 歳以上であること、利用可能な地域でのみ使用すること、Google AI Studio と Gemini API はコンシューマー向けではなく業務・ビジネス目的であること、**[生成 AI の使用禁止に関するポリシー](https://policies.google.com/terms/generative-ai/use-policy)** に従うこと、そしてエージェント型サービスでは *「人による確認の要求を自動的に回避してはならない」* こと。そのため：

- `APPROVAL_MODE=interactive`（または `sandbox`）のままにしてください。`APPROVAL_MODE=auto` と `/yolo` は `agy` を `--dangerously-skip-permissions` 付きで起動し、すべてのツール呼び出しを自動承認します。
- 無料枠では、Google がプロンプトと応答を製品改善に利用し、人間のレビュアーが読む場合があります。機密情報や個人情報は送らないでください。

### あなたのデータ

> [!NOTE]
> どのチャットチャネルから送った内容も、プロンプトとして Google に届きます。Antigravity の規約には、Google がやり取りを記録すること、人間のレビュアーが読む場合があること、機密情報を送信しないよう求めることが書かれています。接続したチャットプラットフォームも、それぞれのポリシーに基づいてメッセージを閲覧・保存します。

### 知っておくべきオプトイン機能

> [!WARNING]
> `ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN`（`.env.example` には記載なし。**両方**を設定したときだけ有効）を設定すると、ゲートウェイはセッションのタイトルとタグをローカルの Antigravity アプリの `ConversationService/UpdateConversation` エンドポイントに送信し、サイドバーでゲートウェイのセッションをグループ化します。これは公開ドキュメントのあるインターフェースではありません。**最も厳格に準拠したい場合は、どちらも設定しないでください。**

### チャットプラットフォームの規約

接続する各プラットフォームには、それぞれ利用規約、開発者ポリシー、ボットや自動化に関するルール、レート制限、コンテンツに関するルールがあり、すべてに従う必要があります。対象には Apple（iMessage）と Photon、Telegram、Discord、Slack、Feishu/Lark、DingTalk、QQ、WeChat（Tencent の iLink Bot API 経由の個人 WeChat）、WeCom、LINE、WhatsApp（Meta）、Microsoft Teams、Google Chat、Matrix ホームサーバー、Mattermost、Zulip、Rocket.Chat、Signal、IRC ネットワークが含まれます。

### 責任と保証

- 上記の Google 規約と各チャットプラットフォームの規約を守る責任は、利用者本人にあります。**違反によるアカウント停止、BAN、クォータの喪失、料金、データ損失その他の結果は、すべて利用者自身の責任です。**
- 本ソフトウェアは [MIT ライセンス](LICENSE)のもと、**「現状のまま」(AS IS)、いかなる保証もなく**提供されます。作者および貢献者は、その使用から生じるいかなる請求や損害についても責任を負いません。
- このセクションは法的助言ではありません。規約は変わります。利用前および利用中に、最新版をご自身で確認してください。

</details>

<details>
<summary><b>このセクションの根拠とした規約とポリシー</b>（2026-12-02 に確認）</summary>

- Google Antigravity 追加利用規約：<https://antigravity.google/terms>
- Google Antigravity FAQ：<https://antigravity.google/docs/faq>
- Google Antigravity、その他のエディタ（ACP）：<https://antigravity.google/docs/ide/extensions/acp/>
- Google 利用規約：<https://policies.google.com/terms>
- 生成 AI の使用禁止に関するポリシー：<https://policies.google.com/terms/generative-ai/use-policy>
- Gemini API 追加利用規約：<https://ai.google.dev/gemini-api/terms>

</details>

---

## ✨ なぜ必要か

`agy` はキーボードの前では優秀です。Antigravity Gateway があれば、席を離れても自分のエージェントを使い続けられます：

- 📱 **スマホから依頼。** iMessage、Telegram、Feishu でメッセージを送ると、エージェントがあなたのマシンで作業し、同じチャットで返信します。
- ✅ **ツールをリモート承認。** 権限リクエストがチャットに転送されます。Telegram と Discord ではネイティブボタンをタップ、どこでも `/approve` や `/deny` で返信できます。
- 🧭 **長いターンも把握。** ライブ進捗カード、`/stop`、`/steer`、ビジー時キュー、停滞アラート。
- ⏰ **自動化。** 定期実行の `/loop` プロンプト（間隔、毎日の時刻、5 フィールド cron）と、再起動後も残るトークン消費ゼロの `/remind` 通知。
- 🔒 **デフォルトで安全。** フェイルクローズの許可リストと 8 文字の DM ペアリング、ループバックのみの待ち受け、エージェント環境からのチャネル秘密情報の除去。

<p align="center">
  <img src="docs/assets/chat-workflow.webp" width="100%" alt="Mobile chat and remote approval workflow" />
</p>

---

## 🧩 仕組み

<p align="center">
  <img src="docs/assets/architecture.webp" width="100%" alt="Antigravity Gateway System Architecture" />
</p>

<details>
<summary>テキスト版の図（Mermaid）</summary>

```mermaid
flowchart LR
    subgraph Chat["💬 チャットアプリ"]
        A["15 のアウトバウンド接続チャネル<br/>iMessage · Telegram · Discord · Slack<br/>Feishu · DingTalk · QQ · Matrix · …<br/><i>受信ポート不要</i>"]
        B["6 のコールバックチャネル<br/>Webhook · WeCom · LINE · WhatsApp<br/>Teams · Google Chat<br/><i>既定は 127.0.0.1 のみ</i>"]
    end

    subgraph Local["🖥️ あなたのマシン"]
        subgraph GW["🪐 Antigravity Gateway"]
            H["MultiChannelHub<br/>&lt;channel&gt;::&lt;chatId&gt; · 障害の分離"]
            R["GatewayRouter + TurnExecutor<br/>認証とペアリング · ツール承認<br/>ビジー時キュー / steer · コマンド"]
            S["Store · Scheduler · Health<br/>state.json · /loop /remind · :18790"]
        end
        ACP["agy acp · 無改変<br/>（ACP v1、stdio）"]
        USE["agy -p /usage<br/>（ヘッドレスで使用量確認）"]
    end

    G["☁️ Google Antigravity<br/><i>agy が自身でサインイン<br/>ゲートウェイはトークンに触れない</i>"]

    A <--> H
    B <--> H
    H <--> R
    R <--> S
    R <-->|プロンプト · ツール呼び出し · メディア| ACP
    R -.-> USE
    ACP <--> G
    USE -.-> G
```

</details>

有効化された各チャネルは 1 つの共有ルーターにつながるため、どのプラットフォームでも認証、承認、コマンド、セッション処理が同じになります。1 つのチャネルに障害が起きても、他のチャネルは動き続けます。

---

<a id="channels"></a>

## 📡 対応チャネル

`.env` に認証情報を入れると、そのチャネルが自動的に有効になります。任意の組み合わせを同時に動かせます。

| プラットフォーム | キー | 接続方式 | 受信ポートが必要？ |
| :--- | :--- | :--- | :---: |
| 📱 **iMessage / SMS / RCS**（Photon） | `photon` | TLS 上の Spectrum gRPC（`spectrum-ts`） | 不要 |
| ✈️ **Telegram** | `telegram` | Bot API ロングポーリング | 不要 |
| 🎮 **Discord** | `discord` | Gateway WebSocket（`discord.js`） | 不要 |
| 💼 **Slack** | `slack` | Socket Mode（`@slack/bolt`） | 不要 |
| 🪶 **Feishu / Lark** | `feishu` | 公式 WSClient の常時接続 | 不要 |
| 🔔 **DingTalk** | `dingtalk` | Stream Mode WebSocket | 不要 |
| 🐧 **QQ（OneBot v11 経由）**（NapCat / LLOneBot / Lagrange） | `onebot` | フォワード WebSocket | 不要 |
| 🤖 **QQ 公式ボット** | `qqbot` | OpenAPI v2 WebSocket ゲートウェイ | 不要 |
| 🧩 **Matrix**（Element、Beeper、Synapse） | `matrix` | `/sync` ロングポーリング | 不要 |
| 💬 **Mattermost** | `mattermost` | WebSocket + REST v4 | 不要 |
| 🖥️ **IRC** | `irc` | TCP/TLS クライアント | 不要 |
| 💬 **Zulip** | `zulip` | リアルタイムイベントのロングポーリング | 不要 |
| 🚀 **Rocket.Chat** | `rocketchat` | DDP WebSocket + REST | 不要 |
| 🔒 **Signal**（signal-cli-rest-api） | `signal` | WebSocket、ポーリングにフォールバック | 不要 |
| 💚 **WeChat（個人）**、Tencent iLink Bot API 経由、DM のみ（WeCom ではありません） | `weixin` | iLink `getupdates` ロングポーリング + AES-128-ECB 暗号化 CDN メディア | 不要 |
| 🔗 **汎用 Webhook / HTTP API** | `webhook` | `POST /v1/messages`、SSE `/v1/events` | ループバック `:18791` |
| 🏢 **WeCom**（自社構築アプリ） | `wecom` | 暗号化コールバック + REST プッシュ | ループバック `:18792` |
| 🟢 **LINE** | `line` | Messaging API webhook | ループバック `:18793` |
| 📗 **WhatsApp Cloud API** | `whatsapp` | Graph API webhook | ループバック `:18794` |
| 🟣 **Microsoft Teams** | `teams` | Bot Framework / 送信 webhook | ループバック `:18795` |
| 🔵 **Google Chat** | `googlechat` | Chat アプリのイベント / 受信 webhook | ループバック `:18796` |

SDK を使うのは 5 チャネルだけです（`spectrum-ts`、`discord.js`、`@slack/bolt`、`@larksuiteoapi/node-sdk`、`dingtalk-stream`）。残りの 16 チャネルは、Node 標準の `fetch`、`WebSocket`、`net`/`tls`、`crypto` で作られた依存関係ゼロのアダプターです。

> [!NOTE]
> `weixin` は**個人の WeChat** で、Tencent の iLink Bot API（Tencent 公式 `openclaw-weixin` プラグインと同じバックエンド）で接続します。`agygw weixin-login --save` を実行し、WeChat で QR コードをスキャンしてください。**ダイレクトメッセージのみ**対応です。iLink のボットアカウントは通常のグループメッセージを受信できません。企業向けの WeCom（企業微信）アプリには `wecom` を使ってください。

> [!TIP]
> 初めてなら **Telegram が最も手軽**です：ボットトークン 1 つで、公開ドメインは不要。全プラットフォームの設定手順は **[docs/QUICKSTART.md](docs/QUICKSTART.md)** にあります。

---

<a id="quick-start"></a>

## 🚀 クイックスタート

**必要なもの：** Node.js **22 以上**（24 推奨）、`npm`（ソースビルド時のみ `pnpm` が必要、`corepack enable pnpm`）、認証済みの Antigravity CLI `agy`（`agy --version`。`agy` が対応するどのサインイン方法でも可。`PATH` になければ `.env` の `AGY_BIN` に絶対パスを設定。[コンプライアンス](#compliance)を参照）、そして少なくとも 1 つのチャネルの認証情報。

### 🤖 AI エージェントにデプロイを任せる

> [!TIP]
> AI コーディングエージェント（Antigravity、Claude Code、Codex、Cursor など）を使っていますか？ 下のプロンプトを貼り付ければ、エージェントがセットアップを進め、自分では分からない値だけをあなたに尋ねます。

```text
このマシンに Antigravity Gateway（https://github.com/Relogys/Antigravity-gateway）をデプロイしてください。

1. 作業の前に README.ja.md（特に「利用規約とコンプライアンス」セクション）と docs/QUICKSTART.md を読み、その内容に厳密に従ってください。
2. 前提条件を確認してください：Node.js 22 以上（24 推奨）、npm（ソースビルドなら pnpm も。なければ `corepack enable pnpm`）、公式 Antigravity CLI `agy`（`agy --version`、PATH になければ絶対パスを使い `.env` に `AGY_BIN` を設定）。`agy` が未サインインなら、私自身が一度 `agy` を実行してサインインするよう伝えてください。その認証情報を読み取ったり、コピーや移動をしたりは絶対にしないでください。
3. ソースからの場合はリポジトリをクローンして `pnpm install && pnpm build && npm link` を実行してください（公式リリース v0.4.5 からインストールして `agygw --help` で確認しても構いません）。
4. どのチャットプラットフォームを使うか（迷っていれば Telegram を提案）と、その認証情報を私に尋ねてください。インスタンスディレクトリの `.env` にだけ書き込み、`.env` をコミットしたり秘密情報を表示したりしないでください。
5. 単一ユーザーで安全に保ってください：`ALLOWED_SENDERS`（または対話型ペアリング用に許可リストを空欄）で私だけが話せるようにし、`APPROVAL_MODE=interactive` を維持し、すべてのポートを 127.0.0.1 にバインドしたままにし、`ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` は設定しないでください。
6. `agy` を改変せず、モデル API やプロキシ API を追加せず、私のアカウントを他人と共有しないでください。
7. インスタンスディレクトリで `agygw doctor` を実行して指摘を修正してください。ソースインストールならリポジトリルートで `agygw start` と `agygw logs -n 120` を実行し、リリースインストールなら（`agygw start` はパッケージルートを作業ディレクトリとして子プロセスを起動するため）インスタンスディレクトリに留まってフォアグラウンドで `node "$(npm root -g)/antigravity-gateway/dist/index.js"`（PowerShell: `node (Join-Path (npm.cmd root -g) 'antigravity-gateway/dist/index.js')`）を実行してください。
8. 最初のメッセージの送り方と `agygw pair` での承認方法を教え、（ソースインストールの場合のみ）自動起動（`agygw service install`）が必要か私に尋ねてください。
```

### ステップ 1 — `agygw` をインストールし、`agygw --help` で確認

**リリースから（`v0.4.5` タグに固定したインストーラー）：**

インストーラーは `v0.4.4` より新しい最新安定版リリースを要求し（`v0.4.4` には `agygw` が含まれません。`--version` は最新安定版がそのタグと一致することを確認するだけで、旧バージョンのインストールには使えません）、GitHub Releases の `SHA256SUMS.txt` で SHA-256 を検証してから `npm install -g` を実行します。ダウンロードは既定で `fastgit.akare.space` ミラーを先に試し、失敗すると GitHub にフォールバックします（`AGYGW_RELEASE_MIRRORS` は最大 3 つのミラー URL または `off` を受け付けます）。`PATH` の書き換えやサービス起動は行いません。チェックサムは tarball のみを対象としインストーラー自体は含まないため、必ずリリースタグ（`main` ではなく）からダウンロードして中身を確認してから実行してください：

```bash
# macOS / Linux: リリースタグから取得し、確認してから実行
curl -fsSLO https://raw.githubusercontent.com/Relogys/Antigravity-gateway/v0.4.5/scripts/install.sh
less install.sh
bash install.sh --version v0.4.5
```

```powershell
# Windows (PowerShell): リリースタグから取得し、確認してから実行
Invoke-WebRequest https://raw.githubusercontent.com/Relogys/Antigravity-gateway/v0.4.5/scripts/install.ps1 -OutFile install.ps1
notepad .\install.ps1
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Version v0.4.5
```

**ソースから：**

```bash
git clone https://github.com/Relogys/Antigravity-gateway.git
cd Antigravity-gateway
pnpm install && pnpm build && npm link   # 初回のみ：dist/ をビルドし agygw を PATH にリンク
```

任意のディレクトリで確認します：

```bash
agygw --help
```

### ステップ 2 — インスタンスディレクトリで `agy` にサインインし、チャネルを設定して起動

リリースインストールでは専用のインスタンスディレクトリを作成して移動し（`mkdir my-gateway && cd my-gateway`）、ソースビルドでは**リポジトリのルートに留まります**。

```bash
agy --version
agy                 # 一度対話的に実行してサインイン（PATH になければ絶対パスを使い .env に AGY_BIN を設定）
agygw init          # 対話ウィザード：チャネルを選び ./.env を作成（ペアリングを試すなら許可リストは空欄）
agygw doctor        # Node、agy、チャネル、許可リスト、ポートを診断
```

`agygw init`、`agygw doctor`、`agygw pair` はカレントディレクトリの `./.env` を読みますが、`agygw start` は常にパッケージルート（`REPO_ROOT`）を作業ディレクトリとして子プロセスを起動します。インストール方法に合わせて起動してください：

- **ソースビルド（リポジトリルートで実行）：**
  ```bash
  agygw start
  agygw logs -n 120
  ```
- **リリースインストール（インスタンスディレクトリでフォアグラウンド起動。停止は Ctrl+C、同じディレクトリの別ターミナルで `agygw pair`）：**
  ```bash
  # macOS / Linux
  node "$(npm root -g)/antigravity-gateway/dist/index.js"
  ```
  ```powershell
  # Windows (PowerShell)
  node (Join-Path (npm.cmd root -g) 'antigravity-gateway/dist/index.js')
  ```

<details>
<summary>手動で設定したい場合（ソースビルド）</summary>

```bash
cp .env.example .env      # PowerShell: Copy-Item .env.example .env
# .env に 1 つのチャネルの認証情報を記入
agygw doctor && agygw start
```

開発中にホットリロードしたい場合は `pnpm dev` を使います。
</details>

> [!NOTE]
> `agy` が未認証の場合、ゲートウェイは起動しますが返信しません。ターミナルで一度 `agy` を実行してサインインするか、`GEMINI_API_KEY` を設定してください（このモードでは `/usage` クォータ確認は無効になります）。

### ステップ 3 — 最初の DM → `agygw pair` で承認 → 最初の返信

1. ボットに **DM** を送ります。許可リストが空の場合、保留中のペアリング要求が登録されます（返信には従来の 8 文字コードも添えられますが、まだ `agy` には届きません）。
2. **同じインスタンスディレクトリ**の対話型ターミナル（TTY）で次を実行します：
   ```bash
   agygw pair
   ```
   保留中の要求がペアリングコードではなく `N) <ID> | expires in Xm` の形式で一覧表示されます。番号を選び、`y` または `yes` で承認します（Enter でキャンセル。TTY がない場合は `agygw pair approve <CODE>` を使うよう案内されます）。
3. もう一度メッセージを送ると、`agy` から最初の返信が届きます（作業中は既読＋👀 リアクション、完了で 👍、エラー時は 👎）。通し手順は `docs/QUICKSTART.md` の **[Telegram 完全ウォークスルー](docs/QUICKSTART.md#telegram-first-reply)** を参照してください。

### チャネルを選ぶ

以下の 4 チャネルはいずれも**公開ドメイン不要**です：

| チャネル | 事前準備 | 手順 |
| :--- | :--- | :--- |
| **個人 WeChat（`weixin`）** | インスタンスディレクトリで `agygw weixin-login --save` を実行し、表示された QR URL を WeChat でスキャンして承認（Tencent iLink Bot API による個人 WeChat。WeCom ではなく DM のみ・受信先行）。 | [WeChat 手順](docs/QUICKSTART.md#channel-weixin) |
| **Telegram** | **@BotFather** `/newbot` のトークンのみ。許可リストを空欄にすれば対話型ペアリング。 | [Telegram 完全例](docs/QUICKSTART.md#telegram-first-reply) |
| **Discord** | Discord Developer Portal の Bot トークン。**Message Content Intent** を有効化し、`bot` と `applications.commands` の両方のスコープ＋メッセージ権限でボットを招待（既定は DM のみ）。 | [Discord 手順](docs/QUICKSTART.md#channel-discord) |
| **iMessage（Photon）** | Spectrum Dashboard の **Project ID + Project Secret** と Apple ハンドルの登録。**受信先行ルール：** 最初のメッセージは自分の Apple デバイスからプロジェクトの番号へ送信。 | [Photon 手順](docs/QUICKSTART.md#channel-imessage) |

---

## 🎛️ 機能

<table>
<tr>
<td width="50%" valign="top">

**エージェント制御**
- 対話・サンドボックス・自動の 3 種類のツール承認をチャットごとに切り替え
- Telegram（インラインキーボード）と Discord（ボタンコンポーネント）のネイティブ承認ボタン。入力コマンドと同じ許可リストと依頼者チェックを適用
- ビジー時のポリシー：`queue`、`interrupt`、`steer`
- チャットからモデル、推論強度、ACP モードを切り替え
- ACP セッションの一覧、再開、タイトル付け、圧縮
- チャネルごとのセッショングループ、作業ディレクトリ、ワークスペースブックマーク（`/cwd @alias`）
- 一時的な失敗の自動リトライと、上流の ACP セッション期限切れ時の自動復旧

</td>
<td width="50%" valign="top">

**チャット体験**
- プラットフォームごとのネイティブ表示：iMessage のスタイル、Telegram HTML、IRC・LINE・Signal・OneBot 向けのプレーンテキスト整形
- Telegram、Discord、Slack では 1 枚のライブ進捗カードをその場で更新
- Photon、Telegram、Discord、WhatsApp、Matrix から受け取った画像を添付として `agy` に渡す
- 連続した短いメッセージを 1 つのプロンプトにまとめる
- 長い返信をきれいに分割し、コードフェンスを崩さない

</td>
</tr>
<tr>
<td valign="top">

**自動化**
- `/loop` 定期プロンプト：間隔（`30m`、`2h`、`1d`）、`daily HH:MM`、または標準の 5 フィールド cron
- スケジュール実行は独立したセッションで動き、チャットの履歴や作業ディレクトリに影響しない
- AI トークンを消費しない一方向通知 `/remind`
- トークン消費ゼロのクォータ確認 `/usage`（残量低下時に警告）
- スクリプトからメッセージを送る `agygw send`
- CI イベントをチャットに投稿する GitHub Action

</td>
<td valign="top">

**運用**
- PID ロックとグレースフル停止を備えたデーモン CLI
- launchd、systemd `--user`、タスクスケジューラによる自動起動
- `/healthz`、`/readyz`、`/status`、Prometheus `/metrics` エンドポイント
- 秘密情報を含まないバックアップと移行（`agygw export` / `import`）
- GHCR の Docker イメージ（`amd64` + `arm64`）
- 半開きのストリームを再接続する Photon ハートビート監視

</td>
</tr>
</table>

---

<a id="commands"></a>

## 💬 チャットコマンド

どのチャットでも `/help` で全一覧を表示できます。多くのコマンドは `-h` で使い方を表示します。

**常に使用可能（ターン実行中も可）**

| コマンド | 内容 |
| :--- | :--- |
| `/stop` | 実行中のターンをキャンセル |
| `/new [title\|--defaults]` · `/reset [--defaults]` | 新しいセッションを開始（タイトル指定可。`--defaults` は保存済みモデル/推論強度を消去しデプロイ既定値に戻す） |
| `/steer <prompt>` · `/s` | 実行中のターンに指示を追加（実行中のツールは中断しない） |
| `/queue [prompt\|list\|clear]` · `/q` | 後続プロンプトをキューに追加、一覧表示、クリア |
| `/busy [queue\|interrupt\|steer]` | ターン実行中に届いたメッセージの扱いを選択 |
| `/approve [once\|session\|always]` · `/deny [reason]` | 保留中のツール権限に応答（Telegram / Discord ではボタンも可） |
| `/yolo` | このチャットの自動承認を切り替え（グループでは管理者のみ） |
| `/progress [auto\|edit\|silence\|off\|keep\|delete]` | ライブ進捗の表示方式と、カードを残すかどうか |
| `/verbose [off\|brief\|full]` | 進捗通知の詳しさ |
| `/status` · `/ping` | セッション、モデル、キュー、稼働時間 |
| `/channels` | 全チャネルの接続状態 |
| `/usage` | Antigravity の 5 時間・週間クォータ（トークン消費ゼロ） |
| `/sethome` | このチャットを復旧時のホームに設定 |
| `/reload` | `.env` を再読み込みして対応設定をホット適用（`ADMIN_SENDERS` 設定時やグループでは管理者のみ） |
| `/whoami` · `/version` · `/help` | ゲートウェイから見たあなた、バージョン、ヘルプ |

**アイドル時**

| コマンド | 内容 |
| :--- | :--- |
| `/retry` | このチャットの直前のプロンプトを再実行 |
| `/model [slug]` · `/effort [low\|medium\|high\|xhigh]` | モデルと推論強度の表示・切り替え |
| `/mode [default\|accept-edits\|auto\|plan]` | ACP セッションモード |
| `/approvals [auto\|interactive\|sandbox]` | ツール承認ポリシー |
| `/sessions [channel\|all]` · `/groups` | セッション一覧、チャネルのセッショングループの要約 |
| `/resume <id\|index>` · `/title [name]` | 保存済みセッションの再開、名前の変更 |
| `/compact` · `/compress` | コンテキストを要約して圧縮 |
| `/cwd [path\|@alias]` | 作業ディレクトリを変更（新しいセッションを開始） |
| `/cwd save <alias> [path]` · `/cwd rm <alias>` · `/cwd list` | ワークスペースブックマークの管理 |
| `/discard` | ローカルのセッション状態とキューを破棄 |
| `/loop [list\|add <dur> <prompt>\|rm\|pause\|resume <id>]` | 間隔指定のループ |
| `/loop daily <HH:MM> <prompt>` · `/loop cron "<m h dom mon dow>" <prompt>` | 毎日または 5 フィールド cron のループ |
| `/remind <dur> <text>` | 一方向リマインダー（トークン消費ゼロ） |

**iMessage のみ（Photon）**：`/poll <q> | <a> | <b>` ネイティブ投票 · `/bg [preset|clear|list]` 24 種類の背景から選択 · `/unsend` 直前の返信を取り消し（約 2 分以内）· `/card` 連絡先カードを共有。

---

## 🛠️ 管理 CLI

```bash
agygw init [--yes] [--channels 1,2]   # セットアップウィザード（エイリアス: agygw setup）
agygw start [--foreground]     # ソースチェックアウトのルートから起動（既定はデーモン）
agygw stop | restart           # グレースフル停止 / 再起動（PID 検証付き）
agygw logs -n 200              # ゲートウェイログの末尾を表示
agygw status                   # ライブヘルス + ストア要約
agygw doctor [--json] [--probe-acp]   # Node、agy、全チャネルを診断
agygw usage                    # トークン消費ゼロのクォータ確認
agygw send --channel telegram --to <chatId> "Hi"
agygw weixin-login [--save]    # 個人 WeChat の QR ログイン（WEIXIN_* を表示または保存）

agygw pair                     # 対話型 TTY ペアリングメニュー（N) <ID> | expires in Xm）
agygw pair list | clear
agygw pair approve <CODE>      # 非 TTY / スクリプト向けコード承認
agygw pair revoke telegram:<userId>

agygw export [--out <file>] [--include-auth]
agygw import <file> [--dry-run] [--overwrite] [--include-auth] [--remap-cwd <from>=<to>]

agygw service install | uninstall | status   # ソースインストールのみ検証済み
agygw service print --platform darwin|linux  # ユニットファイルをプレビュー
```

`agygw` と `antigravity-gateway` はどちらも `dist/cli.js` を指しており、従来の `pnpm cli`、`pnpm setup`、`pnpm dev` も引き続き利用できます（`agygw setup` は `agygw init` のエイリアスです）。

`export` は、セッション、スケジュールされたループ、ワークスペースブックマークをバージョン付き JSON バンドルに書き出します。`.env` は決して含まれず、許可リストとペアリングも `--include-auth` を付けない限り含まれません。`--remap-cwd` はマシンや OS 間で移行するときにパスを書き換えます。

---

<a id="configuration"></a>

## ⚙️ 設定

設定はすべて `.env` にあります。**[`.env.example`](.env.example) がコメント付きの完全なリファレンスです。** 値を空にすると、その機能やチャネルは無効になります。

### 基本設定

```env
# Who may talk to the agent. Photon: E.164 numbers or Apple ID emails.
# Other channels: "<channel>:<userId>", e.g. telegram:123456789
ALLOWED_SENDERS=
ADMIN_SENDERS=                 # may approve others' requests and /yolo in groups
ALLOW_GROUPS=false
GROUP_MENTION_PATTERNS=@agy,@antigravity

AGY_BIN=agy
DEFAULT_CWD=.                  # per channel: TELEGRAM_CWD=, PHOTON_CWD=, ...
WORKSPACE_ALIASES=             # e.g. api=/srv/api,web=/srv/web  ->  /cwd @api
APPROVAL_MODE=interactive      # interactive | sandbox | auto
DEFAULT_MODEL=
DEFAULT_EFFORT=
GEMINI_API_KEY=                # optional; disables /usage reporting
AGY_PASSTHROUGH_ENV=           # stripped env var names to pass to agy anyway

OUTBOUND_MEDIA_ALLOW_TYPES=    # image,audio,voice,video,file | none（空欄はチャネルが対応する安全な種別を許可）
OUTBOUND_MEDIA_ALLOW_EXTENSIONS= # 例: .jpg,.png,.pdf または *（空欄は内蔵の安全な拡張子リストを適用しフェイルクローズ）
CONFIG_WATCH_ENV=false         # true で .env の変更を監視して自動ホットリロード（/reload は常に利用可）
CONFIG_WATCH_DEBOUNCE_MS=500   # CONFIG_WATCH_ENV のデバウンス時間（100–30000 ミリ秒）

DATA_DIR=./data
LOG_DIR=
LOG_LEVEL=info
```

許可リストがすべて空の場合は**すべて拒否**され、DM はペアリング要求を登録します。新規の受信メディア添付は `<DATA_DIR>/inbound-media` にキャッシュされ、**24 時間保持**されたあと起動時と日次で自動削除されます（送信用の `<DATA_DIR>/media` はそのまま残ります）。

<details>
<summary><b>チャネルの認証情報</b>（各チャネルを有効にするもの）</summary>

| チャネル | 必須 | よく使う任意項目 |
| :--- | :--- | :--- |
| `photon` | `SPECTRUM_PROJECT_ID`, `SPECTRUM_PROJECT_SECRET` | `PHOTON_READ_RECEIPTS`, `PHOTON_REACTIONS`, `PHOTON_MAX_CHUNK_CHARS=1600`, `PHOTON_HEARTBEAT_TIMEOUT_MS`, `PHOTON_PROBE_SPACE_ID` |
| `telegram` | `TELEGRAM_BOT_TOKEN` | `TELEGRAM_ALLOWED_USERS`, `TELEGRAM_POLL_TIMEOUT_SEC` |
| `discord` | `DISCORD_BOT_TOKEN` | `DISCORD_ALLOWED_USERS`, `DISCORD_ALLOW_GUILDS`, `DISCORD_SLASH_COMMANDS`, `DISCORD_COMMAND_GUILD_IDS` |
| `slack` | `SLACK_BOT_TOKEN` (`xoxb-`), `SLACK_APP_TOKEN` (`xapp-`) | `SLACK_ALLOWED_USERS` |
| `feishu` | `FEISHU_APP_ID`, `FEISHU_APP_SECRET` | `FEISHU_DOMAIN=feishu\|lark`, `FEISHU_ALLOWED_USERS` |
| `dingtalk` | `DINGTALK_CLIENT_ID`, `DINGTALK_CLIENT_SECRET` | `DINGTALK_ALLOWED_USERS` |
| `onebot` | `ONEBOT_WS_URL` | `ONEBOT_ACCESS_TOKEN`, `ONEBOT_SELF_ID`, `ONEBOT_ALLOWED_USERS` |
| `qqbot` | `QQBOT_APP_ID`, `QQBOT_CLIENT_SECRET` | `QQBOT_SANDBOX`, `QQBOT_ALLOWED_USERS` |
| `wecom` | `WECOM_CORP_ID`, `WECOM_AGENT_ID`, `WECOM_SECRET` | `WECOM_TOKEN`, `WECOM_ENCODING_AES_KEY`, `WECOM_HOST`, `WECOM_PORT` |
| `matrix` | `MATRIX_HOMESERVER_URL`, `MATRIX_ACCESS_TOKEN` | `MATRIX_USER_ID`, `MATRIX_ALLOWED_USERS` |
| `mattermost` | `MATTERMOST_BASE_URL`, `MATTERMOST_BOT_TOKEN` | `MATTERMOST_ALLOWED_USERS` |
| `line` | `LINE_CHANNEL_ACCESS_TOKEN`, `LINE_CHANNEL_SECRET` | `LINE_HOST`, `LINE_PORT` |
| `irc` | `IRC_HOST`, `IRC_CHANNELS` | `IRC_PORT=6697`, `IRC_TLS`, `IRC_NICK`, `IRC_PASSWORD` |
| `whatsapp` | `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` | `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_WEBHOOK_*` |
| `zulip` | `ZULIP_SITE`, `ZULIP_BOT_EMAIL`, `ZULIP_API_KEY` | `ZULIP_STREAMS`, `ZULIP_REQUIRE_MENTION` |
| `rocketchat` | `ROCKETCHAT_URL`, `ROCKETCHAT_USER_ID`, `ROCKETCHAT_AUTH_TOKEN` | `ROCKETCHAT_REQUIRE_MENTION` |
| `signal` | `SIGNAL_API_URL`, `SIGNAL_ACCOUNT` | `SIGNAL_POLL_INTERVAL_MS` |
| `teams` | `TEAMS_WEBHOOK_SECRET`、**または** `TEAMS_APP_ID` + `TEAMS_APP_PASSWORD`、**または** `TEAMS_INCOMING_WEBHOOK_URL` | `TEAMS_TENANT_ID`, `TEAMS_WEBHOOK_*` |
| `googlechat` | `GOOGLECHAT_WEBHOOK_URL`、`GOOGLECHAT_ACCESS_TOKEN`、`GOOGLECHAT_VERIFICATION_TOKEN` のいずれか | `GOOGLECHAT_AUDIENCE`（推奨）, `GOOGLECHAT_WEBHOOK_*` |
| `weixin` | `WEIXIN_BOT_TOKEN`（`agygw weixin-login` で取得） | `WEIXIN_ACCOUNT_ID`, `WEIXIN_ALLOWED_USERS`, `WEIXIN_BASE_URL`, `WEIXIN_CDN_BASE_URL`, `WEIXIN_CHANNEL_VERSION` |
| `webhook` | `WEBHOOK_ENABLED=true` | `WEBHOOK_TOKEN`, `WEBHOOK_SECRET`, `WEBHOOK_CALLBACK_URL`, `WEBHOOK_FIXED_SENDER`, `WEBHOOK_REPLAY_WINDOW_SEC`, `WEBHOOK_REQUIRE_TIMESTAMP` |

どのチャネルも `<CHANNEL>_ALLOWED_USERS` を受け付け、`ALLOWED_SENDERS` およびペアリング済みの送信者とマージされます。

**Photon のヒント：** 送信に使うハンドルを *Photon Dashboard → Users* に登録してください（正確な識別子は `https://debug.photon.codes` で確認できます）。共有の iMessage プールでは、Apple デバイスからプロジェクトの番号へ**最初の**メッセージを送ってください。そうしないと返信が `Target not allowed for this project` で失敗します。
</details>

<details>
<summary><b>長いターンと進捗</b></summary>

```env
TOOL_PROGRESS_MODE=auto            # auto | edit | silence | off
TOOL_PROGRESS_KEEP=false           # true keeps a summary card after the reply
TOOL_PROGRESS_EDIT_INTERVAL_MS=1500
PROGRESS_SILENCE_MS=120000         # pulse after this much silence (0 = off)
SESSION_STALL_TIMEOUT_MS=300000    # warn once when a turn stalls
TURN_MAX_RETRIES=2                 # retries for transient ACP failures
INGRESS_DEBOUNCE_MS=350            # merge rapid-fire bubbles
AUTO_BOOTSTRAP_CHANNEL_SESSION=true
QUOTA_WARN_THRESHOLD=15            # % of 5-hour quota left
```

`auto` は、プラットフォームが許す場合は 1 枚のカードをその場で編集し、iMessage では Apple の 5 回までの編集制限に収まるよう短い通知を使います。
</details>

<details>
<summary><b>ヘルスチェック、メトリクス、ローカルポート</b></summary>

```env
HEALTH_ENABLED=false
HEALTH_HOST=127.0.0.1
HEALTH_PORT=18790
HEALTH_TOKEN=          # Bearer token for /status and /metrics; set it if you bind beyond loopback
```

| エンドポイント | 意味 |
| :--- | :--- |
| `GET /healthz` | 生存確認：少なくとも 1 チャネルが接続中なら `200` |
| `GET /readyz` | 準備完了確認：設定済みの全チャネルが接続中の場合のみ `200` |
| `GET /status` | チャネルごとの詳細診断（エラーはマスク済み） |
| `GET /metrics` | Prometheus テキスト形式。カーディナリティは有限で、送信者やチャットの ID は含まない |

| ポート | 用途 |
| :--- | :--- |
| `18790` | ヘルスサーバー |
| `18791`–`18796` | `webhook`、`wecom`、`line`、`whatsapp`、`teams`、`googlechat` のコールバック |

デフォルトではすべて `127.0.0.1` にバインドします。コールバックは、そのプラットフォームが必要とする場合に限り、自分で用意した TLS リバースプロキシやトンネル経由でのみ公開してください。
</details>

<details>
<summary><b>Webhook / HTTP API</b></summary>

```bash
curl -X POST http://127.0.0.1:18791/v1/messages \
  -H "Authorization: Bearer $WEBHOOK_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"chatId":"ops","text":"summarize the git log for today","wait":true}'
```

`"wait": true` を指定すると `{ "ok": true, "messageId": "...", "replies": [...] }` が同期的に返ります。それ以外の場合は `GET /v1/events`（SSE）を購読するか、`WEBHOOK_CALLBACK_URL` を設定します。リクエストには `X-Webhook-Signature: sha256=<hmac>` で署名でき、`X-Webhook-Timestamp` と `X-Webhook-Id` でリプレイを防げます。トークンもシークレットもない場合、ゲートウェイはループバック以外へのバインドを拒否します。

> [!WARNING]
> このエンドポイントは自分のスクリプトやツールのためのものです。他人にエージェントを提供する目的では使わないでください（[コンプライアンス](#compliance)参照）。

</details>

---

## 📦 デプロイ

### サービスとして実行

```bash
pnpm install && pnpm build && npm link   # ソースインストールで初回に一度実行
agygw service install                    # macOS launchd · Linux systemd --user · Windows Task Scheduler
```

サービスの自動起動登録（`agygw service install`）は**ソースインストールでのみ検証済み**です（`launchd`、`systemd`、Windows タスクスケジューラはいずれもパッケージルートを `WorkingDirectory` とし、`systemd` は `<repoRoot>/.env` を読むため、リリース版のグローバル npm インストールではインスタンスディレクトリではなくグローバルパッケージディレクトリで動作してしまいます）。スクリプトのほうがよい場合は [`scripts/`](scripts/) を参照してください：`install-launchd.sh`、`install-systemd.sh`、`install-task.ps1`、およびクラッシュ時バックオフ付きスーパーバイザー `start-gateway.sh` / `start-gateway.ps1`（2 秒→60 秒のバックオフ、5 MB でログをローテーション）。

### Docker

```bash
cp .env.example .env               # fill in at least one channel
docker compose pull && docker compose up -d     # or: docker compose up -d --build
curl http://127.0.0.1:18790/healthz
docker compose exec gateway agygw pair          # 既定で TTY が割り当てられ対話型ペアリングが起動
```

イメージ：`ghcr.io/relogys/antigravity-gateway`（`latest` と `vX.Y.Z`、`amd64` + `arm64`）、`/usr/local/bin/agygw` を同梱。非 root で動作し、`.env` を読み取り専用で読み込み、状態は `./data` に保存し、公開するのは `127.0.0.1:18790` だけです。`agy` は同梱されていません：自分の `agy` バイナリとその設定ディレクトリをマウントし、コンテナ内で `agy` 自身にサインインと認証情報の読み込みをさせる（ゲートウェイは一切触れません）か、自分の `GEMINI_API_KEY` を設定してください。Linux では先に `mkdir -p data && sudo chown -R 1000:1000 data` を実行してください。詳しくは [Docker ガイド](docs/QUICKSTART.md#4-docker--容器部署)を参照。

### GitHub Actions から通知

```yaml
- uses: Relogys/Antigravity-gateway/.github/actions/notify@v0.4.5
  with:
    url: ${{ secrets.GATEWAY_WEBHOOK_URL }}
    secret: ${{ secrets.GATEWAY_WEBHOOK_SECRET }}
    chat-id: ops-alerts
    text: "Deployed ${{ github.ref_name }}"
```

---

<a id="security"></a>

## 🔐 セキュリティ

- **フェイルクローズのアクセス制御。** 未知の送信者にはペアリングコードしか返しません：紛らわしくない 8 文字、有効期限 1 時間、5 回間違えるとロック。
- **グループでの承認は依頼者に紐付け。** ツール呼び出しを発生させた本人か `ADMIN_SENDERS` のメンバーだけが、コマンドでもボタンでも承認できます。グループでの `/yolo` は管理者のみ。
- **クリーンな子プロセス環境。** `agy acp` を起動する前に、ゲートウェイは全チャネルの認証情報の変数群（`TELEGRAM_*`、`SLACK_*` など）と自身の内部設定（許可リスト、ヘルス・進捗関連の設定、`ANTIGRAVITY_*`）を取り除きます。`PATH`、`HOME`、`GEMINI_API_KEY`、Google Cloud の設定などその他の変数は `agy` に渡ります。`AGY_PASSTHROUGH_ENV` で、取り除かれた特定のキーを個別に通すことができます。
- **コールバックの検証。** Webhook（Bearer + HMAC + リプレイ防止）、Google Chat（`GOOGLECHAT_AUDIENCE` による RS256 OIDC）、WeCom（WXBizMsgCrypt）、LINE、WhatsApp、Teams の署名を、ディスパッチ前に検証します。Authorization ヘッダーは線形時間で解析します。
- **チャットへの漏えい防止。** すべてのチャネルで `file:///` の IDE パスを除去し、送信側の `MEDIA:` は `.env*`、`.ssh`、秘密鍵を拒否し、ヘルスのエラーはマスクします。
- **堅牢な状態保存。** プロセス間のストアロック、`.bak` へのロールバック、破損ファイルの隔離。
- **CI チェック。** プッシュごとに CodeQL、依存関係の監査、`pnpm audit:secrets` を実行。

<p align="center">
  <img src="docs/assets/security-ops.webp" width="100%" alt="Security and automation overview" />
</p>

脆弱性を見つけた場合は、公開 issue ではなく [SECURITY.md](SECURITY.md) の手順に従ってください。

---

## 🧱 独自チャネルの追加

`src/channels/<name>.ts` を作成して [`BaseChannelAdapter`](src/channels/base.ts) を継承し、`createAdapter(config)` をエクスポートして、[`src/config.ts`](src/config.ts) に設定ブロックを追加します：

```ts
import type { GatewayConfig } from "../config.js";
import { BaseChannelAdapter, type InboundHandler } from "./base.js";
import type { ChannelAdapter, OutboundMessage } from "../types.js";

export class MyChatAdapter extends BaseChannelAdapter {
  readonly name = "my-chat";

  async start(onMessage: InboundHandler): Promise<void> {
    this.handler = onMessage;
    this.setConnected(true);
    // call `await this.emit({ ... })` with the raw chatId and senderId
  }

  async stop(): Promise<void> {
    this.setConnected(false);
  }

  async sendMessage(msg: OutboundMessage) {
    this.noteOutbound();
    return { messageId: "outbound-id" };
  }
}

export function createAdapter(config: GatewayConfig): ChannelAdapter {
  return new MyChatAdapter();
}
```

任意のフック（`sendTyping`、`markRead`、`react`、`editMessage`、`deleteMessage`）は自動的に検出されます。`editMessage` と `deleteMessage` を実装するとライブ進捗カードが使えます。

---

## 🧪 開発

```bash
pnpm install
pnpm dev            # run from source with tsx
pnpm typecheck
pnpm test           # vitest, 59 test files
pnpm probe:acp      # smoke-test the agy ACP connection
pnpm audit:secrets
```

CI は Ubuntu（Node 22 と 24）、macOS（Apple Silicon、Node 24）、Windows（Node 24）、および Docker ビルドで実行されます。Markdown や `LICENSE` だけを変更する PR は重いマトリクスをスキップしますが、必須チェックは引き続き報告されます。`vX.Y.Z` タグを付けると、GHCR イメージと、npm tarball および `SHA256SUMS.txt` 付きの GitHub Release が公開されます。

<details>
<summary>プロジェクト構成</summary>

```
src/
├── acp/           # agy acp client, sessions, permissions, quota
├── channels/      # 21 adapters + hub, registry, formatting, media
├── gateway/       # router, turn executor, burst coalescing, progress, scheduler, store
│   └── commands/  # session, system, loop and Photon slash commands
├── photon/        # iMessage adapter, formatting, staleness probe
├── backup.ts      # export / import bundles
├── cli.ts         # admin CLI (start/stop/doctor/pair/export/service/…)
├── wizard.ts      # pnpm setup onboarding
├── health.ts      # /healthz /readyz /status /metrics
└── index.ts       # entry point
scripts/           # installers, service installers, supervisors, audits
docs/QUICKSTART.md # per-platform setup and troubleshooting
```
</details>

---

## 📚 その他

- [docs/QUICKSTART.md](docs/QUICKSTART.md)：各プラットフォームの認証情報、Docker、日常運用、トラブルシューティング
- [CHANGELOG.md](CHANGELOG.md)：各リリースの変更点
- [SECURITY.md](SECURITY.md)：脆弱性の報告
- [CONTRIBUTING.md](CONTRIBUTING.md)：コントリビュート方法と、すべての PR が守るべきコンプライアンスのルール（英語）

## 📄 ライセンス

[MIT](LICENSE) © Relogys。「現状のまま」、いかなる保証もなく提供されます。

<sub>Antigravity Gateway は独立したオープンソースプロジェクトであり、Google との提携関係はなく、Google による後援や推奨も受けていません。[利用規約とコンプライアンス](#compliance)を参照してください。</sub>

<p align="center"><img src="https://count.getloli.com/get/@Relogys-Antigravity-gateway?theme=miku" alt="Visitor count" /></p>
