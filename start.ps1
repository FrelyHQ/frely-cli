param([string]$PairingCode)
# Install Frely, then `frely link on`: sign in with a device pairing code when needed (the page also registers
# new accounts), approve device MCP and print the MCP URL. install.ps1 is called with its post-install login disabled here.
# Safe to re-run: it updates to the latest version and restarts the MCP background service on the new binary.
$ErrorActionPreference = 'Stop'
# Old bootstrap commands may supply a retired token; never pass it to the installer or CLI.
if ($env:FRELY_INSTALL_TOKEN) { Write-Warning 'Install tokens are retired. Continue with device pairing instead.' }
Remove-Item Env:FRELY_INSTALL_TOKEN -ErrorAction SilentlyContinue
$directory = if ($env:FRELY_INSTALL_DIR) { $env:FRELY_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Frely\bin' }
# Stop a running background service before replacing frely.exe (Windows cannot replace a running binary).
# A failed stop (no service) is ignored; only a successful stop is remembered for resuming.
$old = Join-Path $directory 'frely.exe'
$stopped = $false
if (Test-Path -LiteralPath $old) {
  # `mcp service stop|start` is the internal update pair; every released version accepts it.
  try { & $old mcp service stop *> $null; $stopped = ($LASTEXITCODE -eq 0) } catch { $stopped = $false }
}
$here = if ($PSCommandPath) { Split-Path -Parent $PSCommandPath } else { $null }
$installer = if ($here) { Join-Path $here 'install.ps1' } else { $null }
$previousSkipLogin = $env:FRELY_SKIP_INSTALL_LOGIN
$env:FRELY_SKIP_INSTALL_LOGIN = '1'
try {
  if ($installer -and (Test-Path -LiteralPath $installer)) { & $installer }
  else {
    $url = if ($env:FRELY_INSTALLER_URL) { $env:FRELY_INSTALLER_URL } else { 'https://frely.cloud/install.ps1' }
    if ($url -notmatch '^https://') { throw 'FRELY_INSTALLER_URL must be an https URL.' }
    $script = Join-Path ([IO.Path]::GetTempPath()) ('frely-install-' + [Guid]::NewGuid().ToString('N') + '.ps1')
    try {
      Invoke-WebRequest -Uri $url -OutFile $script -UseBasicParsing
      & $script
    } finally { Remove-Item -LiteralPath $script -Force -ErrorAction SilentlyContinue }
  }
} catch {
  # A failed update must not leave the service we stopped stopped.
  if ($stopped) { try { & $old mcp service start *> $null } catch {} }
  throw
} finally {
  if ($null -eq $previousSkipLogin) { Remove-Item Env:FRELY_SKIP_INSTALL_LOGIN -ErrorAction SilentlyContinue }
  else { $env:FRELY_SKIP_INSTALL_LOGIN = $previousSkipLogin }
}
$frely = Join-Path $directory 'frely.exe'
if (!(Test-Path -LiteralPath $frely)) { throw "Frely was not installed at $frely." }
# Default workspace: ~/Frely, created if missing; FRELY_WORKSPACE picks another folder. Other folders can be allowed later on the web.
$linkArgs = @('link', 'on')
if ($env:FRELY_WORKSPACE) { $linkArgs += @('--workspace', $env:FRELY_WORKSPACE) }
if ($PairingCode) { $linkArgs += @('--pairing-code', $PairingCode) }
& $frely @linkArgs
# Run through `irm https://frely.cloud/w | iex` there is no script file; `exit` would close the user's PowerShell window.
if ($PSCommandPath) { exit $LASTEXITCODE }
