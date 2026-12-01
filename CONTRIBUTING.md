# Contributing to Antigravity Gateway

Thanks for helping out! Bug reports, docs fixes, new channel adapters and features are all welcome.

> [!IMPORTANT]
> **Every contribution must keep the project compliant with the [Google Antigravity Additional Terms of Service](https://antigravity.google/terms).** Read the [Terms of Service & Compliance](README.md#compliance) section before you start. Pull requests that break the rules below will be closed, however useful the feature.

## Compliance rules for code

The gateway is a single-user chat UI for the **unmodified** Antigravity CLI, talking to it only through supported interfaces (`agy acp` and headless `agy -p`). Clause 6 of the Antigravity terms permits exactly that, and forbids the rest. So a contribution must **not**:

- ❌ Read, copy, store, refresh or forward `agy`'s credentials or OAuth tokens, or use them outside the official runtime.
- ❌ Patch, wrap around or bypass the `agy` runtime, or call Google model endpoints directly.
- ❌ Expose an OpenAI-compatible or any other raw model API, or let the gateway act as the model backend for another agent loop.
- ❌ Share, pool, rotate or resell accounts or quota across users, or turn a personal account into a multi-user service.
- ❌ Bypass quotas, rate limits, safety filters or human-confirmation prompts (approval prompts stay on by default).
- ❌ Weaken the fail-closed allowlist, pairing, loopback-only binding or other defaults in [SECURITY.md](SECURITY.md).

If you are unsure whether an idea fits, open an issue first and ask.

## Development setup

You need Node.js 22+ (24 recommended), `pnpm` (`corepack enable pnpm`) and, for end-to-end testing, a signed-in `agy` on your `PATH`.

```bash
git clone https://github.com/Relogys/Antigravity-gateway.git
cd Antigravity-gateway
pnpm install
pnpm dev            # run from source with tsx
pnpm typecheck
pnpm test           # vitest
pnpm audit:secrets  # make sure no secrets are committed
pnpm probe:acp      # optional: smoke-test the agy ACP connection
```

Never commit `.env`, tokens, chat IDs or logs that contain them.

## Making a change

1. Open an issue for anything larger than a small fix, so we can agree on the approach.
2. Branch from `main` and keep each pull request focused on one change.
3. Add or update tests in `tests/` for behaviour you change. `pnpm typecheck` and `pnpm test` must pass.
4. Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages and PR titles: `feat:`, `fix:`, `docs:`, `ci:`, `security:`, `refactor:`, `test:`.
5. Add a line under `## Unreleased` in [CHANGELOG.md](CHANGELOG.md) for anything users will notice.
6. Fill in the pull request template, including the compliance checklist.

CI runs on Ubuntu, macOS, Windows and a Docker build. Docs-only pull requests skip the heavy jobs.

## Adding a channel

Follow [Add your own channel](README.md#-add-your-own-channel) in the README. A new adapter must use the shared allowlist and pairing flow, bind any webhook listener to `127.0.0.1` by default, verify callback signatures in constant time, and come with tests.

## Documentation

The README exists in five languages: [English](README.md), [简体中文](README.zh-CN.md), [繁體中文](README.zh-TW.md), [日本語](README.ja.md) and [한국어](README.ko.md). English is the source of truth. If you change the English README, update the other four too, or say in your PR which ones still need translating. Keep the compliance section identical in meaning across all five.

## Reporting security issues

Please do not open a public issue for a vulnerability. Follow [SECURITY.md](SECURITY.md) instead.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
