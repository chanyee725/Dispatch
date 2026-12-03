import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNativeNotifier } from '../../server/notifications/native.js';

const title = '-n " ` $() 한글';
const body = '--help <>&\n$variable';

function sample(platform, release = '', fail = () => false) {
  const calls = [];
  const send = createNativeNotifier({
    platform, release,
    run: async (...args) => {
      calls.push(args);
      const failure = fail(args[0]);
      if (failure) throw Object.assign(new Error(), { code: failure === true ? 'ENOENT' : failure });
    },
  });
  return { calls, deliver: () => send(title, body) };
}

test('Linux and macOS pass all display text after the option terminator', async () => {
  const linux = sample('linux');
  assert.equal(await linux.deliver(), true);
  assert.deepEqual(linux.calls, [['notify-send', ['--app-name=Dispatch', '--', title, body]]]);
  const mac = sample('darwin');
  assert.equal(await mac.deliver(), true);
  const [[file, args]] = mac.calls;
  assert.equal(file, 'osascript');
  assert.deepEqual(args.slice(-3), ['--', title, body]);
  assert.match(args[1], /on run argv/);
  assert.ok(!args[1].includes(title) && !args[1].includes(body));
});

test('Windows and WSL run one fixed PowerShell program and send text only on stdin', async () => {
  const windows = sample('win32');
  const wsl = sample('linux', '5.15.167.4-microsoft-standard-WSL2');
  for (const host of [windows, wsl]) assert.equal(await host.deliver(), true);
  assert.deepEqual(windows.calls, wsl.calls);
  const [[file, args, input]] = windows.calls;
  assert.equal(file, 'powershell.exe');
  assert.deepEqual(args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
  const code = Buffer.from(args.at(-1), 'base64').toString('utf16le');
  assert.ok(!code.includes(title) && !code.includes(body));
  assert.match(code, /CreateTextNode/);
  assert.deepEqual(JSON.parse(Buffer.from(input, 'base64').toString()), { title, body });
});

test('Windows uses the exact PowerShell shortcut AppID', async () => {
  const windows = sample('win32');
  assert.equal(await windows.deliver(), true);
  const [[, args]] = windows.calls;
  const code = Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
  const shortcutAppId = code.match(/'([^'\r\n]+powershell\.exe)'/)?.[1];
  assert.equal(shortcutAppId, String.raw`{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe`);
});

test('WSL falls back to Linux when Windows is unavailable, and other failures are quiet', async () => {
  const wsl = sample('linux', '5.15.167.4-microsoft-standard-WSL2', (cmd) => cmd === 'powershell.exe');
  assert.equal(await wsl.deliver(), true);
  assert.deepEqual(wsl.calls.map(([cmd]) => cmd), ['powershell.exe', 'notify-send']);
  for (const host of [sample('linux', '', () => true), sample('darwin', '', () => true), sample('win32', '', () => true)]) {
    assert.equal(await host.deliver(), false);
    assert.equal(host.calls.length, 1);
  }
  const unknown = sample('freebsd');
  assert.equal(await unknown.deliver(), false);
  assert.deepEqual(unknown.calls, []);
});

test('a timed-out WSL toast does not run a second notifier after possible display', async () => {
  const wsl = sample('linux', 'microsoft-standard-WSL2', () => 'ETIMEDOUT');
  assert.equal(await wsl.deliver(), false);
  assert.deepEqual(wsl.calls.map(([cmd]) => cmd), ['powershell.exe']);
});
