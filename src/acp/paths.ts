import path from "node:path";

const LEADING_SLASH_WIN_DRIVE_RE = /^\/([A-Za-z]:(?:[\\/]|$).*)$/;
const WIN_DRIVE_PATH_RE = /^[A-Za-z]:(?:[\\/]|$)/;
const WIN_UNC_PATH_RE = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/;

/**
 * Normalizes a working directory path across ACP and gateway boundaries.
 *
 * On Windows, strips leading slashes from URL-pathname-style drive paths
 * (`/C:/Users/example/...` -> `C:\Users\example\...`), uppercases drive letters, normalizes
 * separators, and strips trailing slashes while keeping roots (`C:\`,
 * `\\server\share\`) intact. POSIX `/home/...` paths on Linux/macOS (and
 * POSIX-style test paths like `/tmp/workspace` without a drive prefix) keep
 * their leading slash.
 */
export function normalizeAcpCwd(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  // Never trim: a trailing space is part of a POSIX path, and these values are
  // persisted/configured cwds — trimming would silently retarget recovery.
  if (!rawPath || !rawPath.trim()) {
    return "";
  }
  const trimmed = rawPath;

  if (platform === "win32") {
    const stripped = LEADING_SLASH_WIN_DRIVE_RE.test(trimmed)
      ? trimmed.slice(1)
      : trimmed;

    if (WIN_DRIVE_PATH_RE.test(stripped) || WIN_UNC_PATH_RE.test(stripped)) {
      if (/^[A-Za-z]:$/.test(stripped)) {
        return `${stripped[0]!.toUpperCase()}:\\`;
      }
      let normalized = path.win32.normalize(stripped);
      normalized = normalized.replace(
        /^([a-z]):/,
        (_match, drive: string) => `${drive.toUpperCase()}:`,
      );
      const root = path.win32.parse(normalized).root;
      if (normalized.length > root.length && normalized.endsWith("\\")) {
        normalized = normalized.slice(0, -1);
      }
      return normalized;
    }

    if (trimmed.startsWith("/")) {
      let normalized = path.posix.normalize(trimmed);
      if (normalized.length > 1 && normalized.endsWith("/")) {
        normalized = normalized.slice(0, -1);
      }
      return normalized;
    }

    let normalized = path.win32.normalize(trimmed);
    if (normalized.length > 1 && normalized.endsWith("\\")) {
      normalized = normalized.slice(0, -1);
    }
    return normalized;
  }

  let normalized = path.posix.normalize(trimmed);
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/**
 * Compares two `cwd` values after normalization. On Windows, drive and UNC
 * paths are compared case-insensitively to match NTFS semantics.
 */
export function isSameAcpCwd(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const na = normalizeAcpCwd(a, platform);
  const nb = normalizeAcpCwd(b, platform);
  if (platform === "win32") {
    return na.toLowerCase() === nb.toLowerCase();
  }
  return na === nb;
}

/**
 * Resolves a user-supplied directory path against `baseDir` after stripping any
 * Windows leading-slash drive prefix (`/C:/foo` -> `C:\foo`) so `path.resolve`
 * does not treat it as relative to the current drive root.
 */
export function resolveCwdInput(
  rawPath: string,
  baseDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const preNormalized = normalizeAcpCwd(rawPath, platform);
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const resolved = baseDir
    ? pathImpl.resolve(normalizeAcpCwd(baseDir, platform), preNormalized)
    : pathImpl.resolve(preNormalized);
  return normalizeAcpCwd(resolved, platform);
}
