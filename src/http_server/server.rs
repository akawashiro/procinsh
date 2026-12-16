//! Bind HTTP and agent listeners and manage application shutdown.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`ServerConfig`] | `pub(crate)` | `struct ServerConfig` |
//! | [`serve_http_requests`] | `pub(super)` | `async fn serve_http_requests( config: `[`ServerConfig`]`, client: `[`super::client::MonitorClient`]`, ) -> `[`Result`]`<()>` |

use super::{hosts, router::router};
use anyhow::{Context, Result};
use axum::http::uri::Authority;
use std::{net::SocketAddr, sync::Arc, time::Duration};
use tokio::{
    signal::unix::{SignalKind, signal},
    sync::watch,
    task::JoinSet,
};

/// Listeners and the links to other hosts.
pub(crate) struct ServerConfig {
    pub(crate) listen: SocketAddr,
    pub(crate) public_origin: Option<Authority>,
    /// Addresses on which this hub accepts agents.
    pub(crate) accept_agents: Vec<SocketAddr>,
    /// The hub address this agent links to.
    pub(crate) connect: Option<String>,
    /// The name shown by a hub; the kernel host name by default.
    pub(crate) host_name: Option<String>,
    pub(crate) agent_token: Option<String>,
    /// Allow Build ID queries for missing frame names on this host.
    pub(crate) debuginfod: bool,
    /// Privacy mode's logblur level (1–4), or `None` when it is off.
    pub(crate) privacy_level: Option<u8>,
}

/// Bind HTTP and agent sockets before serving, then drain them on shutdown.
pub(super) async fn serve_http_requests(
    config: ServerConfig,
    client: super::client::MonitorClient,
) -> Result<()> {
    use crate::http_server::{
        hosts::{create_host_registry, local_host_info},
        state::{remote_app_state, stop_app_state},
    };

    let listener = tokio::net::TcpListener::bind(config.listen)
        .await
        .with_context(|| format!("could not bind HTTP listener on {}", config.listen))?;
    let address = listener.local_addr()?;
    let mut agent_listeners = Vec::with_capacity(config.accept_agents.len());
    for address in &config.accept_agents {
        let listener = tokio::net::TcpListener::bind(address)
            .await
            .with_context(|| format!("could not bind agent listener on {address}"))?;
        agent_listeners.push(listener);
    }
    let mut interrupt =
        signal(SignalKind::interrupt()).context("could not install SIGINT handler")?;
    let mut terminate =
        signal(SignalKind::terminate()).context("could not install SIGTERM handler")?;
    let interval = Duration::from_secs(1);
    let info = local_host_info(config.host_name);
    let registry = Arc::new(create_host_registry(info.clone()));
    let state = Arc::new(remote_app_state(interval, client.clone(), registry.clone()));
    let (shutdown, _) = watch::channel(false);
    let token: Option<Arc<str>> = config.agent_token.map(Into::into);
    let mut links = JoinSet::new();
    for listener in agent_listeners {
        log::info!(
            "accepting agents on {} as host {}",
            listener.local_addr()?,
            info.name
        );
        links.spawn(hosts::run_agent_listener(
            listener,
            registry.clone(),
            token.clone(),
            shutdown.subscribe(),
        ));
    }
    if let Some(address) = config.connect {
        log::info!("linking to hub {address} as host {}", info.name);
        links.spawn(hosts::run_hub_connector(
            address,
            info,
            token,
            client,
            shutdown.subscribe(),
        ));
    }
    if !address.ip().is_loopback() {
        log::warn!(
            "Warning: remote access exposes process memory and environment variables without authentication or TLS. Use only on a trusted network."
        );
    }
    let app = router(state.clone(), address, config.public_origin);
    let version = env!("CARGO_PKG_VERSION");
    log::info!("procinsh {version} listening on http://{address} interval={interval:?}");
    let result = axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let signal = tokio::select! {
                _ = interrupt.recv() => "SIGINT",
                _ = terminate.recv() => "SIGTERM",
            };
            log::info!("received {signal}; shutting down");
            stop_app_state(&state);
            shutdown.send_replace(true);
        })
        .await
        .context("HTTP server failed");
    while links.join_next().await.is_some() {}
    log::info!("procinsh stopped");
    result
}
