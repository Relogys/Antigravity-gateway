#!/usr/bin/env bash
set -euo pipefail

# Checksum-verified installer for macOS (Apple Silicon / Intel) & Linux.
#
# Resolves the latest stable release from the official GitHub Releases API,
# finds the official antigravity-gateway-X.Y.Z.tgz asset and its sha256 digest,
# then installs it globally with npm. Bytes are never installed unless their
# SHA-256 matches the digest published by the official API.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/Relogys/Antigravity-gateway/vX.Y.Z/scripts/install.sh | bash
#   curl -fsSL ... | bash -s -- --version vX.Y.Z
#
# Environment:
#   AGYGW_RELEASE_MIRRORS  Override the default FastGit mirror with up to three
#                          comma-separated HTTPS base URLs, or use 'off'.

REPO="Relogys/Antigravity-gateway"
RELEASE_API_URL="https://api.github.com/repos/${REPO}/releases/latest"
OFFICIAL_RELEASES_URL="https://github.com/${REPO}/releases/download"
DEFAULT_MIRROR="https://fastgit.akare.space/gh/${OFFICIAL_RELEASES_URL}"
PACKAGE_NAME="antigravity-gateway"
CLI_NAME="agygw"
MIN_VERSION="0.4.4"
MAX_MIRRORS=3
PROBE_SECONDS=3
TRANSFER_SECONDS=90
MAX_TARBALL_BYTES=33554432

fail() {
  echo "Error: $*" >&2
  exit 1
}

warn() {
  echo "Warning: $*" >&2
}

usage() {
  cat <<EOF
Usage: $0 [--version vX.Y.Z]

Installs the latest stable antigravity-gateway release (which must be newer
than v${MIN_VERSION}) from the official GitHub release and verifies its SHA-256
digest before running 'npm install -g'.

Options:
  -v, --version VERSION  Require the latest stable release to be VERSION
                         (X.Y.Z, with or without a leading 'v').
  -h, --help             Show this help and exit.

Environment:
  AGYGW_RELEASE_MIRRORS  Override the default FastGit mirror with comma-separated
                         HTTPS base URLs (up to ${MAX_MIRRORS}), or use 'off' for GitHub only.
                         Entries may include a path but must not contain
                         credentials, a query string, or a fragment.
                         The installer appends /<tag>/<asset> to each base URL.

Release metadata is always resolved from:
  ${RELEASE_API_URL}
EOF
}

REQUIRED_VERSION=""
while [ $# -gt 0 ]; do
  case "$1" in
    --version|-v)
      if [ $# -lt 2 ] || [ -z "${2:-}" ]; then
        fail "$1 requires a version argument (X.Y.Z)."
      fi
      REQUIRED_VERSION="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      if [ $# -gt 0 ]; then
        fail "Unexpected argument: $1"
      fi
      ;;
    *)
      fail "Unknown option: $1"
      ;;
  esac
done

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    fail "required command '$1' is not installed."
  fi
}

require_cmd curl
require_cmd node
require_cmd npm

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]" 2>/dev/null)" \
  || fail "could not determine the installed Node.js version."
case "$NODE_MAJOR" in
  ''|*[!0-9]*) fail "could not determine the installed Node.js version." ;;
esac
if [ "$NODE_MAJOR" -lt 22 ]; then
  fail "Node.js >= 22 is required (found $(node -v 2>/dev/null || echo unknown))."
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agygw-install.XXXXXXXX")" \
  || fail "could not create a temporary directory."
cleanup() {
  if [ -n "${TMP_DIR:-}" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

# ---------------------------------------------------------------------------
# Optional mirror configuration
# ---------------------------------------------------------------------------
#
# Mirrors are transfer endpoints only. The release tag, asset name and digest
# always come from the official GitHub API, never from a mirror.

MIRRORS_FILE="$TMP_DIR/mirrors.txt"
: > "$MIRRORS_FILE"

normalize_mirrors() {
  node - "${AGYGW_RELEASE_MIRRORS:-}" "$DEFAULT_MIRROR" <<'NODE'
'use strict';
const raw = process.argv[2].trim() || process.argv[3];
if (raw.toLowerCase() === 'off') process.exit(0);
const fail = (message) => {
  process.stderr.write(`Error: invalid AGYGW_RELEASE_MIRRORS: ${message}\n`);
  process.exit(1);
};
const entries = raw.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
const seen = new Set();
const bases = [];
for (const entry of entries) {
  if (/[\s\\]/.test(entry) || !/^https:\/\//i.test(entry)) {
    fail('expected an HTTPS base URL');
  }
  let parsed;
  try {
    parsed = new URL(entry);
  } catch {
    fail('invalid URL');
  }
  if (parsed.protocol !== 'https:') {
    fail('expected an HTTPS base URL');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    fail('entries must not contain credentials');
  }
  const authority = entry.replace(/^https:\/\//i, '').split(/[\/?#]/)[0];
  if (authority.indexOf('@') !== -1) {
    fail('entries must not contain credentials');
  }
  if (entry.includes('?')) {
    fail('entries must not contain a query string');
  }
  if (entry.includes('#')) {
    fail('entries must not contain a fragment');
  }
  if (!parsed.hostname) {
    fail(`entry has no host: ${entry}`);
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  const base = `${parsed.protocol}//${parsed.host}${pathname}`;
  if (!seen.has(base)) {
    seen.add(base);
    bases.push(base);
  }
}
if (bases.length > 3) {
  fail(`at most 3 mirror base URLs are allowed (got ${bases.length} after deduplication)`);
}
for (const base of bases) {
  process.stdout.write(`${base}\n`);
}
NODE
}

if normalize_mirrors > "$MIRRORS_FILE"; then
  :
else
  exit 1
fi


# ---------------------------------------------------------------------------
# Resolve the latest stable release (official API only)
# ---------------------------------------------------------------------------

RELEASE_JSON="$TMP_DIR/release.json"

echo "Resolving the latest stable release from ${RELEASE_API_URL} ..."
if ! curl -q --fail --silent --show-error --proto '=https' \
    --connect-timeout 10 --max-time 30 \
    -H 'Accept: application/vnd.github+json' \
    -H 'User-Agent: antigravity-gateway-installer' \
    -o "$RELEASE_JSON" "$RELEASE_API_URL"; then
  fail "could not fetch release metadata from ${RELEASE_API_URL}."
fi

parse_release() {
  node - "$RELEASE_JSON" "${REQUIRED_VERSION:-}" <<'NODE'
'use strict';
const fs = require('fs');
const [jsonPath, explicitRaw] = process.argv.slice(2);
const fail = (message) => {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
};
const MIN = [0, 4, 4];
const compare = (a, b) => {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) {
      return a[i] < b[i] ? -1 : 1;
    }
  }
  return 0;
};
const parseVersion = (value, label) => {
  const match = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(value);
  if (!match) {
    fail(`${label} must be of the form X.Y.Z (optionally prefixed with 'v'): ${value}`);
  }
  for (let i = 1; i <= 3; i += 1) {
    if (match[i].length > 1 && match[i][0] === '0') {
      fail(`${label} must not contain leading zeros: ${value}`);
    }
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
};

let release;
try {
  release = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
} catch {
  fail('could not parse release metadata returned by GitHub.');
}
if (!release || typeof release !== 'object') {
  fail('release metadata returned by GitHub is not an object.');
}
if (release.draft !== false || release.prerelease !== false) {
  fail('the latest release is not a stable final release (draft or prerelease).');
}
const tag = release.tag_name;
if (typeof tag !== 'string') {
  fail('the latest release has no tag name.');
}
const tagMatch = /^v([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(tag);
if (!tagMatch) {
  fail(`the latest release tag is not a stable vX.Y.Z tag: ${tag}`);
}
for (let i = 1; i <= 3; i += 1) {
  if (tagMatch[i].length > 1 && tagMatch[i][0] === '0') {
    fail(`the latest release tag must not contain leading zeros: ${tag}`);
  }
}
const versionParts = [Number(tagMatch[1]), Number(tagMatch[2]), Number(tagMatch[3])];
if (compare(versionParts, MIN) <= 0) {
  fail(`the latest stable release (${tag}) must be newer than v${MIN.join('.')}.`);
}
const version = `${versionParts[0]}.${versionParts[1]}.${versionParts[2]}`;

if (explicitRaw.trim() !== '') {
  const requested = explicitRaw.trim();
  const requestedParts = parseVersion(requested, 'Requested version');
  if (compare(requestedParts, versionParts) !== 0) {
    fail(`requested version ${requested} does not match the latest stable release ${tag}.`);
  }
}

const assetName = `antigravity-gateway-${version}.tgz`;
const assets = Array.isArray(release.assets) ? release.assets : [];
const matches = assets.filter((asset) => asset && typeof asset.name === 'string' && asset.name === assetName);
if (matches.length !== 1) {
  fail(`expected exactly one official release asset named ${assetName}, found ${matches.length}.`);
}
const digest = matches[0].digest;
if (typeof digest !== 'string' || !/^sha256:[0-9a-fA-F]{64}$/.test(digest)) {
  fail(`the official asset ${assetName} does not publish a sha256:<64 hex> digest.`);
}

process.stdout.write(`${tag}\n${version}\n${digest.slice(7).toLowerCase()}\n`);
NODE
}

RELEASE_VALUES="$(parse_release)" || exit 1
TAG="$(printf '%s\n' "$RELEASE_VALUES" | sed -n '1p')"
VERSION="$(printf '%s\n' "$RELEASE_VALUES" | sed -n '2p')"
DIGEST="$(printf '%s\n' "$RELEASE_VALUES" | sed -n '3p')"
if [ -z "$TAG" ] || [ -z "$VERSION" ] || [ -z "$DIGEST" ]; then
  fail "could not resolve release tag, version and digest."
fi

TARBALL="antigravity-gateway-${VERSION}.tgz"
OFFICIAL_URL="${OFFICIAL_RELEASES_URL}/${TAG}/${TARBALL}"
# Even if explicitly configured as a mirror, the official source stays last.
while IFS= read -r base; do
  if [ "$base" != "$OFFICIAL_RELEASES_URL" ]; then
    printf '%s\n' "$base"
  fi
done < "$MIRRORS_FILE" > "$TMP_DIR/mirrors-filtered.txt"
MIRRORS_FILE="$TMP_DIR/mirrors-filtered.txt"
MIRROR_COUNT="$(wc -l < "$MIRRORS_FILE" | tr -d ' ')"

# ---------------------------------------------------------------------------
# npm global state
# ---------------------------------------------------------------------------

GLOBAL_ROOT="$(npm root -g 2>/dev/null)" || fail "could not query the npm global package root ('npm root -g')."
GLOBAL_PREFIX="$(npm prefix -g 2>/dev/null)" || fail "could not query the npm global prefix ('npm prefix -g')."
if [ -z "$GLOBAL_ROOT" ] || [ -z "$GLOBAL_PREFIX" ]; then
  fail "npm did not report a global root and prefix."
fi
if [ "$GLOBAL_PREFIX" != "/" ]; then
  GLOBAL_PREFIX="${GLOBAL_PREFIX%/}"
fi
EXPECTED_BIN="${GLOBAL_PREFIX}/bin/${CLI_NAME}"
MANIFEST_FILE="${GLOBAL_ROOT}/${PACKAGE_NAME}/package.json"
VERIFY_CWD="$TMP_DIR/verify-cwd"

manifest_matches() {
  [ -f "$MANIFEST_FILE" ] || return 1
  node - "$MANIFEST_FILE" "$PACKAGE_NAME" "$VERSION" >/dev/null 2>&1 <<'NODE'
'use strict';
const fs = require('fs');
const [manifestPath, expectedName, expectedVersion] = process.argv.slice(2);
let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch {
  process.exit(1);
}
if (!manifest || typeof manifest !== 'object') process.exit(1);
if (manifest.name !== expectedName) process.exit(1);
if (manifest.version !== expectedVersion) process.exit(1);
if (!manifest.bin || typeof manifest.bin !== 'object' || Array.isArray(manifest.bin)) process.exit(1);
if (!/^(?:git\+)?https:\/\/github\.com\/Relogys\/Antigravity-gateway(?:\.git)?$/i.test(manifest.repository?.url ?? manifest.repository ?? '')) process.exit(1);
if (!['./dist/cli.js', 'dist/cli.js'].includes(manifest.bin.agygw)) process.exit(1);
NODE
}

cli_resolves_and_runs() {
  rm -rf "$VERIFY_CWD"
  mkdir -p "$VERIFY_CWD" || return 1
  (
    cd "$VERIFY_CWD" || exit 1
    found="$(command -v "$CLI_NAME" 2>/dev/null || true)"
    [ -n "$found" ] || exit 1
    expected_dir="$(cd "${GLOBAL_PREFIX}/bin" 2>/dev/null && pwd -P)" || exit 1
    found_dir="$(cd "$(dirname "$found")" 2>/dev/null && pwd -P)" || exit 1
    [ "$found_dir" = "$expected_dir" ] || exit 1
    [ "$(basename "$found")" = "$CLI_NAME" ] || exit 1
    node -e 'const fs = require("node:fs"); if (fs.realpathSync(process.argv[1]) !== fs.realpathSync(process.argv[2])) process.exit(1)' \
      "$found" "$GLOBAL_ROOT/$PACKAGE_NAME/dist/cli.js" 2>/dev/null || exit 1
    # Only run the CLI once it is confirmed to be the expected npm global bin.
    "$CLI_NAME" --help >/dev/null 2>&1
  )
}

verify_installation() {
  manifest_matches || return 1
  cli_resolves_and_runs || return 1
}

diagnose_installation() {
  FOUND_CLI="$(command -v "$CLI_NAME" 2>/dev/null || true)"
  echo "Error: installed release verification failed." >&2
  echo "  npm global root:   ${GLOBAL_ROOT}" >&2
  echo "  npm global prefix: ${GLOBAL_PREFIX}" >&2
  echo "  expected package:  ${PACKAGE_NAME}@${VERSION} with an '${CLI_NAME}' bin" >&2
  echo "  expected binary:   ${EXPECTED_BIN}" >&2
  if [ -n "$FOUND_CLI" ] && [ "$FOUND_CLI" != "$EXPECTED_BIN" ]; then
    echo "  '${CLI_NAME}' on PATH resolves to ${FOUND_CLI}, not the expected npm global bin." >&2
  elif [ -z "$FOUND_CLI" ]; then
    echo "  '${CLI_NAME}' was not found on PATH." >&2
  else
    echo "  '${CLI_NAME}' resolved to the expected binary, but '${CLI_NAME} --help' did not succeed." >&2
  fi
  echo "  PATH: ${PATH:-}" >&2
  echo "No PATH changes were made by this installer. Add ${GLOBAL_PREFIX}/bin to PATH in your shell profile and open a new shell." >&2
}

# ---------------------------------------------------------------------------
# Skip the download when the exact release is already installed and usable
# ---------------------------------------------------------------------------

INSTALL_NEEDED=1
if manifest_matches; then
  if verify_installation; then
    INSTALL_NEEDED=0
    echo "${PACKAGE_NAME} ${VERSION} is already installed from the npm global project and verified; skipping download and install."
  else
    warn "existing ${PACKAGE_NAME} ${VERSION} failed CLI verification; reinstalling once."
  fi
fi

if [ "$INSTALL_NEEDED" -eq 1 ]; then
  # -------------------------------------------------------------------------
  # Rank mirrors (never the official URL) and build the candidate list
  # -------------------------------------------------------------------------

  PROBES_FILE="$TMP_DIR/probes.tsv"
  CANDIDATES_FILE="$TMP_DIR/candidates.txt"
  : > "$PROBES_FILE"

  probe_mirrors() {
    index=0
    while IFS= read -r base; do
      index=$((index + 1))
      sample="$TMP_DIR/probe-${index}.bin"
      meta="$TMP_DIR/probe-${index}.meta"
      (
        output=""
        # The pipe also bounds responses without Content-Length on older curl.
        if curl -q --silent --location --proto '=https' --proto-redir '=https' \
            --connect-timeout "$PROBE_SECONDS" --max-time "$PROBE_SECONDS" \
            --max-filesize 1024 \
            -H 'Range: bytes=0-1023' \
            -w '%{stderr}%{http_code} %{time_total}\n' \
            "${base}/${TAG}/${TARBALL}" 2>"$sample.status" | head -c 1025 > "$sample"; then
          output="$(<"$sample.status")"
        fi
        code="$(printf '%s\n' "$output" | awk 'NR==1 {print $1}')"
        elapsed="$(printf '%s\n' "$output" | awk 'NR==1 {print $2}')"
        case "$code" in
          ''|*[!0-9]*) code="000" ;;
        esac
        case "$elapsed" in
          ''|*[!0-9.]*) elapsed="0" ;;
        esac
        size=0
        if [ -s "$sample" ]; then
          size="$(wc -c < "$sample" | tr -d ' ')"
        fi
        printf '%s\t%s\t%s\t%s\n' "$index" "$code" "$elapsed" "$size"
      ) > "$meta" &
    done < "$MIRRORS_FILE"
    wait

    cat "$TMP_DIR"/probe-*.meta > "$PROBES_FILE" 2>/dev/null || true
  }

  if [ "$MIRROR_COUNT" -gt 0 ]; then
    if [ "$MIRROR_COUNT" -gt 1 ]; then
      echo "Probing ${MIRROR_COUNT} release mirrors (${PROBE_SECONDS}s limit each) before the official release URL ..."
      probe_mirrors
    else
      echo "Using the configured release mirror before the official release URL."
    fi
  fi

  order_candidates() {
    node - "$MIRRORS_FILE" "$PROBES_FILE" "$OFFICIAL_URL" "$TAG" "$TARBALL" <<'NODE'
'use strict';
const fs = require('fs');
const [mirrorsPath, probesPath, officialUrl, tag, tarball] = process.argv.slice(2);
const assetUrl = (base) => `${base}/${tag}/${tarball}`;
const mirrors = fs.readFileSync(mirrorsPath, 'utf8').split('\n').filter((line) => line.length > 0);
const probes = new Map();
if (fs.existsSync(probesPath)) {
  const lines = fs.readFileSync(probesPath, 'utf8').split('\n');
  for (const line of lines) {
    if (line.length === 0) continue;
    const [indexRaw, code, timeRaw, sizeRaw] = line.split(/\s+/);
    const index = Number(indexRaw);
    const time = Number(timeRaw);
    const size = Number(sizeRaw);
    if (!Number.isInteger(index)) continue;
    probes.set(index, { code, time, size });
  }
}
const ranked = [];
const unranked = [];
mirrors.forEach((url, position) => {
  if (assetUrl(url) === officialUrl) return;
  const index = position + 1;
  const probe = probes.get(index);
  if (probe && probe.code === '206' && Number.isInteger(probe.size) && probe.size > 0 && probe.size <= 1024 && Number.isFinite(probe.time)) {
    ranked.push({ url, time: probe.time, index });
  } else {
    unranked.push(url);
  }
});
ranked.sort((a, b) => (a.time === b.time ? a.index - b.index : a.time - b.time));
for (const item of ranked) {
  process.stdout.write(`${assetUrl(item.url)}\n`);
}
for (const url of unranked) {
  process.stdout.write(`${assetUrl(url)}\n`);
}
process.stdout.write(`${officialUrl}\n`);
NODE
  }

  order_candidates > "$CANDIDATES_FILE" || exit 1

  # -------------------------------------------------------------------------
  # Download and verify (one bounded attempt per candidate)
  # -------------------------------------------------------------------------

  PARTIAL="$TMP_DIR/${TARBALL}.part"
  VERIFIED_TARBALL="$TMP_DIR/${TARBALL}"
  VERIFIED=0

  hash_file() {
    node -e 'const fs = require("node:fs"); const hash = require("node:crypto").createHash("sha256"); (async () => { for await (const chunk of fs.createReadStream(process.argv[1])) hash.update(chunk); console.log(hash.digest("hex")); })().catch(() => { process.exitCode = 1; });' "$1"
  }

  while IFS= read -r candidate_url; do
    [ -n "$candidate_url" ] || continue
    rm -f "$PARTIAL" "$VERIFIED_TARBALL"
    echo "Downloading ${TARBALL} from ${candidate_url} (limit ${TRANSFER_SECONDS}s) ..."
    download_ok=1
    # Bound even responses without Content-Length; pipefail preserves errors from
    # both curl and head. Read one extra byte to distinguish an exact-limit file.
    if curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
        --connect-timeout 10 --max-time "$TRANSFER_SECONDS" \
        "$candidate_url" | head -c "$((MAX_TARBALL_BYTES + 1))" > "$PARTIAL"; then
      :
    else
      download_ok=0
    fi
    if ! size="$(wc -c < "$PARTIAL" | tr -d ' ')"; then
      warn "could not measure the download from ${candidate_url}; discarding it and trying the next source."
      rm -f "$PARTIAL"
      continue
    fi
    if [ "$size" -gt "$MAX_TARBALL_BYTES" ]; then
      warn "download from ${candidate_url} exceeds ${MAX_TARBALL_BYTES} bytes; discarding it and trying the next source."
      rm -f "$PARTIAL"
      continue
    fi
    if [ "$download_ok" -ne 1 ]; then
      warn "download from ${candidate_url} failed; trying the next source."
      rm -f "$PARTIAL"
      continue
    fi
    if ! actual="$(hash_file "$PARTIAL")"; then
      warn "could not hash the download from ${candidate_url}; discarding it and trying the next source."
      rm -f "$PARTIAL"
      continue
    fi
    if [ "$actual" != "$DIGEST" ]; then
      warn "SHA-256 mismatch for the download from ${candidate_url}; discarding it and trying the next source."
      rm -f "$PARTIAL"
      continue
    fi
    mv "$PARTIAL" "$VERIFIED_TARBALL"
    VERIFIED=1
    echo "SHA-256 verified for ${TARBALL} from ${candidate_url}."
    break
  done < "$CANDIDATES_FILE"

  if [ "$VERIFIED" -ne 1 ]; then
    fail "unable to download and verify ${TARBALL} from any configured source."
  fi

  # -------------------------------------------------------------------------
  # Install the verified local tarball
  # -------------------------------------------------------------------------

  echo "Installing ${PACKAGE_NAME} ${TAG} globally ..."
  if ! npm install -g "$VERIFIED_TARBALL"; then
    fail "npm install -g failed for the verified local tarball."
  fi
fi

if ! verify_installation; then
  diagnose_installation
  exit 1
fi

echo ""
echo "Installed and verified ${PACKAGE_NAME} ${TAG} successfully!"
echo "The CLI is available as '${CLI_NAME}' (legacy alias: ${PACKAGE_NAME})."
echo "Next steps:"
echo "  ${CLI_NAME} init       # Interactive setup wizard"
echo "  ${CLI_NAME} doctor     # Verify Node, agy, channels & permissions"
echo "  ${CLI_NAME} service install  # Optional: macOS launchd / Linux systemd autostart"
