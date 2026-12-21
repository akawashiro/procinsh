//! The agent side of a hub link: reconnects with backoff and answers the hub's
//! requests with this host's helper.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`run_hub_connector`] | `pub(in crate::http_server)` | `async fn run_hub_connector( address: `[`String`]`, info: `[`HostInfo`]`, token: `[`Option`]`<`[`Arc`]`<str>>, client: `[`MonitorClient`]`, mut shutdown: `[`watch::Receiver`]`<bool>, )` |

use super::identity::HostInfo;
use super::listener::{IDLE_TIMEOUT, PING_INTERVAL};
use super::wire::AgentResponse;
use super::wire::{self, Message};
use crate::http_server::client::MonitorClient;
use crate::{
    http_server::protocol::{MonitorEvent, MonitorResponse},
    ipc::schema::MonitorRequest,
};
use anyhow::{Context, Result, bail};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    net::TcpStream,
    sync::{Semaphore, mpsc, watch},
    time::timeout,
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const MIN_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(30);
/// A session that lasted this long resets the reconnect backoff.
const STABLE_SESSION: Duration = Duration::from_secs(30);
/// Hub requests answered at once, matching the helper's request queue.
const CONCURRENT_REQUESTS: usize = 64;

/// Keeps a link to the hub at `address` until `shutdown` changes.
pub(in crate::http_server) async fn run_hub_connector(
    address: String,
    info: HostInfo,
    token: Option<Arc<str>>,
    client: MonitorClient,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut backoff = MIN_BACKOFF;
    loop {
        let started = Instant::now();
        let result = tokio::select! {
            result = run_agent_session(&address, &info, token.as_deref(), &client) => result,
            _ = shutdown.changed() => return,
        };
        match result {
            Ok(()) => log::info!("hub {address} closed the agent link"),
            Err(error) => log::warn!("agent link to hub {address}: {error:#}"),
        }
        if started.elapsed() >= STABLE_SESSION {
            backoff = MIN_BACKOFF;
        }
        // Up to 20% jitter keeps many agents from reconnecting in step.
        let jitter = backoff.mul_f64(f64::from(std::process::id() % 21) / 100.0);
        tokio::select! {
            _ = tokio::time::sleep(backoff + jitter) => {}
            _ = shutdown.changed() => return,
        }
        backoff = (backoff * 2).min(MAX_BACKOFF);
    }
}

/// Observation sessions this link started. The hub may poll and close only these,
/// never the sessions of this host's own viewers.
#[derive(Default)]
struct Sessions(Mutex<HashMap<u64, bool>>);

/// Records a started session, and forgets `used` once it is closed or failed.
fn update_sessions(
    state: &Sessions,
    used: Option<u64>,
    closing: bool,
    process_scene: bool,
    response: &AgentResponse,
) {
    let mut sessions = state.0.lock().unwrap();
    if let Ok(MonitorResponse::Started { session, .. }) = response {
        sessions.insert(*session, process_scene);
    }
    let ended = closing
        || matches!(
            response,
            Ok(MonitorResponse::Event { closed: true, .. }) | Err(_)
        );
    if let Some(session) = used
        && ended
    {
        sessions.remove(&session);
    }
}

fn drain_sessions(state: &Sessions) -> Vec<u64> {
    state.0.lock().unwrap().drain().map(|(id, _)| id).collect()
}

async fn answer_monitor_request(
    client: &MonitorClient,
    sessions: &Sessions,
    request: MonitorRequest,
    process_scene: bool,
) -> AgentResponse {
    use crate::http_server::client::request_monitor_client;

    let (used, closing) = match &request {
        MonitorRequest::Poll { session } => (Some(*session), false),
        MonitorRequest::Close { session } => (Some(*session), true),
        _ => (None, false),
    };
    let send_scene = match used {
        Some(session) => *sessions
            .0
            .lock()
            .unwrap()
            .get(&session)
            .ok_or("unknown observation session")?,
        None => process_scene,
    };
    let mut response = request_monitor_client(client, request)
        .await
        .map_err(|error| format!("{error:#}"));
    // Older hubs may only understand full process observations.
    if !send_scene
        && let Ok(MonitorResponse::Event { event, .. }) = &mut response
        && matches!(event, Some(MonitorEvent::ProcessScene(_)))
    {
        *event = None;
    }
    update_sessions(sessions, used, closing, send_scene, &response);
    response
}

async fn run_agent_session(
    address: &str,
    info: &HostInfo,
    token: Option<&str>,
    client: &MonitorClient,
) -> Result<()> {
    use crate::http_server::client::close_monitor_client;

    let mut stream = timeout(CONNECT_TIMEOUT, TcpStream::connect(address))
        .await
        .context("connect timed out")??;
    stream.set_nodelay(true)?;
    wire::write_host_message(
        &mut stream,
        Message::Hello {
            protocol: wire::PROTOCOL,
            host: info.name.clone(),
            machine_id: info.machine_id.clone(),
            version: info.version.clone(),
            kernel: info.kernel.clone(),
            arch: info.arch.clone(),
            token: token.map(str::to_owned),
            process_memory: true,
        },
    )
    .await?;
    match timeout(CONNECT_TIMEOUT, wire::read_host_message(&mut stream))
        .await
        .context("hub welcome timed out")??
    {
        Message::Welcome { .. } => {}
        Message::Reject { reason } => bail!("hub rejected this agent: {reason}"),
        _ => bail!("hub did not answer hello"),
    }
    log::info!("agent {} linked to hub {address}", info.name);
    let (mut reader, mut writer) = stream.into_split();
    let (outgoing, mut sending) = mpsc::channel::<Message>(CONCURRENT_REQUESTS + 8);
    let writing = tokio::spawn(async move {
        while let Some(message) = sending.recv().await {
            wire::write_host_message(&mut writer, message).await?;
        }
        anyhow::Ok(())
    });
    let (messages, mut incoming) = mpsc::channel(8);
    let reading = tokio::spawn(async move {
        loop {
            let message = wire::read_host_message(&mut reader).await;
            let failed = message.is_err();
            if messages.send(message).await.is_err() || failed {
                break;
            }
        }
    });
    let sessions = Arc::new(Sessions::default());
    let permits = Arc::new(Semaphore::new(CONCURRENT_REQUESTS));
    let mut ping = tokio::time::interval(PING_INTERVAL);
    let mut last_message = Instant::now();
    let result: Result<()> = async {
        loop {
            tokio::select! {
                message = incoming.recv() => {
                    let Some(message) = message else { return Ok(()) };
                    last_message = Instant::now();
                    match message? {
                        Message::Request { id, mut request, process_scene, instruction_context } => {
                            if let MonitorRequest::ProcessMemory { instruction_context: flag, .. } = &mut request {
                                *flag = instruction_context;
                            }
                            let permit = permits
                                .clone()
                                .try_acquire_owned()
                                .map_err(|_| anyhow::anyhow!("hub exceeded the request limit"))?;
                            let (client, sessions, outgoing) =
                                (client.clone(), sessions.clone(), outgoing.clone());
                            tokio::spawn(async move {
                                let response = answer_monitor_request(&client, &sessions, request, process_scene).await;
                                let _ = outgoing.send(Message::Response { id, response }).await;
                                drop(permit);
                            });
                        }
                        Message::Ping => drop(outgoing.try_send(Message::Pong)),
                        Message::Pong => {}
                        _ => bail!("unexpected message from hub"),
                    }
                }
                _ = ping.tick() => {
                    if writing.is_finished() {
                        bail!("hub link writer stopped");
                    }
                    if last_message.elapsed() > IDLE_TIMEOUT {
                        bail!("hub link idle for {IDLE_TIMEOUT:?}");
                    }
                    drop(outgoing.try_send(Message::Ping));
                }
            }
        }
    }
    .await;
    reading.abort();
    writing.abort();
    // Observation sessions of this link have no reader anymore.
    for session in drain_sessions(&sessions) {
        close_monitor_client(client, session);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{http_server::hosts_link_tests::scripted_helper, ipc::schema::ProcessId};

    #[tokio::test]
    async fn legacy_hub_only_receives_observations() {
        let client = scripted_helper("agent", serde_json::Value::Null, Arc::default());
        let sessions = Sessions::default();
        let id = ProcessId {
            pid: 7,
            start_time_ticks: 1,
        };
        let MonitorResponse::Started {
            session,
            initial: MonitorEvent::Observation(_),
        } = answer_monitor_request(
            &client,
            &sessions,
            MonitorRequest::ObserveProcess { id },
            false,
        )
        .await
        .unwrap()
        else {
            panic!("expected an initial observation")
        };
        // The scripted helper sends a scene sample on the first poll.
        assert!(matches!(
            answer_monitor_request(&client, &sessions, MonitorRequest::Poll { session }, false)
                .await,
            Ok(MonitorResponse::Event {
                event: None,
                closed: false
            })
        ));
    }
}
