param(
    [string]$Version = ""
)

# AGYGW_RELEASE_MIRRORS overrides FastGit with up to three comma-separated
# HTTPS base URLs (each receives /<tag>/<asset>), or 'off' for GitHub only.
$ErrorActionPreference = "Stop"

# Allow TLS 1.2 for the GitHub API request without weakening certificate
# validation or changing anything persistently.
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}
catch {
}

# This installer only ever resolves the latest stable release from this fixed
# official endpoint. It never asks GitHub for a specific (possibly older) tag.
$Repo = "Relogys/Antigravity-gateway"
$OfficialDownloadBaseUrl = "https://github.com/$Repo/releases/download"
$DefaultMirror = "https://fastgit.akare.space/gh/$OfficialDownloadBaseUrl"
$LatestReleaseApi = "https://api.github.com/repos/$Repo/releases/latest"
$MinStableVersion = [version]"0.4.4"

$VersionCorePattern = "(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)"
$StableTagPattern = "^v$VersionCorePattern$"
$RequestedVersionPattern = "^v?$VersionCorePattern$"

$ApiTimeoutSeconds = 20
$ProbeTimeoutSeconds = 3
$ProbeConnectTimeoutSeconds = 2
$ProbeLastByte = 1023
$DownloadTimeoutSeconds = 90
$MaxMirrors = 3

function Get-StableVersion {
    param([string]$Tag)

    if ($Tag -notmatch $StableTagPattern) {
        return $null
    }
    try {
        return [version]$Tag.Substring(1)
    }
    catch {
        return $null
    }
}

function Get-LatestStableRelease {
    $headers = @{
        "User-Agent" = "antigravity-gateway-installer"
        "Accept"     = "application/vnd.github+json"
    }

    try {
        $release = Invoke-RestMethod -Uri $LatestReleaseApi -Headers $headers -TimeoutSec $ApiTimeoutSeconds -MaximumRedirection 0 -ErrorAction Stop
    }
    catch {
        throw "Unable to resolve the latest stable release from $LatestReleaseApi within $ApiTimeoutSeconds seconds: $($_.Exception.Message)"
    }

    if ($null -eq $release) {
        throw "GitHub returned an empty response for $LatestReleaseApi."
    }
    if ($release.draft -isnot [bool] -or $release.draft) {
        throw "GitHub's latest release response is not a published stable release (draft=$($release.draft))."
    }
    if ($release.prerelease -isnot [bool] -or $release.prerelease) {
        throw "GitHub's latest release response is a prerelease (prerelease=$($release.prerelease)); refusing to install."
    }

    $tag = [string]$release.tag_name
    if ($tag -notmatch $StableTagPattern) {
        throw "The latest release tag '$tag' is not a stable vX.Y.Z version; refusing to install."
    }

    $stableVersion = Get-StableVersion -Tag $tag
    if ($null -eq $stableVersion) {
        throw "The latest release tag '$tag' could not be parsed as a version."
    }
    if ($stableVersion -le $MinStableVersion) {
        throw "The latest stable release $tag is not newer than v$($MinStableVersion.ToString()); refusing to install."
    }

    return [pscustomobject]@{
        Tag         = $tag
        VersionText = $tag.Substring(1)
        Version     = $stableVersion
        Assets      = @($release.assets)
    }
}

function Get-ReleaseAssetInfo {
    param(
        [object[]]$Assets,
        [string]$Tag
    )

    $expectedName = "antigravity-gateway-$($Tag.Substring(1)).tgz"
    $matching = @($Assets | Where-Object { $null -ne $_ -and [string]$_.name -ceq $expectedName })

    if ($matching.Count -eq 0) {
        throw "The official release $Tag does not contain an asset named $expectedName."
    }
    if ($matching.Count -gt 1) {
        throw "The official release $Tag contains multiple assets named $expectedName; refusing an ambiguous install."
    }

    $asset = $matching[0]

    # The only accepted checksum authority is the digest published in the
    # official GitHub release response. Mirrors never supply a checksum.
    $digest = [string]$asset.digest
    if ($digest -notmatch "^sha256:(?<hash>[0-9a-fA-F]{64})$") {
        throw "The official asset $expectedName does not publish a sha256:<64-hex-digit> digest; refusing to install unverifiable bytes."
    }

    return [pscustomobject]@{
        Name         = $expectedName
        ExpectedHash = $Matches["hash"].ToLowerInvariant()
        Url          = "$OfficialDownloadBaseUrl/$Tag/$expectedName"
    }
}

function Get-ReleaseMirrors {
    param([string]$Value)

    if ([string]::IsNullOrWhiteSpace($Value)) {
        $Value = $DefaultMirror
    }
    if ($Value.Trim() -eq 'off') {
        return @()
    }

    $normalized = @()
    foreach ($rawEntry in ($Value -split ",")) {
        $entry = $rawEntry.Trim()
        if (-not $entry) {
            continue
        }
        if ($entry -match '[\s"''\\?#]') {
            throw "AGYGW_RELEASE_MIRRORS entries must not contain whitespace, quotes, backslashes, queries, or fragments."
        }

        $uri = $null
        if (-not [Uri]::TryCreate($entry, [UriKind]::Absolute, [ref]$uri)) {
            throw "AGYGW_RELEASE_MIRRORS requires valid absolute HTTPS base URLs."
        }
        if ($uri.Scheme -ne "https") {
            throw "AGYGW_RELEASE_MIRRORS entries must use HTTPS."
        }
        if ([string]::IsNullOrWhiteSpace($uri.Host)) {
            throw "AGYGW_RELEASE_MIRRORS entries must have a host."
        }
        if ($uri.UserInfo -or $entry -match '^https://[^/]*@') {
            throw "AGYGW_RELEASE_MIRRORS entries must not contain credentials."
        }

        $basePath = $uri.AbsolutePath.TrimEnd("/")
        $normalized += ($uri.Scheme.ToLowerInvariant() + "://" + $uri.Authority.ToLowerInvariant() + $basePath)
    }

    if ($normalized.Count -eq 0) {
        throw "AGYGW_RELEASE_MIRRORS is set but contains no usable HTTPS base URL."
    }

    $unique = @()
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($entry in $normalized) {
        if (-not $seen.Add($entry)) {
            continue
        }
        $unique += $entry
    }

    if ($unique.Count -gt $MaxMirrors) {
        throw "AGYGW_RELEASE_MIRRORS supports at most $MaxMirrors unique HTTPS base URLs; found $($unique.Count) after deduplicating."
    }

    return $unique
}

function Get-MirrorProbeResults {
    param(
        [string[]]$Mirrors,
        [string]$Tag,
        [string]$Tarball
    )

    $curl = Get-Command -Name "curl.exe" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    # curl 8.4+ enforces --max-filesize even when Content-Length is unknown.
    $curlVersion = if ($null -ne $curl) { & $curl.Source -q --version 2>$null | Select-Object -First 1 }
    if ($curlVersion -notmatch '^curl (?<version>\d+\.\d+\.\d+)' -or [version]$Matches['version'] -lt [version]'8.4.0') {
        Write-Warning "A curl.exe with bounded download support is unavailable; trying configured mirrors in order without probing."
        for ($i = 0; $i -lt $Mirrors.Count; $i++) {
            [pscustomobject]@{ Index = $i; Base = $Mirrors[$i]; Success = $false; Detail = 'not probed' }
        }
        return
    }

    $started = New-Object System.Collections.Generic.List[object]
    try {
        for ($i = 0; $i -lt $Mirrors.Count; $i++) {
            $probeUrl = "$($Mirrors[$i])/$Tag/$Tarball"
            $psi = New-Object System.Diagnostics.ProcessStartInfo
            $psi.FileName = $curl.Source
            $psi.Arguments = '-q -sS --location --proto =https --proto-redir =https --max-filesize 1024 -o NUL -w "%{http_code} %{size_download} %{time_total}" --max-time ' + $ProbeTimeoutSeconds +
                ' --connect-timeout ' + $ProbeConnectTimeoutSeconds +
                ' --range 0-' + $ProbeLastByte + ' --url "' + $probeUrl + '"'
            $psi.UseShellExecute = $false
            $psi.RedirectStandardOutput = $true
            $psi.RedirectStandardError = $true
            $psi.CreateNoWindow = $true

            $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
            $process = [System.Diagnostics.Process]::Start($psi)
            $started.Add([pscustomobject]@{
                    Index     = $i
                    Base      = $Mirrors[$i]
                    Url       = $probeUrl
                    Process   = $process
                    Stopwatch = $stopwatch
                })
        }

        $results = @()
        foreach ($item in $started) {
            $remainingMs = [Math]::Max(0, ($ProbeTimeoutSeconds * 1000) - $item.Stopwatch.ElapsedMilliseconds)
            $exited = $item.Process.WaitForExit([int]$remainingMs)
            $elapsedMs = $item.Stopwatch.ElapsedMilliseconds

            $success = $false
            $status = 0
            $size = 0
            $detail = ""

            if ($exited) {
                $stdout = $item.Process.StandardOutput.ReadToEnd().Trim()
                $stderr = $item.Process.StandardError.ReadToEnd().Trim()
                if ($stdout -match '^(?<status>[0-9]{3}) (?<size>[0-9]+) (?<seconds>[0-9]+\.[0-9]+)$') {
                    $status = [int]$Matches["status"]
                    $size = [long]$Matches["size"]
                    if ($status -eq 206 -and $size -gt 0 -and $size -le ($ProbeLastByte + 1) -and $item.Process.ExitCode -eq 0) {
                        $elapsedMs = 1000 * [double]::Parse($Matches['seconds'], [Globalization.CultureInfo]::InvariantCulture)
                        $success = $true
                    }
                }
                if (-not $success) {
                    if ($stderr) {
                        $detail = $stderr
                    }
                    else {
                        $detail = "HTTP $status with $size sample bytes"
                    }
                }
            }
            else {
                try {
                    $item.Process.Kill()
                }
                catch {
                }
                try {
                    [void]$item.Process.WaitForExit(1000)
                }
                catch {
                }
                $detail = "probe did not complete within $ProbeTimeoutSeconds seconds"
            }

            $results += [pscustomobject]@{
                Index     = $item.Index
                Base      = $item.Base
                ElapsedMs = $elapsedMs
                Success   = $success
                Detail    = $detail
            }
        }

        return $results
    }
    finally {
        foreach ($item in $started) {
            if (-not $item.Process.HasExited) {
                try {
                    $item.Process.Kill()
                }
                catch {
                }
            }
            try {
                $item.Process.Dispose()
            }
            catch {
            }
        }
    }
}

function Get-DownloadCandidates {
    param(
        [string[]]$Mirrors,
        [string]$Tag,
        [string]$Tarball,
        [string]$OfficialUrl
    )

    $Mirrors = @($Mirrors | Where-Object { $_ -and "$_/$Tag/$Tarball" -cne $OfficialUrl })
    $mirrorCount = $Mirrors.Count
    if ($mirrorCount -eq 0) {
        return @($OfficialUrl)
    }
    if ($mirrorCount -eq 1) {
        $mirrorUrl = "$($Mirrors[0])/$Tag/$Tarball"
        if ($mirrorUrl -ne $OfficialUrl) {
            return @($mirrorUrl, $OfficialUrl)
        }
        return @($OfficialUrl)
    }

    $probes = @(Get-MirrorProbeResults -Mirrors $Mirrors -Tag $Tag -Tarball $Tarball)
    foreach ($probe in $probes) {
        if (-not $probe.Success) {
            Write-Warning "Release mirror probe failed for $($probe.Base): $($probe.Detail)"
        }
    }

    # Successful probes are ranked by the shortest completed sample; ties keep
    # the configured order. Failed or unresponsive probes trail in that same
    # configured order, and the official source is always last.
    $successful = @($probes | Where-Object { $_.Success } | Sort-Object -Property ElapsedMs, Index)
    $failed = @($probes | Where-Object { -not $_.Success } | Sort-Object -Property Index)

    $ordered = @($successful) + @($failed)
    $candidates = @()
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($probe in $ordered) {
        $url = "$($probe.Base)/$Tag/$Tarball"
        if ($url -ceq $OfficialUrl) {
            continue
        }
        if (-not $seen.Add($url)) {
            continue
        }
        $candidates += $url
    }

    $candidates += $OfficialUrl

    return $candidates
}

function Copy-ReleaseStream {
    param(
        [System.IO.Stream]$Remote,
        [System.IO.Stream]$File,
        [System.Threading.CancellationToken]$Token
    )

    $maxBytes = 32MB
    $buffer = New-Object byte[] 81920
    [long]$total = 0
    while (($read = $Remote.ReadAsync($buffer, 0, $buffer.Length, $Token).GetAwaiter().GetResult()) -gt 0) {
        if ($read -gt ($maxBytes - $total)) {
            throw 'Release tarball exceeds the 32 MiB size limit.'
        }
        $null = $File.WriteAsync($buffer, 0, $read, $Token).GetAwaiter().GetResult()
        $total += $read
    }
}

function Save-ReleaseFile {
    param(
        [string]$Url,
        [string]$Path,
        [int]$TimeoutSeconds
    )

    if (-not ("System.Net.Http.HttpClient" -as [type])) {
        try {
            Add-Type -AssemblyName System.Net.Http -ErrorAction Stop
        }
        catch {
            throw "Unable to load System.Net.Http for HTTPS downloads: $($_.Exception.Message)"
        }
    }

    Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue

    $client = $null
    $cts = $null
    $response = $null
    try {
        $handler = [System.Net.Http.HttpClientHandler]::new()
        $handler.AllowAutoRedirect = $false
        $client = [System.Net.Http.HttpClient]::new($handler)
        $client.Timeout = [TimeSpan]::FromSeconds($TimeoutSeconds)
        $cts = New-Object System.Threading.CancellationTokenSource ([TimeSpan]::FromSeconds($TimeoutSeconds))

        $uri = [Uri]$Url
        for ($redirect = 0; ; $redirect++) {
            if ($uri.Scheme -ne 'https' -or $uri.UserInfo) { throw 'A release download must use HTTPS without URL credentials.' }
            $response = $client.GetAsync($uri, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead, $cts.Token).GetAwaiter().GetResult()
            if ([int]$response.StatusCode -notin @(301, 302, 303, 307, 308)) { break }
            if ($redirect -ge 5 -or $null -eq $response.Headers.Location) { throw 'Invalid or excessive release download redirects.' }
            $uri = [Uri]::new($uri, $response.Headers.Location)
            $response.Dispose()
            $response = $null
        }
        if (-not $response.IsSuccessStatusCode) {
            throw "HTTP $([int]$response.StatusCode) $($response.ReasonPhrase)"
        }

        if ($null -ne $response.Content.Headers.ContentLength -and $response.Content.Headers.ContentLength -gt 32MB) {
            throw 'Release tarball exceeds the 32 MiB size limit.'
        }
        $remote = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
        $file = [System.IO.File]::Create($Path)
        try {
            Copy-ReleaseStream -Remote $remote -File $file -Token $cts.Token
        }
        finally {
            $file.Dispose()
            $remote.Dispose()
        }
    }
    catch [System.Threading.Tasks.TaskCanceledException] {
        throw "Transfer timed out or was canceled after ${TimeoutSeconds}s."
    }
    finally {
        if ($null -ne $response) {
            $response.Dispose()
        }
        if ($null -ne $cts) {
            $cts.Dispose()
        }
        if ($null -ne $client) {
            $client.Dispose()
        }
    }
}

function Get-NpmGlobalPaths {
    $rootLines = @(& npm.cmd root -g 2>$null)
    if ($LASTEXITCODE -ne 0 -or $rootLines.Count -eq 0) {
        throw "Unable to determine the npm global package root ('npm.cmd root -g' failed)."
    }
    $root = ([string]$rootLines[$rootLines.Count - 1]).Trim()
    if (-not $root) {
        throw "Unable to determine the npm global package root ('npm.cmd root -g' returned an empty path)."
    }

    $prefixLines = @(& npm.cmd prefix -g 2>$null)
    if ($LASTEXITCODE -ne 0 -or $prefixLines.Count -eq 0) {
        throw "Unable to determine the npm global prefix ('npm.cmd prefix -g' failed)."
    }
    $prefix = ([string]$prefixLines[$prefixLines.Count - 1]).Trim()
    if (-not $prefix) {
        throw "Unable to determine the npm global prefix ('npm.cmd prefix -g' returned an empty path)."
    }

    return [pscustomobject]@{
        Root   = $root
        Prefix = $prefix
    }
}

function Get-InstalledPackageState {
    param(
        [string]$GlobalRoot,
        [string]$ExpectedVersion
    )

    $packageDir = Join-Path $GlobalRoot "antigravity-gateway"
    $manifestPath = Join-Path $packageDir "package.json"

    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        return [pscustomobject]@{
            Matches = $false
            Reason  = "npm-global package manifest not found at $manifestPath"
        }
    }

    try {
        $manifest = Get-Content -LiteralPath $manifestPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    }
    catch {
        return [pscustomobject]@{
            Matches = $false
            Reason  = "could not read npm-global package manifest '$manifestPath': $($_.Exception.Message)"
        }
    }

    if ([string]$manifest.name -ne "antigravity-gateway") {
        return [pscustomobject]@{
            Matches = $false
            Reason  = "npm-global package name is '$($manifest.name)', expected 'antigravity-gateway'"
        }
    }
    if ([string]$manifest.version -ne $ExpectedVersion) {
        return [pscustomobject]@{
            Matches = $false
            Reason  = "npm-global package version is '$($manifest.version)', expected '$ExpectedVersion'"
        }
    }

    $repositoryValue = ""
    if ($null -ne $manifest.repository) {
        if ($manifest.repository -is [string]) {
            $repositoryValue = [string]$manifest.repository
        }
        elseif ($null -ne $manifest.repository.url) {
            $repositoryValue = [string]$manifest.repository.url
        }
    }
    if ($repositoryValue -notmatch '\A(?:git\+)?https://github\.com/Relogys/Antigravity-gateway(?:\.git)?\z') {
        return [pscustomobject]@{
            Matches = $false
            Reason  = "npm-global package repository '$repositoryValue' does not match Relogys/Antigravity-gateway"
        }
    }

    $agygwValue = ""
    if ($null -ne $manifest.bin) {
        $binProperty = $manifest.bin.PSObject.Properties["agygw"]
        if ($null -ne $binProperty) {
            $agygwValue = [string]$binProperty.Value
        }
    }
    if ($agygwValue -cnotin @('./dist/cli.js', 'dist/cli.js')) {
        return [pscustomobject]@{
            Matches = $false
            Reason  = "npm-global package manifest does not point 'agygw' to dist/cli.js"
        }
    }

    $relativeBin = $agygwValue -replace "^\./", "" -replace "/", "\"
    $binPath = Join-Path $packageDir $relativeBin
    if (-not (Test-Path -LiteralPath $binPath -PathType Leaf)) {
        return [pscustomobject]@{
            Matches = $false
            Reason  = "declared agygw bin is missing at $binPath"
        }
    }

    return [pscustomobject]@{
        Matches = $true
        Reason  = ""
    }
}

function Assert-AgyGwCli {
    param(
        [string]$GlobalPrefix,
        [string]$WorkingDirectory,
        [string]$LogPath
    )

    $command = Get-Command -Name "agygw" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $command) {
        throw "antigravity-gateway was installed, but 'agygw' does not resolve on PATH. The npm global bin directory may be missing from PATH or PowerShell execution policy may block npm's agygw.ps1 shim. Check 'npm.cmd prefix -g' and 'Get-ExecutionPolicy'; this installer does not modify PATH."
    }
    if ($command.CommandType -ne "Application" -and $command.CommandType -ne "ExternalScript") {
        throw "'agygw' resolves to a $($command.CommandType), not the npm-installed CLI. Refusing to run a shadowed command; check PATH order and 'npm.cmd prefix -g'. This installer does not modify PATH."
    }

    $source = [string]$command.Source
    if (-not $source) {
        throw "'agygw' resolved without an executable path. Check PATH and 'npm.cmd prefix -g'; this installer does not modify PATH."
    }

    $trimChars = [char[]]@([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar)
    $sourceDir = [System.IO.Path]::GetFullPath((Split-Path -Parent $source)).TrimEnd($trimChars)
    $prefixDir = [System.IO.Path]::GetFullPath($GlobalPrefix).TrimEnd($trimChars)

    if ($sourceDir -ne $prefixDir) {
        throw "'agygw' resolves to '$source', outside the expected npm global prefix '$prefixDir'. Refusing to execute a shadowed or unrelated CLI; check PATH order. This installer does not modify PATH."
    }

    Push-Location -LiteralPath $WorkingDirectory
    try {
        $resolved = Get-Command -Name 'agygw' -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -eq $resolved -or $resolved.Source -ne $source -or [IO.Path]::GetFileName($source) -notin @('agygw.ps1', 'agygw.cmd')) {
            throw 'agygw does not resolve to a consistent npm shim.'
        }
        $global:LASTEXITCODE = 0
        & $source --help *> $LogPath
        $exitCode = $LASTEXITCODE
    }
    catch {
        throw "'agygw' was found at '$source' inside the expected npm global prefix but could not be executed from an empty temporary directory. This usually means PowerShell execution policy blocked npm's agygw.ps1 shim, or the shim is broken. Check 'Get-ExecutionPolicy' and 'npm.cmd prefix -g'; this installer does not modify PATH or execution policy. Details: $($_.Exception.Message)"
    }
    finally {
        Pop-Location
    }

    if ($exitCode -ne 0) {
        throw "'agygw --help' resolved to '$source' but exited with code $exitCode. Check the npm global installation ('npm.cmd prefix -g'); this installer does not modify PATH."
    }
}

function Write-NextSteps {
    Write-Host "The CLI is available as 'agygw' (legacy alias: antigravity-gateway)."
    Write-Host "Next steps:"
    Write-Host "  agygw init            # Interactive setup wizard"
    Write-Host "  agygw doctor          # Verify Node, agy, channels & permissions"
    Write-Host "  agygw service install # Optional: Windows Task Scheduler autostart (not run by this installer)"
}

if (-not (Get-Command -Name "node" -CommandType Application -ErrorAction SilentlyContinue)) {
    throw "Node.js >= 22 is required. Install from https://nodejs.org/"
}
if (-not (Get-Command -Name "npm.cmd" -CommandType Application -ErrorAction SilentlyContinue)) {
    throw "npm.cmd is required (bundled with the Windows Node.js installer)."
}

$nodeVersion = ([string](& node -p "process.versions.node")).Trim()
if ($LASTEXITCODE -ne 0 -or -not $nodeVersion) {
    throw "Unable to determine the installed Node.js version ('node -p process.versions.node' failed)."
}
try {
    $nodeMajor = [int]($nodeVersion.Split(".")[0])
}
catch {
    throw "Unable to parse the installed Node.js version '$nodeVersion'."
}
if ($nodeMajor -lt 22) {
    throw "Node.js >= 22 is required (found v$nodeVersion)."
}

Write-Host "Resolving the latest stable release from $LatestReleaseApi ..."
$release = Get-LatestStableRelease

if (-not [string]::IsNullOrWhiteSpace($Version)) {
    $requested = $Version.Trim()
    if ($requested -notmatch $RequestedVersionPattern) {
        throw "Invalid -Version '$Version'. Expected a stable version in vX.Y.Z or X.Y.Z form."
    }
    $requestedTag = "v" + ($requested -replace "^[vV]", "")
    if ($requestedTag -ne $release.Tag) {
        throw "The requested version $requestedTag does not match the latest stable release $($release.Tag). This installer only installs the latest stable release and will not select an older or different release."
    }
}

$assetInfo = Get-ReleaseAssetInfo -Assets $release.Assets -Tag $release.Tag
$tarball = $assetInfo.Name
$expectedHash = $assetInfo.ExpectedHash
$officialUrl = $assetInfo.Url

$globalPaths = Get-NpmGlobalPaths
$globalRoot = $globalPaths.Root
$globalPrefix = $globalPaths.Prefix

$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-gw-install-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $TmpDir -Force | Out-Null

try {
    $installState = Get-InstalledPackageState -GlobalRoot $globalRoot -ExpectedVersion $release.VersionText
    $skipInstall = $false

    if ($installState.Matches) {
        $existingVerifyDir = Join-Path $TmpDir ("verify-existing-" + [Guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Path $existingVerifyDir -Force | Out-Null
        $existingHelpLog = Join-Path $TmpDir "agygw-help-existing.log"

        try {
            Assert-AgyGwCli -GlobalPrefix $globalPrefix -WorkingDirectory $existingVerifyDir -LogPath $existingHelpLog
            $skipInstall = $true
        }
        catch {
            Write-Warning "The existing npm-global installation failed verification: $($_.Exception.Message)"
            Write-Warning "Reinstalling antigravity-gateway $($release.VersionText) once."
        }
    }

    if ($skipInstall) {
        Write-Host "antigravity-gateway $($release.Tag) is already installed globally and verified; skipping download and reinstall."
    }
    else {
        $mirrors = @(Get-ReleaseMirrors -Value $env:AGYGW_RELEASE_MIRRORS)
        if ($mirrors.Count -gt 0) {
            Write-Host "Configured release mirrors: $($mirrors.Count) unique HTTPS base URL(s)."
        }

        $candidates = @(Get-DownloadCandidates -Mirrors $mirrors -Tag $release.Tag -Tarball $tarball -OfficialUrl $officialUrl)

        $verifiedTarball = $null
        $failures = @()
        $candidateIndex = 0

        foreach ($candidateUrl in $candidates) {
            $candidateIndex++
            $downloadPath = Join-Path $TmpDir ("release-candidate-" + $candidateIndex + ".tgz")
            Remove-Item -LiteralPath $downloadPath -Force -ErrorAction SilentlyContinue

            Write-Host "Downloading $tarball from $candidateUrl ..."
            try {
                Save-ReleaseFile -Url $candidateUrl -Path $downloadPath -TimeoutSeconds $DownloadTimeoutSeconds
            }
            catch {
                $message = "download failed: $($_.Exception.Message)"
                Write-Warning "Candidate $candidateUrl $message. Trying the next source."
                $failures += "$candidateUrl -> $message"
                Remove-Item -LiteralPath $downloadPath -Force -ErrorAction SilentlyContinue
                continue
            }

            try {
                $downloadItem = Get-Item -LiteralPath $downloadPath -ErrorAction Stop
                if ($downloadItem.Length -le 0) {
                    throw "download was empty"
                }
                $actualHash = (Get-FileHash -LiteralPath $downloadPath -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
                if ($actualHash -ne $expectedHash) {
                    throw "SHA-256 mismatch: expected $expectedHash, got $actualHash"
                }
            }
            catch {
                $message = "verification failed: $($_.Exception.Message)"
                Write-Warning "Candidate $candidateUrl $message. Trying the next source."
                $failures += "$candidateUrl -> $message"
                Remove-Item -LiteralPath $downloadPath -Force -ErrorAction SilentlyContinue
                continue
            }

            Write-Host "SHA-256 verified against the official release digest: $actualHash"
            $verifiedTarball = $downloadPath
            break
        }

        if ($null -eq $verifiedTarball) {
            $attempts = if ($failures.Count -gt 0) { $failures -join "; " } else { "no candidates were available" }
            throw "Could not download and verify $tarball from any release source. Attempts: $attempts"
        }

        Write-Host "Installing antigravity-gateway $($release.Tag) globally with npm.cmd ..."
        & npm.cmd install -g $verifiedTarball
        if ($LASTEXITCODE -ne 0) {
            throw "npm.cmd install -g failed with exit code $LASTEXITCODE. No PATH or service changes were made."
        }

        $postState = Get-InstalledPackageState -GlobalRoot $globalRoot -ExpectedVersion $release.VersionText
        if (-not $postState.Matches) {
            throw "npm.cmd install -g completed, but npm-global verification failed: $($postState.Reason)"
        }

        $postVerifyDir = Join-Path $TmpDir ("verify-installed-" + [Guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Path $postVerifyDir -Force | Out-Null
        $postHelpLog = Join-Path $TmpDir "agygw-help-installed.log"
        Assert-AgyGwCli -GlobalPrefix $globalPrefix -WorkingDirectory $postVerifyDir -LogPath $postHelpLog

        Write-Host ""
        Write-Host "Installed and verified antigravity-gateway $($release.Tag) globally."
    }

    Write-NextSteps
}
finally {
    Remove-Item -LiteralPath $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
