// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Looking for a newer release and downloading its installer. Everything that comes from the
 * network is checked before use. `fetch`, the clock and the folders are passed in.
 *
 * fetch(url, { headers, redirect: 'manual', signal }) resolves with
 * { status, headers: { get(name) }, body } where body can be read with "for await".
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const REPO = 'fanferly/lumiera-releases';
const API = `https://api.github.com/repos/${REPO}/releases?per_page=100`;
const DOWNLOADS = `https://github.com/${REPO}/releases/download`;
const DAY = 24 * 60 * 60 * 1000;
const MAX_ANSWER = 5 * 1024 * 1024;
const MAX_SUMS = 64 * 1024;
const MAX_SETUP = 300 * 1024 * 1024;
const MAX_NOTES = 20000;
const MAX_REDIRECTS = 5;
/* A download that stops for this long is given up. */
const STALL = 60000;
const PREFIX = 'dermaga-update-';
/* Understood by electron-builder's NSIS installer: update, without windows, start afterwards. */
const INSTALLER_ARGS = ['--updated', '/S', '--force-run'];

const NUMBER = '(0|[1-9][0-9]{0,5})';
const VERSION = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}$`);

function parseVersion(text) {
  const m = typeof text === 'string' && VERSION.exec(text);
  return m ? m.slice(1).map(Number) : null;
}
function newer(a, b) {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/* The page of one release. Only ever put together here, never taken from the answer. */
function releaseUrl(version) {
  if (!parseVersion(version)) throw new Error('Invalid version');
  return `https://github.com/${REPO}/releases/tag/dermaga-v${version}`;
}

/* HTTPS to GitHub and nothing else. */
function githubUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  return u.protocol === 'https:' && !u.port && !u.username && !u.password &&
    (u.hostname === 'github.com' || u.hostname === 'api.github.com' || u.hostname.endsWith('.githubusercontent.com'));
}

const setupName = (version) => `Dermaga-Setup-${version}.exe`;

/*
 * The newest release of this app that is above `current`, or null. The list also holds
 * releases of other apps. Drafts never count; pre-releases only when asked for, and a release
 * that does not plainly say it is not one is taken to be one.
 */
function findRelease(list, current, downloads = DOWNLOADS, prereleases = true) {
  if (!Array.isArray(list)) throw new Error('The answer is not a list of releases');
  let best = null;
  for (const r of list) {
    if (!r || typeof r !== 'object' || r.draft !== false || typeof r.tag_name !== 'string') continue;
    if (!prereleases && r.prerelease !== false) continue;
    const version = r.tag_name.startsWith('dermaga-v') ? r.tag_name.slice('dermaga-v'.length) : '';
    if (!newer(version, current) || (best && !newer(version, best.version))) continue;
    const asset = (name, max) => {
      const a = Array.isArray(r.assets) && r.assets.find((x) => x && x.name === name);
      if (!a || !Number.isSafeInteger(a.size) || a.size <= 0 || a.size > max) return null;
      const url = `${downloads}/dermaga-v${version}/${name}`;
      return a.browser_download_url === url ? { name, url, size: a.size } : null;
    };
    best = {
      version,
      notes: typeof r.body === 'string' ? r.body.slice(0, MAX_NOTES) : '',
      setup: asset(setupName(version), MAX_SETUP),
      sums: asset('SHA256SUMS.txt', MAX_SUMS),
    };
  }
  return best;
}

/* The checksum of exactly this file name in the format of sha256sum, or null. */
function parseSums(text, name) {
  const found = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (m && m[2] === name) found.push(m[1]);
  }
  return found.length === 1 ? found[0] : null;
}

/* At most once a day. A time in the future (the clock was changed) does not block. */
const due = (last, now) => !(last > 0) || now - last >= DAY || last > now;

/* The installer leaves its uninstaller beside the program; the zip has none. */
const isInstalled = (exe, exists = fs.existsSync) => exists(path.join(path.dirname(exe), `Uninstall ${path.basename(exe, '.exe')}.exe`));

async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(file)) { size += chunk.length; hash.update(chunk); }
  return { sha256: hash.digest('hex'), size };
}

function createUpdater({ fetch, version, api = API, downloads = DOWNLOADS, allowed = githubUrl, tmpdir = os.tmpdir(), stall = STALL }) {
  /* Follows redirects by hand, so that every address is checked before it is asked. */
  async function open(address, signal, accept) {
    let url = address;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!allowed(url)) throw new Error('The address is not on GitHub');
      const res = await fetch(url, { redirect: 'manual', signal, headers: { Accept: accept, 'User-Agent': 'Dermaga' } });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const to = res.headers.get('location');
        if (!to) throw new Error('GitHub sent a redirect without an address');
        url = new URL(to, url).href;
        continue;
      }
      if (res.status !== 200) throw new Error(res.status === 403 || res.status === 429 ? 'GitHub refuses more requests for now. Try again later.' : `GitHub answered with status ${res.status}`);
      return res;
    }
    throw new Error('Too many redirects');
  }

  /* Reads a whole answer through `take`, stopping at `max` bytes or when nothing arrives. */
  async function read(url, accept, max, take) {
    const abort = new AbortController();
    let timer;
    const wait = () => {
      clearTimeout(timer);
      timer = setTimeout(() => abort.abort(new Error('No answer from GitHub')), stall);
    };
    wait();
    try {
      const res = await open(url, abort.signal, accept);
      let size = 0;
      for await (const chunk of res.body) {
        wait();
        size += chunk.length;
        if (size > max) throw new Error('The answer is larger than expected');
        await take(chunk, size);
      }
      if (abort.signal.aborted) throw abort.signal.reason;
      return size;
    } catch (e) {
      throw abort.signal.aborted ? abort.signal.reason : e;
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
  }

  async function text(url, accept, max) {
    const chunks = [];
    await read(url, accept, max, (c) => { chunks.push(c); });
    return Buffer.concat(chunks).toString('utf8');
  }

  async function check({ prereleases = true } = {}) {
    const answer = await text(api, 'application/vnd.github+json', MAX_ANSWER);
    let list;
    try { list = JSON.parse(answer); } catch { throw new Error('The answer from GitHub cannot be read'); }
    return findRelease(list, version, downloads, prereleases);
  }

  const discard = (download) => (download ? fs.promises.rm(download.dir, { recursive: true, force: true }).catch(() => {}) : Promise.resolve());

  /* Into a new folder only this user can open; removed again unless size and checksum match. */
  async function download(release, { progress = () => {}, created = () => {} } = {}) {
    const { setup, sums } = release || {};
    if (!setup || !sums || !newer(release.version, version) || setup.name !== setupName(release.version)) {
      throw new Error('This release has no installer that can be checked');
    }
    const expected = parseSums(await text(sums.url, 'application/octet-stream', MAX_SUMS), setup.name);
    if (!expected) throw new Error('SHA256SUMS.txt has no checksum for the installer');
    const dir = await fs.promises.mkdtemp(path.join(tmpdir, PREFIX));
    const result = { dir, file: path.join(dir, setup.name), sha256: expected, size: setup.size };
    created(dir);
    let handle;
    try {
      handle = await fs.promises.open(result.file, 'wx', 0o600);
      await read(setup.url, 'application/octet-stream', setup.size, async (chunk, done) => {
        await handle.write(chunk);
        progress(done, setup.size);
      });
      await handle.close();
      handle = null;
      if (!(await verify(result))) throw new Error('The download does not match its checksum, so it was removed');
      return result;
    } catch (e) {
      await handle?.close().catch(() => {});
      await discard(result);
      throw e;
    }
  }

  async function verify(result) {
    const found = await hashFile(result.file).catch(() => null);
    return !!found && found.size === result.size && found.sha256 === result.sha256;
  }

  return { check, download, verify, discard };
}

/* Starts the installer on its own, so that it goes on after this program has ended. */
function launchInstaller(spawn, file) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, INSTALLER_ARGS, { detached: true, stdio: 'ignore', shell: false });
    child.once('error', (e) => reject(new Error(`The installer could not be started (${e.code || e.message})`)));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

module.exports = { createUpdater, launchInstaller, findRelease, parseSums, parseVersion, newer, releaseUrl, githubUrl, isInstalled, due, INSTALLER_ARGS, API, DOWNLOADS, PREFIX };
