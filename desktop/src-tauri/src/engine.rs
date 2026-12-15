//! The sessiontrace engine: the same `cli.js` that npm installs, run by the Node.js runtime bundled
//! in the app. The app runs `serve` on loopback for as long as it is open and uses the CLI for
//! hook changes, so the CLI, `serve` in a browser and the cloud setup all keep working unchanged.

use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

/// Preferred port: one above `sessiontrace serve`'s default (7878), so the app and a CLI `serve`
/// can run side by side. A stable port keeps the dashboard's saved view settings between launches.
pub const PREFERRED_PORT: u16 = 7879;
const READY_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_RESTARTS: u32 = 5;

#[derive(Clone, Debug)]
pub struct EnginePaths {
    /// The bundled Node.js runtime (Contents/MacOS/sessiontrace-node).
    pub node: PathBuf,
    /// The engine script (Contents/Resources/engine/sessiontrace/cli.js).
    pub cli: PathBuf,
    /// Where the engine's output goes (<app log dir>/engine.log).
    pub log: PathBuf,
}

impl EnginePaths {
    /// The base command written into Claude Code's and Cursor's hook settings. Both paths are
    /// quoted; a path that cannot be quoted safely is refused rather than written.
    pub fn hook_command(&self) -> Result<String, String> {
        Ok(format!("{} {}", quote(&self.node)?, quote(&self.cli)?))
    }

    /// Runs one CLI command to completion and returns its stdout, or its stderr as the error.
    pub fn run_cli(&self, args: &[&str]) -> Result<String, String> {
        let out = Command::new(&self.node)
            .arg(&self.cli)
            .args(args)
            .env("NODE_NO_WARNINGS", "1")
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("could not start the engine: {e}"))?;
        let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
        if out.status.success() {
            Ok(stdout)
        } else {
            Err(failure_message(&out.status, &String::from_utf8_lossy(&out.stderr), &stdout))
        }
    }
}

/// Never an empty error: a crash with no output (a signal) still says what happened.
fn failure_message(status: &std::process::ExitStatus, stderr: &str, stdout: &str) -> String {
    let text = if stderr.trim().is_empty() { stdout.trim() } else { stderr.trim() };
    if !text.is_empty() {
        return text.to_string();
    }
    format!("the sessiontrace engine stopped unexpectedly ({status}). Settings → Data → logs has details.")
}

fn quote(path: &Path) -> Result<String, String> {
    let s = path.to_str().ok_or_else(|| format!("{} is not valid UTF-8", path.display()))?;
    if s.contains(['"', '$', '`', '\\']) {
        return Err(format!("the app is in a folder whose path contains a quote, $, ` or \\ ({s}); move it to /Applications"));
    }
    Ok(format!("\"{s}\""))
}

/// Picks the preferred port if it is free on loopback, otherwise any free port.
pub fn pick_port() -> u16 {
    let free = |p: u16| TcpListener::bind(("127.0.0.1", p)).ok().and_then(|l| l.local_addr().ok()).map(|a| a.port());
    free(PREFERRED_PORT).or_else(|| free(0)).unwrap_or(PREFERRED_PORT)
}

pub struct Engine {
    paths: EnginePaths,
    port: AtomicU16,
    child: Mutex<Option<Child>>,
    stopping: AtomicBool,
    /// Why the engine is not running, once it has given up restarting.
    failed: Mutex<Option<String>>,
}

impl Engine {
    pub fn new(paths: EnginePaths) -> Arc<Self> {
        Arc::new(Engine { paths, port: AtomicU16::new(0), child: Mutex::new(None), stopping: AtomicBool::new(false), failed: Mutex::new(None) })
    }

    pub fn paths(&self) -> &EnginePaths {
        &self.paths
    }

    pub fn port(&self) -> u16 {
        self.port.load(Ordering::SeqCst)
    }

    pub fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port())
    }

    /// Starts `serve` and keeps it running: if it exits on its own it is restarted (a few times).
    pub fn start(self: &Arc<Self>) -> Result<(), String> {
        self.spawn()?;
        let me = Arc::clone(self);
        thread::spawn(move || me.supervise());
        Ok(())
    }

    fn spawn(&self) -> Result<(), String> {
        let port = pick_port();
        if let Some(dir) = self.paths.log.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let log = OpenOptions::new().create(true).append(true).open(&self.paths.log).map_err(|e| e.to_string())?;
        let child = Command::new(&self.paths.node)
            .arg(&self.paths.cli)
            .args(["serve", "--port", &port.to_string(), "--strict-host", "--exit-with-stdin", "--app"])
            .env("NODE_NO_WARNINGS", "1")
            // A pipe the engine watches: if the app dies, the pipe closes and the engine shuts down.
            .stdin(Stdio::piped())
            .stdout(Stdio::from(log.try_clone().map_err(|e| e.to_string())?))
            .stderr(Stdio::from(log))
            .spawn()
            .map_err(|e| format!("could not start the engine ({}): {e}", self.paths.node.display()))?;
        self.port.store(port, Ordering::SeqCst);
        *self.child.lock().unwrap() = Some(child);
        Ok(())
    }

    fn supervise(self: Arc<Self>) {
        let mut restarts = 0;
        loop {
            thread::sleep(Duration::from_secs(2));
            if self.stopping.load(Ordering::SeqCst) {
                return;
            }
            let exited = {
                let mut guard = self.child.lock().unwrap();
                match guard.as_mut().map(|c| c.try_wait()) {
                    Some(Ok(Some(status))) => Some(status),
                    _ => None,
                }
            };
            if let Some(status) = exited {
                append_log(&self.paths.log, &format!("app: engine exited ({status})"));
                if restarts >= MAX_RESTARTS {
                    append_log(&self.paths.log, "app: engine keeps exiting; not restarting it again");
                    *self.failed.lock().unwrap() = Some(format!("the sessiontrace engine keeps stopping ({status})"));
                    return;
                }
                restarts += 1;
                thread::sleep(Duration::from_secs(restarts as u64));
                if let Err(e) = self.spawn() {
                    append_log(&self.paths.log, &format!("app: restart failed: {e}"));
                }
            }
        }
    }

    /// Why the engine is down, once the app stopped restarting it.
    pub fn failure(&self) -> Option<String> {
        self.failed.lock().unwrap().clone()
    }

    /// Waits until the engine answers on its port.
    pub fn wait_ready(&self) -> bool {
        let deadline = Instant::now() + READY_TIMEOUT;
        while Instant::now() < deadline {
            if self.get("/api/hooks/status?provider=claude&scope=user").is_ok() {
                return true;
            }
            thread::sleep(Duration::from_millis(250));
        }
        false
    }

    /// GET a path from the engine. Small bodies only (the app's own status calls).
    pub fn get(&self, path: &str) -> Result<String, String> {
        http_get(self.port(), path, Duration::from_secs(60))
    }

    /// Stops the engine: closing its stdin is the normal shutdown, a kill is the fallback.
    pub fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        if let Some(mut child) = self.child.lock().unwrap().take() {
            drop(child.stdin.take());
            let deadline = Instant::now() + Duration::from_secs(4);
            while Instant::now() < deadline {
                if let Ok(Some(_)) = child.try_wait() {
                    return;
                }
                thread::sleep(Duration::from_millis(100));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn append_log(path: &Path, line: &str) {
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{line}");
    }
}

/// A minimal HTTP/1.0 GET against the loopback engine: no proxy settings, no redirects, nothing else
/// on the network. The Host header is a loopback name, which `serve --strict-host` requires.
pub fn http_get(port: u16, path: &str, timeout: Duration) -> Result<String, String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).map_err(|e| e.to_string())?;
    stream.set_read_timeout(Some(timeout)).map_err(|e| e.to_string())?;
    write!(stream, "GET {path} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\n\r\n").map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&raw);
    let (head, body) = text.split_once("\r\n\r\n").ok_or("malformed response")?;
    let status = head.split_whitespace().nth(1).unwrap_or("");
    if status != "200" {
        return Err(format!("engine answered {status} for {path}"));
    }
    Ok(body.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufRead;

    #[test]
    fn quotes_paths_and_refuses_unsafe_ones() {
        let p = EnginePaths {
            node: PathBuf::from("/Applications/sessiontrace.app/Contents/MacOS/sessiontrace-node"),
            cli: PathBuf::from("/Applications/sessiontrace.app/Contents/Resources/engine/sessiontrace/cli.js"),
            log: PathBuf::from("/tmp/x.log"),
        };
        assert_eq!(
            p.hook_command().unwrap(),
            "\"/Applications/sessiontrace.app/Contents/MacOS/sessiontrace-node\" \"/Applications/sessiontrace.app/Contents/Resources/engine/sessiontrace/cli.js\""
        );
        let spaced = EnginePaths { node: PathBuf::from("/Users/me/My Apps/s.app/node"), ..p.clone() };
        assert!(spaced.hook_command().unwrap().contains("\"/Users/me/My Apps/s.app/node\""));
        let bad = EnginePaths { node: PathBuf::from("/tmp/a$b/node"), ..p };
        assert!(bad.hook_command().is_err());
    }

    #[test]
    fn failure_message_is_never_empty() {
        use std::os::unix::process::ExitStatusExt;
        let trap = std::process::ExitStatus::from_raw(5); // killed by SIGTRAP, no output
        assert!(failure_message(&trap, "", "").contains("stopped unexpectedly"));
        assert_eq!(failure_message(&trap, " boom \n", "out"), "boom");
        assert_eq!(failure_message(&trap, "", "init-hooks: x"), "init-hooks: x");
    }

    #[test]
    fn pick_port_avoids_a_busy_preferred_port() {
        let busy = TcpListener::bind(("127.0.0.1", PREFERRED_PORT));
        let port = pick_port();
        if busy.is_ok() {
            assert_ne!(port, PREFERRED_PORT);
        }
        assert!(port > 0);
    }

    #[test]
    fn http_get_reads_the_body_and_sends_a_loopback_host() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut host = String::new();
            let mut reader = std::io::BufReader::new(s.try_clone().unwrap());
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line.to_ascii_lowercase().starts_with("host:") {
                    host = line.trim().to_string();
                }
                if line == "\r\n" {
                    break;
                }
            }
            s.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"ok\":true}").unwrap();
            host
        });
        let body = http_get(port, "/x", Duration::from_secs(5)).unwrap();
        assert_eq!(body, "{\"ok\":true}");
        assert_eq!(server.join().unwrap(), format!("Host: 127.0.0.1:{port}"));
    }

    #[test]
    fn http_get_reports_non_200() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            // Read the whole request first: closing with unread bytes resets the connection,
            // and the client would see a reset instead of the 421.
            let mut req = Vec::new();
            let mut buf = [0u8; 512];
            while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                match s.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => req.extend_from_slice(&buf[..n]),
                }
            }
            s.write_all(b"HTTP/1.1 421 Misdirected\r\n\r\nno").unwrap();
        });
        assert!(http_get(port, "/x", Duration::from_secs(5)).unwrap_err().contains("421"));
    }
}
