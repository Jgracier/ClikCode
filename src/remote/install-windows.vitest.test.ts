import { describe, expect, it } from 'vitest';
import { bridgeScript, nodeSource, parseProbe, remoteTerminalScript } from './install.js';
import {
  MINGIT, windowsBridgeScript, windowsBuildScript, windowsGitInstallScript, windowsNodeInstallScript, windowsProbeScript,
  windowsSourceScript, windowsUninstallScript, windowsVerifyScript,
} from './install-windows.js';
import { isPowerShell } from './shell.js';

const windowsProbe = (arch: string, winBuild: string) => parseProbe(`os=Windows\r\narch=${arch}\r\nhome=C:\\Users\\u\r\nwinBuild=${winBuild}\r\nprobe=ok\r\n`)!;

describe('the Windows probe', () => {
  it('is read from CRLF output, with the build number', () => {
    expect(windowsProbe('AMD64', '19045')).toMatchObject({ os: 'Windows', arch: 'AMD64', winBuild: '19045', home: 'C:\\Users\\u' });
  });
  it('picks nodejs.org win-x64 / win-arm64, and refuses a Windows older than 10', () => {
    expect(nodeSource(windowsProbe('AMD64', '19045'), 'pc')).toEqual({ kind: 'nodejs', line: 'latest-v24.x', os: 'win', arch: 'x64' });
    expect(nodeSource(windowsProbe('ARM64', '22631'), 'pc')).toMatchObject({ kind: 'nodejs', os: 'win', arch: 'arm64' });
    expect(nodeSource(windowsProbe('AMD64', '9600'), 'pc')).toMatchObject({ kind: 'refused', message: expect.stringMatching(/Windows 10 or newer/) });
    expect(nodeSource(windowsProbe('x86', '19045'), 'pc')).toMatchObject({ kind: 'refused' });
  });
});

describe('the Windows scripts', () => {
  it('are all PowerShell, and quote what they were given', () => {
    const scripts = [
      windowsProbeScript(), windowsVerifyScript(), windowsUninstallScript(true), windowsBridgeScript(),
      windowsNodeInstallScript({ mirror: 'https://m.test/dist', line: 'latest-v24.x', arch: 'x64' }),
      windowsGitInstallScript('x64'), windowsSourceScript("https://x.test/it's.git", 'abc1234'), windowsBuildScript(true, '10'),
    ];
    for (const script of scripts) expect(isPowerShell(script)).toBe(true);
    const source = windowsSourceScript("https://x.test/it's.git", 'abc1234');
    expect(isPowerShell(source) && source.powershell).toContain("$url = 'https://x.test/it''s.git'");
  });
  it('re-point a clone of the old repository at the new one, and only that repository', () => {
    const moved = windowsSourceScript('https://new.test/c.git', undefined, 'https://old.test/C.git');
    expect(isPowerShell(moved) && moved.powershell).toContain("$legacy = 'https://old.test/C.git'");
    expect(isPowerShell(moved) && moved.powershell).toMatch(/if \(\$legacy -and \$origin -eq \$legacy -and \$url -ne \$legacy\) \{ G remote set-url origin \$url/);
    expect(isPowerShell(moved) && moved.powershell).toContain("if ($origin -ne $url) { Stop-Step 5 ('not-ours ' + $origin) }");
  });
  it('end a step with throw clik-exit, never exit (the runner must say how it ended)', () => {
    for (const script of [windowsProbeScript(), windowsSourceScript('u'), windowsBuildScript(false, '10'), windowsVerifyScript()]) {
      expect(isPowerShell(script) && /^\s*exit\b/m.test(script.powershell)).toBe(false);
    }
  });
  it('pin MinGit by SHA-256 and by release', () => {
    for (const build of Object.values(MINGIT)) expect(build.sha256).toMatch(/^[0-9a-f]{64}$/);
    const script = windowsGitInstallScript('arm64');
    expect(isPowerShell(script) && script.powershell).toContain(MINGIT.arm64.sha256);
    expect(isPowerShell(script) && script.powershell).toContain('v2.56.1.windows.2/MinGit-2.56.1.2-arm64.zip');
  });
  it('the bridge fits a command line (cmd.exe stops at 8191 characters)', () => {
    const script = bridgeScript('windows');
    expect(isPowerShell(script) && script.powershell.length < 1000).toBe(true);
    expect(isPowerShell(bridgeScript('linux'))).toBe(false);
  });
  it('a vendor sign-in terminal on Windows runs the machine\'s own clikcode.cmd, and fits a command line', () => {
    const script = remoteTerminalScript('abc_DEF-123', 'windows');
    expect(isPowerShell(script) && script.powershell).toContain("clikcode.cmd') ide-terminal 'abc_DEF-123'");
    expect(isPowerShell(script) && script.powershell).toContain("GetEnvironmentVariable('Path', 'User')");
    expect(isPowerShell(script) && script.powershell.length < 1000).toBe(true);
    expect(isPowerShell(remoteTerminalScript('abc', 'linux'))).toBe(false);
  });
});
