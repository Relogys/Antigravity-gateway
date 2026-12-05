#!/usr/bin/env bash
set -euo pipefail

# Offline integration test: all HTTP and npm operations are mocked.
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/install-size-test.XXXXXXXX")"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/bin" "$WORK/tmp"
# Native Windows Node needs a native path; Unix pwd has no -W.
NATIVE_WORK="$(cd "$WORK" && (pwd -W 2>/dev/null || pwd))"
export TEST_WORK="$NATIVE_WORK" TMPDIR="$NATIVE_WORK/tmp"
REAL_WC="$(command -v wc)"
export REAL_WC

cat > "$WORK/bin/curl" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
url="${*: -1}"
case "$url" in
  https://api.github.com/*)
    while [ "$1" != '-o' ]; do shift; done
    printf '{"tag_name":"v1.2.3","draft":false,"prerelease":false,"assets":[{"name":"antigravity-gateway-1.2.3.tgz","digest":"sha256:%s"}]}' "$TEST_DIGEST" > "$2"
    ;;
  https://mirror.invalid/*)
    # Finite, unknown-length response; no real network is contacted.
    dd if=/dev/zero bs=1024 count=32770 2>/dev/null
    ;;
  https://github.com/*)
    partial=("$TMPDIR"/agygw-install.*/*.part)
    [ ! -s "${partial[0]}" ] || { echo 'partial not cleared before fallback' >&2; exit 1; }
    printf 'fallback' > "$TEST_WORK/fallback-called"
    printf 'good tarball'
    ;;
  *) exit 1 ;;
esac
MOCK
cat > "$WORK/bin/npm" <<'MOCK'
#!/usr/bin/env bash
case "$1" in
  root) printf '%s/global\n' "$TEST_WORK" ;;
  prefix) printf '%s/prefix\n' "$TEST_WORK" ;;
  install)
    printf 'called' > "$TEST_WORK/npm-called"
    # Stop intentionally; no package is ever installed.
    exit 42 ;;
  *) exit 1 ;;
esac
MOCK
cat > "$WORK/bin/wc" <<'MOCK'
#!/usr/bin/env bash
if [ "${1:-}" = '-c' ]; then
  result="$("$REAL_WC" "$@")"
  printf '%s\n' "$result" >> "$TEST_WORK/sizes"
  printf '%s\n' "$result"
else
  exec "$REAL_WC" "$@"
fi
MOCK
chmod +x "$WORK/bin/"*
export PATH="$WORK/bin:$PATH" AGYGW_RELEASE_MIRRORS=https://mirror.invalid
export TEST_DIGEST="$(node -e 'console.log(require("node:crypto").createHash("sha256").update("good tarball").digest("hex"))')"
set +e
bash "$ROOT/scripts/install.sh" > "$WORK/output" 2>&1
status=$?
set -e
[ "$status" -ne 0 ] || { echo 'expected mocked npm to fail' >&2; exit 1; }
[ -f "$WORK/fallback-called" ] || { echo 'fallback not attempted' >&2; cat "$WORK/output" >&2; exit 1; }
[ -f "$WORK/npm-called" ] || { echo 'verified fallback never reached npm' >&2; exit 1; }
grep -q 'exceeds.*33554432' "$WORK/output" || { echo 'oversize rejection missing' >&2; exit 1; }
grep -q 'SHA-256 verified' "$WORK/output" || { echo 'digest verification missing' >&2; exit 1; }
grep -Eq '^[[:space:]]*33554433[[:space:]]*$' "$WORK/sizes" || { echo 'bounded partial size not observed' >&2; exit 1; }
echo 'PASS: unknown-length oversize capped at 33554433, discarded, and verified fallback reached mocked npm'
