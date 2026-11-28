//! The agent's WebSocket to its Server Durable Object.
//!
//! `Agent` owns everything that outlives one connection: running commands, the serial
//! queue, and results not yet delivered. `session` drives one connection: hello, welcome,
//! heartbeats, pings, command frames, batched progress and the outbox.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use anyhow::{Context, bail};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::{Notify, mpsc};
use tokio::time::{Instant, MissedTickBehavior};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_util::sync::CancellationToken;

use crate::commands::{self, Ctx, Outcome, Progress, group_id, is_serial};
use crate::config::{AgentConfig, Paths};
use crate::monitor::{self, MonitorState, Report};
use crate::policy::Policy;
use crate::protocol::{AgentFrame, Command, ErrorCode, EventKind, PROTOCOL_VERSION, ServerFrame};

const WELCOME_TIMEOUT: Duration = Duration::from_secs(30);
const PING_EVERY: Duration = Duration::from_secs(30);
const PROGRESS_EVERY: Duration = Duration::from_secs(1);
const MIN_HEARTBEAT: Duration = Duration::from_secs(5);
/// Time a command gets after its deadline or cancellation to roll back and report, before
/// the agent abandons it.
const GRACE: Duration = Duration::from_secs(180);
const MAX_BACKOFF_SECS: u64 = 60;

/// What the agent runs commands and heartbeats against: podman in production, a fake in tests.
pub trait Host: Send + Sync + 'static {
    fn execute(&self, command: Command, ctx: Ctx) -> impl Future<Output = Outcome> + Send;
    fn heartbeat(&self) -> impl Future<Output = Report> + Send;
}

/// One text-frame connection.
pub trait Transport {
    async fn send(&mut self, text: String) -> anyhow::Result<()>;
    /// Next text frame; `None` when the connection closed. Must be cancel-safe.
    async fn recv(&mut self) -> Option<anyhow::Result<String>>;
}

struct Job {
    id: String,
    command: Command,
    deadline: Instant,
    cancel: CancellationToken,
}

#[derive(Default)]
struct State {
    running: HashMap<String, CancellationToken>,
    /// Results and events waiting for a connection, oldest first.
    outbox: VecDeque<AgentFrame>,
}

pub struct Agent<H: Host> {
    host: Arc<H>,
    policy: Arc<Policy>,
    paths: Arc<Paths>,
    state: Mutex<State>,
    outbox_ready: Notify,
    progress_tx: mpsc::UnboundedSender<(String, String)>,
    progress_rx: tokio::sync::Mutex<mpsc::UnboundedReceiver<(String, String)>>,
    serial_tx: mpsc::UnboundedSender<Job>,
}

impl<H: Host> Agent<H> {
    /// Creates the agent and its serial worker, which lives as long as the agent.
    pub fn start(host: H, policy: Arc<Policy>, paths: Arc<Paths>) -> Arc<Self> {
        let (serial_tx, mut serial_rx) = mpsc::unbounded_channel::<Job>();
        let (progress_tx, progress_rx) = mpsc::unbounded_channel();
        let agent = Arc::new(Self {
            host: Arc::new(host),
            policy,
            paths,
            state: Mutex::default(),
            outbox_ready: Notify::new(),
            progress_tx,
            progress_rx: tokio::sync::Mutex::new(progress_rx),
            serial_tx,
        });
        let weak: Weak<Self> = Arc::downgrade(&agent);
        tokio::spawn(async move {
            while let Some(job) = serial_rx.recv().await {
                let Some(agent) = weak.upgrade() else { break };
                agent.execute(job).await;
            }
        });
        agent
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn running_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.state().running.keys().cloned().collect();
        ids.sort();
        ids
    }

    fn is_running(&self, id: &str) -> bool {
        self.state().running.contains_key(id)
    }

    fn push(&self, frames: impl IntoIterator<Item = AgentFrame>) {
        self.state().outbox.extend(frames);
        self.outbox_ready.notify_one();
    }

    fn push_events(&self, events: Vec<monitor::Event>) {
        if events.is_empty() {
            return;
        }
        self.push(events.into_iter().map(|e| AgentFrame::Event {
            v: PROTOCOL_VERSION,
            kind: e.kind,
            group_id: e.group_id,
            detail: e.detail,
        }));
    }

    fn reject(&self, id: String, code: ErrorCode, message: String) {
        self.push([result_frame(id, Outcome::fail(code, message, Vec::new()))]);
    }

    fn dispatch(self: &Arc<Self>, id: String, deadline_ms: i64, command: Command) {
        let cancel = CancellationToken::new();
        {
            let mut state = self.state();
            let delivered = state
                .outbox
                .iter()
                .any(|f| matches!(f, AgentFrame::Result { id: other, .. } if *other == id));
            // The server re-sends commands it has no result for after a reconnect.
            if delivered || state.running.contains_key(&id) {
                return;
            }
            state.running.insert(id.clone(), cancel.clone());
        }
        tracing::info!("command {id}: {}", command.tag());
        let remaining = deadline_ms.saturating_sub(epoch_ms()).max(0) as u64;
        let job = Job {
            id,
            deadline: Instant::now() + Duration::from_millis(remaining),
            cancel,
            command,
        };
        if is_serial(&job.command) {
            let _ = self.serial_tx.send(job);
        } else {
            let agent = Arc::clone(self);
            tokio::spawn(async move { agent.execute(job).await });
        }
    }

    fn cancel(&self, id: &str) {
        if let Some(token) = self.state().running.get(id) {
            token.cancel();
        }
    }

    async fn execute(&self, job: Job) {
        let group = group_id(&job.command).map(str::to_string);
        let outcome = if job.cancel.is_cancelled() {
            Outcome::fail(
                ErrorCode::Cancelled,
                "cancelled before it started",
                Vec::new(),
            )
        } else if Instant::now() >= job.deadline {
            Outcome::fail(
                ErrorCode::Timeout,
                "deadline passed before it started",
                Vec::new(),
            )
        } else {
            let ctx = Ctx {
                id: job.id.clone(),
                policy: Arc::clone(&self.policy),
                paths: Arc::clone(&self.paths),
                progress: Progress::new(job.id.clone(), self.progress_tx.clone()),
                cancel: job.cancel.clone(),
                deadline: job.deadline,
            };
            let cancel = job.cancel.clone();
            tokio::select! {
                outcome = self.host.execute(job.command, ctx) => outcome,
                _ = async { cancel.cancelled().await; tokio::time::sleep(GRACE).await } => {
                    Outcome::fail(ErrorCode::Cancelled, "cancelled", Vec::new())
                }
                _ = tokio::time::sleep_until(job.deadline + GRACE) => {
                    Outcome::fail(ErrorCode::Timeout, "timed out", Vec::new())
                }
            }
        };
        let violation = outcome
            .error
            .as_ref()
            .filter(|e| e.code == ErrorCode::PolicyDenied)
            .map(|e| e.message.clone());
        let mut frames = vec![result_frame(job.id.clone(), outcome)];
        if let Some(detail) = violation {
            frames.push(AgentFrame::Event {
                v: PROTOCOL_VERSION,
                kind: EventKind::PolicyViolation,
                group_id: group,
                detail,
            });
        }
        {
            let mut state = self.state();
            state.running.remove(&job.id);
            state.outbox.extend(frames);
        }
        self.outbox_ready.notify_one();
    }

    fn handle_text(self: &Arc<Self>, text: &str) {
        if text == "pong" {
            return;
        }
        match serde_json::from_str::<ServerFrame>(text) {
            Ok(ServerFrame::Command { v, id, .. }) if v != PROTOCOL_VERSION => {
                self.reject(
                    id,
                    ErrorCode::Invalid,
                    format!("unsupported protocol version {v}"),
                );
            }
            Ok(ServerFrame::Command {
                id,
                deadline_ms,
                command,
                ..
            }) => self.dispatch(id, deadline_ms, *command),
            Ok(ServerFrame::Cancel { id, .. }) => self.cancel(&id),
            Ok(ServerFrame::Welcome { .. }) => {}
            Err(e) => {
                // A command this agent cannot decode (e.g. from a newer server) still gets an answer.
                let value: serde_json::Value = serde_json::from_str(text).unwrap_or_default();
                if value["type"] == "command"
                    && let Some(id) = value["id"].as_str()
                {
                    self.reject(
                        id.to_string(),
                        ErrorCode::Invalid,
                        format!("cannot decode command: {e}"),
                    );
                } else {
                    tracing::warn!("ignoring frame: {e}");
                }
            }
        }
    }

    async fn flush_outbox<T: Transport>(&self, transport: &mut T) -> anyhow::Result<()> {
        loop {
            let Some(frame) = self.state().outbox.front().cloned() else {
                return Ok(());
            };
            transport.send(encode(&frame)).await?;
            self.state().outbox.pop_front();
        }
    }
}

fn result_frame(id: String, outcome: Outcome) -> AgentFrame {
    AgentFrame::Result {
        v: PROTOCOL_VERSION,
        id,
        ok: outcome.ok,
        error: outcome.error,
        tail: outcome.tail,
        data: outcome.data,
    }
}

fn encode(frame: &AgentFrame) -> String {
    serde_json::to_string(frame).expect("frames serialize")
}

fn epoch_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Static fields of `hello`.
#[derive(Debug, Clone)]
pub struct HelloInfo {
    pub agent_version: String,
    pub hostname: String,
    pub os: String,
    pub kernel: String,
    pub podman_version: String,
    pub policy_hash: String,
}

impl HelloInfo {
    fn frame(&self, running: Vec<String>) -> AgentFrame {
        AgentFrame::Hello {
            v: PROTOCOL_VERSION,
            agent_version: self.agent_version.clone(),
            hostname: self.hostname.clone(),
            os: self.os.clone(),
            kernel: self.kernel.clone(),
            podman_version: self.podman_version.clone(),
            policy_hash: self.policy_hash.clone(),
            running,
        }
    }

    pub async fn gather(policy_hash: String) -> Self {
        let read = |p: &str| {
            std::fs::read_to_string(p)
                .map(|s| s.trim().to_string())
                .unwrap_or_default()
        };
        let os = parse_os_release(&read("/etc/os-release")).unwrap_or_else(|| "linux".into());
        let token = CancellationToken::new();
        let ex = crate::podman::Exec {
            deadline: Instant::now() + Duration::from_secs(15),
            cancel: &token,
            log_file: None,
        };
        let podman_version = ex
            .podman(&["version", "--format", "{{.Client.Version}}"])
            .await
            .map(|o| o.stdout.trim().to_string())
            .unwrap_or_else(|_| "unknown".into());
        Self {
            agent_version: env!("CARGO_PKG_VERSION").to_string(),
            hostname: hostname(),
            os,
            kernel: read("/proc/sys/kernel/osrelease"),
            podman_version,
            policy_hash,
        }
    }
}

pub fn hostname() -> String {
    std::fs::read_to_string("/proc/sys/kernel/hostname")
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| "unknown".into())
}

pub fn parse_os_release(text: &str) -> Option<String> {
    text.lines()
        .find_map(|l| l.strip_prefix("PRETTY_NAME="))
        .map(|v| v.trim().trim_matches('"').to_string())
}

/// Drives one connection until it closes or fails.
pub async fn session<H: Host, T: Transport>(
    agent: &Arc<Agent<H>>,
    transport: &mut T,
    hello: &HelloInfo,
) -> anyhow::Result<()> {
    transport
        .send(encode(&hello.frame(agent.running_ids())))
        .await?;
    let heartbeat_sec = tokio::time::timeout(WELCOME_TIMEOUT, async {
        loop {
            match transport.recv().await {
                None => bail!("connection closed before welcome"),
                Some(Err(e)) => return Err(e),
                Some(Ok(text)) => {
                    if let Ok(ServerFrame::Welcome { heartbeat_sec, .. }) =
                        serde_json::from_str(&text)
                    {
                        return Ok(heartbeat_sec);
                    }
                }
            }
        }
    })
    .await
    .context("no welcome")??;
    tracing::info!("connected, heartbeat every {heartbeat_sec}s");

    let mut heartbeat =
        tokio::time::interval(Duration::from_secs(heartbeat_sec.into()).max(MIN_HEARTBEAT));
    heartbeat.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut ping = tokio::time::interval_at(Instant::now() + PING_EVERY, PING_EVERY);
    let mut progress_tick = tokio::time::interval(PROGRESS_EVERY);
    progress_tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut progress_rx = agent.progress_rx.lock().await;
    let mut latest: HashMap<String, String> = HashMap::new();
    let (report_tx, mut report_rx) = mpsc::channel::<Report>(1);
    let mut beat_in_flight = false;

    agent.flush_outbox(transport).await?;
    loop {
        tokio::select! {
            msg = transport.recv() => match msg {
                None => return Ok(()),
                Some(Err(e)) => return Err(e),
                Some(Ok(text)) => agent.handle_text(&text),
            },
            _ = heartbeat.tick() => {
                if !beat_in_flight {
                    beat_in_flight = true;
                    let host = Arc::clone(&agent.host);
                    let tx = report_tx.clone();
                    tokio::spawn(async move {
                        let _ = tx.send(host.heartbeat().await).await;
                    });
                }
            }
            Some(report) = report_rx.recv() => {
                beat_in_flight = false;
                agent.push_events(report.events);
                let frame = AgentFrame::Heartbeat {
                    v: PROTOCOL_VERSION,
                    ts: epoch_ms(),
                    metrics: report.metrics,
                    groups: report.groups,
                };
                transport.send(encode(&frame)).await?;
            }
            _ = ping.tick() => transport.send("ping".into()).await?,
            Some((id, phase)) = progress_rx.recv() => {
                latest.insert(id, phase);
            }
            _ = progress_tick.tick() => {
                let mut pending: Vec<(String, String)> = latest.drain().collect();
                pending.sort();
                for (id, phase) in pending {
                    if agent.is_running(&id) {
                        let frame = AgentFrame::Progress { v: PROTOCOL_VERSION, id, phase };
                        transport.send(encode(&frame)).await?;
                    }
                }
            }
            _ = agent.outbox_ready.notified() => agent.flush_outbox(transport).await?,
        }
    }
}

/// Exponential backoff with jitter: 1 s, 2 s, 4 s ... capped at 60 s, each scaled by 50–100 %.
pub fn backoff(attempt: u32) -> Duration {
    let base = (1u64 << attempt.min(6)).min(MAX_BACKOFF_SECS) as f64;
    Duration::from_secs_f64(base * (0.5 + rand::random::<f64>() * 0.5))
}

/// `https://host/...` → `wss://host/agent/connect`, `http` → `ws`.
pub fn connect_url(control_url: &str) -> anyhow::Result<url::Url> {
    let mut url = url::Url::parse(control_url).context("invalid control URL")?;
    let scheme = match url.scheme() {
        "https" => "wss",
        "http" => "ws",
        other => bail!("unsupported control URL scheme {other}"),
    };
    url.set_scheme(scheme)
        .map_err(|_| anyhow::anyhow!("cannot set scheme"))?;
    url.set_path("/agent/connect");
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct WsTransport(Ws);

impl Transport for WsTransport {
    async fn send(&mut self, text: String) -> anyhow::Result<()> {
        self.0.send(Message::Text(text.into())).await?;
        Ok(())
    }

    async fn recv(&mut self) -> Option<anyhow::Result<String>> {
        loop {
            match self.0.next().await? {
                Ok(Message::Text(text)) => return Some(Ok(text.as_str().to_string())),
                Ok(Message::Close(_)) => return None,
                Ok(_) => continue,
                Err(e) => return Some(Err(e.into())),
            }
        }
    }
}

async fn connect(url: &url::Url, token: &str) -> anyhow::Result<WsTransport> {
    let mut request = url.as_str().into_client_request()?;
    request.headers_mut().insert(
        "authorization",
        format!("Bearer {token}").parse().context("invalid token")?,
    );
    let (ws, _) = tokio::time::timeout(
        Duration::from_secs(30),
        tokio_tungstenite::connect_async(request),
    )
    .await
    .context("connect timed out")??;
    Ok(WsTransport(ws))
}

/// Production host: podman commands and `/proc` metrics.
pub struct PodmanHost {
    paths: Arc<Paths>,
    monitor: tokio::sync::Mutex<MonitorState>,
}

impl Host for PodmanHost {
    fn execute(&self, command: Command, ctx: Ctx) -> impl Future<Output = Outcome> + Send {
        commands::run(command, ctx)
    }

    fn heartbeat(&self) -> impl Future<Output = Report> + Send {
        monitor::collect(&self.paths, &self.monitor)
    }
}

/// `clify-agent run`: connect, serve, reconnect, forever.
pub async fn run(
    config: AgentConfig,
    policy: Policy,
    policy_hash: String,
    paths: Paths,
) -> anyhow::Result<()> {
    for dir in [
        &paths.data_dir,
        &paths.log_dir,
        &paths.work_dir,
        &paths.quadlet_dir,
    ] {
        std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    let url = connect_url(&config.control_url)?;
    let hello = HelloInfo::gather(policy_hash).await;
    let paths = Arc::new(paths);
    let host = PodmanHost {
        paths: Arc::clone(&paths),
        monitor: tokio::sync::Mutex::default(),
    };
    let agent = Agent::start(host, Arc::new(policy), paths);
    let mut attempt = 0;
    loop {
        let started = Instant::now();
        match connect(&url, &config.agent_token).await {
            Ok(mut transport) => match session(&agent, &mut transport, &hello).await {
                Ok(()) => tracing::info!("connection closed"),
                Err(e) => tracing::warn!("connection lost: {e:#}"),
            },
            Err(e) => tracing::warn!("cannot connect to {url}: {e:#}"),
        }
        if started.elapsed() > Duration::from_secs(MAX_BACKOFF_SECS) {
            attempt = 0;
        }
        let delay = backoff(attempt);
        attempt = attempt.saturating_add(1);
        tokio::time::sleep(delay).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{GroupRef, Metrics, ResultData};
    use serde_json::{Value, json};

    struct FakeHost {
        log: Mutex<Vec<String>>,
        release: Notify,
    }

    impl Host for FakeHost {
        async fn execute(&self, command: Command, ctx: Ctx) -> Outcome {
            {
                self.log.lock().unwrap().push(format!("start {}", ctx.id));
                let outcome = match command {
                    Command::Deploy(_) => {
                        ctx.progress.phase("pulling");
                        ctx.progress.phase("starting");
                        tokio::select! {
                            _ = self.release.notified() => Outcome::ok(ResultData::None {}, vec![]),
                            _ = ctx.cancel.cancelled() => Outcome::fail(ErrorCode::Cancelled, "cancelled", vec![]),
                        }
                    }
                    Command::Stop(_) => Outcome::policy_denied("image quay.io/x is not allowed"),
                    _ => Outcome::ok(ResultData::None {}, vec![]),
                };
                self.log.lock().unwrap().push(format!("end {}", ctx.id));
                outcome
            }
        }

        async fn heartbeat(&self) -> Report {
            {
                Report {
                    metrics: Metrics {
                        cpu_percent: 1.0,
                        load1: 0.1,
                        mem_total_mb: 100,
                        mem_available_mb: 50,
                        disk_total_mb: 1000,
                        disk_free_mb: 500,
                    },
                    groups: vec![],
                    events: vec![],
                }
            }
        }
    }

    struct FakeTransport {
        incoming: mpsc::UnboundedReceiver<String>,
        outgoing: mpsc::UnboundedSender<String>,
    }

    impl Transport for FakeTransport {
        async fn send(&mut self, text: String) -> anyhow::Result<()> {
            self.outgoing
                .send(text)
                .map_err(|_| anyhow::anyhow!("closed"))
        }
        async fn recv(&mut self) -> Option<anyhow::Result<String>> {
            self.incoming.recv().await.map(Ok)
        }
    }

    /// The control plane's end of a fake connection.
    struct Server {
        tx: mpsc::UnboundedSender<String>,
        rx: mpsc::UnboundedReceiver<String>,
        session: tokio::task::JoinHandle<anyhow::Result<()>>,
    }

    impl Server {
        fn send(&self, value: Value) {
            self.tx.send(value.to_string()).unwrap();
        }

        /// Next frame of one of `types`, skipping pings and other frames.
        async fn next(&mut self, types: &[&str]) -> Value {
            loop {
                let text = tokio::time::timeout(Duration::from_secs(3600), self.rx.recv())
                    .await
                    .expect("frame in time")
                    .expect("session open");
                if text == "ping" {
                    if types.contains(&"ping") {
                        return Value::String(text);
                    }
                    continue;
                }
                let value: Value = serde_json::from_str(&text).unwrap();
                if types.contains(&value["type"].as_str().unwrap()) {
                    return value;
                }
            }
        }

        async fn welcome(&mut self) -> Value {
            let hello = self.next(&["hello"]).await;
            self.send(json!({"v": 1, "type": "welcome", "serverId": "srv_01", "heartbeatSec": 60}));
            hello
        }
    }

    fn agent() -> Arc<Agent<FakeHost>> {
        let paths = Paths::from_home(std::env::temp_dir().join("clify-agent-test"));
        Agent::start(
            FakeHost {
                log: Mutex::default(),
                release: Notify::new(),
            },
            Arc::new(crate::policy::test_policy()),
            Arc::new(paths),
        )
    }

    fn connect_fake(agent: &Arc<Agent<FakeHost>>) -> Server {
        let (tx, incoming) = mpsc::unbounded_channel();
        let (outgoing, rx) = mpsc::unbounded_channel();
        let agent = Arc::clone(agent);
        let session = tokio::spawn(async move {
            let mut transport = FakeTransport { incoming, outgoing };
            let hello = HelloInfo {
                agent_version: "0.1.0".into(),
                hostname: "vps-1".into(),
                os: "Debian".into(),
                kernel: "6.12".into(),
                podman_version: "5.4.2".into(),
                policy_hash: "abc".into(),
            };
            session(&agent, &mut transport, &hello).await
        });
        Server { tx, rx, session }
    }

    fn command(id: &str, command: Command) -> Value {
        let deadline = epoch_ms() + 3_600_000;
        json!({"v": 1, "type": "command", "id": id, "deadlineMs": deadline, "command": command})
    }

    fn deploy() -> Command {
        let frame: ServerFrame = serde_json::from_str(include_str!(
            "../../packages/protocol/fixtures/server.command.deploy.json"
        ))
        .unwrap();
        match frame {
            ServerFrame::Command { command, .. } => *command,
            _ => unreachable!(),
        }
    }

    fn health() -> Command {
        Command::Health(GroupRef {
            group_id: "api".into(),
        })
    }

    #[tokio::test(start_paused = true)]
    async fn hello_welcome_heartbeat_ping() {
        let agent = agent();
        let mut server = connect_fake(&agent);
        let hello = server.welcome().await;
        assert_eq!(hello["running"], json!([]));
        assert_eq!(hello["policyHash"], "abc");
        let beat = server.next(&["heartbeat"]).await;
        assert_eq!(beat["metrics"]["memTotalMb"], 100);
        assert_eq!(server.next(&["ping"]).await, "ping");
        server.send(Value::String("pong".into()));
        drop(server.tx);
        assert!(server.session.await.unwrap().is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn serial_commands_queue_and_reads_run_concurrently() {
        let agent = agent();
        let mut server = connect_fake(&agent);
        server.welcome().await;
        server.send(command("d1", deploy()));
        server.send(command("d2", deploy()));
        server.send(command("h1", health()));

        let first = server.next(&["result"]).await;
        assert_eq!(first["id"], "h1");
        {
            let log = agent.host.log.lock().unwrap();
            assert!(log.contains(&"start d1".to_string()));
            assert!(!log.contains(&"start d2".to_string()));
        }
        assert_eq!(agent.running_ids(), vec!["d1", "d2"]);

        agent.host.release.notify_one();
        assert_eq!(server.next(&["result"]).await["id"], "d1");
        agent.host.release.notify_one();
        assert_eq!(server.next(&["result"]).await["id"], "d2");
        let log = agent.host.log.lock().unwrap().clone();
        let pos = |s: &str| log.iter().position(|l| l == s).unwrap();
        assert!(pos("end d1") < pos("start d2"));
    }

    #[tokio::test(start_paused = true)]
    async fn cancel_frames_cancel() {
        let agent = agent();
        let mut server = connect_fake(&agent);
        server.welcome().await;
        server.send(command("d1", deploy()));
        server.send(command("d2", deploy()));
        server.send(json!({"v": 1, "type": "cancel", "id": "d2"}));
        server.send(json!({"v": 1, "type": "cancel", "id": "d1"}));
        let r1 = server.next(&["result"]).await;
        let r2 = server.next(&["result"]).await;
        for (r, id) in [(&r1, "d1"), (&r2, "d2")] {
            assert_eq!(r["id"], id);
            assert_eq!(r["ok"], false);
            assert_eq!(r["error"]["code"], "cancelled");
        }
        // d2 was cancelled while queued and never ran.
        assert!(
            !agent
                .host
                .log
                .lock()
                .unwrap()
                .contains(&"start d2".to_string())
        );
    }

    #[tokio::test(start_paused = true)]
    async fn progress_is_batched_per_second() {
        let agent = agent();
        let mut server = connect_fake(&agent);
        server.welcome().await;
        server.send(command("d1", deploy()));
        let progress = server.next(&["progress", "result"]).await;
        assert_eq!(progress["type"], "progress");
        assert_eq!(progress["id"], "d1");
        assert_eq!(progress["phase"], "starting");
        agent.host.release.notify_one();
        assert_eq!(server.next(&["progress", "result"]).await["type"], "result");
    }

    #[tokio::test(start_paused = true)]
    async fn results_survive_reconnects() {
        let agent = agent();
        let mut server = connect_fake(&agent);
        server.welcome().await;
        server.send(command("d1", deploy()));
        tokio::task::yield_now().await;
        while agent.host.log.lock().unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        drop(server.tx);
        assert!(server.session.await.unwrap().is_ok());

        // Still running at the next hello.
        let mut server = connect_fake(&agent);
        let hello = server.welcome().await;
        assert_eq!(hello["running"], json!(["d1"]));
        drop(server.tx);
        server.session.await.unwrap().unwrap();

        // Finishes while disconnected; delivered after the next welcome.
        agent.host.release.notify_one();
        while !agent.running_ids().is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let mut server = connect_fake(&agent);
        let hello = server.welcome().await;
        assert_eq!(hello["running"], json!([]));
        let result = server.next(&["result"]).await;
        assert_eq!(result["id"], "d1");
        assert_eq!(result["ok"], true);

        // A re-sent command that already has a result is not run again.
        server.send(command("h1", health()));
        server.send(command("h1", health()));
        assert_eq!(server.next(&["result"]).await["id"], "h1");
        let starts = agent
            .host
            .log
            .lock()
            .unwrap()
            .iter()
            .filter(|l| *l == "start h1")
            .count();
        assert_eq!(starts, 1);
    }

    #[tokio::test(start_paused = true)]
    async fn policy_denials_raise_events_and_bad_commands_get_answers() {
        let agent = agent();
        let mut server = connect_fake(&agent);
        server.welcome().await;
        server.send(command(
            "s1",
            Command::Stop(GroupRef {
                group_id: "api".into(),
            }),
        ));
        let result = server.next(&["result"]).await;
        assert_eq!(result["error"]["code"], "policy_denied");
        let event = server.next(&["event"]).await;
        assert_eq!(event["kind"], "policy_violation");
        assert_eq!(event["groupId"], "api");

        server.send(json!({"v": 1, "type": "command", "id": "x1", "deadlineMs": 0, "command": {"_tag": "shell"}}));
        let result = server.next(&["result"]).await;
        assert_eq!(result["id"], "x1");
        assert_eq!(result["error"]["code"], "invalid");

        // Past deadline: refused without running.
        let mut late = command("late", health());
        late["deadlineMs"] = json!(epoch_ms() - 1000);
        server.send(late);
        let result = server.next(&["result"]).await;
        assert_eq!(result["error"]["code"], "timeout");
    }

    #[test]
    fn urls_and_backoff() {
        assert_eq!(
            connect_url("https://clify.example.com").unwrap().as_str(),
            "wss://clify.example.com/agent/connect"
        );
        assert_eq!(
            connect_url("http://localhost:8787/x?y").unwrap().as_str(),
            "ws://localhost:8787/agent/connect"
        );
        assert!(connect_url("ftp://x").is_err());
        for attempt in 0..20 {
            let d = backoff(attempt).as_secs_f64();
            let base = (1u64 << attempt.min(6)).min(60) as f64;
            assert!(d >= base * 0.5 && d <= base, "{attempt}: {d}");
        }
        assert_eq!(
            parse_os_release("NAME=Debian\nPRETTY_NAME=\"Debian GNU/Linux 13 (trixie)\"\n"),
            Some("Debian GNU/Linux 13 (trixie)".into())
        );
    }
}
