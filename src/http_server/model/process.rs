//! Raw process counters and calculations performed after IPC receipt.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`initial_observation`] | `pub(crate)` | `fn initial_observation(current: &`[`ProcessSample`]`) -> `[`ProcessObservation`] |
//! | [`next_observation`] | `pub(crate)` | `fn next_observation(previous: &`[`ProcessSample`]`, current: &`[`ProcessSample`]`) -> `[`ProcessObservation`] |

use crate::ipc::model::process::{
    IoStats, ProcessObservation, ProcessSample, Rates, ticks_per_second,
};
use crate::ipc::{
    model::threads::{ThreadObservation, ThreadSample},
    schema::ProcessId,
};

#[derive(serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
#[serde(remote = "crate::ipc::model::process::IoStats")]
struct IoStatsJson {
    read_bytes: u64,
    write_bytes: u64,
}
impl serde::Serialize for crate::ipc::model::process::IoStats {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        IoStatsJson::serialize(self, s)
    }
}

impl<'de> serde::Deserialize<'de> for crate::ipc::model::process::IoStats {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        IoStatsJson::deserialize(d)
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
#[serde(remote = "crate::ipc::model::process::Rates")]
struct RatesJson {
    minor_faults: Option<f64>,
    major_faults: Option<f64>,
    voluntary_context_switches: Option<f64>,
    nonvoluntary_context_switches: Option<f64>,
    read_bytes: Option<f64>,
    write_bytes: Option<f64>,
}
impl serde::Serialize for crate::ipc::model::process::Rates {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        RatesJson::serialize(self, s)
    }
}

impl<'de> serde::Deserialize<'de> for crate::ipc::model::process::Rates {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        RatesJson::deserialize(d)
    }
}

/// Serializable counters and derived rates, without raw ticks or monotonic sampling state.
#[derive(serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
#[serde(remote = "crate::ipc::model::process::ProcessObservation")]
struct ProcessObservationJson {
    timestamp: u64,
    process_id: ProcessId,
    cpu_percent: Option<f64>,
    rss_bytes: u64,
    vms_bytes: u64,
    minor_faults: u64,
    major_faults: u64,
    voluntary_context_switches: Option<u64>,
    nonvoluntary_context_switches: Option<u64>,
    io: Option<IoStats>,
    rates: Rates,
    threads: Vec<ThreadObservation>,
    cpu: i32,
    nice: i64,
    priority: i64,
}
impl serde::Serialize for crate::ipc::model::process::ProcessObservation {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        ProcessObservationJson::serialize(self, s)
    }
}

impl<'de> serde::Deserialize<'de> for crate::ipc::model::process::ProcessObservation {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        ProcessObservationJson::deserialize(d)
    }
}

/// Raw process and thread counters with monotonic measurement time; no derived rates.
#[derive(serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
#[serde(remote = "crate::ipc::model::process::ProcessSample")]
struct ProcessSampleJson {
    timestamp: u64,
    process_id: ProcessId,
    rss_bytes: u64,
    vms_bytes: u64,
    minor_faults: u64,
    major_faults: u64,
    voluntary_context_switches: Option<u64>,
    nonvoluntary_context_switches: Option<u64>,
    io: Option<IoStats>,
    threads: Vec<ThreadSample>,
    cpu: i32,
    nice: i64,
    priority: i64,
    ticks: u64,
    measured_at: u64,
}
impl serde::Serialize for crate::ipc::model::process::ProcessSample {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        ProcessSampleJson::serialize(self, s)
    }
}

impl<'de> serde::Deserialize<'de> for crate::ipc::model::process::ProcessSample {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        ProcessSampleJson::deserialize(d)
    }
}

/// Produces an initial observation with absent CPU percentages and rates.
pub(crate) fn initial_observation(current: &ProcessSample) -> ProcessObservation {
    use crate::http_server::model::threads::observation_thread_sample;

    ProcessObservation {
        timestamp: current.timestamp,
        process_id: current.process_id,
        rss_bytes: current.rss_bytes,
        vms_bytes: current.vms_bytes,
        minor_faults: current.minor_faults,
        major_faults: current.major_faults,
        voluntary_context_switches: current.voluntary_context_switches,
        nonvoluntary_context_switches: current.nonvoluntary_context_switches,
        io: current.io.clone(),
        cpu: current.cpu,
        nice: current.nice,
        priority: current.priority,
        cpu_percent: None,
        rates: Rates::default(),
        threads: current
            .threads
            .iter()
            .map(observation_thread_sample)
            .collect(),
    }
}

/// Derives rates from monotonic elapsed time for the same process identity.
/// Thread rates match both TID and start time; missing or decreasing counters yield absent rates.
pub(crate) fn next_observation(
    previous: &ProcessSample,
    current: &ProcessSample,
) -> ProcessObservation {
    let mut result = initial_observation(current);
    if previous.process_id == current.process_id {
        let elapsed =
            current.measured_at.saturating_sub(previous.measured_at) as f64 / 1_000_000_000.0;
        if elapsed > 0.0 {
            let rate = |a: u64, b: u64| a.checked_sub(b).map(|d| d as f64 / elapsed);
            result.cpu_percent =
                rate(current.ticks, previous.ticks).map(|r| r / ticks_per_second() * 100.0);
            result.rates.minor_faults = rate(current.minor_faults, previous.minor_faults);
            result.rates.major_faults = rate(current.major_faults, previous.major_faults);
            // Match thread identities so churn cannot make process context-switch rates negative.
            let mut v = Some(0u64);
            let mut n = Some(0u64);
            for (t, observed) in current.threads.iter().zip(&mut result.threads) {
                if let Some(old) = previous
                    .threads
                    .iter()
                    .find(|old| old.tid == t.tid && old.start_time == t.start_time)
                {
                    observed.cpu_percent =
                        rate(t.ticks, old.ticks).map(|r| r / ticks_per_second() * 100.0);
                    v = v
                        .zip(
                            t.voluntary_context_switches
                                .zip(old.voluntary_context_switches)
                                .and_then(|(a, b)| a.checked_sub(b)),
                        )
                        .map(|(a, b)| a + b);
                    n = n
                        .zip(
                            t.nonvoluntary_context_switches
                                .zip(old.nonvoluntary_context_switches)
                                .and_then(|(a, b)| a.checked_sub(b)),
                        )
                        .map(|(a, b)| a + b);
                }
            }
            result.rates.voluntary_context_switches = v.map(|v| v as f64 / elapsed);
            result.rates.nonvoluntary_context_switches = n.map(|v| v as f64 / elapsed);
            if let (Some(a), Some(b)) = (&current.io, &previous.io) {
                result.rates.read_bytes = rate(a.read_bytes, b.read_bytes);
                result.rates.write_bytes = rate(a.write_bytes, b.write_bytes);
            }
        }
    }
    result
}

#[cfg(test)]
mod acquisition_contract_tests {
    use super::*;
    fn sample() -> ProcessSample {
        use crate::ipc::{
            model::{
                process::IoStats,
                threads::{SchedulerPolicy, ThreadSample},
            },
            schema::ProcessId,
        };
        ProcessSample {
            timestamp: 1000,
            process_id: ProcessId {
                pid: 42,
                start_time_ticks: 1,
            },
            rss_bytes: 4096,
            vms_bytes: 8192,
            minor_faults: 10,
            major_faults: 20,
            voluntary_context_switches: Some(1),
            nonvoluntary_context_switches: Some(2),
            io: Some(IoStats {
                read_bytes: 100,
                write_bytes: 200,
            }),
            threads: vec![ThreadSample {
                tid: 42,
                name: "test".into(),
                state: "R".into(),
                cpu: 0,
                priority: 20,
                nice: 0,
                scheduler: SchedulerPolicy::Other,
                affinity: None,
                voluntary_context_switches: Some(10),
                nonvoluntary_context_switches: Some(20),
                ticks: 100,
                start_time: 1,
            }],
            cpu: 0,
            nice: 0,
            priority: 20,
            ticks: 100,
            measured_at: 1_000_000_000,
        }
    }

    #[test]
    fn initial_observation_has_no_rates_or_sampling_state() {
        let current = sample();
        let value = serde_json::to_value(initial_observation(&current)).unwrap();
        assert_eq!(value["rss_bytes"], current.rss_bytes);
        assert!(value["cpu_percent"].is_null());
        assert!(
            value["rates"]
                .as_object()
                .unwrap()
                .values()
                .all(serde_json::Value::is_null)
        );
        assert!(value.get("ticks").is_none());
        assert!(value.get("measured_at").is_none());
        assert!(value["threads"][0]["cpu_percent"].is_null());
        assert!(value["threads"][0].get("ticks").is_none());
        assert!(value["threads"][0].get("start_time").is_none());
    }

    #[test]
    fn next_observation_derives_all_rates_without_mutating_samples() {
        let previous = sample();
        let mut current = previous.clone();
        current.measured_at += 2_000_000_000;
        current.ticks += 40;
        current.minor_faults += 6;
        current.major_faults += 4;
        current.io.as_mut().unwrap().read_bytes += 200;
        current.io.as_mut().unwrap().write_bytes += 400;
        current.threads[0].ticks += 20;
        current.threads[0].voluntary_context_switches = Some(18);
        current.threads[0].nonvoluntary_context_switches = Some(26);
        let observed = next_observation(&previous, &current);
        assert_eq!(
            observed.cpu_percent,
            Some(20.0 / (unsafe { libc::sysconf(libc::_SC_CLK_TCK) } as f64) * 100.0)
        );
        assert_eq!(
            observed.threads[0].cpu_percent,
            Some(10.0 / (unsafe { libc::sysconf(libc::_SC_CLK_TCK) } as f64) * 100.0)
        );
        assert_eq!(observed.rates.minor_faults, Some(3.0));
        assert_eq!(observed.rates.major_faults, Some(2.0));
        assert_eq!(observed.rates.voluntary_context_switches, Some(4.0));
        assert_eq!(observed.rates.nonvoluntary_context_switches, Some(3.0));
        assert_eq!(observed.rates.read_bytes, Some(100.0));
        assert_eq!(observed.rates.write_bytes, Some(200.0));
        assert_eq!(previous.ticks, 100);
        assert_eq!(current.ticks, 140);
    }

    #[test]
    fn thread_churn_counter_resets_missing_io_and_zero_elapsed() {
        let previous = sample();
        let mut current = previous.clone();
        assert!(next_observation(&previous, &current).cpu_percent.is_none());
        current.measured_at += 1_000_000_000;
        current.threads[0].start_time += 1; // Same tid, different thread.
        current.threads[0].ticks = 1;
        current.threads[0].voluntary_context_switches = Some(1);
        current.io = None;
        current.ticks = 1;
        let observed = next_observation(&previous, &current);
        assert!(observed.cpu_percent.is_none());
        assert!(observed.threads[0].cpu_percent.is_none());
        assert_eq!(observed.rates.voluntary_context_switches, Some(0.0));
        assert!(observed.rates.read_bytes.is_none());
        current.threads[0].start_time = previous.threads[0].start_time;
        assert!(
            next_observation(&previous, &current)
                .rates
                .voluntary_context_switches
                .is_none()
        );
        current.threads[0].voluntary_context_switches = None;
        assert!(
            next_observation(&previous, &current)
                .rates
                .voluntary_context_switches
                .is_none()
        );
        current.process_id.start_time_ticks += 1;
        assert!(
            next_observation(&previous, &current)
                .rates
                .minor_faults
                .is_none()
        );
    }
}
