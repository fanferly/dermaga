// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Section 18: looking for updates and the startup times. No test here goes to the internet. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const updates = require('../src/core/updates');
const startup = require('../src/core/startup');

const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dermaga-up-')); made.push(d); return d; };
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');

/* A stand-in for GitHub on 127.0.0.1. `routes` maps a path to (req, res). */
async function fake(t, { setup = Buffer.from('installer '.repeat(5000)), version = '0.5.0', edit = () => {} } = {}) {
  const asked = [];
  const routes = {};
  const server = http.createServer((req, res) => {
    asked.push(req.url);
    const route = routes[req.url.split('?')[0]];
    if (route) return route(req, res);
    res.writeHead(404);
    return res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const name = `Dermaga-Setup-${version}.exe`;
  const sums = `${sha(setup)}  ${name}\n${'0'.repeat(64)}  Dermaga-${version}-win-x64.zip\n`;
  const asset = (file, size) => ({ name: file, size, browser_download_url: `${base}/download/dermaga-v${version}/${file}` });
  const release = { tag_name: `dermaga-v${version}`, draft: false, prerelease: true, body: 'What is new', assets: [asset(name, setup.length), asset('SHA256SUMS.txt', Buffer.byteLength(sums))] };
  edit(release);
  const send = (body) => (req, res) => res.end(body);
  routes['/releases'] = send(JSON.stringify([release]));
  routes[`/download/dermaga-v${version}/SHA256SUMS.txt`] = send(sums);
  /* As on GitHub, the file is somewhere else. */
  routes[`/download/dermaga-v${version}/${name}`] = (req, res) => { res.writeHead(302, { location: '/files/setup' }); res.end(); };
  routes['/files/setup'] = send(setup);
  const dir = tmp();
  const options = { fetch, version: '0.4.0', api: `${base}/releases`, downloads: `${base}/download`, allowed: (u) => u.startsWith(`${base}/`), tmpdir: dir };
  return { base, asked, routes, dir, setup, name, release, options, updater: updates.createUpdater(options) };
}

test('update: versions are three plain numbers and never go down', () => {
  for (const bad of ['1.2', '1.2.3.4', '01.2.3', '1.2.3-beta', 'v1.2.3', ' 1.2.3', '1.2.x', '', null, 5]) assert.strictEqual(updates.parseVersion(bad), null, String(bad));
  assert.ok(updates.newer('0.10.0', '0.9.9') && updates.newer('1.0.0', '0.99.99') && updates.newer('0.4.1', '0.4.0'));
  for (const [a, b] of [['0.4.0', '0.4.0'], ['0.3.9', '0.4.0'], ['x', '0.4.0'], ['0.5.0', 'x']]) assert.ok(!updates.newer(a, b), `${a} ${b}`);
});

test('update: only releases of this app, no drafts, exact asset names and addresses', () => {
  const asset = (version, name, extra) => ({ name, size: 10, browser_download_url: `${updates.DOWNLOADS}/dermaga-v${version}/${name}`, ...extra });
  const release = (version, extra = {}) => ({ tag_name: `dermaga-v${version}`, draft: false, prerelease: true,
    assets: [asset(version, `Dermaga-Setup-${version}.exe`), asset(version, 'SHA256SUMS.txt')], ...extra });
  const found = updates.findRelease([
    release('0.4.1'), release('0.6.0', { draft: true }), { ...release('9.0.0'), tag_name: 'reach-v9.0.0' }, release('0.5.0'),
    { ...release('7.0.0'), tag_name: 'dermaga-v7.0.0-test' }, { ...release('8.0.0'), draft: undefined }, null, 'x',
  ], '0.4.0');
  assert.strictEqual(found.version, '0.5.0');
  assert.strictEqual(found.setup.name, 'Dermaga-Setup-0.5.0.exe');
  assert.ok(found.sums);
  assert.strictEqual(updates.findRelease([release('0.4.0'), release('0.3.0')], '0.4.0'), null);
  const bad = (assets) => updates.findRelease([release('0.5.0', { assets })], '0.4.0').setup;
  assert.strictEqual(bad([asset('0.5.0', 'dermaga-setup-0.5.0.exe')]), null, 'letter case');
  assert.strictEqual(bad([asset('0.5.0', 'Dermaga-Setup-0.5.0.exe', { browser_download_url: 'https://example.com/x.exe' })]), null, 'address');
  assert.strictEqual(bad([asset('0.5.0', 'Dermaga-Setup-0.5.0.exe', { size: 301 * 1024 * 1024 })]), null, 'too large');
  assert.strictEqual(bad([asset('0.5.0', 'Dermaga-Setup-0.5.0.exe', { size: '10' })]), null);
  assert.strictEqual(bad(undefined), null);
  assert.throws(() => updates.findRelease({ message: 'API rate limit exceeded' }, '0.4.0'), /not a list/);
});

test('update: the checksum list is read strictly', () => {
  const sum = 'a'.repeat(64);
  assert.strictEqual(updates.parseSums(`${sum}  one.exe\r\n${'b'.repeat(64)} *two.zip\r\n`, 'one.exe'), sum);
  assert.strictEqual(updates.parseSums(`${'b'.repeat(64)} *two.zip`, 'two.zip'), 'b'.repeat(64));
  for (const text of ['', `${sum}  other.exe`, `${sum}  dir/one.exe`, `${sum.slice(1)}  one.exe`, `${sum}  one.exe\n${sum}  one.exe`]) {
    assert.strictEqual(updates.parseSums(text, 'one.exe'), null, text);
  }
});

test('update: only HTTPS to GitHub hosts is followed', async (t) => {
  for (const good of ['https://github.com/a', 'https://api.github.com/x', 'https://objects.githubusercontent.com/y', 'https://release-assets.githubusercontent.com/z?sig=1']) {
    assert.ok(updates.githubUrl(good), good);
  }
  for (const bad of ['http://github.com/a', 'https://github.com.example.com/a', 'https://examplegithubusercontent.com/a', 'https://githubusercontent.com/a',
    'https://user@github.com/a', 'https://github.com:8443/a', 'file:///etc/passwd', 'nonsense']) assert.ok(!updates.githubUrl(bad), bad);
  assert.strictEqual(updates.releaseUrl('0.5.0'), 'https://github.com/fanferly/lumiera-releases/releases/tag/dermaga-v0.5.0');
  assert.throws(() => updates.releaseUrl('0.5.0/../../x'));
  const f = await fake(t);
  f.routes['/files/setup'] = (req, res) => { res.writeHead(302, { location: 'https://example.com/setup.exe' }); res.end(); };
  await assert.rejects(f.updater.download(await f.updater.check()), /not on GitHub/);
  assert.deepStrictEqual(fs.readdirSync(f.dir), []);
  f.routes['/releases'] = (req, res) => { res.writeHead(302, { location: '/releases' }); res.end(); };
  await assert.rejects(f.updater.check(), /Too many redirects/);
});

test('update: check and download into a private folder; verified again before use', async (t) => {
  const f = await fake(t);
  const release = await f.updater.check();
  assert.deepStrictEqual([release.version, release.notes], ['0.5.0', 'What is new']);
  const seen = [];
  const created = [];
  const download = await f.updater.download(release, { progress: (done, total) => seen.push([done, total]), created: (d) => created.push(d) });
  assert.strictEqual(path.dirname(download.dir), f.dir);
  assert.ok(path.basename(download.dir).startsWith(updates.PREFIX));
  assert.deepStrictEqual(created, [download.dir]);
  /* Windows has no such bits; there the user's own temporary folder is private by its ACL. */
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(download.dir).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(download.file).mode & 0o777, 0o600);
  }
  assert.ok(fs.readFileSync(download.file).equals(f.setup));
  assert.deepStrictEqual(seen.at(-1), [f.setup.length, f.setup.length]);
  assert.strictEqual(await f.updater.verify(download), true);
  fs.appendFileSync(download.file, 'x');
  assert.strictEqual(await f.updater.verify(download), false);
  await f.updater.discard(download);
  assert.deepStrictEqual(fs.readdirSync(f.dir), []);
});

test('update: a wrong checksum, size or an old version leaves nothing behind', async (t) => {
  const f = await fake(t);
  const release = await f.updater.check();
  f.routes['/files/setup'] = (req, res) => res.end(Buffer.alloc(f.setup.length, 1));
  await assert.rejects(f.updater.download(release), /does not match its checksum/);
  f.routes['/files/setup'] = (req, res) => res.end(f.setup.subarray(1));
  await assert.rejects(f.updater.download(release), /does not match/);
  f.routes['/files/setup'] = (req, res) => res.end(Buffer.alloc(f.setup.length + 1));
  await assert.rejects(f.updater.download(release), /larger than expected/);
  assert.deepStrictEqual(fs.readdirSync(f.dir), []);
  await assert.rejects(updates.createUpdater({ ...f.options, version: '0.5.0' }).download(release), /no installer/);
  await assert.rejects(f.updater.download({ ...release, sums: null }), /no installer/);
});

test('update: errors are explained and a silent server is given up on', async (t) => {
  const f = await fake(t);
  f.routes['/releases'] = (req, res) => { res.writeHead(403); res.end(); };
  await assert.rejects(f.updater.check(), /refuses more requests/);
  f.routes['/releases'] = (req, res) => res.end('<html>');
  await assert.rejects(f.updater.check(), /cannot be read/);
  f.routes['/releases'] = (req, res) => res.end(Buffer.alloc(6 * 1024 * 1024, 32));
  await assert.rejects(f.updater.check(), /larger than expected/);
  f.routes['/releases'] = () => {};
  await assert.rejects(updates.createUpdater({ ...f.options, stall: 200 }).check(), /No answer/);
});

test('update: once a day, installed or portable, and how the installer is started', async () => {
  const now = Date.parse('2027-01-10T12:00:00Z');
  assert.ok(updates.due(0, now) && updates.due(now - 25 * 3600e3, now) && updates.due(now + 3600e3, now));
  assert.ok(!updates.due(now - 23 * 3600e3, now));
  const dir = tmp();
  const exe = path.join(dir, 'Dermaga.exe');
  assert.strictEqual(updates.isInstalled(exe), false);
  fs.writeFileSync(path.join(dir, 'Uninstall Dermaga.exe'), '');
  assert.strictEqual(updates.isInstalled(exe), true);
  const calls = [];
  const spawn = (outcome) => (file, args, options) => {
    calls.push([file, args, options]);
    const child = new EventEmitter();
    child.unref = () => {};
    process.nextTick(() => child.emit(outcome, Object.assign(new Error(), { code: 'EACCES' })));
    return child;
  };
  await updates.launchInstaller(spawn('spawn'), '/x/setup.exe');
  assert.deepStrictEqual(calls[0], ['/x/setup.exe', ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore', shell: false }]);
  await assert.rejects(updates.launchInstaller(spawn('error'), '/x/setup.exe'), /EACCES/);
});

test('update: the installer switches are ones the installer template knows', () => {
  const templates = path.join(__dirname, '..', 'node_modules', 'app-builder-lib');
  const target = fs.readFileSync(path.join(templates, 'out', 'targets', 'nsis', 'NsisTarget.js'), 'utf8');
  for (const flag of ['updated', 'force-run']) assert.ok(target.includes(`"${flag}"`), flag);
  const section = fs.readFileSync(path.join(templates, 'templates', 'nsis', 'installSection.nsh'), 'utf8');
  /* The assisted installer starts the program again only when silent and forced. */
  assert.match(section, /\$\{if\} \$\{isForceRun\}\s+\$\{andIf\} \$\{Silent\}/);
});

test('startup times: steps from process creation, and nothing that names a folder', () => {
  const report = startup.report({
    marks: { process: 1000, main: 41000, ready: 41200, created: 41210, shown: 41220, loaded: 41400, usable: 41450 },
    version: '0.4.0', system: 'Windows_NT 10.0 x64', gpu: { gpu_compositing: 'enabled', other: 'x' }, location: 'a temporary folder',
  });
  assert.deepStrictEqual(report.rows.slice(0, 3), [['Process created', '0 ms'], ['main.js started', '40000 ms'], ['App ready', '40200 ms']]);
  assert.match(report.text, /^Dermaga 0\.4\.0 on Windows_NT 10\.0 x64\n[\s\S]*Server list usable: 40450 ms\nRuns from: a temporary folder\nGPU gpu compositing: enabled$/);
  const unknown = startup.report({ marks: { process: null, main: 5, ready: 25 }, version: '1.0.0', system: 's', location: 'another folder' });
  assert.deepStrictEqual(unknown.rows, [['main.js started', '0 ms'], ['App ready', '20 ms'], ['Runs from', 'another folder']]);
  const win = { temp: 'C:\\Users\\demo\\AppData\\Local\\Temp', downloads: 'C:\\Users\\demo\\Downloads', platform: 'win32' };
  assert.strictEqual(startup.runsFrom('C:\\Users\\DEMO\\AppData\\Local\\Temp\\x.zip\\Dermaga.exe', win), 'a temporary folder');
  assert.strictEqual(startup.runsFrom('C:\\Users\\demo\\Downloads\\Dermaga\\Dermaga.exe', win), 'the Downloads folder');
  assert.strictEqual(startup.runsFrom('D:\\Tools\\Dermaga.exe', win), 'another folder');
  assert.strictEqual(startup.runsFrom('C:\\Users\\demo\\Downloads2\\Dermaga.exe', win), 'another folder');
});

test('update: version 0.4.0 takes a release that also holds the Linux packages', () => {
  const { build } = require('../package.json');
  const name = (pattern, ext) => pattern.replace('${version}', '0.5.0').replace('${ext}', ext);
  const files = [name(build.nsis.artifactName, 'exe'), name(build.win.artifactName, 'zip'), name(build.linux.artifactName, 'AppImage'), name(build.linux.artifactName, 'deb')];
  assert.deepStrictEqual(files, ['Dermaga-Setup-0.5.0.exe', 'Dermaga-0.5.0-win-x64.zip', 'Dermaga-0.5.0-linux-x64.AppImage', 'Dermaga-0.5.0-linux-x64.deb']);
  const asset = (file) => ({ name: file, size: 1000, browser_download_url: `${updates.DOWNLOADS}/dermaga-v0.5.0/${file}` });
  const found = updates.findRelease([{ tag_name: 'dermaga-v0.5.0', draft: false, prerelease: true, assets: [...files, 'SHA256SUMS.txt'].map(asset) }], '0.4.0');
  assert.strictEqual(found.setup.name, files[0]);
  assert.ok(found.sums);
  /* The list as sha256sum writes it for all four files. */
  const sums = files.map((file, i) => `${String(i + 1).repeat(64)}  ${file}\n`).join('');
  assert.strictEqual(updates.parseSums(sums, found.setup.name), '1'.repeat(64));
});
