// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! A private OpenSSH server on a localhost port with a throwaway user. Linux, run as root.
#![allow(dead_code)]

use dermaga_next_core::api::{App, Config, Dialog, Event, Host, Pick};
use dermaga_next_core::secrets::{sealed, Cipher};
use dermaga_next_core::Result;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

pub fn run(cmd: &str, args: &[&str]) -> String {
    let out = Command::new(cmd).args(args).output().unwrap();
    assert!(out.status.success(), "{cmd}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// The sshd tests make a user account, so they need root; elsewhere they say so and pass.
pub fn possible() -> bool {
    #[cfg(unix)]
    {
        let ok = Path::new("/usr/sbin/sshd").exists()
            && std::fs::metadata("/proc/self").is_ok_and(|m| std::os::unix::fs::MetadataExt::uid(&m) == 0);
        if !ok {
            assert!(std::env::var_os("REQUIRE_SSHD").is_none(), "REQUIRE_SSHD is set, but this is not root with sshd");
            eprintln!("SKIPPED: needs root and /usr/sbin/sshd");
        }
        ok
    }
    #[cfg(not(unix))]
    false
}

pub struct Sshd {
    pub dir: PathBuf,
    pub home: PathBuf,
    pub user: String,
    pub password: String,
    pub port: u16,
    child: Option<Child>,
}

pub struct Options {
    pub host_key: &'static str,
    pub keyboard_only: bool,
    pub extra: Vec<String>,
}

impl Default for Options {
    fn default() -> Self {
        Options { host_key: "host_ed25519", keyboard_only: false, extra: Vec::new() }
    }
}

fn nonce() -> String {
    use std::sync::atomic::{AtomicU32, Ordering};
    static N: AtomicU32 = AtomicU32::new(0);
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().subsec_nanos();
    format!("{:x}{:x}{}", std::process::id(), t & 0xffff, N.fetch_add(1, Ordering::SeqCst))
}

impl Sshd {
    pub fn start(options: Options) -> Sshd {
        let id = nonce();
        let dir = std::env::temp_dir().join(format!("dnext-sshd-{id}"));
        std::fs::create_dir_all(&dir).unwrap();
        run("chmod", &["755", dir.to_str().unwrap()]);
        let user = format!("dn{}", &id[id.len().saturating_sub(10)..]);
        let password = format!("Pw-{id}-test");
        let home = dir.join("home");
        /* Only the usual shell files: what else a machine puts into new homes is not part of a test. */
        let skeleton = dir.join("skeleton");
        std::fs::create_dir(&skeleton).unwrap();
        for name in [".bashrc", ".profile", ".bash_logout"] {
            let _ = std::fs::copy(Path::new("/etc/skel").join(name), skeleton.join(name));
        }
        static USERS: Mutex<()> = Mutex::new(());
        {
            let _one_at_a_time = USERS.lock().unwrap_or_else(|e| e.into_inner());
            /* useradd refuses while another one holds the lock. */
            let made = (0..50).any(|_| {
                let ok = Command::new("useradd")
                    .args(["-m", "-k", skeleton.to_str().unwrap(), "-d", home.to_str().unwrap(), "-s", "/bin/bash", &user])
                    .status()
                    .unwrap()
                    .success();
                if !ok {
                    std::thread::sleep(std::time::Duration::from_millis(200));
                }
                ok
            });
            assert!(made, "useradd failed");
            let mut chpasswd = Command::new("chpasswd").stdin(Stdio::piped()).spawn().unwrap();
            chpasswd.stdin.take().unwrap().write_all(format!("{user}:{password}\n").as_bytes()).unwrap();
            assert!(chpasswd.wait().unwrap().success());
        }
        std::fs::OpenOptions::new()
            .append(true)
            .open(home.join(".bashrc"))
            .unwrap()
            .write_all(b"\nexport LANG=C.UTF-8 LC_ALL=C.UTF-8\nPS1='\\$ '\n")
            .unwrap();
        std::fs::create_dir_all("/run/sshd").unwrap();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let mut sshd = Sshd { dir, home, user, password, port, child: None };
        sshd.keygen("host_ed25519", &["-t", "ed25519"], "");
        sshd.keygen("host_other", &["-t", "ed25519"], "");
        std::fs::write(sshd.dir.join("authorized_keys"), "").unwrap();
        sshd.serve(options);
        sshd
    }

    pub fn keygen(&self, name: &str, kind: &[&str], passphrase: &str) -> PathBuf {
        let file = self.dir.join(name);
        let mut args = vec!["-q", "-N", passphrase, "-f", file.to_str().unwrap()];
        args.extend_from_slice(kind);
        run("ssh-keygen", &args);
        file
    }

    /// A new client key that the server accepts.
    pub fn client_key(&self, name: &str, kind: &[&str], passphrase: &str) -> PathBuf {
        let file = self.keygen(name, kind, passphrase);
        let public = std::fs::read(format!("{}.pub", file.display())).unwrap();
        std::fs::OpenOptions::new().append(true).open(self.dir.join("authorized_keys")).unwrap().write_all(&public).unwrap();
        file
    }

    pub fn serve(&mut self, options: Options) {
        self.stop();
        let kbd = options.keyboard_only;
        let yes = |b| if b { "yes" } else { "no" };
        let mut config = vec![
            format!("Port {}", self.port),
            "ListenAddress 127.0.0.1".into(),
            format!("HostKey {}", self.dir.join(options.host_key).display()),
            format!("PidFile {}", self.dir.join("sshd.pid").display()),
            format!("AuthorizedKeysFile {}", self.dir.join("authorized_keys").display()),
            format!("AllowUsers {}", self.user),
            "PubkeyAuthentication yes".into(),
            format!("PasswordAuthentication {}", yes(!kbd)),
            format!("KbdInteractiveAuthentication {}", yes(kbd)),
            format!("UsePAM {}", yes(kbd)),
            "StrictModes no".into(),
            "PrintMotd no".into(),
            "MaxStartups 100".into(),
            "Subsystem sftp /usr/lib/openssh/sftp-server".into(),
        ];
        config.extend(options.extra);
        let file = self.dir.join("sshd_config");
        std::fs::write(&file, config.join("\n") + "\n").unwrap();
        let log = std::fs::File::create(self.dir.join("sshd.log")).unwrap();
        self.child = Some(Command::new("/usr/sbin/sshd").args(["-D", "-e", "-f"]).arg(&file).stderr(log).spawn().unwrap());
        for _ in 0..100 {
            if std::net::TcpStream::connect(("127.0.0.1", self.port)).is_ok() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        panic!("sshd did not start: {}", self.log());
    }

    pub fn log(&self) -> String {
        std::fs::read_to_string(self.dir.join("sshd.log")).unwrap_or_default()
    }

    pub fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    pub fn own(&self, path: &Path) {
        run("chown", &["-R", "-h", &format!("{}:{}", self.user, self.user), path.to_str().unwrap()]);
    }
}

impl Drop for Sshd {
    fn drop(&mut self) {
        self.stop();
        /* Only processes of the throwaway user. */
        let _ = Command::new("pkill").args(["-KILL", "-u", &self.user]).status();
        std::thread::sleep(std::time::Duration::from_millis(300));
        let _ = Command::new("userdel").args(["-f", &self.user]).status();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Keeps secrets in memory-only encryption, in place of DPAPI or the keyring.
pub struct TestCipher;

impl Cipher for TestCipher {
    fn available(&self) -> bool {
        true
    }
    fn encrypt(&self, aad: &str, plain: &[u8]) -> Result<Vec<u8>> {
        sealed::encrypt(&[7; 32], aad, plain)
    }
    fn decrypt(&self, aad: &str, data: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
        sealed::decrypt(&[7; 32], aad, data)
    }
}

/// Stands for the window: files are the ones the test names.
#[derive(Default)]
pub struct TestHost {
    pub home: PathBuf,
    pub pick: Mutex<Option<PathBuf>>,
    /* What a dialog for several files or folders gives. */
    pub picks: Mutex<Vec<PathBuf>>,
    pub revealed: Mutex<Vec<PathBuf>>,
    pub notices: Mutex<Vec<(String, String)>>,
}

impl Host for TestHost {
    fn open_file(&self, _: Dialog) -> Option<PathBuf> {
        self.pick.lock().unwrap().clone()
    }
    fn save_file(&self, _: Dialog) -> Option<PathBuf> {
        self.pick.lock().unwrap().clone()
    }
    fn clipboard_read(&self) -> String {
        String::new()
    }
    fn clipboard_write(&self, _: &str) {}
    fn home_dir(&self) -> PathBuf {
        self.home.clone()
    }
    fn documents_dir(&self) -> PathBuf {
        self.home.clone()
    }
    fn startup_info(&self) -> Value {
        json!({ "rows": [], "text": "" })
    }
    fn desktop_dir(&self) -> PathBuf {
        self.home.join("Desktop")
    }
    fn downloads_dir(&self) -> PathBuf {
        self.home.clone()
    }
    fn pick(&self, _: Dialog, _: Pick) -> Vec<PathBuf> {
        self.picks.lock().unwrap().clone()
    }
    /* A folder of the test stands for the Trash. */
    fn trash(&self, path: &Path) -> Result<()> {
        let bin = self.home.join(".trash");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::rename(path, bin.join(path.file_name().unwrap())).map_err(|e| e.to_string())
    }
    fn open_url(&self, url: &str) -> Result<()> {
        self.revealed.lock().unwrap().push(url.into());
        Ok(())
    }
    fn reveal(&self, path: &Path) -> Result<()> {
        self.revealed.lock().unwrap().push(path.to_path_buf());
        Ok(())
    }
    fn focused(&self) -> bool {
        false
    }
    fn notify(&self, title: &str, body: &str) {
        self.notices.lock().unwrap().push((title.into(), body.into()));
    }
}

/// How the "user" answers a question; `None` leaves it open.
pub type Answer = Box<dyn FnMut(&str, &Value) -> Option<Value> + Send>;

#[derive(Default)]
pub struct Seen {
    pub questions: Vec<(String, Value)>,
    pub cancelled: Vec<u64>,
    pub status: Vec<(String, String, String)>,
    pub output: HashMap<String, Vec<u8>>,
    pub ack: bool,
    /* Every other event: the jobs of transfers, operations, edits and progress. */
    pub events: Vec<(String, Vec<Value>)>,
}

/// The program without a window: what the page would send and receive.
pub struct Harness {
    pub app: Arc<App>,
    pub host: Arc<TestHost>,
    pub seen: Arc<Mutex<Seen>>,
    pub answer: Arc<Mutex<Answer>>,
    pub data: PathBuf,
}

/// Trusts host keys and answers nothing else: every other question is cancelled.
pub fn trusting() -> Answer {
    Box::new(|kind, _| Some(if kind == "hostkey" { json!(true) } else { Value::Null }))
}

impl Harness {
    pub fn new(data: PathBuf) -> Harness {
        std::fs::create_dir_all(data.join("home")).unwrap();
        let host = Arc::new(TestHost { home: data.join("home"), ..Default::default() });
        let app = App::new(Config {
            data_dir: data.join("data"),
            old_dir: None,
            name: "Dermaga Next".into(),
            version: "0.0.0".into(),
            cipher: Arc::new(TestCipher),
            unprotect: None,
            host: host.clone(),
        })
        .unwrap();
        let seen = Arc::new(Mutex::new(Seen { ack: true, ..Default::default() }));
        let answer: Arc<Mutex<Answer>> = Arc::new(Mutex::new(trusting()));
        let (weak, log, user) = (Arc::downgrade(&app), seen.clone(), answer.clone());
        app.subscribe(Arc::new(move |event| {
            let Some(app) = weak.upgrade() else { return };
            match event {
                Event::Data { tab, bytes } => {
                    let length = bytes.len();
                    let ack = {
                        let mut seen = log.lock().unwrap();
                        seen.output.entry(tab.clone()).or_default().extend(bytes);
                        seen.ack
                    };
                    if ack {
                        app.send("session:ack", &[tab.into(), length.into()]);
                    }
                }
                Event::Json { channel: "session:status", args } => {
                    let text = |i: usize| args[i].as_str().unwrap().to_string();
                    log.lock().unwrap().status.push((text(0), text(1), text(2)));
                }
                Event::Json { channel: "prompt:show", args } => {
                    let q = &args[0];
                    let kind = q["kind"].as_str().unwrap().to_string();
                    log.lock().unwrap().questions.push((kind.clone(), q["data"].clone()));
                    let reply = (user.lock().unwrap())(&kind, &q["data"]);
                    if let Some(reply) = reply {
                        app.send("prompt:reply", &[q["id"].clone(), reply]);
                    }
                }
                Event::Json { channel: "prompt:cancel", args } => log.lock().unwrap().cancelled.push(args[0].as_u64().unwrap()),
                Event::Json { channel, args } => log.lock().unwrap().events.push((channel.into(), args)),
            }
        }));
        Harness { app, host, seen, answer, data }
    }

    pub fn answer(&self, answer: impl FnMut(&str, &Value) -> Option<Value> + Send + 'static) {
        *self.answer.lock().unwrap() = Box::new(answer);
    }

    pub async fn call(&self, channel: &str, args: Value) -> Result<Value> {
        self.app.invoke(channel.into(), args.as_array().unwrap().clone()).await
    }

    pub async fn ok(&self, channel: &str, args: Value) -> Value {
        self.call(channel, args).await.unwrap_or_else(|e| panic!("{channel}: {e}"))
    }

    pub fn send(&self, channel: &str, args: Value) {
        self.app.send(channel, args.as_array().unwrap());
    }

    pub fn asked(&self) -> Vec<String> {
        self.seen.lock().unwrap().questions.iter().map(|(k, _)| k.clone()).collect()
    }

    pub fn forget(&self) {
        let mut seen = self.seen.lock().unwrap();
        seen.questions.clear();
        seen.status.clear();
        seen.output.clear();
    }

    pub async fn wait<T>(&self, what: &str, mut found: impl FnMut(&Seen) -> Option<T>) -> T {
        let start = Instant::now();
        loop {
            if let Some(value) = found(&self.seen.lock().unwrap()) {
                return value;
            }
            if start.elapsed() > Duration::from_secs(30) {
                let seen = self.seen.lock().unwrap();
                let output: Vec<String> = seen.output.values().map(|o| String::from_utf8_lossy(o).into_owned()).collect();
                panic!("waiting for {what}: status {:?}, questions {:?}, output {output:?}", seen.status, seen.questions);
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    pub async fn output(&self, tab: &str, text: &str) {
        self.wait(text, |s| s.output.get(tab).filter(|o| String::from_utf8_lossy(o).contains(text)).map(|_| ())).await;
    }

    /// The first status of the tab that ends a connection attempt, or the end of one.
    pub async fn settled(&self, tab: &str, after: usize) -> (String, String) {
        self.wait("a status", |s| {
            s.status
                .iter()
                .filter(|(t, ..)| t == tab)
                .skip(after)
                .find(|(_, st, _)| st != "connecting")
                .map(|(_, st, m)| (st.clone(), m.clone()))
        })
        .await
    }

    pub fn statuses(&self, tab: &str) -> usize {
        self.seen.lock().unwrap().status.iter().filter(|(t, ..)| t == tab).count()
    }

    pub fn type_line(&self, tab: &str, line: &str) {
        self.send("session:input", json!([tab, format!("{line}\r")]));
    }

    /// Saves a server of the test sshd; `more` overrides fields.
    pub async fn server(&self, sshd: &Sshd, more: Value, secret: Value) -> String {
        let mut input = json!({ "name": "Invented", "host": "127.0.0.1", "port": sshd.port, "username": sshd.user, "auth": "password" });
        for (key, value) in more.as_object().unwrap() {
            input[key] = value.clone();
        }
        self.ok("server:save", json!([input, secret])).await.as_str().unwrap().to_string()
    }

    /// Opens a tab for a saved server and connects it.
    pub async fn connect(&self, server: &str) -> (String, String, String) {
        let tab = self.ok("session:open", json!([server])).await["tabId"].as_str().unwrap().to_string();
        let (status, message) = self.reconnect(&tab).await;
        (tab, status, message)
    }

    pub async fn reconnect(&self, tab: &str) -> (String, String) {
        let before = self.statuses(tab);
        self.ok("session:connect", json!([tab, 80, 24])).await;
        self.settled(tab, before).await
    }
}
