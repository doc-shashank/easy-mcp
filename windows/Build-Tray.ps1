# Build the optional tray locally. No installer, admin rights, or package restore.
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position = 0)]
    [Alias('Output')]
    [string]$OutputPath
)
$ErrorActionPreference = 'Stop'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $compiler -PathType Leaf)) {
    throw 'This build needs the 64-bit .NET Framework 4.x compiler included with Windows.'
}
$target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputPath)
if ([IO.Path]::GetExtension($target) -ne '.exe' -or (Test-Path -LiteralPath $target)) {
    throw 'Choose a new .exe file in an existing local directory.'
}
$staging = Join-Path ([IO.Path]::GetDirectoryName($target)) ([guid]::NewGuid().ToString('N') + '.exe')
try {
    $source = Join-Path $PSScriptRoot 'Tray.cs'
    & $compiler /nologo /target:winexe /platform:x64 /optimize+ /warnaserror+ "/out:$staging" /r:System.Windows.Forms.dll /r:System.Drawing.dll $source
    if ($LASTEXITCODE -ne 0) { throw 'Tray build failed.' }
    [IO.File]::Move($staging, $target) # Never overwrite an existing launcher.
    Get-Item -LiteralPath $target
} finally {
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Force }
}
