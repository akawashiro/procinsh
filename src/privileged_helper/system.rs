//! System monitoring subscriptions, snapshot delivery and worker services.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`SubscribeError`] | `pub(super)` | `enum SubscribeError` |
//! | [`Subscription`] | `pub(super)` | `struct Subscription` |
//! | [`SystemMonitor`] | `pub(super)` | `struct SystemMonitor` |
//! | [`SystemMonitorEvent`] | `pub(super)` | `enum SystemMonitorEvent` |
//! | [`join_system_monitor_workers`] | `pub(in crate::privileged_helper)` | `fn join_system_monitor_workers( state: &`[`SystemMonitor`]`, ) -> `[`anyhow::Result`]`<()>` |
//! | [`snapshot_system_monitor`] | `pub(in crate::privileged_helper)` | `fn snapshot_system_monitor( state: &`[`SystemMonitor`]`, ) -> `[`Arc`](std::sync::Arc)`<`[`SystemSnapshot`](crate::ipc::model::system::SystemSnapshot)`>` |
//! | [`stop_system_monitor`] | `pub(in crate::privileged_helper)` | `fn stop_system_monitor(state: &`[`SystemMonitor`]`)` |
//! | [`subscribe_system_monitor`] | `pub(in crate::privileged_helper)` | `fn subscribe_system_monitor( state: &`[`Arc`](std::sync::Arc)`<`[`SystemMonitor`]`>, ) -> `[`Result`]`<`[`Subscription`]`, `[`SubscribeError`]`>` |
//!
//! [`SystemMonitorEvent`] delivers structural snapshots and [`crate::ipc::acquisition::SystemActivity`]
//! sensor observations.

mod activity;
mod files;
mod hardware_capture;
mod ipc;
mod ipoib;
mod rdma;
mod sched;
mod service;
mod signals;
mod snapshot;
mod status;
use service::monotonic_ns;
pub(super) use service::{SubscribeError, Subscription, SystemMonitor, SystemMonitorEvent};
use status::StatusLog;

pub(in crate::privileged_helper) use service::{
    join_system_monitor_workers, snapshot_system_monitor, stop_system_monitor,
    subscribe_system_monitor,
};

fn poll_event_ring(ring: &libbpf_rs::RingBuffer<'_>) -> anyhow::Result<()> {
    let consumed = ring.consume_raw_n(8192);
    if consumed < 0 {
        return Err(std::io::Error::from_raw_os_error(-consumed).into());
    }
    Ok(())
}

fn lost_bpf_events(obj: &libbpf_rs::Object) -> u64 {
    use libbpf_rs::{MapCore, MapFlags};

    obj.maps()
        .find(|m| m.name() == "lost")
        .and_then(|m| m.lookup(&0u32.to_ne_bytes(), MapFlags::ANY).ok().flatten())
        .and_then(|v| v.try_into().ok())
        .map(u64::from_ne_bytes)
        .unwrap_or(0)
}
