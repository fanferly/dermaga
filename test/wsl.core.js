// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Section 12 of the design: WSL connections, against the stand-in in test/wsl.js. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { makeWsl } = require('./wsl');
const { createWsl, decode, loader, systemWsl, CONNECT_SCRIPT, INSTALL_SCRIPT } = require('../src/core/wsl');
const { Session } = require('../src/core/session');
const { TransferQueue } = require('../src/core/transfers');
const { createStore, cleanServer } = require('../src/core/store');
const { createHostKeys } = require('../src/core/hostkeys');
const { createSecrets } = require('../src/core/secrets');
const { sameTarget } = require('../src/core/edit');
const exchange = require('../src/core/exchange');
const importers = require('../src/core/importers');
const files = require('../src/core/files');
const remoteops = require('../src/core/remoteops');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, timeout = 20000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(20);
  }
}
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

/* These need Linux: an OpenSSH server, root, or Unix links. Elsewhere they are reported as skipped. */
const LINUX = process.platform === 'win32' && 'needs Linux';
test('WSL: connection records are validated, exported, imported and told apart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dermaga-wsl-store-'));
  try {
    const store = createStore(dir);
    const saved = store.saveServer({ kind: 'wsl', distro: 'Ubuntu-24.04', username: 'me', host: 'ignored', port: 9, auth: 'key' });
    assert.deepStrictEqual(Object.keys(saved).sort(), ['distro', 'folderId', 'id', 'kind', 'name', 'note', 'startDir', 'username']);
    assert.strictEqual(saved.name, 'Ubuntu-24.04');
    for (const distro of ['', '-d', '--exec', 'a\nb', 'a"b', 'a;b', 'a$(x)', 'x'.repeat(101)]) {
      assert.throws(() => cleanServer({ kind: 'wsl', distro }), /Distribution/, JSON.stringify(distro));
    }
    for (const username of ['-u', 'a b', 'a*', '!a', 'a@b', "a'b"]) assert.throws(() => cleanServer({ kind: 'wsl', distro: 'D', username }), /User name/, username);
    assert.throws(() => cleanServer({ kind: 'telnet', host: 'h' }), /connection type/);
    assert.throws(() => store.saveServer({ id: saved.id, host: 'h' }), /cannot be changed/);

    /* A file written before there was a kind keeps working as it is. */
    fs.writeFileSync(path.join(dir, 'servers.json'), JSON.stringify({ version: 1, folders: [], servers: [{ id: 'old', name: 'Old', host: 'old.example', port: 22, username: 'u', auth: 'ask' }] }));
    const old = createStore(dir);
    assert.strictEqual(old.getServer('old').kind, undefined);
    assert.strictEqual(old.saveServer({ ...old.getServer('old'), note: 'n' }).kind, undefined);
    old.saveServer({ kind: 'wsl', distro: 'Debian', username: 'me' });

    const text = await exchange.buildExport(old.list());
    const parsed = exchange.parseExchange(text);
    assert.deepStrictEqual(parsed.items.map((i) => [i.kind, i.distro]), [[undefined, undefined], ['wsl', 'Debian']]);
    const file = JSON.parse(text);
    file.servers.push({ name: 'bad', kind: 'wsl', distro: '--exec' }, { name: 'bad2', kind: 'serial', host: 'h' }, { name: 'bad3', kind: 'wsl' });
    assert.strictEqual(exchange.parseExchange(JSON.stringify(file)).skipped, 3);
    const marked = importers.markDuplicates(parsed.items, old.list().servers);
    assert.deepStrictEqual(marked.map((i) => i.duplicate), [true, true]);
    const fresh = importers.markDuplicates([{ kind: 'wsl', distro: 'Debian', username: '' }, { kind: 'wsl', distro: 'Debian', username: 'other' }, { kind: 'wsl', distro: 'Arch', username: 'me' }], old.list().servers);
    assert.deepStrictEqual(fresh.map((i) => i.duplicate), [true, false, false]);
    assert.deepStrictEqual(exchange.collectSecrets(old.list().servers, createSecrets(path.join(dir, 's.json'), {
      isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s), decryptString: String,
    })), {});

    assert.ok(sameTarget({ kind: 'wsl', distro: 'D', username: 'u' }, { kind: 'wsl', distro: 'D', username: 'u', serverId: 'x' }));
    for (const other of [{ kind: 'wsl', distro: 'E', username: 'u' }, { kind: 'wsl', distro: 'D', username: 'v' }, { host: 'D', port: 22, username: 'u' }]) {
      assert.ok(!sameTarget({ kind: 'wsl', distro: 'D', username: 'u' }, other), JSON.stringify(other));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WSL: the loader has nothing for Windows or wsl.exe to mangle; output decoding', () => {
  for (const script of [CONNECT_SCRIPT, INSTALL_SCRIPT]) {
    const line = loader(script);
    assert.ok(!/["'\\\n\r%^&<>]/.test(line), line.slice(0, 80));
    assert.ok(line.length < 16000, `${line.length}`);
  }
  assert.strictEqual(decode(Buffer.from('\uFEFFUbuntu\r\nDébian\r\n', 'utf16le')), 'Ubuntu\nDébian\n');
  assert.strictEqual(decode(Buffer.from('plain ü\n')), 'plain ü\n');
  assert.match(systemWsl(), /System32[\\/]wsl\.exe$/);
});

test('WSL', { timeout: 180000, skip: LINUX }, async (t) => {
  const fake = makeWsl();
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'dermaga-wsl-data-'));
  const wsl = createWsl({ exe: fake.exe, startTimeout: 20000 });
  const hostkeys = createHostKeys(path.join(data, 'known_hosts.json'));
  const sessions = [];
  t.after(() => {
    for (const s of sessions) s.close();
    fake.destroy();
    fs.rmSync(data, { recursive: true, force: true });
  });
  const make = (server = {}, answers = {}, transport = wsl) => {
    const asked = [];
    const out = { asked, text: '', statuses: [] };
    out.session = new Session({
      server: { id: 'w', kind: 'wsl', name: 'Ubuntu', distro: 'Ubuntu', username: fake.user, startDir: '', ...server },
      hostkeys,
      secrets: { get: () => null, set: () => false, available: () => false },
      wsl: transport,
      prompt: async (kind, d) => { asked.push({ kind, data: d }); return answers[kind] ?? null; },
    });
    out.session.on('data', (d) => { out.text += d; out.session.ack(d.length); });
    out.session.on('status', (status, message) => out.statuses.push([status, message]));
    sessions.push(out.session);
    return out;
  };
  /* A failed subtest must not leave its connections to fail the next ones. */
  t.afterEach(() => { for (const s of sessions.splice(0)) s.close(); });
  const connect = async (c) => {
    await c.session.connect();
    assert.strictEqual(c.session.status, 'connected', JSON.stringify(c.statuses));
    return c;
  };
  const fails = async (c, pattern, status = 'error') => {
    await c.session.connect();
    assert.deepStrictEqual(c.statuses.at(-1)[0], status, JSON.stringify(c.statuses));
    assert.match(c.statuses.at(-1)[1], pattern);
  };
  const shellSays = async (c, command, pattern) => {
    c.text = '';
    c.session.write(`${command}\r`);
    await until(() => pattern.test(c.text), `${pattern} after ${command}: ${c.text}`);
    return c.text.match(pattern);
  };
  const clean = async () => {
    await until(() => !fake.folders().length && !fake.processes().length, `cleanup: ${fake.folders()} ${fake.processes()}`, 15000);
  };

  await t.test('distribution list: UTF-16LE, Docker left out, non-ASCII names, default user', async () => {
    fake.reset();
    fake.set([{ name: 'Ubuntu' }, { name: 'docker-desktop' }, { name: 'docker-desktop-data' }, { name: 'Débian test', user: 'other_user' }]);
    assert.deepStrictEqual(await wsl.list(), { distros: ['Ubuntu', 'Débian test'], skipped: 2 });
    assert.strictEqual(await wsl.defaultUser('Ubuntu'), fake.user);
    assert.strictEqual(await wsl.defaultUser('Débian test'), 'other_user');
    assert.strictEqual(await wsl.running('Ubuntu'), true);
    fake.stopped('Ubuntu');
    assert.strictEqual(await wsl.running('Ubuntu'), false);
  });

  await t.test('shell, environment, files, transfers, Follow and server-side copy and move', async () => {
    fake.reset();
    fake.flag('warning');
    const sshdConfig = sha('/etc/ssh/sshd_config');
    const c = await connect(make());
    const [folder, ...more] = fake.folders();
    assert.ok(folder && !more.length, `${fake.folders()}`);
    const st = fs.statSync(`/run/${folder}`);
    assert.deepStrictEqual([st.uid, st.mode & 0o777], [0, 0o755]);
    assert.strictEqual(fs.statSync(`/run/${folder}/host_key`).mode & 0o777, 0o600);
    const config = fs.readFileSync(`/run/${folder}/config`, 'utf8');
    for (const line of ['UsePAM yes', 'StrictModes yes', `AllowUsers ${fake.user}`, 'PermitRootLogin no', 'AuthenticationMethods publickey', 'PasswordAuthentication no']) {
      assert.ok(config.split('\n').includes(line), line);
    }
    assert.ok(!/^(Port|ListenAddress|Include|Match)\b/m.test(config));

    await shellSays(c, 'echo "U=$(id -un) H=$PWD="', new RegExp(`U=${fake.user} H=${fake.home}=`));
    await shellSays(c, 'echo "P=$PATH="', /P=.*\/mnt\/c\/Program Files \(x86\)\/Example Tool\/bin:.*Microsoft VS Code\/bin.*=\r/);
    await shellSays(c, 'echo "D=$WSL_DISTRO_NAME I=$WSL_INTEROP="', /D=Ubuntu I=\/run\/WSL\/42_interop=/);
    /* pam_motd has shown the welcome text; scripts in /etc/profile.d must not repeat it. */
    await shellSays(c, 'echo "M=$MOTD_SHOWN="', /M=pam=/);
    c.session.resize(101, 31);
    await sleep(200);
    await shellSays(c, 'echo "S=$(stty size)="', /S=31 101=/);

    const sftp = await c.session.sftp();
    assert.strictEqual(await files.resolveDir(sftp, '.'), fake.home);
    const local = path.join(data, 'up');
    fs.mkdirSync(local);
    fs.writeFileSync(path.join(local, "quote's ü.bin"), crypto.randomBytes(3 * 1024 * 1024));
    const queue = new TransferQueue(() => c.session.sftp());
    await queue.addUploads([path.join(local, "quote's ü.bin")], fake.home, async () => null);
    await until(() => !queue.busy(), 'upload');
    const uploaded = path.join(fake.home, "quote's ü.bin");
    assert.strictEqual(sha(uploaded), sha(path.join(local, "quote's ü.bin")));
    assert.strictEqual(fs.statSync(uploaded).uid, fake.uid);
    const down = path.join(data, 'down');
    fs.mkdirSync(down);
    await queue.addDownloads(fake.home, ["quote's ü.bin"], down, async () => null);
    await until(() => !queue.busy(), 'download');
    assert.strictEqual(sha(path.join(down, "quote's ü.bin")), sha(uploaded));

    assert.deepStrictEqual(await c.session.terminalCwd(), { supported: true, path: fake.home });
    await shellSays(c, 'mkdir -p "a b" sub && cd "a b" && echo M=$((1+1))', /M=2/);
    assert.deepStrictEqual(await c.session.terminalCwd(), { supported: true, path: `${fake.home}/a b` });

    assert.strictEqual(await c.session.canExec(), true);
    const ctx = { sftp, exec: (cmd, signal) => c.session.exec(cmd, signal), canExec: () => c.session.canExec(), ask: async () => null, progress() {}, blocked() {} };
    const copied = await remoteops.duplicate(ctx, fake.home, ["quote's ü.bin"], `${fake.home}/copy.bin`);
    assert.strictEqual(copied.done, 1, JSON.stringify(copied));
    assert.strictEqual(sha(`${fake.home}/copy.bin`), sha(uploaded));
    const moved = await remoteops.move(ctx, fake.home, ['copy.bin'], `${fake.home}/sub`);
    assert.strictEqual(moved.done, 1, JSON.stringify(moved));
    assert.ok(fs.existsSync(`${fake.home}/sub/copy.bin`));

    assert.strictEqual(sha('/etc/ssh/sshd_config'), sshdConfig);
    assert.ok(!fs.existsSync(path.join(fake.home, '.ssh')));
    assert.ok(!fs.existsSync(path.join(data, 'known_hosts.json')), 'nothing is remembered');
    assert.deepStrictEqual(c.asked, []);
    assert.ok(!fake.log().includes('PRIVATE'));
    c.session.close();
    await clean();
  });

  await t.test('each connection has its own keys; reconnect; typing exit ends it', async () => {
    fake.reset();
    const keys = [];
    const spy = { ...wsl, open: (o) => { keys.push(o.publicKey); return wsl.open(o); } };
    const c = await connect(make({}, {}, spy));
    await shellSays(c, 'echo A=$((2+2))', /A=4/);
    c.session.write('exit\r');
    await until(() => c.session.status === 'closed', 'closed');
    assert.match(c.statuses.at(-1)[1], /Session ended \(exit 0\)/);
    await clean();
    await connect(c);
    await shellSays(c, 'echo B=$((3+3))', /B=6/);
    assert.strictEqual(new Set(keys).size, 2);
    c.session.close();
    await clean();
  });

  await t.test('two tabs at once; closing one leaves the other; closing while starting', async () => {
    fake.reset();
    const a = await connect(make());
    const b = await connect(make());
    assert.strictEqual(fake.folders().length, 2);
    a.session.close();
    await until(() => fake.folders().length === 1, 'one folder');
    await shellSays(b, 'echo C=$((4+4))', /C=8/);
    b.session.close();
    await clean();
    for (const delay of [0, 30, 120]) {
      const c = make();
      const connecting = c.session.connect();
      await sleep(delay);
      c.session.close();
      await connecting;
      assert.strictEqual(c.session.status, 'closed', `${delay}`);
      await clean();
    }
  });

  await t.test('root as the chosen user', async () => {
    fake.reset();
    const c = await connect(make({ username: 'root' }));
    assert.match(fs.readFileSync(`/run/${fake.folders()[0]}/config`, 'utf8'), /^PermitRootLogin prohibit-password$/m);
    await shellSays(c, 'unset HISTFILE; echo "R=$(id -u)="', /R=0=/);
    c.session.close();
    await clean();
  });

  await t.test('empty user name takes the default user of the distribution', async () => {
    fake.reset();
    const c = await connect(make({ username: '' }));
    assert.strictEqual(c.session.username, fake.user);
    c.session.close();
    await clean();
  });

  await t.test('clear messages: no distribution, no WSL, unknown user, distribution will not start', async () => {
    fake.reset();
    await fails(make({ distro: 'Gone' }), /The WSL distribution "Gone" no longer exists\./);
    await fails(make({ distro: 'Gone', username: '' }), /"Gone" no longer exists/);
    await fails(make({ username: 'nobody_here' }), /user "nobody_here" does not exist/);
    fake.flag('broken');
    await fails(make(), /Could not start the WSL distribution "Ubuntu"\. The Windows Subsystem for Linux instance has terminated\./);
    fake.flag('broken', false);
    fake.flag('not-installed');
    await fails(make(), /WSL is not installed|not installed\. Install it with/);
    await assert.rejects(wsl.list(), /Could not list the WSL distributions\. Windows Subsystem for Linux is not installed/);
    const absent = createWsl({ exe: path.join(data, 'no-wsl.exe') });
    await assert.rejects(absent.list(), /WSL is not installed on this computer/);
    await fails(make({}, {}, absent), /WSL is not installed on this computer/);
    await fails(make({}, {}, null), /only work on Windows/);
    await clean();
  });

  await t.test('a distribution that stops during a session is named', async () => {
    fake.reset();
    const c = await connect(make());
    fake.stopped('Ubuntu');
    execFileSync('pkill', ['-KILL', '-f', `sshd: ${fake.user}`]);
    await until(() => /stopped/.test(c.statuses.at(-1)[1]), JSON.stringify(c.statuses));
    assert.strictEqual(c.statuses.at(-1)[1], 'The WSL distribution "Ubuntu" stopped. Press Reconnect to start it again.');
    await clean();
  });

  await t.test('an old sshd without SetEnv still connects', async () => {
    fake.reset();
    const sshd = path.join(fake.dir, 'sshd/Ubuntu/sshd');
    fs.rmSync(sshd);
    fs.writeFileSync(sshd, '#!/bin/sh\nif [ "$1" = -t ] && grep -q "^SetEnv" "$3"; then exit 255; fi\nexec /usr/sbin/sshd "$@"\n', { mode: 0o755 });
    const c = await connect(make());
    assert.ok(!/SetEnv/.test(fs.readFileSync(`/run/${fake.folders()[0]}/config`, 'utf8')));
    await shellSays(c, 'echo O=$((8+8))', /O=16/);
    c.session.close();
    await clean();
  });

  await t.test('a host key other than the one the script made is refused', async () => {
    fake.reset();
    fake.flag('tamper');
    await fails(make(), /host key does not match/);
    assert.ok(!fs.existsSync(path.join(data, 'known_hosts.json')));
    await clean();
  });

  await t.test('folders of killed sessions are removed, those of live ones kept', async () => {
    fake.reset();
    const born = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8').split(') ')[1].split(' ')[19];
    const dead = '/run/dermaga.3999999.1.abcdefgh';
    const reused = `/run/dermaga.${process.pid}.1.abcdefgh`;
    const live = `/run/dermaga.${process.pid}.${born}.abcdefgh`;
    const other = '/run/dermaga.notours';
    for (const d of [dead, reused, live, other]) fs.mkdirSync(d);
    try {
      const c = await connect(make());
      assert.deepStrictEqual([dead, reused, live, other].map((d) => fs.existsSync(d)), [false, false, true, true]);
      /* Killed without a chance to clean up: the next connection does it. */
      const [own] = fake.folders().filter((n) => !live.endsWith(n) && !other.endsWith(n));
      execFileSync('kill', ['-KILL', own.split('.')[1]]);
      execFileSync('pkill', ['-KILL', '-f', `sshd: ${fake.user}`]);
      await until(() => c.session.status === 'closed', 'closed');
      assert.ok(fs.existsSync(`/run/${own}`));
      const next = await connect(make());
      assert.ok(!fs.existsSync(`/run/${own}`));
      next.session.close();
    } finally {
      for (const d of [dead, reused, live, other]) fs.rmSync(d, { recursive: true, force: true });
    }
    await clean();
  });

  await t.test('openssh-server missing, declined: nothing is run', async () => {
    fake.reset();
    fake.set([{ name: 'Ubuntu', sshd: false }]);
    const c = make({}, { 'wsl-install': false });
    await fails(c, /openssh-server is not installed in "Ubuntu"\. Nothing was changed\./, 'closed');
    assert.deepStrictEqual(c.asked.map((a) => [a.kind, a.data.distro]), [['wsl-install', 'Ubuntu']]);
    assert.strictEqual(fake.calls(), '');
    await fails(make({}, {}), /Nothing was changed/, 'closed');
    assert.strictEqual(fake.calls(), '');
    await clean();
  });

  await t.test('openssh-server missing, accepted: installed, new service switched off, connected', async () => {
    for (const systemd of [true, false]) {
      fake.reset();
      fake.set([{ name: 'Ubuntu', sshd: false }]);
      fake.flag('systemd', systemd);
      const c = await connect(make({}, { 'wsl-install': true }));
      assert.match(c.text, /Installing openssh-server in Ubuntu[\s\S]*Setting up openssh-server[\s\S]*openssh-server is installed\./);
      assert.ok(!c.text.includes('DERMAGA-') && !c.text.includes('Warning'));
      assert.ok(c.statuses.some(([s, m]) => s === 'connecting' && m === 'Installing openssh-server in Ubuntu…'));
      const calls = fake.calls();
      assert.match(calls, /^apt-get .*install openssh-server frontend=noninteractive$/m);
      if (systemd) assert.match(calls, /systemctl disable --now ssh\.socket\nsystemctl disable --now ssh\.service/);
      else assert.match(calls, /service ssh stop\nupdate-rc\.d ssh disable/);
      assert.ok(!fs.readdirSync('/run').some((n) => n.startsWith('dermaga-install')));
      await shellSays(c, 'echo E=$((5+5))', /E=10/);
      c.session.close();
      await clean();
    }
  });

  await t.test('a service that stays on is reported; one that was there before is left alone', async () => {
    fake.reset();
    fake.set([{ name: 'Ubuntu', sshd: false }]);
    fake.flag('systemd');
    fake.flag('stays-on');
    const c = await connect(make({}, { 'wsl-install': true }));
    assert.match(c.text, /Warning: the new ssh service could not be switched off/);
    c.session.close();
    await clean();
    fake.reset();
    await wsl.install('Ubuntu', () => {}).done;
    assert.match(fake.calls(), /install openssh-server/);
    assert.ok(!/systemctl|service|update-rc/.test(fake.calls()), fake.calls());
  });

  await t.test('failed installation: clear message, the half-added service still switched off', async () => {
    fake.reset();
    fake.set([{ name: 'Ubuntu', sshd: false }]);
    fake.apt('fail');
    const c = make({}, { 'wsl-install': true });
    await fails(c, /^Installing openssh-server failed \(code 100\)\. E: Unable to locate package openssh-server$/);
    fake.flag('warning');
    await fails(make({}, { 'wsl-install': true }), /^Installing openssh-server failed \(code 100\)\. E: Unable to locate package openssh-server$/);
    fake.flag('warning', false);
    assert.match(c.text, /E: Unable to locate package/);
    assert.match(fake.calls(), /update frontend[\s\S]*service ssh stop/);
    await clean();
  });

  await t.test('one installation for two tabs; a closed tab does not cut it off', async () => {
    fake.reset();
    fake.set([{ name: 'Ubuntu', sshd: false }]);
    fake.apt('slow');
    const a = make({}, { 'wsl-install': true });
    const b = make({}, { 'wsl-install': true });
    const both = [a.session.connect(), b.session.connect()];
    await until(() => /Reading package lists/.test(a.text) && /Reading/.test(b.text), 'output');
    a.session.close();
    await Promise.all(both);
    assert.strictEqual(a.session.status, 'closed');
    assert.strictEqual(b.session.status, 'connected', JSON.stringify(b.statuses));
    assert.strictEqual(fake.calls().match(/install openssh-server/g).length, 1);
    b.session.close();
    await clean();
  });

  await t.test('other distributions are only told the package name; no apt-get is said plainly', async () => {
    for (const [osRelease, name] of [['ID=fedora\n', 'openssh-server'], ['ID=arch\n', 'openssh'], ['ID=alpine\n', 'openssh-server']]) {
      fake.reset();
      fake.set([{ name: 'Ubuntu', sshd: false, os: osRelease }]);
      const c = make({}, { 'wsl-install': true });
      await fails(c, new RegExp(`Install the package "${name}" with the distribution's package manager`));
      assert.deepStrictEqual(c.asked, []);
      assert.strictEqual(fake.calls(), '');
    }
    await clean();
  });
});
