// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! A private OpenSSH server on a localhost port with a throwaway user. Linux, run as root.
#![allow(dead_code)]

use dermaga_proto_core::knownhosts::KnownHosts;
use dermaga_proto_core::ssh::{self, Asker, Auth, Connection, Question};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use zeroize::Zeroizing;

pub fn run(cmd: &str, args: &[&str]) -> String {
    let out = Command::new(cmd).args(args).output().unwrap();
    assert!(out.status.success(), "{cmd}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// The sshd tests make a user account, so they need root; elsewhere they say so and pass.
pub fn possible() -> bool {
    let ok =
        Path::new("/usr/sbin/sshd").exists() && std::fs::metadata("/proc/self").is_ok_and(|m| std::os::unix::fs::MetadataExt::uid(&m) == 0);
    if !ok {
        assert!(std::env::var_os("REQUIRE_SSHD").is_none(), "REQUIRE_SSHD is set, but this is not root with sshd");
        eprintln!("SKIPPED: needs root and /usr/sbin/sshd");
    }
    ok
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
        let dir = std::env::temp_dir().join(format!("proto-sshd-{id}"));
        std::fs::create_dir_all(&dir).unwrap();
        run("chmod", &["755", dir.to_str().unwrap()]);
        let user = format!("pt{}", &id[id.len().saturating_sub(10)..]);
        let password = format!("Pw-{id}-test");
        let home = dir.join("home");
        static USERS: Mutex<()> = Mutex::new(());
        {
            let _one_at_a_time = USERS.lock().unwrap_or_else(|e| e.into_inner());
            /* useradd refuses while another one holds the lock. */
            let made = (0..50).any(|_| {
                let ok = Command::new("useradd")
                    .args(["-m", "-d", home.to_str().unwrap(), "-s", "/bin/bash", &user])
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

    pub fn known(&self) -> Arc<KnownHosts> {
        Arc::new(KnownHosts::open(self.dir.join("known.json")).unwrap())
    }

    pub async fn connect(&self, auth: Auth, known: Arc<KnownHosts>, ask: Asker) -> Result<Connection, String> {
        ssh::connect(ssh::target("127.0.0.1", self.port.into(), &self.user, auth)?, known, ask).await
    }

    pub async fn login(&self) -> Connection {
        self.connect(self.password_auth(), self.known(), trusting().0).await.unwrap()
    }

    pub fn password_auth(&self) -> Auth {
        Auth::Password(Zeroizing::new(self.password.clone()))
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

/// Trusts host keys and answers nothing else; the list says what was asked.
pub fn trusting() -> (Asker, Arc<Mutex<Vec<String>>>) {
    let asked = Arc::new(Mutex::new(Vec::new()));
    let log = asked.clone();
    let ask: Asker = Arc::new(move |question| {
        let answer = match &question {
            Question::HostKey { fingerprint, .. } => {
                log.lock().unwrap().push(format!("hostkey {fingerprint}"));
                Some(vec![])
            }
            Question::Keyboard { prompts, .. } => {
                log.lock().unwrap().push(format!("keyboard {}", prompts.len()));
                None
            }
        };
        Box::pin(async move { answer })
    });
    (ask, asked)
}

pub fn key_auth(path: &Path, passphrase: &str) -> Auth {
    Auth::Key { path: path.to_path_buf(), passphrase: Zeroizing::new(passphrase.to_string()) }
}
