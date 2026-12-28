// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* A private OpenSSH server on a localhost port with a throwaway user. Linux, run as root. */
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const run = (cmd, args, options) => execFileSync(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], ...options }).toString();

const freePort = () => new Promise((resolve) => {
  const server = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

async function startSshd() {
  if (process.getuid() !== 0) throw new Error('The sshd tests must run as root');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dermaga-sshd-'));
  fs.chmodSync(dir, 0o755);
  const user = `dt${crypto.randomBytes(4).toString('hex')}`;
  const password = `Pw-${crypto.randomBytes(9).toString('base64url')}`;
  const passphrase = 'key phrase 1';
  const home = path.join(dir, 'home');
  run('useradd', ['-m', '-d', home, '-s', '/bin/bash', user]);
  run('chpasswd', [], { input: `${user}:${password}\n` });
  const uid = Number(run('id', ['-u', user]));
  const gid = Number(run('id', ['-g', user]));
  fs.appendFileSync(path.join(home, '.bashrc'), '\nexport LANG=C.UTF-8 LC_ALL=C.UTF-8\nPS1="\\$ "\n');

  const keygen = (file, type, phrase = '') => run('ssh-keygen', ['-q', '-t', type, '-N', phrase, '-f', file]);
  keygen(path.join(dir, 'host_ed25519'), 'ed25519');
  keygen(path.join(dir, 'host_other'), 'ed25519');
  keygen(path.join(dir, 'client_key'), 'ed25519');
  keygen(path.join(dir, 'client_key_locked'), 'rsa', passphrase);
  const authorized = path.join(dir, 'authorized_keys');
  fs.writeFileSync(authorized, fs.readFileSync(path.join(dir, 'client_key.pub')) + fs.readFileSync(path.join(dir, 'client_key_locked.pub')).toString(), { mode: 0o644 });
  fs.mkdirSync('/run/sshd', { recursive: true });

  const port = await freePort();
  let child = null;
  let log = '';
  async function start({ hostKey = 'host_ed25519', kbdOnly = false, forceSftp = false } = {}) {
    const config = path.join(dir, 'sshd_config');
    fs.writeFileSync(config, [
      `Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${path.join(dir, hostKey)}`, `PidFile ${path.join(dir, 'sshd.pid')}`,
      `AuthorizedKeysFile ${authorized}`, `AllowUsers ${user}`, 'PubkeyAuthentication yes',
      `PasswordAuthentication ${kbdOnly ? 'no' : 'yes'}`, `KbdInteractiveAuthentication ${kbdOnly ? 'yes' : 'no'}`, `UsePAM ${kbdOnly ? 'yes' : 'no'}`,
      'StrictModes no', 'PrintMotd no', 'MaxStartups 100', 'Subsystem sftp /usr/lib/openssh/sftp-server',
      ...(forceSftp ? ['ForceCommand internal-sftp'] : []), '',
    ].join('\n'));
    child = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', config], { stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', (d) => { log += d; });
    for (let i = 0; i < 100; i++) {
      const up = await new Promise((r) => {
        const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); }).on('error', () => r(false));
      });
      if (up) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`sshd did not start: ${log}`);
  }
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const gone = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    await gone;
  }
  async function destroy() {
    await stop();
    /* Only processes of the throwaway user. */
    try { run('pkill', ['-KILL', '-u', user]); } catch { /* none left */ }
    await new Promise((r) => setTimeout(r, 300));
    try { run('userdel', ['-f', user]); } catch (e) { process.stderr.write(`userdel: ${e.message}\n`); }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  await start();

  return {
    dir, home, user, password, passphrase, port, uid, gid,
    key: path.join(dir, 'client_key'),
    lockedKey: path.join(dir, 'client_key_locked'),
    restart: async (options) => { await stop(); await start(options); },
    destroy,
    own: (p) => run('chown', ['-R', '-h', `${uid}:${gid}`, p]),
    log: () => log,
  };
}

module.exports = { startSshd };
