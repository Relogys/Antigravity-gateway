## What this changes

<!-- A short description of the change and why it is needed. Link the issue: Closes #123 -->

## How it was tested

<!-- Commands you ran, platforms or channels you tried. -->

## Checklist

- [ ] `pnpm typecheck` and `pnpm test` pass
- [ ] Tests added or updated for changed behaviour
- [ ] `CHANGELOG.md` updated under `## Unreleased` (if users will notice)
- [ ] README updated in all five languages, or the PR lists which translations are pending

## Compliance (required, see [CONTRIBUTING.md](../CONTRIBUTING.md#compliance-rules-for-code))

- [ ] Runs `agy` unmodified, only through `agy acp` or headless `agy -p`
- [ ] Does not read, store or forward `agy` credentials or OAuth tokens
- [ ] Adds no raw model / proxy API and no direct calls to Google model endpoints
- [ ] Adds no account or quota sharing, pooling, rotation or multi-user use of a personal account
- [ ] Keeps approval prompts, the allowlist and loopback-only defaults intact
