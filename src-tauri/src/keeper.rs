//! The keeper: a small background process that starts Claude processes and
//! holds their pipes, so sessions outlive the app (an update, a restart, a
//! crash). It is this same binary run with `--keeper <data dir>`.
//!
//! It knows nothing about sessions, the database or the network. Every output
//! line gets a number and is kept until the app says it has been saved, so an
//! app that comes back carries on at exactly the next line.
//!
//! An installed update does NOT replace a running keeper: a new app talks to
//! whatever keeper is already there. So the frames below may only be added to.
//!
//! Protocol: one JSON object per line over a unix socket only this user can
//! open. `key` names one run of one process.
//!
//!   app -> keeper                              keeper -> app
//!   {op:"spawn",req,key,program,args,cwd,      {ev:"hello",protocol,pid,runs:[..]}
//!      env,meta}                               {ev:"spawned",req,key,pid | error}
//!   {op:"write",key,data}                      {ev:"line",key,seq,ts,err,data}
//!   {op:"attach",key,after}                    {ev:"caught_up",key}
//!   {op:"ack",key,seq}                         {ev:"exit",key,code}
//!   {op:"note",key,note}
//!   {op:"kill",key}
//!   {op:"forget",key}
//!   {op:"shutdown"}                          {ev:"replaced"}  another app connected

use parking_lot::{Condvar, Mutex};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

pub const FLAG: &str = "--keeper";
const PROTOCOL: u64 = 1;

/// Unsaved output one run may pile up while no app is there to save it. Past
/// this its pipe isn't read, so the process waits rather than losing output.
const MAX_BUFFERED: usize = 256 * 1024 * 1024;
/// With nothing to keep and nobody connected, the keeper goes away.
const IDLE_EXIT: Duration = Duration::from_secs(60);
/// Sessions left by an app that never came back don't run forever.
const ABANDONED: Duration = Duration::from_secs(24 * 60 * 60);
/// Between asking a process to stop and forcing it.
const KILL_GRACE: Duration = Duration::from_millis(500);

pub fn socket_path(dir: &Path) -> PathBuf {
    dir.join("keeper.sock")
}

// ---------------------------------------------------------------------------
// The keeper process
// ---------------------------------------------------------------------------

struct Line {
    seq: u64,
    frame: String,
}

struct Run {
    pid: u32,
    meta: Value,
    /// Whatever the app last asked us to remember about the run
    note: Value,
    lines: VecDeque<Line>,
    buffered: usize,
    last_seq: u64,
    exited: Option<Option<i32>>,
    /// Send output to the connected app as it arrives
    attached: bool,
    /// Nobody wants it any more: gone from the list as soon as it has ended
    forgotten: bool,
    stdin: mpsc::Sender<String>,
}

#[derive(Default)]
struct State {
    runs: HashMap<String, Run>,
    client: Option<(u64, mpsc::Sender<String>)>,
    alone_since: Option<Instant>,
}

impl State {
    fn send(&self, frame: String) {
        if let Some((_, tx)) = &self.client {
            let _ = tx.send(frame);
        }
    }
}

struct Keeper {
    state: Mutex<State>,
    drained: Condvar,
    max_buffered: usize,
    socket: PathBuf,
}

/// Runs the keeper if this process was started as one. Never returns then.
pub fn run_if_asked() {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new(FLAG)) {
        return;
    }
    let Some(dir) = args.next() else { std::process::exit(2) };
    std::process::exit(serve(Path::new(&dir)));
}

fn serve(dir: &Path) -> i32 {
    unsafe {
        // Own session: a Ctrl-C or a closing terminal in dev must not reach us
        libc::setsid();
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
        // Anything the app had open (its listening port, its database) would
        // otherwise stay open for as long as we run
        for fd in 3..libc::getdtablesize().min(65536) {
            libc::close(fd);
        }
        // Apps opened from Finder may have 256 files open; each session needs three
        let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) == 0 && limit.rlim_cur < 8192 {
            limit.rlim_cur = limit.rlim_max.min(8192);
            libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
        }
    }
    let _ = std::env::set_current_dir("/");

    // One keeper per data dir. The lock goes when the process does.
    let lock = match std::fs::OpenOptions::new().create(true).write(true).mode(0o600).open(dir.join("keeper.lock")) {
        Ok(f) => f,
        Err(_) => return 1,
    };
    let give_up = Instant::now() + Duration::from_secs(5);
    while unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        if Instant::now() > give_up {
            return 0;
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    let path = socket_path(dir);
    let _ = std::fs::remove_file(&path);
    // Ours alone from the start. Put back at once: sessions inherit it, and it
    // decides who can read the files they create.
    let umask = unsafe { libc::umask(0o077) };
    let listener = UnixListener::bind(&path);
    unsafe { libc::umask(umask) };
    let Ok(listener) = listener else { return 1 };
    let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));

    let keeper = Arc::new(Keeper::new(MAX_BUFFERED, path.clone()));
    let watched = keeper.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(5));
        let (alone, empty) = {
            let state = watched.state.lock();
            (state.alone_since.map(|t| t.elapsed()), state.runs.is_empty())
        };
        let Some(alone) = alone else { continue };
        if (empty && alone > IDLE_EXIT) || alone > ABANDONED {
            watched.stop_all();
            std::process::exit(0);
        }
    });

    for (id, stream) in listener.incoming().flatten().enumerate() {
        let keeper = keeper.clone();
        std::thread::spawn(move || {
            if keeper.serve_client(id as u64, stream) {
                std::process::exit(0);
            }
        });
    }
    0
}

impl Keeper {
    fn new(max_buffered: usize, socket: PathBuf) -> Self {
        let state = State { alone_since: Some(Instant::now()), ..Default::default() };
        Keeper { state: Mutex::new(state), drained: Condvar::new(), max_buffered, socket }
    }

    /// Serve one app until it disconnects. True when it had us
    /// stop everything.
    fn serve_client(self: &Arc<Self>, id: u64, stream: UnixStream) -> bool {
        if !same_user(&stream) {
            return false;
        }
        let Ok(mut out) = stream.try_clone() else { return false };
        let (tx, rx) = mpsc::channel::<String>();
        let writer = std::thread::spawn(move || {
            for frame in rx {
                if out.write_all(frame.as_bytes()).is_err() {
                    break;
                }
            }
            // Also ends the reader of an app that a newer one took over from
            let _ = out.shutdown(std::net::Shutdown::Both);
        });
        {
            let mut state = self.state.lock();
            for run in state.runs.values_mut() {
                run.attached = false;
            }
            let runs: Vec<Value> = state
                .runs
                .iter()
                .filter(|(_, r)| !r.forgotten)
                .map(|(key, r)| {
                    json!({ "key": key, "pid": r.pid, "meta": r.meta, "note": r.note,
                            "last_seq": r.last_seq, "exited": r.exited.is_some() })
                })
                .collect();
            let _ = tx.send(frame(json!({
                "ev": "hello", "protocol": PROTOCOL, "pid": std::process::id(),
                "version": env!("CARGO_PKG_VERSION"), "runs": runs,
            })));
            // Replacing the previous sender ends its writer, and so that app's connection
            state.send(frame(json!({ "ev": "replaced" })));
            state.client = Some((id, tx));
            state.alone_since = None;
        }

        let mut shutdown = false;
        for line in BufReader::new(stream).lines() {
            let Ok(line) = line else { break };
            let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
            if self.state.lock().client.as_ref().map(|c| c.0) != Some(id) {
                break;
            }
            if msg["op"] == "shutdown" {
                shutdown = true;
                // Before letting go of the connection: its end is what tells
                // the app that everything has stopped
                self.stop_all();
                break;
            }
            self.handle(msg);
        }

        let mut state = self.state.lock();
        if state.client.as_ref().map(|c| c.0) == Some(id) {
            state.client = None;
            state.alone_since = Some(Instant::now());
        }
        drop(state);
        // Everything we had to say reaches the app first
        let _ = writer.join();
        shutdown
    }

    fn handle(self: &Arc<Self>, msg: Value) {
        let key = msg["key"].as_str().unwrap_or_default().to_string();
        match msg["op"].as_str().unwrap_or_default() {
            "spawn" => {
                let reply = match self.spawn(&key, &msg) {
                    Ok(pid) => json!({ "ev": "spawned", "req": msg["req"], "key": key, "pid": pid }),
                    Err(e) => json!({ "ev": "spawned", "req": msg["req"], "key": key, "error": e }),
                };
                self.state.lock().send(frame(reply));
            }
            "write" => {
                if let (Some(run), Some(data)) = (self.state.lock().runs.get(&key), msg["data"].as_str()) {
                    let _ = run.stdin.send(data.to_string());
                }
            }
            "attach" => {
                let after = msg["after"].as_u64().unwrap_or(0);
                let mut state = self.state.lock();
                let Some(run) = state.runs.get_mut(&key) else { return };
                run.attached = true;
                let mut frames: Vec<String> =
                    run.lines.iter().filter(|l| l.seq > after).map(|l| l.frame.clone()).collect();
                if let Some(code) = run.exited {
                    frames.push(frame(json!({ "ev": "exit", "key": key, "code": code })));
                }
                frames.push(frame(json!({ "ev": "caught_up", "key": key })));
                for f in frames {
                    state.send(f);
                }
            }
            "ack" => {
                let seq = msg["seq"].as_u64().unwrap_or(0);
                if let Some(run) = self.state.lock().runs.get_mut(&key) {
                    while run.lines.front().is_some_and(|l| l.seq <= seq) {
                        let line = run.lines.pop_front().unwrap();
                        run.buffered -= line.frame.len();
                    }
                }
                self.drained.notify_all();
            }
            "note" => {
                if let Some(run) = self.state.lock().runs.get_mut(&key) {
                    run.note = msg["note"].clone();
                }
            }
            "kill" => {
                self.signal(&key, libc::SIGTERM);
                let keeper = self.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(KILL_GRACE);
                    keeper.signal(&key, libc::SIGKILL);
                });
            }
            "forget" => {
                let mut state = self.state.lock();
                if let Some(run) = state.runs.get_mut(&key) {
                    if run.exited.is_some() {
                        state.runs.remove(&key);
                    } else {
                        // Still ours to stop
                        run.forgotten = true;
                        run.attached = false;
                        run.lines.clear();
                        run.buffered = 0;
                    }
                }
                drop(state);
                self.drained.notify_all();
            }
            _ => {}
        }
    }

    fn spawn(self: &Arc<Self>, key: &str, msg: &Value) -> Result<u32, String> {
        let program = msg["program"].as_str().ok_or("no program")?;
        let args: Vec<&str> = msg["args"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        let mut cmd = Command::new(program);
        cmd.args(args)
            .current_dir(msg["cwd"].as_str().unwrap_or("/"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // The app's environment, not ours: we may predate it by weeks
            .env_clear();
        for (name, value) in msg["env"].as_object().into_iter().flatten() {
            cmd.env(name, value.as_str().unwrap_or_default());
        }
        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
        let pid = child.id();
        let mut stdin = child.stdin.take().ok_or("no stdin")?;
        let stdout = child.stdout.take().ok_or("no stdout")?;
        let stderr = child.stderr.take().ok_or("no stderr")?;

        let (stdin_tx, stdin_rx) = mpsc::channel::<String>();
        self.state.lock().runs.insert(
            key.to_string(),
            Run {
                pid,
                meta: msg["meta"].clone(),
                note: Value::Null,
                lines: VecDeque::new(),
                buffered: 0,
                last_seq: 0,
                exited: None,
                attached: true,
                forgotten: false,
                stdin: stdin_tx,
            },
        );
        std::thread::spawn(move || {
            for data in stdin_rx {
                if stdin.write_all(data.as_bytes()).and_then(|()| stdin.flush()).is_err() {
                    break;
                }
            }
        });

        let (done_tx, done_rx) = mpsc::channel::<()>();
        self.read_lines(key, stdout, false, done_tx.clone());
        self.read_lines(key, stderr, true, done_tx);
        let keeper = self.clone();
        let key = key.to_string();
        std::thread::spawn(move || {
            let code = child.wait().ok().and_then(|s| s.code());
            // Let the last lines in first. Something it left running can hold
            // the pipes open, so not for long.
            let mut open = 2;
            while open > 0 {
                match done_rx.recv_timeout(KILL_GRACE) {
                    Ok(()) => open -= 1,
                    // Unless we are the ones holding its output back
                    Err(_) if keeper.is_full(&key) => {}
                    Err(_) => break,
                }
            }
            let mut state = keeper.state.lock();
            let Some(run) = state.runs.get_mut(&key) else { return };
            run.exited = Some(code);
            if run.forgotten {
                state.runs.remove(&key);
            } else if run.attached {
                state.send(frame(json!({ "ev": "exit", "key": key, "code": code })));
            }
        });
        Ok(pid)
    }

    fn read_lines(self: &Arc<Self>, key: &str, pipe: impl std::io::Read + Send + 'static, err: bool, done: mpsc::Sender<()>) {
        let keeper = self.clone();
        let key = key.to_string();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(pipe);
            let mut buf = Vec::new();
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                while matches!(buf.last(), Some(b'\n' | b'\r')) {
                    buf.pop();
                }
                if !keeper.push_line(&key, &String::from_utf8_lossy(&buf), err) {
                    break;
                }
            }
            let _ = done.send(());
        });
    }

    fn is_full(&self, key: &str) -> bool {
        self.state.lock().runs.get(key).is_some_and(|r| r.buffered > self.max_buffered)
    }

    /// False once the run has been forgotten.
    fn push_line(&self, key: &str, data: &str, err: bool) -> bool {
        let mut state = self.state.lock();
        while state.runs.get(key).is_some_and(|r| r.buffered > self.max_buffered) {
            self.drained.wait(&mut state);
        }
        let Some(run) = state.runs.get_mut(key) else { return false };
        // A line from something that outlived the process itself
        if run.exited.is_some() || run.forgotten {
            return false;
        }
        run.last_seq += 1;
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as u64);
        let text = frame(json!({ "ev": "line", "key": key, "seq": run.last_seq, "ts": ts, "err": err, "data": data }));
        run.buffered += text.len();
        run.lines.push_back(Line { seq: run.last_seq, frame: text.clone() });
        if run.attached {
            state.send(text);
        }
        true
    }

    fn signal(&self, key: &str, signal: i32) {
        if let Some(run) = self.state.lock().runs.get(key).filter(|r| r.exited.is_none()) {
            unsafe { libc::kill(run.pid as i32, signal) };
        }
    }

    /// The socket goes first, so an app starting meanwhile gets a new keeper
    /// instead of sessions that are about to end.
    fn stop_all(&self) {
        let _ = std::fs::remove_file(&self.socket);
        let live = |s: &State| -> Vec<u32> { s.runs.values().filter(|r| r.exited.is_none()).map(|r| r.pid).collect() };
        for pid in live(&self.state.lock()) {
            unsafe { libc::kill(pid as i32, libc::SIGTERM) };
        }
        let wait = || {
            let until = Instant::now() + KILL_GRACE;
            while Instant::now() < until && !live(&self.state.lock()).is_empty() {
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        wait();
        for pid in live(&self.state.lock()) {
            unsafe { libc::kill(pid as i32, libc::SIGKILL) };
        }
        wait();
    }
}

fn frame(value: Value) -> String {
    let mut text = value.to_string();
    text.push('\n');
    text
}

/// No keeper is running, as opposed to one that can't be talked to.
pub fn nobody_there(e: &std::io::Error) -> bool {
    matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused)
}

fn same_user(stream: &UnixStream) -> bool {
    let (mut uid, mut gid) = (0, 0);
    unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) == 0 && uid == libc::geteuid() }
}

// ---------------------------------------------------------------------------
// The app's end
// ---------------------------------------------------------------------------

pub enum Event {
    Line { seq: u64, ts: i64, err: bool, data: String },
    CaughtUp,
    Exit(Option<i32>),
    /// The keeper is gone, and the process with it
    Lost,
    /// Another copy of the app has it now; it is still running
    Replaced,
}

/// A run the keeper already had when we connected.
pub struct Found {
    pub key: String,
    pub pid: u32,
    pub meta: Value,
    pub note: Value,
    pub exited: bool,
}

pub struct SpawnRequest {
    pub key: String,
    pub program: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: HashMap<String, String>,
    pub meta: Value,
}

pub struct Client {
    out: Mutex<UnixStream>,
    runs: Mutex<HashMap<String, mpsc::Sender<Event>>>,
    replies: Mutex<HashMap<u64, mpsc::Sender<Result<u32, String>>>>,
    next_req: AtomicU64,
    gone: AtomicBool,
    replaced: AtomicBool,
}

impl Client {
    /// Connect to a keeper that is already running.
    pub fn connect(dir: &Path) -> std::io::Result<(Arc<Client>, Vec<Found>)> {
        let stream = UnixStream::connect(socket_path(dir))?;
        let bad = |what: &str| std::io::Error::new(std::io::ErrorKind::InvalidData, what.to_string());
        if !same_user(&stream) {
            return Err(bad("the keeper belongs to someone else"));
        }
        let mut reader = BufReader::new(stream.try_clone()?);
        stream.set_read_timeout(Some(Duration::from_secs(5)))?;
        let mut line = String::new();
        reader.read_line(&mut line)?;
        stream.set_read_timeout(None)?;
        let hello: Value = serde_json::from_str(&line).map_err(|_| bad("no greeting"))?;
        if hello["ev"] != "hello" {
            return Err(bad("no greeting"));
        }
        let found = hello["runs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|r| {
                Some(Found {
                    key: r["key"].as_str()?.to_string(),
                    pid: r["pid"].as_u64()? as u32,
                    meta: r["meta"].clone(),
                    note: r["note"].clone(),
                    exited: r["exited"].as_bool().unwrap_or(false),
                })
            })
            .collect();
        let client = Arc::new(Client {
            out: Mutex::new(stream),
            runs: Default::default(),
            replies: Default::default(),
            next_req: AtomicU64::new(1),
            gone: AtomicBool::new(false),
            replaced: AtomicBool::new(false),
        });
        let reading = client.clone();
        std::thread::spawn(move || reading.read_frames(reader));
        Ok((client, found))
    }

    /// Connect, starting a keeper first if there is none.
    pub fn connect_or_start(dir: &Path) -> Result<(Arc<Client>, Vec<Found>), String> {
        match Self::connect(dir) {
            Ok(connected) => return Ok(connected),
            Err(e) if !nobody_there(&e) => return Err(format!("the keeper isn't answering: {}", e)),
            Err(_) => {}
        }
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let mut child = Command::new(exe)
            .arg(FLAG)
            .arg(dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("couldn't start the keeper: {}", e))?;
        // Reaps it too, if it ends while we're still here
        let failed = Arc::new(AtomicBool::new(false));
        let watching = failed.clone();
        std::thread::spawn(move || {
            let ok = child.wait().is_ok_and(|s| s.success());
            watching.store(!ok, Ordering::SeqCst);
        });
        let give_up = Instant::now() + Duration::from_secs(6);
        loop {
            match Self::connect(dir) {
                Ok(connected) => return Ok(connected),
                Err(e) if Instant::now() > give_up || failed.load(Ordering::SeqCst) => return Err(format!("couldn't reach the keeper: {}", e)),
                Err(_) => std::thread::sleep(Duration::from_millis(30)),
            }
        }
    }

    fn read_frames(&self, reader: BufReader<UnixStream>) {
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let Ok(mut msg) = serde_json::from_str::<Value>(&line) else { continue };
            if msg["ev"] == "spawned" {
                if let Some(tx) = msg["req"].as_u64().and_then(|r| self.replies.lock().remove(&r)) {
                    let _ = tx.send(match msg["pid"].as_u64() {
                        Some(pid) => Ok(pid as u32),
                        None => Err(msg["error"].as_str().unwrap_or("spawn failed").to_string()),
                    });
                }
                continue;
            }
            if msg["ev"] == "replaced" {
                self.replaced.store(true, Ordering::SeqCst);
            }
            let event = match msg["ev"].as_str() {
                Some("line") => Event::Line {
                    seq: msg["seq"].as_u64().unwrap_or(0),
                    ts: msg["ts"].as_i64().unwrap_or(0),
                    err: msg["err"].as_bool().unwrap_or(false),
                    data: match msg["data"].take() {
                        Value::String(s) => s,
                        _ => continue,
                    },
                },
                Some("caught_up") => Event::CaughtUp,
                Some("exit") => Event::Exit(msg["code"].as_i64().map(|c| c as i32)),
                _ => continue,
            };
            if let Some(tx) = msg["key"].as_str().and_then(|k| self.runs.lock().get(k).cloned()) {
                let _ = tx.send(event);
            }
        }
        self.gone.store(true, Ordering::SeqCst);
        self.replies.lock().clear();
        for (_, tx) in self.runs.lock().drain() {
            let _ = tx.send(if self.is_replaced() { Event::Replaced } else { Event::Lost });
        }
    }

    pub fn is_replaced(&self) -> bool {
        self.replaced.load(Ordering::SeqCst)
    }

    pub fn is_gone(&self) -> bool {
        self.gone.load(Ordering::SeqCst)
    }

    fn send(&self, value: Value) -> bool {
        self.out.lock().write_all(frame(value).as_bytes()).is_ok()
    }

    /// Start a process. Its output is waiting in the returned channel.
    pub fn spawn(&self, r: SpawnRequest) -> Result<(u32, mpsc::Receiver<Event>), String> {
        let (events_tx, events) = mpsc::channel();
        let (reply_tx, reply) = mpsc::channel();
        let req = self.next_req.fetch_add(1, Ordering::SeqCst);
        self.runs.lock().insert(r.key.clone(), events_tx);
        self.replies.lock().insert(req, reply_tx);
        let sent = self.send(json!({
            "op": "spawn", "req": req, "key": r.key, "program": r.program, "args": r.args,
            "cwd": r.cwd, "env": r.env, "meta": r.meta,
        }));
        let result = if sent {
            reply.recv_timeout(Duration::from_secs(10)).unwrap_or_else(|_| Err("the keeper didn't answer".into()))
        } else {
            Err("the keeper is gone".into())
        };
        match result {
            Ok(pid) => Ok((pid, events)),
            Err(e) => {
                // Should it start after all, nobody would be listening to it
                self.replies.lock().remove(&req);
                self.kill(&r.key);
                self.forget(&r.key);
                Err(e)
            }
        }
    }

    /// Take over a run found at connect: everything after line `after`, then CaughtUp.
    pub fn attach(&self, key: &str, after: u64) -> mpsc::Receiver<Event> {
        let (tx, rx) = mpsc::channel();
        self.runs.lock().insert(key.to_string(), tx);
        self.send(json!({ "op": "attach", "key": key, "after": after }));
        rx
    }

    pub fn write(&self, key: &str, data: &str) -> bool {
        self.send(json!({ "op": "write", "key": key, "data": data }))
    }

    /// Lines up to `seq` are saved and won't be asked for again.
    pub fn ack(&self, key: &str, seq: u64) {
        self.send(json!({ "op": "ack", "key": key, "seq": seq }));
    }

    /// Something to be told about this run next time we connect.
    pub fn note(&self, key: &str, note: Value) {
        self.send(json!({ "op": "note", "key": key, "note": note }));
    }

    pub fn kill(&self, key: &str) {
        self.send(json!({ "op": "kill", "key": key }));
    }

    pub fn forget(&self, key: &str) {
        self.send(json!({ "op": "forget", "key": key }));
        self.runs.lock().remove(key);
    }

    /// Stop every process and the keeper itself, and wait until it is gone.
    pub fn shutdown(&self) {
        self.send(json!({ "op": "shutdown" }));
        let give_up = Instant::now() + Duration::from_secs(3);
        while !self.is_gone() && Instant::now() < give_up {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A keeper on a socket of its own, without the process around it.
    fn keeper(name: &str, max_buffered: usize) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ahk-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let listener = UnixListener::bind(socket_path(&dir)).unwrap();
        let keeper = Arc::new(Keeper::new(max_buffered, socket_path(&dir)));
        std::thread::spawn(move || {
            for (id, stream) in listener.incoming().flatten().enumerate() {
                let keeper = keeper.clone();
                std::thread::spawn(move || keeper.serve_client(id as u64, stream));
            }
        });
        dir
    }

    fn sh(key: &str, script: &str) -> SpawnRequest {
        SpawnRequest {
            key: key.into(),
            program: "/bin/sh".into(),
            args: vec!["-c".into(), script.into()],
            cwd: "/".into(),
            env: HashMap::from([("ONLY".to_string(), "this".to_string())]),
            meta: json!({ "session_id": "s" }),
        }
    }

    fn next(rx: &mpsc::Receiver<Event>) -> Event {
        rx.recv_timeout(Duration::from_secs(10)).expect("an event")
    }

    fn line(rx: &mpsc::Receiver<Event>) -> (u64, String) {
        match next(rx) {
            Event::Line { seq, data, .. } => (seq, data),
            Event::Exit(c) => panic!("exit {:?} instead of a line", c),
            Event::CaughtUp => panic!("caught up instead of a line"),
            Event::Lost | Event::Replaced => panic!("cut off instead of a line"),
        }
    }

    #[test]
    fn a_new_app_gets_exactly_the_lines_the_last_one_did_not_save() {
        let dir = keeper("replay", MAX_BUFFERED);
        let (first, found) = Client::connect(&dir).unwrap();
        assert!(found.is_empty());
        let (pid, rx) = first.spawn(sh("k", "while read l; do echo \"got $l\"; done; exit 7")).unwrap();
        for i in 1..=4 {
            first.write("k", &format!("{}\n", i));
            assert_eq!(line(&rx), (i, format!("got {}", i)));
        }
        first.ack("k", 1);
        first.note("k", json!({ "busy": true }));
        // Written but not yet read back when the app goes
        first.write("k", "5\n");
        assert_eq!(line(&rx).0, 5);

        let (second, found) = Client::connect(&dir).unwrap();
        assert_eq!((found.len(), found[0].pid, &found[0].note), (1, pid, &json!({ "busy": true })));
        assert_eq!(found[0].meta["session_id"], "s");
        // The first app must not take this for its process dying
        assert!(matches!(next(&rx), Event::Replaced));
        assert!(first.is_replaced());

        let rx = second.attach("k", 2);
        assert_eq!((line(&rx).0, line(&rx).0, line(&rx).0), (3, 4, 5));
        assert!(matches!(next(&rx), Event::CaughtUp));
        second.write("k", "6\n");
        assert_eq!(line(&rx), (6, "got 6".to_string()));

        // Ends while no app is connected
        second.write("k", "7\n");
        assert_eq!(line(&rx).0, 7);
        unsafe { libc::kill(pid as i32, libc::SIGTERM) };
        assert!(matches!(next(&rx), Event::Exit(None)));
        let (third, found) = Client::connect(&dir).unwrap();
        assert!(found[0].exited);
        let rx = third.attach("k", 6);
        assert_eq!(line(&rx).0, 7);
        assert!(matches!(next(&rx), Event::Exit(None)));
        assert!(matches!(next(&rx), Event::CaughtUp));
        third.forget("k");
        std::thread::sleep(Duration::from_millis(100));
        assert!(Client::connect(&dir).unwrap().1.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_full_buffer_holds_the_process_back_and_loses_nothing() {
        let dir = keeper("full", 2_000);
        let (client, _) = Client::connect(&dir).unwrap();
        let (_, rx) = client.spawn(sh("k", "i=0; while [ $i -lt 3000 ]; do i=$((i+1)); echo $i; done; echo last >&2")).unwrap();
        std::thread::sleep(Duration::from_millis(1500));
        let mut waiting = Vec::new();
        while let Ok(Event::Line { seq, data, .. }) = rx.try_recv() {
            waiting.push((seq, data));
        }
        assert!(waiting.len() < 100, "{} lines got through unsaved", waiting.len());
        client.ack("k", waiting.last().unwrap().0);
        let mut out: Vec<String> = waiting.into_iter().map(|l| l.1).collect();
        loop {
            match next(&rx) {
                Event::Line { seq, data, .. } => {
                    assert_eq!(seq as usize, out.len() + 1);
                    out.push(data);
                    client.ack("k", seq);
                }
                Event::Exit(code) => {
                    assert_eq!(code, Some(0));
                    break;
                }
                _ => panic!(),
            }
        }
        out.retain(|l| l != "last");
        assert_eq!(out, (1..=3000).map(|i| i.to_string()).collect::<Vec<_>>());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn processes_get_the_environment_they_are_given_and_stop_on_request() {
        let dir = keeper("env", MAX_BUFFERED);
        let (client, _) = Client::connect(&dir).unwrap();
        let (_, rx) = client.spawn(sh("e", "echo $ONLY-$HOME; exit 3")).unwrap();
        assert_eq!(line(&rx).1, "this-");
        assert!(matches!(next(&rx), Event::Exit(Some(3))));
        assert!(client.spawn(SpawnRequest { cwd: "/nowhere".into(), ..sh("bad", "true") }).is_err());

        // Ignores being asked, so has to be forced
        let (_, rx) = client.spawn(sh("stubborn", "trap '' TERM; echo up; while :; do sleep 0.1; done")).unwrap();
        line(&rx);
        client.kill("stubborn");
        assert!(matches!(next(&rx), Event::Exit(None)));
        let (pid, rx) = client.spawn(sh("unwanted", "trap '' TERM; echo up; while :; do sleep 0.1; done")).unwrap();
        line(&rx);
        client.kill("unwanted");
        client.forget("unwanted");
        std::thread::sleep(KILL_GRACE * 2);
        assert_ne!(unsafe { libc::kill(pid as i32, 0) }, 0, "forgotten before it was stopped");

        let (pid, rx) = client.spawn(sh("quit", "trap '' TERM; echo up; while :; do sleep 0.1; done")).unwrap();
        line(&rx);
        client.shutdown();
        assert!(client.is_gone());
        assert_ne!(unsafe { libc::kill(pid as i32, 0) }, 0, "still running after shutdown");
        assert!(Client::connect(&dir).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
