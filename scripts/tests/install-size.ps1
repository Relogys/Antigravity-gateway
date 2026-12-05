$ErrorActionPreference = 'Stop'
$installer = Join-Path (Split-Path $PSScriptRoot -Parent) 'install.ps1'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($installer, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
$copyFunction = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Copy-ReleaseStream' }, $true)
if ($null -eq $copyFunction) { throw 'Copy-ReleaseStream was not found' }
Invoke-Expression $copyFunction.Extent.Text

$tempRoot = if ($env:TMPDIR) { $env:TMPDIR } else { [IO.Path]::GetTempPath() }
$dir = Join-Path $tempRoot ('install-size-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $dir | Out-Null
try {
    $limit = 33554432
    foreach ($size in @(13, $limit, ($limit + 1))) {
        $inputStream = New-Object System.IO.MemoryStream
        $inputStream.SetLength($size)
        $path = Join-Path $dir "$size.tgz"
        $outputStream = [IO.File]::Create($path)
        $failed = $false
        try { Copy-ReleaseStream -Remote $inputStream -File $outputStream -Token ([Threading.CancellationToken]::None) }
        catch { if ($_.Exception.Message -notmatch '32 MiB') { throw }; $failed = $true }
        finally { $outputStream.Dispose(); $inputStream.Dispose() }
        $written = (Get-Item -LiteralPath $path).Length
        if ($size -le $limit -and ($failed -or $written -ne $size)) { throw "Valid stream of $size bytes failed or wrote $written" }
        if ($size -gt $limit -and (-not $failed -or $written -gt $limit)) { throw "Oversized stream was not bounded: failed=$failed bytes=$written" }
    }
    # Execute the installer's actual candidate loop with synthetic sources only.
    $candidateLoop = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.ForEachStatementAst] -and $n.Variable.VariablePath.UserPath -eq 'candidateUrl' }, $true)
    if ($null -eq $candidateLoop) { throw 'Candidate loop not found' }
    function Save-ReleaseFile {
        param($Url, $Path, $TimeoutSeconds)
        if ($Url -eq 'oversized') { $size = 33554433 } else { $size = 13 }
        $remote = New-Object IO.MemoryStream
        $remote.SetLength($size)
        $file = [IO.File]::Create($Path)
        try { Copy-ReleaseStream -Remote $remote -File $file -Token ([Threading.CancellationToken]::None) }
        finally { $file.Dispose(); $remote.Dispose() }
    }
    $TmpDir = $dir
    $tarball = 'fixture.tgz'
    $candidates = @('oversized', 'valid')
    $candidateIndex = 0
    $failures = @()
    $verifiedTarball = $null
    $DownloadTimeoutSeconds = 1
    $expectedHash = (Get-FileHash -LiteralPath (Join-Path $dir '13.tgz') -Algorithm SHA256).Hash.ToLowerInvariant()
    Invoke-Expression $candidateLoop.Extent.Text
    if ($candidateIndex -ne 2 -or $failures.Count -ne 1 -or (Test-Path (Join-Path $dir 'release-candidate-1.tgz')) -or $verifiedTarball -ne (Join-Path $dir 'release-candidate-2.tgz')) {
        throw 'Oversized candidate was not cleaned up and followed by a verified source'
    }
    Write-Host 'Stream size and fallback regression passed.'
}
finally { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue }
