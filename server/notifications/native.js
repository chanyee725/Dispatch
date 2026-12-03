// The only child processes here are desktop notification commands. The agent CLI allowlist is separate.
import { spawn } from 'node:child_process';
import { release as osRelease } from 'node:os';

const APPLESCRIPT = `on run argv
  display notification (item 2 of argv) with title (item 1 of argv)
end run`;

const POWERSHELL = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
$data = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]
$null = [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime]
$null = [Windows.UI.Notifications.ToastTemplateType, Windows.UI.Notifications, ContentType=WindowsRuntime]
$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$text = $xml.GetElementsByTagName('text')
$null = $text.Item(0).AppendChild($xml.CreateTextNode($data.title))
$null = $text.Item(1).AppendChild($xml.CreateTextNode($data.body))
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
$app = Get-StartApps | Where-Object { $_.AppID -in @(
  'Microsoft.Windows.PowerShell',
  '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
) } | Select-Object -First 1
if (!$app) { throw 'Windows PowerShell shortcut unavailable' }
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app.AppID)
if ($notifier.Setting -ne 'Enabled') { throw 'Desktop notifications unavailable' }
$notifier.Show($toast)
`, 'utf16le').toString('base64');

function runNotification(file, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      shell: false, windowsHide: true, stdio: [input === undefined ? 'ignore' : 'pipe', 'ignore', 'ignore'],
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(Object.assign(new Error('Desktop notification timed out'), { code: 'ETIMEDOUT' }));
    }, 5_000);
    timer.unref();
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error('Desktop notification failed'));
    });
    child.stdin?.on('error', () => {}); // A failed launch can close stdin before consuming the message.
    child.stdin?.end(input);
  });
}

export function createNativeNotifier({ platform = process.platform, release = osRelease(), run = runNotification } = {}) {
  const wsl = platform === 'linux' && /microsoft|wsl/i.test(release);
  return async (title, body) => {
    if (platform === 'win32' || wsl) {
      try {
        const input = Buffer.from(JSON.stringify({ title, body }), 'utf8').toString('base64');
        await run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', POWERSHELL], input);
        return true;
      } catch (error) {
        // A timed-out Windows process may already have shown the toast.
        if (!wsl || error?.code === 'ETIMEDOUT') return false;
      }
    }
    try {
      if (platform === 'linux') await run('notify-send', ['--app-name=Dispatch', '--', title, body]);
      else if (platform === 'darwin') await run('osascript', ['-e', APPLESCRIPT, '--', title, body]);
      else return false;
      return true;
    } catch {
      return false;
    }
  };
}
