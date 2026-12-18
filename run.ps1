param([ValidateSet('dev','start','build','typecheck','verify','demo','test','test:e2e','package:plugins','verify:cli')][string]$Command = 'dev')
$ErrorActionPreference = 'Stop'
$taskRoot = $PSScriptRoot
$taskLocalNode = Join-Path $taskRoot '.tools\node\node.exe'
$taskNode = if (Test-Path -LiteralPath $taskLocalNode) { $taskLocalNode } else { (Get-Command node -ErrorAction Stop).Source }
$taskVersion = [Version]((& $taskNode --version).TrimStart('v'))
if ($taskVersion -lt [Version]'24.22.1' -or $taskVersion.Major -ne 24) { throw '请使用 Node.js 24.22.1 或更新的 24.x LTS 补丁版。' }
$taskPreviousPath = $env:Path
$taskPreviousLocation = Get-Location
try {
  $env:Path = "$(Split-Path -Parent $taskNode);$taskPreviousPath"
  Set-Location -LiteralPath $taskRoot
  $taskPnpm = (Get-Command pnpm.cmd -ErrorAction Stop).Source
  Write-Host "Node $taskVersion / pnpm $Command"
  & $taskPnpm $Command
  if ($LASTEXITCODE -ne 0) { throw "pnpm $Command failed ($LASTEXITCODE)" }
} finally {
  $env:Path = $taskPreviousPath
  Set-Location -LiteralPath $taskPreviousLocation.Path
}
