//! BPF signal_generate collection, bounded batching, and process identity checks.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`SignalCollector`] | `pub(super)` | `struct SignalCollector` |
//! | [`create_signal_collector`] | `pub(super)` | `fn create_signal_collector() -> `[`Result`]`<`[`SignalCollector`]`>` |
//! | [`poll_signal_collector`] | `pub(super)` | `fn poll_signal_collector(state: &`[`SignalCollector`]`) -> `[`Result`]`<()>` |
//! | [`drain_signal_collector`] | `pub(super)` | `fn drain_signal_collector( state: &`[`SignalCollector`]`, _snapshot: &`[`SystemSnapshot`]`, ) -> `[`Vec`]`<`[`SignalSample`]`>` |
//! | [`lost_signal_collector`] | `pub(super)` | `fn lost_signal_collector(state: &`[`SignalCollector`]`) -> u64` |
//!
//! Drained observations use [`SignalSample`]; main matches them against captured process identities.

use crate::ipc::model::system::SystemSnapshot;
use anyhow::{Context, Result};
use libbpf_rs::{MapCore, MapFlags, ObjectBuilder, RingBufferBuilder};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicU64, Ordering},
};

const MAX_EVENTS: usize = 1024;

use crate::ipc::activity::SignalSample;
/// Owns the signal_generate hook and a bounded batch of process-level observations.
/// At most 1024 events are retained between service drains. Excess events contribute
/// to `lost`, independently of other sensors. Main matches process identities.
pub(super) struct SignalCollector {
    ring: libbpf_rs::RingBuffer<'static>,
    _links: Vec<libbpf_rs::Link>,
    obj: libbpf_rs::Object,
    queue: Arc<Mutex<Vec<SignalSample>>>,
    drops: Arc<AtomicU64>,
}

pub(super) fn create_signal_collector() -> Result<SignalCollector> {
    let obj = ObjectBuilder::default()
        .open_memory(include_bytes!(concat!(env!("OUT_DIR"), "/signals.bpf.o")))?
        .load()
        .context("signal collection requires CAP_BPF / CAP_PERFMON and compatible BTF")?;
    let mut links = Vec::new();
    for prog in obj.progs_mut() {
        links.push(prog.attach().context("attach signal_generate")?);
    }
    let queue = Arc::new(Mutex::new(Vec::new()));
    let q = queue.clone();
    let drops = Arc::new(AtomicU64::new(0));
    let d = drops.clone();
    let map = obj
        .maps()
        .find(|m| m.name() == "events")
        .context("signal events map")?;
    let mut builder = RingBufferBuilder::new();
    builder.add(&map, move |bytes| {
        if let Some(sample) = decode_signal(bytes) {
            let mut queue = q.lock().unwrap();
            if queue.len() < MAX_EVENTS {
                queue.push(sample);
            } else {
                d.fetch_add(1, Ordering::Relaxed);
            }
        }
        0
    })?;
    Ok(SignalCollector {
        ring: builder.build()?,
        _links: links,
        obj,
        queue,
        drops,
    })
}

pub(super) fn poll_signal_collector(state: &SignalCollector) -> Result<()> {
    let consumed = state.ring.consume_raw_n(8192);
    if consumed < 0 {
        return Err(std::io::Error::from_raw_os_error(-consumed).into());
    }
    Ok(())
}

pub(super) fn drain_signal_collector(
    state: &SignalCollector,
    _snapshot: &SystemSnapshot,
) -> Vec<SignalSample> {
    state.queue.lock().unwrap().drain(..).collect()
}

pub(super) fn lost_signal_collector(state: &SignalCollector) -> u64 {
    state
        .obj
        .maps()
        .find(|m| m.name() == "lost")
        .and_then(|m| m.lookup(&0u32.to_ne_bytes(), MapFlags::ANY).ok().flatten())
        .and_then(|v| v.try_into().ok())
        .map(u64::from_ne_bytes)
        .unwrap_or(0)
        .saturating_add(state.drops.load(Ordering::Relaxed))
}

fn decode_signal(bytes: &[u8]) -> Option<SignalSample> {
    if bytes.len() != 40 {
        return None;
    }
    let u64at = |i| u64::from_ne_bytes(bytes[i..i + 8].try_into().unwrap());
    let u32at = |i| u32::from_ne_bytes(bytes[i..i + 4].try_into().unwrap());
    Some(SignalSample {
        timestamp_ns: u64at(0),
        src_start: u64at(8),
        dst_start: u64at(16),
        src_pid: u32at(24),
        dst_pid: u32at(28),
        signal: u32at(32) as i32,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signal_sample_decoding_and_pid_reuse() {
        assert!(decode_signal(&[0; 39]).is_none());
        let mut bytes = [0u8; 40];
        bytes[0..8].copy_from_slice(&123456u64.to_ne_bytes());
        bytes[8..16].copy_from_slice(&1_000_000_000u64.to_ne_bytes());
        bytes[16..24].copy_from_slice(&2_000_000_000u64.to_ne_bytes());
        bytes[24..28].copy_from_slice(&42u32.to_ne_bytes());
        bytes[28..32].copy_from_slice(&43u32.to_ne_bytes());
        bytes[32..36].copy_from_slice(&libc::SIGUSR1.to_ne_bytes());
        let sample = decode_signal(&bytes).unwrap();
        assert_eq!(
            (sample.timestamp_ns, sample.src_start, sample.dst_start),
            (123456, 1_000_000_000, 2_000_000_000)
        );
        assert_eq!(
            (sample.src_pid, sample.dst_pid, sample.signal),
            (42, 43, libc::SIGUSR1)
        );
    }
}
