<div align="center">

[English](README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | [日本語](README.ja.md) | **한국어**

<p align="center">
  <img src="docs/assets/logo.png" width="96" height="96" alt="Antigravity Gateway Logo" />
</p>

# Antigravity Gateway

### 어떤 채팅 앱에서든 내 컴퓨터의 Google Antigravity 에이전트를 조작하세요.

셀프 호스팅 프로세스 하나로 내 **`agy acp`** 를 **21개 메시징 플랫폼**(iMessage, Telegram, Discord, Slack, Feishu, DingTalk, QQ, WeChat, WeCom, Matrix 등)에 연결합니다. 도구 승인, 실시간 진행 상황, 세션, 예약 실행을 지원하며, 대부분의 채널은 **공개 도메인, 포트 포워딩, 리버스 프록시가 필요 없습니다**.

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
  <a href="#compliance"><b>⚖️ 서비스 약관 및 규정 준수</b></a> ·
  <a href="#quick-start"><b>빠른 시작</b></a> ·
  <a href="docs/QUICKSTART.md">3분 가이드</a> ·
  <a href="#channels">채널</a> ·
  <a href="#commands">명령어</a> ·
  <a href="#configuration">설정</a> ·
  <a href="#security">보안</a> ·
  <a href="CHANGELOG.md">변경 기록</a>
</p>

<p align="center">
  <img src="docs/assets/banner.webp" width="100%" alt="Antigravity Gateway Banner" />
</p>

</div>

---

<a id="compliance"></a>

## ⚖️ 서비스 약관 및 규정 준수

> [!TIP]
> **설계부터 규정 준수.** 게이트웨이는 **수정하지 않은** `agy`를 Agent Client Protocol과 헤드리스 모드로 실행합니다. 개정된 [Antigravity 약관](https://antigravity.google/terms) 제6조가 명시적으로 허용하는 방식입니다. 개인 Google 계정(무료, AI Pro, AI Ultra)과 API 키 모두 사용할 수 있습니다.

> [!IMPORTANT]
> 지켜야 할 세 가지:
> - **나만 사용하세요.** 계정을 공유·풀링·재판매하지 마세요. 개인 계정에서는 `ALLOWED_SENDERS`와 페어링을 본인으로만 두세요.
> - **모델 API로 만들지 마세요.** Webhook / HTTP API를 다른 에이전트의 모델 백엔드로 연결하지 마세요.
> - **승인을 건너뛰지 마세요.** 특히 Gemini API 키를 쓸 때는 `APPROVAL_MODE=interactive`를 유지하세요.
>
> 이 소프트웨어는 비공식이며 Google과 제휴하지 않았습니다. 계정과 각 채팅 플랫폼 약관에 대한 책임은 사용자에게 있습니다.

<details>
<summary><b>📜 약관, 데이터, 책임 상세 내용</b></summary>

### 이 프로젝트는

- **독립적인 비공식 프로젝트입니다.** 커뮤니티 오픈 소스 프로젝트이며 Google, Apple, Photon 또는 어떤 채팅 플랫폼이 만든 것이 **아니고**, 이들과 제휴하거나 후원·보증을 받지도 않았습니다. "Google", "Gemini", "Antigravity"는 Google LLC의 상표이며, 그 밖의 이름은 각 소유자에게 있습니다.
- **내 `agy`를 위한 단일 사용자용 셀프 호스팅 클라이언트입니다.** 게이트웨이는 **사용자 본인**이 **자신의 컴퓨터**에 설치하고 로그인한 공식 Antigravity CLI를 로컬 하위 프로세스로 실행합니다(`agy acp`, Agent Client Protocol v1, stdio 위의 JSON-RPC. Google이 편집기용으로 문서화한 것과 같은 인터페이스입니다). 할당량 확인은 `agy -p /usage --output-format json`을 실행합니다. 인증은 `agy`에 설정된 그대로입니다: 본인의 대화형 로그인, 또는 본인의 `GEMINI_API_KEY`.

### 하지 않는 일, 그리고 이를 위해 사용하거나 수정해서는 안 되는 일

- ❌ **리버스 프록시나 중계를 하지 않습니다.** OpenAI 호환 API나 다른 모델 API를 노출하지 않으며, Google 모델 엔드포인트를 직접 호출하지도 않습니다.
- ❌ **OAuth 토큰을 추출하거나 중계하지 않습니다.** `agy`가 캐시한 자격 증명이나 OAuth 토큰을 읽거나, 복사, 저장, 갱신, 전달하지 않습니다.
- ❌ **계정이나 할당량을 공유, 풀링, 순환, 재판매하지 않습니다.** 게이트웨이 하나에 소유자 한 명, 소유자 본인의 계정만 사용합니다.
- ❌ **할당량, 속도 제한, 안전 필터, 사람의 확인 요청을 우회하지 않습니다.**
- ❌ **개인 계정을 여러 사람이 쓰는 공개 서비스로 만들지 않습니다.** `ALLOWED_SENDERS`와 페어링은 본인만 등록하세요. 다른 사람(그룹 멤버, 친구, 고객)이 내 개인 계정을 조작하게 하는 것은 이 프로젝트가 지원하는 사용 방식이 아닙니다.

> [!IMPORTANT]
> 위 기능을 추가한 포크나 수정본은 이 프로젝트의 목적을 벗어나며, 그 결과는 해당 작성자와 사용자가 모두 책임집니다.

### 개정된 Antigravity 약관에서 이 프로젝트의 위치

2026년 11월 말, Google은 **[Google Antigravity 추가 서비스 약관](https://antigravity.google/terms)** 제6조를 개정했습니다. 새 조항은 *"수정하지 않은 Antigravity 하네스를 지원되는 인터페이스를 통해 실행하는 것(예: 서드파티 UI로 감싸는 것(Agent Client Protocol 등), 다른 하네스에서 도구나 서브에이전트로 호출하는 것, Antigravity CLI를 헤드리스 모드로 사용하는 것, 지원되는 사용자 지정·확장 메커니즘으로 구성하는 것 …)은 허용된다"* 고 명시합니다. **[Antigravity FAQ](https://antigravity.google/docs/faq)** 도 같은 내용입니다.

이 게이트웨이가 하는 일이 바로 이것입니다. 채팅 UI 뒤에서 수정하지 않은 `agy`를 [Agent Client Protocol](https://antigravity.google/docs/cli/acp)(`agy acp`)로 실행하고, `/usage`를 위해 `agy -p`를 [헤드리스 모드](https://antigravity.google/docs/cli/headless)로 호출합니다. 따라서 `GEMINI_API_KEY`, Gemini Enterprise, Gemini Enterprise Agent Platform 자격 증명뿐 아니라 **개인 Google 계정(무료, Google AI Pro, Google AI Ultra)** 으로도 사용할 수 있습니다.

제6조는 여전히 다음 세 가지를 금지하며, 이 게이트웨이는 세 가지 모두를 피하도록 설계되었습니다. 설정하거나 포크할 때도 이를 지켜 주세요:

- **(a) Antigravity 이용 권한이나 자격 증명(OAuth 토큰 등)을 공식 런타임 밖의 서드파티 소프트웨어에서 직접 사용하는 것.** 게이트웨이는 `agy`의 자격 증명을 읽거나 복사하거나 전달하지 않으며, 로그인은 `agy`가 직접 합니다.
- **(b) Antigravity 런타임을 수정하거나 우회하는 것, 또는 하네스를 외부 에이전트 루프나 추론 백엔드를 위한 원시 모델 프록시로 전용하는 것.** 게이트웨이는 `agy`를 수정 없이 실행하며 모델 API를 노출하지 않습니다. Webhook / HTTP API를 다른 에이전트의 모델 백엔드로 연결하지 마세요.
- **(c) 개인 이용 권한을 여러 사용자 간에 공유, 풀링, 재판매하는 것.** 개인 계정에서는 `ALLOWED_SENDERS`, 페어링, 그룹 접근을 본인에게만 허용하세요.

> [!WARNING]
> 개정된 약관에 따르면 위반 시 *"Antigravity 접근이 정지될 수 있으며, 재활성화를 위한 이의 제기 절차가 있다. 이는 더 넓은 Google 계정에는 영향을 주지 않는다"* 고 합니다. Gemini Enterprise, Google Workspace 구독 또는 Gemini for business의 API 키로 Antigravity를 사용하는 경우에는 관리자가 동의한 약관이 대신 적용됩니다.

(위 약관 인용은 한국어 번역이며, 영어 원문이 우선합니다.)

### Gemini API 키를 사용하는 경우

**[Gemini API 추가 서비스 약관](https://ai.google.dev/gemini-api/terms)** 이 적용되며, 주요 내용은 다음과 같습니다: 만 18세 이상이어야 하고, 이용 가능한 지역에서만 사용해야 하며, Google AI Studio와 Gemini API는 소비자용이 아니라 전문적 또는 비즈니스 목적용이고, **[생성형 AI 금지된 사용 정책](https://policies.google.com/terms/generative-ai/use-policy)** 을 따라야 하며, 에이전트형 서비스에서는 *"사람의 확인 요청을 자동으로 우회해서는 안 됩니다"*. 그러므로:

- `APPROVAL_MODE=interactive`(또는 `sandbox`)를 유지하세요. `APPROVAL_MODE=auto`와 `/yolo`는 `agy`를 `--dangerously-skip-permissions`로 실행하여 모든 도구 호출을 자동 승인합니다.
- 무료 할당량에서는 Google이 프롬프트와 응답을 제품 개선에 사용하고 사람 검토자가 읽을 수 있습니다. 민감하거나 기밀이거나 개인적인 정보를 보내지 마세요.

### 데이터

> [!NOTE]
> 어떤 채팅 채널로 보내든 그 내용은 프롬프트로 Google에 전달됩니다. Antigravity 약관은 Google이 상호작용을 기록하고, 사람 검토자가 읽을 수 있으며, 기밀 정보를 제출하지 말 것을 안내합니다. 연결한 채팅 플랫폼도 각자의 정책에 따라 메시지를 보고 저장합니다.

### 알아 두어야 할 옵트인 기능

> [!WARNING]
> `ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN`(`.env.example`에는 없음, **둘 다** 설정해야만 켜짐)을 설정하면 게이트웨이가 세션 제목과 태그를 로컬 Antigravity 앱의 `ConversationService/UpdateConversation` 엔드포인트로 보내 사이드바에서 게이트웨이 세션을 그룹으로 묶습니다. 이는 공개적으로 문서화된 인터페이스가 아닙니다. **가장 엄격하게 준수하려면 둘 다 설정하지 마세요.**

### 채팅 플랫폼 약관

연결하는 각 플랫폼에는 자체 서비스 약관, 개발자 정책, 봇 및 자동화 규칙, 속도 제한, 콘텐츠 규칙이 있으며 모두 지켜야 합니다. 여기에는 Apple(iMessage)과 Photon, Telegram, Discord, Slack, Feishu/Lark, DingTalk, QQ, WeChat(Tencent iLink Bot API를 통한 개인 WeChat), WeCom, LINE, WhatsApp(Meta), Microsoft Teams, Google Chat, Matrix 홈서버, Mattermost, Zulip, Rocket.Chat, Signal, IRC 네트워크가 포함됩니다.

### 책임 및 보증

- 위 Google 약관과 모든 채팅 플랫폼 약관을 지킬 책임은 사용자 본인에게 있습니다. **위반으로 인한 계정 정지, 차단, 할당량 손실, 요금, 데이터 손실 등 모든 결과는 사용자 본인의 책임입니다.**
- 이 소프트웨어는 [MIT 라이선스](LICENSE)에 따라 **"있는 그대로(AS IS)", 어떠한 보증도 없이** 제공됩니다. 작성자와 기여자는 사용으로 인해 발생하는 어떠한 청구나 손해에 대해서도 책임지지 않습니다.
- 이 섹션은 법률 자문이 아닙니다. 약관은 바뀝니다. 사용 전과 사용 중에 최신 버전을 직접 확인하세요.

</details>

<details>
<summary><b>이 섹션의 근거가 된 약관 및 정책</b>(2026-12-02 확인)</summary>

- Google Antigravity 추가 서비스 약관: <https://antigravity.google/terms>
- Google Antigravity FAQ: <https://antigravity.google/docs/faq>
- Google Antigravity, 기타 편집기(ACP): <https://antigravity.google/docs/ide/extensions/acp/>
- Google 서비스 약관: <https://policies.google.com/terms>
- 생성형 AI 금지된 사용 정책: <https://policies.google.com/terms/generative-ai/use-policy>
- Gemini API 추가 서비스 약관: <https://ai.google.dev/gemini-api/terms>

</details>

---

## ✨ 왜 필요한가요

`agy`는 키보드 앞에서 훌륭합니다. Antigravity Gateway를 쓰면 자리를 떠나서도 내 에이전트를 계속 사용할 수 있습니다:

- 📱 **휴대폰에서 요청.** iMessage, Telegram, Feishu로 메시지를 보내면 에이전트가 내 컴퓨터에서 작업하고 같은 채팅으로 답합니다.
- ✅ **원격으로 도구 승인.** 권한 요청이 채팅으로 전달됩니다. Telegram과 Discord에서는 네이티브 버튼을 누르고, 어디서든 `/approve` 또는 `/deny`로 답할 수 있습니다.
- 🧭 **긴 작업도 통제.** 실시간 진행 카드, `/stop`, `/steer`, 작업 중 대기열, 정체 알림.
- ⏰ **자동화.** 반복 `/loop` 프롬프트(간격, 매일 시각, 5필드 cron)와 재시작 후에도 유지되는 토큰 0개의 `/remind` 알림.
- 🔒 **기본값이 안전.** 실패 시 차단하는 허용 목록과 8자리 DM 페어링, 루프백 전용 리스너, 에이전트 환경에서 채널 비밀값 제거.

<p align="center">
  <img src="docs/assets/chat-workflow.webp" width="100%" alt="Mobile chat and remote approval workflow" />
</p>

---

## 🧩 작동 방식

<p align="center">
  <img src="docs/assets/architecture.webp" width="100%" alt="Antigravity Gateway System Architecture" />
</p>

<details>
<summary>텍스트 버전 다이어그램(Mermaid)</summary>

```mermaid
flowchart LR
    subgraph Chat["💬 채팅 앱"]
        A["15개 아웃바운드 연결 채널<br/>iMessage · Telegram · Discord · Slack<br/>Feishu · DingTalk · QQ · Matrix · …<br/><i>인바운드 포트 불필요</i>"]
        B["6개 콜백 채널<br/>Webhook · WeCom · LINE · WhatsApp<br/>Teams · Google Chat<br/><i>기본값 127.0.0.1</i>"]
    end

    subgraph Local["🖥️ 내 컴퓨터"]
        subgraph GW["🪐 Antigravity Gateway"]
            H["MultiChannelHub<br/>&lt;channel&gt;::&lt;chatId&gt; · 장애 격리"]
            R["GatewayRouter + TurnExecutor<br/>인증 및 페어링 · 도구 승인<br/>바쁠 때 대기열 / steer · 명령"]
            S["Store · Scheduler · Health<br/>state.json · /loop /remind · :18790"]
        end
        ACP["agy acp · 수정 없음<br/>(ACP v1, stdio)"]
        USE["agy -p /usage<br/>(헤드리스 사용량 확인)"]
    end

    G["☁️ Google Antigravity<br/><i>agy가 직접 로그인<br/>게이트웨이는 토큰에 접근하지 않음</i>"]

    A <--> H
    B <--> H
    H <--> R
    R <--> S
    R <-->|프롬프트 · 도구 호출 · 미디어| ACP
    R -.-> USE
    ACP <--> G
    USE -.-> G
```

</details>

활성화된 모든 채널은 하나의 공유 라우터로 연결되므로, 어떤 플랫폼이든 인증, 승인, 명령어, 세션 처리가 같습니다. 한 채널에 장애가 나도 다른 채널은 계속 동작합니다.

---

<a id="channels"></a>

## 📡 지원 채널

`.env`에 자격 증명을 넣으면 해당 채널이 자동으로 켜집니다. 원하는 조합을 동시에 실행할 수 있습니다.

| 플랫폼 | 키 | 연결 방식 | 인바운드 포트 필요? |
| :--- | :--- | :--- | :---: |
| 📱 **iMessage / SMS / RCS**(Photon) | `photon` | TLS 기반 Spectrum gRPC(`spectrum-ts`) | 아니요 |
| ✈️ **Telegram** | `telegram` | Bot API 롱 폴링 | 아니요 |
| 🎮 **Discord** | `discord` | Gateway WebSocket(`discord.js`) | 아니요 |
| 💼 **Slack** | `slack` | Socket Mode(`@slack/bolt`) | 아니요 |
| 🪶 **Feishu / Lark** | `feishu` | 공식 WSClient 상시 연결 | 아니요 |
| 🔔 **DingTalk** | `dingtalk` | Stream Mode WebSocket | 아니요 |
| 🐧 **QQ(OneBot v11 경유)**(NapCat / LLOneBot / Lagrange) | `onebot` | 포워드 WebSocket | 아니요 |
| 🤖 **QQ 공식 봇** | `qqbot` | OpenAPI v2 WebSocket 게이트웨이 | 아니요 |
| 🧩 **Matrix**(Element, Beeper, Synapse) | `matrix` | `/sync` 롱 폴링 | 아니요 |
| 💬 **Mattermost** | `mattermost` | WebSocket + REST v4 | 아니요 |
| 🖥️ **IRC** | `irc` | TCP/TLS 클라이언트 | 아니요 |
| 💬 **Zulip** | `zulip` | 실시간 이벤트 롱 폴링 | 아니요 |
| 🚀 **Rocket.Chat** | `rocketchat` | DDP WebSocket + REST | 아니요 |
| 🔒 **Signal**(signal-cli-rest-api) | `signal` | WebSocket, 폴링으로 대체 | 아니요 |
| 💚 **WeChat(개인)**, Tencent iLink Bot API 경유, DM 전용(WeCom 아님) | `weixin` | iLink `getupdates` 롱 폴링 + AES-128-ECB 암호화 CDN 미디어 | 아니요 |
| 🔗 **범용 Webhook / HTTP API** | `webhook` | `POST /v1/messages`, SSE `/v1/events` | 루프백 `:18791` |
| 🏢 **WeCom**(자체 구축 앱) | `wecom` | 암호화 콜백 + REST 푸시 | 루프백 `:18792` |
| 🟢 **LINE** | `line` | Messaging API webhook | 루프백 `:18793` |
| 📗 **WhatsApp Cloud API** | `whatsapp` | Graph API webhook | 루프백 `:18794` |
| 🟣 **Microsoft Teams** | `teams` | Bot Framework / 발신 webhook | 루프백 `:18795` |
| 🔵 **Google Chat** | `googlechat` | Chat 앱 이벤트 / 수신 webhook | 루프백 `:18796` |

SDK를 쓰는 채널은 5개뿐입니다(`spectrum-ts`, `discord.js`, `@slack/bolt`, `@larksuiteoapi/node-sdk`, `dingtalk-stream`). 나머지 16개는 Node 기본 `fetch`, `WebSocket`, `net`/`tls`, `crypto`로 만든 의존성 없는 어댑터입니다.

> [!NOTE]
> `weixin`은 **개인 WeChat**이며, Tencent iLink Bot API(Tencent 공식 `openclaw-weixin` 플러그인과 같은 백엔드)로 연결합니다. `agygw weixin-login --save`를 실행하고 WeChat으로 QR 코드를 스캔하세요. **DM만 지원**합니다. iLink 봇 계정은 일반 그룹 메시지를 받지 못합니다. 기업용 WeCom(企业微信) 앱에는 `wecom`을 사용하세요.

> [!TIP]
> 처음이라면 **Telegram이 가장 빠릅니다**: 봇 토큰 하나면 되고 공개 도메인이 필요 없습니다. 모든 플랫폼의 설정 방법은 **[docs/QUICKSTART.md](docs/QUICKSTART.md)** 에 있습니다.

---

<a id="quick-start"></a>

## 🚀 빠른 시작

**필요한 것:** Node.js **22 이상**(24 권장), `npm`(소스 빌드 시에만 `pnpm` 필요, `corepack enable pnpm`), 인증을 마친 Antigravity CLI `agy`(`agy --version`. `agy`가 지원하는 어떤 로그인이든 가능하며 `PATH`에 없으면 `.env`의 `AGY_BIN`에 절대 경로 지정. [규정 준수](#compliance) 참고), 그리고 최소 한 채널의 자격 증명.

### 🤖 AI 에이전트에게 배포 맡기기

> [!TIP]
> AI 코딩 에이전트(Antigravity, Claude Code, Codex, Cursor 등)를 쓰고 있나요? 아래 프롬프트를 붙여 넣으면 에이전트가 설정을 진행하고, 스스로 알 수 없는 값만 물어봅니다.

```text
이 컴퓨터에 Antigravity Gateway(https://github.com/Relogys/Antigravity-gateway)를 배포해 줘.

1. 작업 전에 README.ko.md(특히 "서비스 약관 및 규정 준수" 섹션)와 docs/QUICKSTART.md를 읽고 그대로 따라 줘.
2. 사전 요구 사항을 확인해 줘: Node.js 22 이상(24 권장), npm(소스 설치라면 pnpm도 확인, 없으면 `corepack enable pnpm`), 공식 Antigravity CLI `agy`(`agy --version`, PATH에 없으면 절대 경로를 쓰고 `.env`에 `AGY_BIN` 설정). `agy`에 로그인되어 있지 않으면 내가 직접 `agy`를 한 번 실행해 로그인하도록 안내해 줘. 그 자격 증명을 읽거나 복사하거나 옮기지 마.
3. 소스 설치라면 저장소를 클론하고 `pnpm install && pnpm build && npm link`를 실행해 줘(또는 공식 v0.4.5 릴리스 태그에서 설치하고 `agygw --help`로 확인).
4. 어떤 채팅 플랫폼을 쓸지(잘 모르겠으면 Telegram 제안)와 그 플랫폼의 자격 증명을 나에게 물어봐 줘. 인스턴스 디렉터리의 `.env`에만 기록하고, `.env`를 커밋하거나 비밀 값을 출력하지 마.
5. 단일 사용자로 안전하게 유지해 줘: `ALLOWED_SENDERS`(또는 대화형 페어링용 빈 허용 목록)로 나만 대화할 수 있게 하고, `APPROVAL_MODE=interactive`를 유지하고, 모든 포트를 127.0.0.1에 바인딩한 채로 두고, `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`은 설정하지 마.
6. `agy`를 수정하지 말고, 모델 API나 프록시 API를 추가하지 말고, 내 계정을 다른 사람과 공유하지 마.
7. 인스턴스 디렉터리에서 `agygw doctor`를 실행해 지적된 문제를 고쳐 줘. 소스 설치는 저장소 루트에서 `agygw start`와 `agygw logs -n 120`을 실행하고, 릴리스 설치는(`agygw start`가 패키지 루트를 작업 디렉터리로 삼아 하위 프로세스를 띄우므로) 인스턴스 디렉터리에서 포그라운드로 `node "$(npm root -g)/antigravity-gateway/dist/index.js"`(PowerShell: `node (Join-Path (npm.cmd root -g) 'antigravity-gateway/dist/index.js')`)를 실행해 줘.
8. 첫 메시지 보내는 법과 `agygw pair`로 승인하는 방법을 알려 주고, (소스 설치인 경우에만) 자동 시작(`agygw service install`)이 필요한지 물어봐 줘.
```

### 1단계 — `agygw` 설치 후 `agygw --help`로 확인

**릴리스에서 설치(`v0.4.5` 태그에 고정된 설치 스크립트):**

설치 스크립트는 `v0.4.4`보다 새로운 최신 안정 릴리스를 요구하며(`v0.4.4`에는 `agygw`가 없습니다. `--version`은 최신 안정 버전이 해당 태그와 일치하는지만 확인하며 구버전 설치에는 사용할 수 없습니다), 공식 GitHub Releases API가 게시한 `asset.digest`로 SHA-256 체크섬을 검증한 뒤 `npm install -g`를 실행합니다. 다운로드는 기본적으로 `fastgit.akare.space` 미러를 먼저 시도한 뒤 GitHub로 폴백하며, `AGYGW_RELEASE_MIRRORS`에는 최대 3개의 미러 주소 또는 `off`를 지정할 수 있습니다. 스크립트는 `PATH`를 수정하거나 서비스를 시작하지 않습니다. 체크섬은 tarball만 검증하고 설치 스크립트 자체는 검증하지 않으므로, `main`이 아닌 릴리스 태그에서 내려받아 내용을 확인한 뒤 실행하세요:

```bash
# macOS / Linux: 릴리스 태그에서 내려받아 확인한 뒤 실행
curl -fsSLO https://raw.githubusercontent.com/Relogys/Antigravity-gateway/v0.4.5/scripts/install.sh
less install.sh
bash install.sh --version v0.4.5
```

```powershell
# Windows (PowerShell): 릴리스 태그에서 내려받아 확인한 뒤 실행
Invoke-WebRequest https://raw.githubusercontent.com/Relogys/Antigravity-gateway/v0.4.5/scripts/install.ps1 -OutFile install.ps1
notepad .\install.ps1
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Version v0.4.5
```

**소스에서 설치:**

```bash
git clone https://github.com/Relogys/Antigravity-gateway.git
cd Antigravity-gateway
pnpm install && pnpm build && npm link   # 최초 1회: dist/ 빌드 후 agygw를 PATH에 연결
```

아무 디렉터리에서나 명령어를 확인합니다:

```bash
agygw --help
```

### 2단계 — 인스턴스 디렉터리에서 `agy` 로그인, 채널 설정 및 시작

릴리스 설치는 전용 인스턴스 디렉터리를 만들어 이동하고(`mkdir my-gateway && cd my-gateway`), 소스 빌드는 **저장소 루트에 그대로 머뭅니다**.

```bash
agy --version
agy                 # 한 번 대화형으로 실행해 로그인(PATH에 없으면 절대 경로를 쓰고 .env에 AGY_BIN 설정)
agygw init          # 대화형 마법사: 채널 선택 후 ./.env 작성(페어링 체험 시 허용 목록은 비워 둠)
agygw doctor        # Node, agy, 채널, 허용 목록, 포트 점검
```

`agygw init`, `agygw doctor`, `agygw pair`는 현재 디렉터리의 `./.env`를 읽지만, `agygw start`는 항상 패키지 루트(`REPO_ROOT`)를 작업 디렉터리로 삼아 하위 프로세스를 시작합니다. 설치 방식에 맞춰 시작하세요:

- **소스 빌드(저장소 루트에서 실행):**
  ```bash
  agygw start
  agygw logs -n 120
  ```
- **릴리스 설치(인스턴스 디렉터리에서 포그라운드 실행, 중지는 Ctrl+C, 같은 디렉터리의 두 번째 터미널에서 `agygw pair` 실행):**
  ```bash
  # macOS / Linux
  node "$(npm root -g)/antigravity-gateway/dist/index.js"
  ```
  ```powershell
  # Windows (PowerShell)
  node (Join-Path (npm.cmd root -g) 'antigravity-gateway/dist/index.js')
  ```

<details>
<summary>수동으로 설정하고 싶다면(소스 빌드)</summary>

```bash
cp .env.example .env      # PowerShell: Copy-Item .env.example .env
# .env에 채널 하나의 자격 증명을 입력
agygw doctor && agygw start
```

개발 중 핫 리로드가 필요하면 `pnpm dev`를 사용하세요.
</details>

> [!NOTE]
> `agy`가 인증되지 않았다면 게이트웨이는 시작되지만 답하지 않습니다. 터미널에서 `agy`를 한 번 실행해 로그인하거나 `GEMINI_API_KEY`를 설정하세요(이 모드에서는 `/usage` 할당량 조회가 비활성화됩니다).

### 3단계 — 첫 DM 전송 → `agygw pair` 승인 → 첫 답장 받기

1. 봇에게 **DM**을 보냅니다. 허용 목록이 비어 있으면 대기 중인 페어링 요청이 등록됩니다(답장에는 기존 8자리 코드가 함께 오지만 아직 `agy`로 전달되지 않습니다).
2. **같은 인스턴스 디렉터리**의 대화형 터미널(TTY)에서 다음을 실행합니다:
   ```bash
   agygw pair
   ```
   페어링 코드 대신 `N) <신원> | expires in Xm` 형식으로 대기 중인 요청을 보여 줍니다. 번호를 고르고 `y` 또는 `yes`를 입력해 승인합니다(Enter는 취소, TTY가 없으면 `agygw pair approve <CODE>`를 쓰라고 안내합니다).
3. 메시지를 한 번 더 보내면 `agy`의 첫 실제 답장을 받습니다(작업 중에는 읽음 처리 및 👀 반응, 완료 시 👍, 오류 시 👎). 전체 흐름은 `docs/QUICKSTART.md`의 **[Telegram 처음부터 끝까지 따라하기](docs/QUICKSTART.md#telegram-first-reply)**를 참고하세요.

### 채널 선택하기

아래 네 채널은 모두 **공개 도메인이 필요 없습니다**:

| 채널 | 먼저 준비할 것 | 안내 |
| :--- | :--- | :--- |
| **개인 WeChat(`weixin`)** | 인스턴스 디렉터리에서 `agygw weixin-login --save`를 실행하고 출력된 QR URL을 WeChat으로 스캔해 승인(Tencent iLink Bot API 기반 개인 WeChat, WeCom 아님, DM 전용 및 선 수신 필수). | [WeChat 단계](docs/QUICKSTART.md#channel-weixin) |
| **Telegram** | **@BotFather** `/newbot` 토큰 하나면 충분합니다. 허용 목록을 비워 두면 대화형 페어링으로 진행됩니다. | [Telegram 전체 예시](docs/QUICKSTART.md#telegram-first-reply) |
| **Discord** | Discord Developer Portal의 Bot 토큰, **Message Content Intent** 활성화, `bot` 및 `applications.commands` 두 스코프와 메시지 권한으로 봇 초대(기본값은 DM 전용). | [Discord 단계](docs/QUICKSTART.md#channel-discord) |
| **iMessage(Photon)** | Spectrum Dashboard의 **Project ID + Project Secret** 및 Apple 핸들 등록. **인바운드 우선 규칙:** 먼저 내 Apple 기기에서 프로젝트 번호로 첫 메시지를 보내야 합니다. | [Photon 단계](docs/QUICKSTART.md#channel-imessage) |

---

## 🎛️ 기능

<table>
<tr>
<td width="50%" valign="top">

**에이전트 제어**
- 대화형, 샌드박스, 자동 도구 승인을 채팅별로 전환
- Telegram(인라인 키보드)과 Discord(버튼 컴포넌트)의 네이티브 승인 버튼. 입력 명령어와 같은 허용 목록 및 요청자 검사를 적용
- 작업 중 정책: `queue`, `interrupt`, `steer`
- 채팅에서 모델, 추론 강도, ACP 모드 전환
- ACP 세션 목록, 재개, 제목 지정, 압축
- 채널별 세션 그룹, 작업 디렉터리, 워크스페이스 북마크(`/cwd @alias`)
- 일시적 실패 자동 재시도, 상위 ACP 세션 만료 시 자동 복구

</td>
<td width="50%" valign="top">

**채팅 경험**
- 플랫폼별 네이티브 렌더링: iMessage 스타일, Telegram HTML, IRC·LINE·Signal·OneBot용 일반 텍스트 정리
- Telegram, Discord, Slack에서는 실시간 진행 카드 하나를 제자리에서 갱신
- Photon, Telegram, Discord, WhatsApp, Matrix에서 받은 이미지를 첨부 파일로 `agy`에 전달
- 연달아 보낸 짧은 메시지를 하나의 프롬프트로 병합
- 긴 답변을 깔끔하게 나누고 코드 펜스를 유지

</td>
</tr>
<tr>
<td valign="top">

**자동화**
- `/loop` 반복 프롬프트: 간격(`30m`, `2h`, `1d`), `daily HH:MM`, 또는 표준 5필드 cron
- 예약 루프는 별도 세션에서 실행되어 채팅 기록이나 작업 디렉터리를 건드리지 않음
- AI 토큰을 쓰지 않는 단방향 알림 `/remind`
- 토큰 0개로 할당량을 확인하는 `/usage`(잔량 부족 경고 포함)
- 스크립트에서 메시지를 보내는 `agygw send`
- CI 이벤트를 채팅으로 보내는 GitHub Action

</td>
<td valign="top">

**운영**
- PID 잠금과 정상 종료를 지원하는 데몬 CLI
- launchd, systemd `--user`, 작업 스케줄러를 통한 자동 시작
- `/healthz`, `/readyz`, `/status`, Prometheus `/metrics` 엔드포인트
- 비밀값 없는 백업과 이전(`agygw export` / `import`)
- GHCR의 Docker 이미지(`amd64` + `arm64`)
- 반쯤 열린 스트림을 다시 연결하는 Photon 하트비트 감시

</td>
</tr>
</table>

---

<a id="commands"></a>

## 💬 채팅 명령어

어느 채팅에서든 `/help`를 보내면 전체 목록이 나옵니다. 대부분의 명령어는 `-h`를 붙이면 사용법을 보여 줍니다.

**항상 사용 가능(작업 중에도)**

| 명령어 | 기능 |
| :--- | :--- |
| `/stop` | 진행 중인 작업 취소 |
| `/new [title\|--defaults]` · `/reset [--defaults]` | 새 세션 시작(제목 지정 가능, `--defaults`는 저장된 모델/추론 강도를 지우고 배포 기본값 복원) |
| `/steer <prompt>` · `/s` | 실행 중인 작업에 지시를 추가(실행 중인 도구는 취소하지 않음) |
| `/queue [prompt\|list\|clear]` · `/q` | 후속 프롬프트를 대기열에 추가, 목록 보기, 비우기 |
| `/busy [queue\|interrupt\|steer]` | 작업 중에 온 메시지 처리 방식 선택 |
| `/approve [once\|session\|always]` · `/deny [reason]` | 대기 중인 도구 권한에 응답(Telegram / Discord에서는 버튼도 가능) |
| `/yolo` | 이 채팅의 자동 승인 전환(그룹에서는 관리자만) |
| `/progress [auto\|edit\|silence\|off\|keep\|delete]` | 실시간 진행 표시 방식과 카드 유지 여부 |
| `/verbose [off\|brief\|full]` | 진행 알림의 상세도 |
| `/status` · `/ping` | 세션, 모델, 대기열, 가동 시간 |
| `/channels` | 모든 채널의 연결 상태 |
| `/usage` | Antigravity 5시간 및 주간 할당량(토큰 0개) |
| `/sethome` | 이 채팅을 복구용 홈으로 지정 |
| `/reload` | `.env`를 다시 읽고 지원되는 설정을 즉시 반영(`ADMIN_SENDERS` 설정 시 및 그룹에서는 관리자 전용) |
| `/whoami` · `/version` · `/help` | 게이트웨이가 보는 나, 버전, 도움말 |

**유휴 상태일 때**

| 명령어 | 기능 |
| :--- | :--- |
| `/retry` | 이 채팅의 마지막 프롬프트 다시 실행 |
| `/model [slug]` · `/effort [low\|medium\|high\|xhigh]` | 모델과 추론 강도 보기 또는 전환 |
| `/mode [default\|accept-edits\|auto\|plan]` | ACP 세션 모드 |
| `/approvals [auto\|interactive\|sandbox]` | 도구 승인 정책 |
| `/sessions [channel\|all]` · `/groups` | 세션 목록, 채널 세션 그룹 요약 |
| `/resume <id\|index>` · `/title [name]` | 저장된 세션 재개, 이름 변경 |
| `/compact` · `/compress` | 컨텍스트 요약 및 압축 |
| `/cwd [path\|@alias]` | 작업 디렉터리 변경(새 세션 시작) |
| `/cwd save <alias> [path]` · `/cwd rm <alias>` · `/cwd list` | 워크스페이스 북마크 관리 |
| `/discard` | 로컬 세션 상태와 대기열 삭제 |
| `/loop [list\|add <dur> <prompt>\|rm\|pause\|resume <id>]` | 간격 루프 |
| `/loop daily <HH:MM> <prompt>` · `/loop cron "<m h dom mon dow>" <prompt>` | 매일 또는 5필드 cron 루프 |
| `/remind <dur> <text>` | 단방향 알림(토큰 0개) |

**iMessage 전용(Photon)**: `/poll <q> | <a> | <b>` 네이티브 투표 · `/bg [preset|clear|list]` 24개 배경 중 선택 · `/unsend` 마지막 답장 회수(약 2분 이내) · `/card` 연락처 카드 공유.

---

## 🛠️ 관리 CLI

```bash
agygw init [--yes] [--channels 1,2]   # 설정 마법사(별칭: agygw setup)
agygw start [--foreground]     # 소스 체크아웃 루트에서 시작(기본값은 데몬)
agygw stop | restart           # 정상 종료 / 재시작(PID 검증)
agygw logs -n 200              # 게이트웨이 로그 마지막 줄 출력
agygw status                   # 실시간 상태 + 저장소 요약
agygw doctor [--json] [--probe-acp]   # Node, agy, 모든 채널 점검
agygw usage                    # 토큰 0개 할당량 확인
agygw send --channel telegram --to <chatId> "Hi"
agygw weixin-login [--save]    # 개인 WeChat QR 로그인(WEIXIN_* 출력 또는 저장)

agygw pair                     # 대화형 TTY 페어링 메뉴(N) <신원> | expires in Xm)
agygw pair list | clear
agygw pair approve <CODE>      # 비 TTY / 스크립트용 코드 승인
agygw pair revoke telegram:<userId>

agygw export [--out <file>] [--include-auth]
agygw import <file> [--dry-run] [--overwrite] [--include-auth] [--remap-cwd <from>=<to>]

agygw service install | uninstall | status   # 소스 설치에서만 검증됨
agygw service print --platform darwin|linux  # 서비스 유닛 파일 미리 보기
```

`agygw`와 `antigravity-gateway`는 모두 `dist/cli.js`를 가리키며, 기존 `pnpm cli`, `pnpm setup`, `pnpm dev`도 그대로 사용할 수 있습니다(`agygw setup`은 `agygw init`의 별칭입니다).

`export`는 세션, 예약 루프, 워크스페이스 북마크를 버전이 붙은 JSON 번들로 저장합니다. `.env`는 절대 포함하지 않으며, `--include-auth`를 주지 않는 한 허용 목록과 페어링도 포함하지 않습니다. `--remap-cwd`는 다른 컴퓨터나 운영체제로 옮길 때 경로를 바꿔 씁니다.

---

<a id="configuration"></a>

## ⚙️ 설정

모든 설정은 `.env`에 있습니다. **[`.env.example`](.env.example)이 주석이 달린 전체 참고 자료입니다.** 값을 비워 두면 해당 기능이나 채널이 꺼집니다.

### 핵심 설정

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

OUTBOUND_MEDIA_ALLOW_TYPES=    # image,audio,voice,video,file | none(비워 두면 채널이 지원하는 안전 유형 허용)
OUTBOUND_MEDIA_ALLOW_EXTENSIONS= # 예: .jpg,.png,.pdf 또는 *(비워 두면 내장 안전 확장자 허용 목록 적용 및 실패 시 차단)
CONFIG_WATCH_ENV=false         # true이면 .env 변경을 감지해 자동 핫 리로드(/reload는 항상 사용 가능)
CONFIG_WATCH_DEBOUNCE_MS=500   # CONFIG_WATCH_ENV 디바운스 시간(100–30000 ms)

DATA_DIR=./data
LOG_DIR=
LOG_LEVEL=info
```

모든 허용 목록이 비어 있으면 **모두 거부**하며, DM은 페어링 요청을 등록합니다. 새로 받은 인바운드 미디어 첨부 파일은 `<DATA_DIR>/inbound-media`에 캐시되어 **24시간 동안 보관**된 뒤 시작 시점과 매일 정리됩니다(발신용 `<DATA_DIR>/media`는 그대로 유지됩니다).

<details>
<summary><b>채널 자격 증명</b>(각 채널을 켜는 값)</summary>

| 채널 | 필수 | 자주 쓰는 선택 항목 |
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
| `teams` | `TEAMS_WEBHOOK_SECRET`, **또는** `TEAMS_APP_ID` + `TEAMS_APP_PASSWORD`, **또는** `TEAMS_INCOMING_WEBHOOK_URL` | `TEAMS_TENANT_ID`, `TEAMS_WEBHOOK_*` |
| `googlechat` | `GOOGLECHAT_WEBHOOK_URL`, `GOOGLECHAT_ACCESS_TOKEN`, `GOOGLECHAT_VERIFICATION_TOKEN` 중 하나 | `GOOGLECHAT_AUDIENCE`(권장), `GOOGLECHAT_WEBHOOK_*` |
| `weixin` | `WEIXIN_BOT_TOKEN`(`agygw weixin-login`으로 발급) | `WEIXIN_ACCOUNT_ID`, `WEIXIN_ALLOWED_USERS`, `WEIXIN_BASE_URL`, `WEIXIN_CDN_BASE_URL`, `WEIXIN_CHANNEL_VERSION` |
| `webhook` | `WEBHOOK_ENABLED=true` | `WEBHOOK_TOKEN`, `WEBHOOK_SECRET`, `WEBHOOK_CALLBACK_URL`, `WEBHOOK_FIXED_SENDER`, `WEBHOOK_REPLAY_WINDOW_SEC`, `WEBHOOK_REQUIRE_TIMESTAMP` |

모든 채널은 `<CHANNEL>_ALLOWED_USERS`도 받으며, 이는 `ALLOWED_SENDERS` 및 페어링된 발신자와 합쳐집니다.

**Photon 팁:** 메시지를 보낼 핸들을 *Photon Dashboard → Users*에 등록하세요(정확한 식별자는 `https://debug.photon.codes`에서 확인). 공유 iMessage 풀에서는 Apple 기기에서 프로젝트 번호로 **첫** 메시지를 먼저 보내야 합니다. 그렇지 않으면 답장이 `Target not allowed for this project`로 실패합니다.
</details>

<details>
<summary><b>긴 작업과 진행 상황</b></summary>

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

`auto`는 플랫폼이 허용하면 카드 하나를 제자리에서 편집하고, iMessage에서는 Apple의 5회 편집 제한을 넘지 않도록 짧은 알림을 사용합니다.
</details>

<details>
<summary><b>상태 확인, 메트릭, 로컬 포트</b></summary>

```env
HEALTH_ENABLED=false
HEALTH_HOST=127.0.0.1
HEALTH_PORT=18790
HEALTH_TOKEN=          # Bearer token for /status and /metrics; set it if you bind beyond loopback
```

| 엔드포인트 | 의미 |
| :--- | :--- |
| `GET /healthz` | 생존 확인: 하나 이상의 채널이 연결되어 있으면 `200` |
| `GET /readyz` | 준비 확인: 설정된 모든 채널이 연결되어 있을 때만 `200` |
| `GET /status` | 채널별 상세 진단, 오류는 가림 처리 |
| `GET /metrics` | Prometheus 텍스트 형식, 카디널리티 제한, 발신자나 채팅 ID 없음 |

| 포트 | 용도 |
| :--- | :--- |
| `18790` | 상태 확인 서버 |
| `18791`–`18796` | `webhook`, `wecom`, `line`, `whatsapp`, `teams`, `googlechat` 콜백 |

기본적으로 모두 `127.0.0.1`에 바인딩됩니다. 콜백은 해당 플랫폼이 요구할 때만, 직접 운영하는 TLS 리버스 프록시나 터널을 통해서만 노출하세요.
</details>

<details>
<summary><b>Webhook / HTTP API</b></summary>

```bash
curl -X POST http://127.0.0.1:18791/v1/messages \
  -H "Authorization: Bearer $WEBHOOK_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"chatId":"ops","text":"summarize the git log for today","wait":true}'
```

`"wait": true`를 주면 `{ "ok": true, "messageId": "...", "replies": [...] }`가 동기적으로 반환됩니다. 그렇지 않으면 `GET /v1/events`(SSE)를 구독하거나 `WEBHOOK_CALLBACK_URL`을 설정하세요. 요청은 `X-Webhook-Signature: sha256=<hmac>`로 서명할 수 있고, `X-Webhook-Timestamp`와 `X-Webhook-Id`로 재전송을 막습니다. 토큰이나 시크릿이 없으면 게이트웨이는 루프백이 아닌 주소에 바인딩하지 않습니다.

> [!WARNING]
> 이 엔드포인트는 본인의 스크립트와 도구용입니다. 다른 사람에게 에이전트를 제공하는 데 쓰지 마세요([규정 준수](#compliance) 참고).

</details>

---

## 📦 배포

### 서비스로 실행

```bash
pnpm install && pnpm build && npm link   # 소스 설치에서 최초 1회 실행
agygw service install                    # macOS launchd · Linux systemd --user · Windows Task Scheduler
```

서비스 자동 시작(`agygw service install`)은 **소스 설치에서만 검증되었습니다**(`launchd`, `systemd`, Windows 작업 스케줄러 모두 패키지 루트를 `WorkingDirectory`로 삼고 `systemd`는 `<repoRoot>/.env`를 읽으므로, 릴리스 전역 npm 설치에서는 인스턴스 디렉터리가 아니라 전역 패키지 디렉터리에서 실행됩니다). 스크립트가 더 편하다면 [`scripts/`](scripts/)를 보세요: `install-launchd.sh`, `install-systemd.sh`, `install-task.ps1`, 그리고 충돌 시 백오프하는 감독 스크립트 `start-gateway.sh` / `start-gateway.ps1`(2초→60초 백오프, 5 MB 로그 순환).

### Docker

```bash
cp .env.example .env               # fill in at least one channel
docker compose pull && docker compose up -d     # or: docker compose up -d --build
curl http://127.0.0.1:18790/healthz
docker compose exec gateway agygw pair          # 기본적으로 TTY를 할당해 대화형 페어링 메뉴 실행
```

이미지: `ghcr.io/relogys/antigravity-gateway`(`latest`와 `vX.Y.Z`, `amd64` + `arm64`), `/usr/local/bin/agygw` 포함. root가 아닌 사용자로 실행되고, `.env`를 읽기 전용으로 읽으며, 상태는 `./data`에 두고, `127.0.0.1:18790`만 공개합니다. `agy`는 포함되어 있지 않습니다: 본인의 `agy` 바이너리와 그 설정 디렉터리를 마운트해 컨테이너 안에서 `agy`가 직접 로그인하고 자격 증명을 읽게 하거나(게이트웨이는 절대 건드리지 않음), 본인의 `GEMINI_API_KEY`를 설정하세요. Linux에서는 먼저 `mkdir -p data && sudo chown -R 1000:1000 data`를 실행하세요. 자세한 내용은 [Docker 가이드](docs/QUICKSTART.md#4-docker--容器部署)를 참고하세요.

### GitHub Actions에서 알림 보내기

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

## 🔐 보안

- **실패 시 차단.** 알 수 없는 발신자에게는 페어링 코드만 보냅니다: 헷갈리지 않는 8자리, 1시간 유효, 5번 틀리면 잠금.
- **그룹 승인은 요청자에게 묶임.** 도구 호출을 일으킨 사람이나 `ADMIN_SENDERS` 멤버만 명령어든 버튼이든 승인할 수 있습니다. 그룹에서 `/yolo`는 관리자 전용입니다.
- **깨끗한 하위 프로세스 환경.** `agy acp`를 실행하기 전에 게이트웨이는 모든 채널 자격 증명 변수군(`TELEGRAM_*`, `SLACK_*` 등)과 자체 내부 설정(허용 목록, 상태 확인·진행 설정, `ANTIGRAVITY_*`)을 제거합니다. `PATH`, `HOME`, `GEMINI_API_KEY`, Google Cloud 설정 같은 다른 변수는 그대로 `agy`에 전달됩니다. `AGY_PASSTHROUGH_ENV`로 제거된 특정 키를 다시 통과시킬 수 있습니다.
- **콜백 검증.** Webhook(Bearer + HMAC + 재전송 방지), Google Chat(`GOOGLECHAT_AUDIENCE`를 통한 RS256 OIDC), WeCom(WXBizMsgCrypt), LINE, WhatsApp, Teams 서명을 처리 전에 확인합니다. Authorization 헤더는 선형 시간으로 파싱합니다.
- **채팅으로 새지 않음.** 모든 채널에서 `file:///` IDE 경로를 제거하고, 발신 `MEDIA:`는 `.env*`, `.ssh`, 개인 키를 거부하며, 상태 확인 오류는 가림 처리합니다.
- **견고한 상태 저장.** 프로세스 간 저장소 잠금, `.bak` 롤백, 손상 파일 격리.
- **CI 검사.** 푸시할 때마다 CodeQL, 의존성 감사, `pnpm audit:secrets`를 실행합니다.

<p align="center">
  <img src="docs/assets/security-ops.webp" width="100%" alt="Security and automation overview" />
</p>

취약점을 발견했다면 공개 이슈 대신 [SECURITY.md](SECURITY.md)의 절차를 따라 주세요.

---

## 🧱 나만의 채널 추가

`src/channels/<name>.ts`를 만들고 [`BaseChannelAdapter`](src/channels/base.ts)를 상속한 뒤 `createAdapter(config)`를 export하고, [`src/config.ts`](src/config.ts)에 설정 블록을 추가하세요:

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

선택 훅(`sendTyping`, `markRead`, `react`, `editMessage`, `deleteMessage`)은 자동으로 감지됩니다. `editMessage`와 `deleteMessage`를 구현하면 실시간 진행 카드를 쓸 수 있습니다.

---

## 🧪 개발

```bash
pnpm install
pnpm dev            # run from source with tsx
pnpm typecheck
pnpm test           # vitest, 59 test files
pnpm probe:acp      # smoke-test the agy ACP connection
pnpm audit:secrets
```

CI는 Ubuntu(Node 22, 24), macOS(Apple Silicon, Node 24), Windows(Node 24)와 Docker 빌드에서 실행됩니다. Markdown이나 `LICENSE`만 바꾼 PR은 무거운 매트릭스를 건너뛰지만 필수 검사는 정상적으로 보고됩니다. `vX.Y.Z` 태그를 달면 GHCR 이미지와, npm tarball 및 `SHA256SUMS.txt`가 포함된 GitHub Release가 게시됩니다.

<details>
<summary>프로젝트 구조</summary>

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

## 📚 더 보기

- [docs/QUICKSTART.md](docs/QUICKSTART.md): 플랫폼별 자격 증명, Docker, 일상 운영, 문제 해결
- [CHANGELOG.md](CHANGELOG.md): 릴리스별 변경 사항
- [SECURITY.md](SECURITY.md): 취약점 보고
- [CONTRIBUTING.md](CONTRIBUTING.md): 기여 방법과 모든 PR이 지켜야 할 규정 준수 규칙(영어)

## 📄 라이선스

[MIT](LICENSE) © Relogys. "있는 그대로", 어떠한 보증도 없이 제공됩니다.

<sub>Antigravity Gateway는 독립적인 오픈 소스 프로젝트이며 Google과 제휴하거나 Google의 후원 또는 보증을 받지 않았습니다. [서비스 약관 및 규정 준수](#compliance)를 참고하세요.</sub>

<p align="center"><img src="https://count.getloli.com/get/@Relogys-Antigravity-gateway?theme=miku" alt="Visitor count" /></p>
