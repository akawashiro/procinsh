//! Acquire raw process/thread counters and assemble process and thread observations.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`capture_sample`] | `pub(super)` | `fn capture_sample(id: `[`ProcessId`]`) -> `[`Result`]`<`[`ProcessSample`]`>` |
//! | [`collect_process_observation`] | `pub(in crate::privileged_helper)` | `fn collect_process_observation( id: `[`ProcessId`]`, ) -> `[`Result`]`<`[`crate::ipc::acquisition::ObservationData`]`>` |
//! | [`collect_thread_observation`] | `pub(in crate::privileged_helper)` | `fn collect_thread_observation( id: `[`ProcessId`]`, ) -> `[`Result`]`<`[`crate::ipc::acquisition::ObservationData`]`>` |

use crate::ipc::model::process::ProcessSample;
use crate::{
    ipc::schema::ProcessId,
    privileged_helper::process::{self, procfs, threads},
};
use anyhow::Result;

pub(super) fn capture_sample(id: ProcessId) -> Result<ProcessSample> {
    process::validate_process_id(id)?;
    let stat = procfs::read_process_stat(&format!("/proc/{}/stat", id.pid))?;
    let now = crate::ipc::model::process::monotonic_ns();
    let ts: Vec<_> = threads::collect_thread_ids(id)?
        .into_iter()
        .filter_map(|tid| threads::read_thread_sample(id, tid).ok())
        .collect();
    // /proc/PID/status contains only the leader's context switches: sum all live threads.
    let voluntary = ts
        .iter()
        .map(|t| t.voluntary_context_switches)
        .sum::<Option<u64>>();
    let nonvoluntary = ts
        .iter()
        .map(|t| t.nonvoluntary_context_switches)
        .sum::<Option<u64>>();
    let io = procfs::read_process_io_stats(id).ok();
    process::validate_process_id(id)?;
    Ok(ProcessSample {
        timestamp: crate::privileged_helper::timestamp_ms(),
        process_id: id,
        rss_bytes: stat.rss,
        vms_bytes: stat.vms,
        minor_faults: stat.minor_faults,
        major_faults: stat.major_faults,
        voluntary_context_switches: voluntary,
        nonvoluntary_context_switches: nonvoluntary,
        io,
        threads: ts,
        cpu: stat.cpu,
        nice: stat.nice,
        priority: stat.priority,
        ticks: stat.ticks,
        measured_at: now,
    })
}

pub(in crate::privileged_helper) fn collect_process_observation(
    id: ProcessId,
) -> Result<crate::ipc::acquisition::ObservationData> {
    Ok(crate::ipc::acquisition::ObservationData {
        process_sample: capture_sample(id)?,
        threads_only: false,
    })
}

pub(in crate::privileged_helper) fn collect_thread_observation(
    id: ProcessId,
) -> Result<crate::ipc::acquisition::ObservationData> {
    Ok(crate::ipc::acquisition::ObservationData {
        process_sample: capture_sample(id)?,
        threads_only: true,
    })
}
