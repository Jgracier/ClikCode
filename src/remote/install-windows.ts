/** The Windows form of the scripts in install.ts: PowerShell, run by the
 * machine's own `powershell.exe` (Windows PowerShell 5.1, in every Windows 10
 * and 11) over ssh. Same steps, same `key=value` lines on stdout, same
 * layout under the user profile:
 *
 *   %USERPROFILE%\.local\share\clikcode\{src,release,deps,node,git}
 *   %USERPROFILE%\.local\bin\clikcode.cmd     (install-local.mjs writes it)
 *
 * Nothing needs administrator rights. Node comes from nodejs.org as the
 * `win-x64`/`win-arm64` zip, its SHA-256 checked against SHASUMS256.txt, and
 * git -- when the machine has none -- as the MinGit zip of a pinned release,
 * its SHA-256 pinned here. A step ends with `Stop-Step <code> <message>`
 * (the runner in ssh.ts says the exit code); every value that did not come
 * from this file is a single-quoted PowerShell string (psQuote). */
import { WIRE_GZIP_ENV } from '../ide/wire-gzip.js';
import { powershell, psQuote, type PowerShellScript } from './shell.js';

/** One MinGit build, pinned: `<GIT_RELEASE_URL>/<tag>/<file>` must have this SHA-256 (the digest GitHub shows for
 * the asset, and the release notes list). */
interface MinGitBuild { file: string; sha256: string }
const MINGIT_TAG = 'v2.56.1.windows.2';
export const MINGIT: Readonly<Record<'x64' | 'arm64', MinGitBuild>> = {
  x64: { file: 'MinGit-2.56.1.2-64-bit.zip', sha256: 'e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28' },
  arm64: { file: 'MinGit-2.56.1.2-arm64.zip', sha256: '84ae1d8b39131a6ad363004a3681cc9fa7490ce8eb82bc4f956fa047a2701caf' },
};
const MINGIT_URL = `https://github.com/git-for-windows/git/releases/download/${MINGIT_TAG}`;

/** The first Windows 10 build (1507): what Node.js 22 and 24 run on. */
export const WINDOWS_MIN_BUILD = 10240;

/** What every script starts with: errors stop it, TLS 1.2 for downloads, the
 * PATH a fresh login would have (an ssh session's is often the service's),
 * ClikCode's own Node and git first on it, and `Stop-Step`. */
const PRELUDE = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
$share = Join-Path $env:USERPROFILE '.local\share\clikcode'
$launcher = Join-Path $env:USERPROFILE '.local\bin\clikcode.cmd'
function Stop-Step([int]$code, [string]$message) { Write-Output ('step-error=' + $message); throw ('clik-exit:' + $code) }
function One-Line([string]$text) { $t = ($text -replace '[\r\n]+', ' ').Trim(); if ($t.Length -gt 400) { $t = $t.Substring(0, 400) }; return $t }
function Find-Tool([string]$name, [string[]]$extra) {
  $found = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { return $found.Source }
  foreach ($path in $extra) { if (Test-Path $path) { return $path } }
  return $null
}
function Use-OwnTools {
  $ownNode = Join-Path $share 'node'
  if (Test-Path (Join-Path $ownNode 'node.exe')) { $env:Path = $ownNode + ';' + $env:Path }
  else { $n = Find-Tool 'node' @((Join-Path $env:ProgramFiles 'nodejs\node.exe')); if ($n) { $env:Path = (Split-Path $n) + ';' + $env:Path } }
  $ownGit = Join-Path $share 'git\cmd'
  if (Test-Path (Join-Path $ownGit 'git.exe')) { $env:Path = $ownGit + ';' + $env:Path }
  else { $g = Find-Tool 'git' @((Join-Path $env:ProgramFiles 'Git\cmd\git.exe')); if ($g) { $env:Path = (Split-Path $g) + ';' + $env:Path } }
}
function Test-Node([string]$exe) {
  $before = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try {
    $said = (& $exe -v 2>&1 | ForEach-Object { [string]$_ }) -join ' '
    if ($LASTEXITCODE -eq 0) { return @{ ok = $true; text = $said.Trim() } }
    return @{ ok = $false; text = (One-Line $said) }
  } catch { return @{ ok = $false; text = (One-Line $_.Exception.Message) } }
  finally { $ErrorActionPreference = $before }
}
`;

const lines = (...parts: string[]): PowerShellScript => powershell([PRELUDE, ...parts].join('\n'));

/** What the machine is: OS and CPU, git, Node, and what is already installed. */
export function windowsProbeScript(): PowerShellScript {
  return lines(String.raw`
Write-Output 'os=Windows'
$arch = $env:PROCESSOR_ARCHITEW6432; if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
Write-Output ('arch=' + $arch)
Write-Output ('home=' + $env:USERPROFILE)
Write-Output ('winBuild=' + [Environment]::OSVersion.Version.Build)
$ownGit = Join-Path $share 'git\cmd\git.exe'
$git = if (Test-Path $ownGit) { $ownGit } else { Find-Tool 'git' @((Join-Path $env:ProgramFiles 'Git\cmd\git.exe')) }
Write-Output ('git=' + $git)
$node = Find-Tool 'node' @((Join-Path $env:ProgramFiles 'nodejs\node.exe'))
Write-Output ('node=' + $node)
if ($node) { $r = Test-Node $node; if ($r.ok) { Write-Output ('nodeVersion=' + $r.text) } else { Write-Output ('nodeError=' + $r.text) } }
$own = Join-Path $share 'node\node.exe'
if (Test-Path $own) { $r = Test-Node $own; if ($r.ok) { Write-Output ('ownNodeVersion=' + $r.text) } else { Write-Output ('ownNodeError=' + $r.text) } }
if (Test-Path $launcher) { if ((Get-Content $launcher -Raw) -like ('*' + $share + '*')) { Write-Output 'clikcode=ours' } else { Write-Output 'clikcode=other' } }
Write-Output 'probe=ok'`);
}

/** nodejs.org's `win-<arch>` zip from `<mirror>/<line>`, its SHA-256 checked
 * against the SHASUMS256.txt beside it, unpacked as ~\.local\share\clikcode\node
 * (node.exe at its root) -- but only once that node runs. */
export function windowsNodeInstallScript(options: { mirror: string; line: string; arch: string }): PowerShellScript {
  return lines(`
$base = ${psQuote(`${options.mirror}/${options.line}`)}
$arch = ${psQuote(options.arch)}`, String.raw`
New-Item -ItemType Directory -Force $share | Out-Null
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('clikcode-node.' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory $tmp | Out-Null
try {
  try { Invoke-WebRequest -UseBasicParsing -Uri ($base + '/SHASUMS256.txt') -OutFile (Join-Path $tmp 'SHASUMS256.txt') } catch { Stop-Step 3 ('could not download ' + $base + '/SHASUMS256.txt') }
  $entry = Select-String -Path (Join-Path $tmp 'SHASUMS256.txt') -Pattern ('  node-v[0-9.]+-win-' + $arch + '\.zip$') | Select-Object -First 1
  if (-not $entry) { Stop-Step 3 ('nodejs.org has no Node build for win-' + $arch) }
  $parts = $entry.Line.Trim() -split '\s+'
  $expected = $parts[0]; $name = $parts[-1]
  try { Invoke-WebRequest -UseBasicParsing -Uri ($base + '/' + $name) -OutFile (Join-Path $tmp $name) } catch { Stop-Step 3 ('could not download ' + $base + '/' + $name) }
  $actual = (Get-FileHash -Algorithm SHA256 -Path (Join-Path $tmp $name)).Hash.ToLower()
  if ($actual -ne $expected) { Stop-Step 4 ('checksum mismatch for ' + $name + ': expected ' + $expected + ', got ' + $actual) }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $unpacked = Join-Path $tmp 'unpacked'
  [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $tmp $name), $unpacked)
  $new = Join-Path $share 'node.new'
  if (Test-Path $new) { Remove-Item -Recurse -Force $new }
  Move-Item (Join-Path $unpacked ($name -replace '\.zip$', '')) $new
  $r = Test-Node (Join-Path $new 'node.exe')
  if (-not $r.ok) { Remove-Item -Recurse -Force $new; Stop-Step 6 ('node-fails ' + $r.text) }
  $own = Join-Path $share 'node'
  if (Test-Path $own) { Remove-Item -Recurse -Force $own }
  Move-Item $new $own
  Write-Output ('nodeVersion=' + $r.text)
} finally { Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue }`);
}

/** The pinned MinGit zip for a machine that has no git: downloaded, its
 * SHA-256 checked against the pin, unpacked as ~\.local\share\clikcode\git
 * (cmd\git.exe), and run. Not Git for Windows' installer: that wants
 * administrator rights, and MinGit is the build made to be unpacked. */
export function windowsGitInstallScript(arch: 'x64' | 'arm64'): PowerShellScript {
  const build = MINGIT[arch];
  return lines(`
$url = ${psQuote(`${MINGIT_URL}/${build.file}`)}
$name = ${psQuote(build.file)}
$expected = ${psQuote(build.sha256)}`, String.raw`
New-Item -ItemType Directory -Force $share | Out-Null
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('clikcode-git.' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory $tmp | Out-Null
try {
  try { Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile (Join-Path $tmp $name) } catch { Stop-Step 3 ('could not download ' + $url) }
  $actual = (Get-FileHash -Algorithm SHA256 -Path (Join-Path $tmp $name)).Hash.ToLower()
  if ($actual -ne $expected) { Stop-Step 4 ('checksum mismatch for ' + $name + ': expected ' + $expected + ', got ' + $actual) }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $new = Join-Path $share 'git.new'
  if (Test-Path $new) { Remove-Item -Recurse -Force $new }
  [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $tmp $name), $new)
  $before = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $said = (& (Join-Path $new 'cmd\git.exe') --version 2>&1 | ForEach-Object { [string]$_ }) -join ' '
  $code = $LASTEXITCODE; $ErrorActionPreference = $before
  if ($code -ne 0) { Remove-Item -Recurse -Force $new; Stop-Step 6 ('git-fails ' + (One-Line $said)) }
  $own = Join-Path $share 'git'
  if (Test-Path $own) { Remove-Item -Recurse -Force $own }
  Move-Item $new $own
  Write-Output ('gitVersion=' + $said.Trim())
} finally { Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue }`);
}

/** The Windows form of sourceScript: the same clone, or the clone brought to
 * `commit` (by default the tip of main), printing `before=`, `action=` and
 * `commit=`. A clone of `legacy` (where ClikCode lived before) is re-pointed at `url`. Line endings are left as they are in the repository
 * (core.autocrlf=false: a CRLF lockfile fails `--frozen-lockfile`), and long
 * paths are on for the deep node_modules git never sees but a clean can. */
export function windowsSourceScript(url: string, commit?: string, legacy = ''): PowerShellScript {
  return lines(`
$url = ${psQuote(url)}
$legacy = ${psQuote(legacy)}
$want = ${psQuote(commit ?? '')}`, String.raw`
Use-OwnTools
if (-not (Find-Tool 'git' @())) { Stop-Step 3 'git is missing' }
$src = Join-Path $share 'src'
function G {
  $before = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { $out = & git @args 2>&1 | ForEach-Object { [string]$_ }; $global:gcode = $LASTEXITCODE; return $out }
  finally { $ErrorActionPreference = $before }
}
if (Test-Path (Join-Path $src '.git')) {
  Set-Location $src
  $origin = (G remote get-url origin) -join ''
  if ($legacy -and $origin -eq $legacy -and $url -ne $legacy) { G remote set-url origin $url | Out-Null; $origin = $url }
  if ($origin -ne $url) { Stop-Step 5 ('not-ours ' + $origin) }
  Write-Output ('before=' + ((G rev-parse HEAD) -join ''))
  $action = 'updated'
} elseif (Test-Path $src) {
  Stop-Step 7 'not-a-checkout'
} else {
  New-Item -ItemType Directory -Force (Split-Path $src) | Out-Null
  G -c core.autocrlf=false -c core.longpaths=true clone -q --depth 1 --branch main $url $src | Out-Null
  if ($global:gcode -ne 0) { Stop-Step 9 'fetch main' }
  Set-Location $src
  $action = 'cloned'
}
G config core.autocrlf false | Out-Null
G config core.longpaths true | Out-Null
if ($want) {
  G fetch -q --depth 1 origin $want | Out-Null
  if ($global:gcode -ne 0) {
    G fetch -q --unshallow origin main | Out-Null
    if ($global:gcode -ne 0) { G fetch -q origin main | Out-Null; if ($global:gcode -ne 0) { Stop-Step 9 ('fetch ' + $want) } }
  }
  $target = (G rev-parse -q --verify ($want + '^{commit}')) -join ''
  if ($global:gcode -ne 0 -or -not $target) { Stop-Step 10 ('unknown-commit ' + $want) }
} else {
  if ($action -eq 'updated') { G fetch -q --depth 1 origin main | Out-Null; if ($global:gcode -ne 0) { Stop-Step 9 'fetch main' } }
  $target = (G rev-parse origin/main) -join ''
}
G reset -q --hard $target | Out-Null
G clean -fdq | Out-Null
Write-Output ('action=' + $action)
Write-Output ('commit=' + ((G rev-parse HEAD) -join ''))`);
}

/** The Windows form of buildScript: pnpm through corepack where package.json
 * pins it (npx.cmd otherwise: npx.ps1 drops the arguments it is given), then the repository's own install-local, which
 * on Windows writes ~\.local\bin\clikcode.cmd. */
export function windowsBuildScript(pinned: boolean, pnpmFallback: string): PowerShellScript {
  return lines(`
$pinned = ${pinned ? '$true' : '$false'}
$fallback = ${psQuote(pnpmFallback)}`, String.raw`
Use-OwnTools
Set-Location (Join-Path $share 'src')
$pm = ''
try { $declared = (Get-Content 'package.json' -Raw | ConvertFrom-Json).packageManager; if ($declared -and $declared.StartsWith('pnpm@')) { $pm = $declared.Substring(5).Split('+')[0] } } catch {}
$hasCorepack = [bool](Get-Command corepack -CommandType Application -ErrorAction SilentlyContinue)
function Pnpm {
  $before = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try {
    if ($pm -and $hasCorepack) { $env:COREPACK_ENABLE_DOWNLOAD_PROMPT = '0'; & corepack pnpm @args }
    else { $version = if ($pm) { $pm } else { $fallback }; & npx.cmd --yes ('pnpm@' + $version) @args }
    $global:gcode = $LASTEXITCODE
  } finally { $ErrorActionPreference = $before }
}
function Must([string]$what) { if ($global:gcode -ne 0) { Stop-Step 1 ($what + ' failed (exit ' + $global:gcode + ')') } }
Pnpm install --frozen-lockfile
if ($global:gcode -ne 0) {
  # esbuild's install step runs its native binary; where that is what failed, install without the step and build with esbuild-wasm (scripts/build.mjs).
  $before = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  & node -e 'require(''esbuild'').transformSync('''')' 2>&1 | Out-Null
  $works = ($LASTEXITCODE -eq 0); $ErrorActionPreference = $before
  if ($works) { Must 'pnpm install' }
  [Console]::Error.WriteLine("esbuild's native binary does not run on this machine: installing without it, to build with esbuild-wasm")
  Pnpm install --frozen-lockfile --ignore-scripts
  Must 'pnpm install --ignore-scripts'
}
if ($pinned) {
  Pnpm run build
  Must 'pnpm run build'
  Pnpm run install-local --force --even-if-behind
} else {
  Pnpm run install-local
}
Must 'pnpm run install-local'
Write-Output 'build=ok'`);
}

/** The installed launcher runs, says its version and `remote-info`, and has built the worker helper (`windows-helper`). */
export function windowsVerifyScript(): PowerShellScript {
  return lines(String.raw`
Use-OwnTools
if (-not (Test-Path $launcher)) { Stop-Step 8 '~\.local\bin\clikcode.cmd is missing' }
$before = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
$version = (& $launcher --version 2>&1 | ForEach-Object { [string]$_ }) -join ' '
if ($LASTEXITCODE -ne 0) { Stop-Step 8 ('clikcode --version failed: ' + (One-Line $version)) }
$info = (& $launcher remote-info 2>&1 | ForEach-Object { [string]$_ }) -join ' '
if ($LASTEXITCODE -ne 0) { Stop-Step 8 ('clikcode remote-info failed: ' + (One-Line $info)) }
# Windows OpenSSH kills what an SSH session started when it ends: the helper that starts session workers outside it is built here, once per version.
$helper = (& $launcher windows-helper 2>&1 | ForEach-Object { [string]$_ }) -join ' '
if ($LASTEXITCODE -ne 0) { Stop-Step 8 ('clikcode windows-helper failed: ' + (One-Line $helper)) }
$ErrorActionPreference = $before
Write-Output ('version=' + $version.Trim())
Write-Output ('info=' + $info.Trim())`);
}

/** The board's bridge on that machine, over this ssh session's stdin and
 * stdout. Kept short and without the prelude: it travels in the command line
 * (cmd.exe's limit is 8191 characters), and runs no runner, so what it
 * prints is the bridge's alone. */
export function windowsBridgeScript(): PowerShellScript {
  return windowsClikcodeScript(`$env:CLIKCODE_IDE_MULTIPLEX = '1'; $env:${WIRE_GZIP_ENV} = '1'`, 'ide-bridge --stdio');
}

/** A vendor's own interactive command on this Windows machine (`clikcode ide-terminal <spec>`), under
 * the `ssh -tt` console the sign-in runs in. `spec` is base64url, so it is safe inside the quotes. */
export function windowsTerminalScript(spec: string): PowerShellScript {
  return windowsClikcodeScript('', `ide-terminal '${spec}'`);
}

/** `clikcode.cmd <args>` as the machine's user would run it: their own PATH, not the SSH session's. */
function windowsClikcodeScript(setup: string, args: string): PowerShellScript {
  return powershell([
    "$ProgressPreference = 'SilentlyContinue'; $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')",
    ...(setup ? [setup] : []),
    `& (Join-Path $env:USERPROFILE '.local\\bin\\clikcode.cmd') ${args}`,
    'exit $LASTEXITCODE',
  ].join('\n'));
}

/** Takes off what ClikCode Remote put there (the Windows form of uninstallScript). */
export function windowsUninstallScript(data: boolean): PowerShellScript {
  return lines(String.raw`
$d = $share
foreach ($name in 'src', 'release', 'deps', 'node', 'git') {
  $path = Join-Path $d $name
  if (Test-Path $path) { try { Remove-Item -Recurse -Force $path } catch { Stop-Step 1 ('could not remove ' + $path + ': ' + (One-Line $_.Exception.Message)) } }
}
if ((Test-Path $launcher) -and ((Get-Content $launcher -Raw) -like ('*' + $d + '*'))) { Remove-Item -Force $launcher }`, data ? String.raw`
$clikcode = Join-Path $env:USERPROFILE '.clikcode'
if (Test-Path $clikcode) { Remove-Item -Recurse -Force $clikcode }` : '', String.raw`
if ((Test-Path $d) -and -not (Get-ChildItem $d -Force)) { Remove-Item -Force $d }
Write-Output 'uninstall=ok'`);
}

/** ClikCode's own Node, removed (it no longer runs, or is too old). */
export function windowsRemoveOwnNodeScript(): PowerShellScript {
  return lines(String.raw`
$own = Join-Path $share 'node'
if (Test-Path $own) { try { Remove-Item -Recurse -Force $own } catch { Stop-Step 1 ('could not remove ' + $own + ': ' + (One-Line $_.Exception.Message)) } }
Write-Output 'removed=ok'`);
}
