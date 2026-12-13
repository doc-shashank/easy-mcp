# No live browser, user folders, settings, credentials, or existing ports required.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('easy-tray-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $fixture
try {
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $build = Join-Path $PSScriptRoot 'Build-Tray.ps1'
    $app = Join-Path $fixture 'Easy MCP Tray.exe'
    $null = & $build -OutputPath $app
    if (!(Test-Path -LiteralPath $app)) { throw 'Build did not produce an executable.' }
    $refused = $false
    try { $null = & $build -OutputPath $app }
    catch { $refused = $_.Exception.Message -like 'Choose a new*' }
    if (!$refused) { throw 'Build should refuse to overwrite a launcher.' }
    $test = Join-Path $fixture 'TrayTests.exe'
    $sources = @((Join-Path $PSScriptRoot 'Tray.cs'), (Join-Path $PSScriptRoot 'TrayTests.cs'))
    & $compiler /nologo /target:exe /platform:x64 /warnaserror+ /main:TrayTests "/out:$test" /r:System.Windows.Forms.dll /r:System.Drawing.dll $sources
    if ($LASTEXITCODE -ne 0) { throw 'Could not build native tray tests.' }
    & $test
    if ($LASTEXITCODE -ne 0) { throw 'Native tray tests failed.' }
} finally {
    Remove-Item -LiteralPath $fixture -Force -Recurse
}
