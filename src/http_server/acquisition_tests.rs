//! Integration checks of real helper acquisition followed by main-owned interpretation.
use crate::ipc::{
    model::system::SystemSnapshot,
    schema::{MonitorEvent, MonitorRequest, MonitorResponse},
};
use crate::test_support::{request_helper_process, start_helper_process};
use std::time::{Duration, Instant};

fn collect_system_snapshot() -> SystemSnapshot {
    let mut helper = start_helper_process();
    let MonitorResponse::Started { session, initial } =
        request_helper_process(&mut helper, MonitorRequest::ObserveSystem).unwrap()
    else {
        panic!("expected system session")
    };
    let mut event = Some(initial);
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(MonitorEvent::AcquiredSnapshot(snapshot)) = event.take()
            && snapshot.captured_at != 0
        {
            let snapshot = super::processing::interpret_snapshot_fixture((*snapshot).clone());
            request_helper_process(&mut helper, MonitorRequest::Close { session }).unwrap();
            return snapshot;
        }
        assert!(Instant::now() < deadline, "system snapshot did not arrive");
        let MonitorResponse::Event {
            event: next,
            closed,
        } = request_helper_process(&mut helper, MonitorRequest::Poll { session }).unwrap()
        else {
            panic!("expected event")
        };
        assert!(!closed);
        event = next;
        std::thread::sleep(Duration::from_millis(10));
    }
}

mod native_process {
    use crate::{
        ipc::{
            acquisition::{AuxData, EnvironmentData},
            descriptors::FileDescriptors,
            schema::{AcquiredData, MonitorRequest, MonitorResponse, ProcessId, ProcessResource},
        },
        test_support::{request_helper_process, start_helper_process},
    };
    fn acquire(id: ProcessId, resource: ProcessResource) -> anyhow::Result<AcquiredData> {
        let mut helper = start_helper_process();
        match request_helper_process(&mut helper, MonitorRequest::Process { id, resource })? {
            MonitorResponse::Data(data) => Ok(data),
            _ => anyhow::bail!("unexpected data response"),
        }
    }
    pub(super) fn collect_file_descriptors(id: ProcessId) -> anyhow::Result<FileDescriptors> {
        let AcquiredData::Fds(mut data) = acquire(id, ProcessResource::Fds)? else {
            anyhow::bail!("expected fds")
        };
        crate::http_server::analysis::descriptors::resolve_descriptor_relations(&mut data);
        Ok(data)
    }
    pub(super) fn require_socket_metadata(id: ProcessId, fd: i32) {
        let descriptors = collect_file_descriptors(id).unwrap();
        let entry = descriptors
            .entries
            .iter()
            .find(|entry| entry.fd == fd as u32)
            .unwrap();
        assert!(
            entry.protocol.is_some(),
            "socket metadata access is required"
        );
    }
    pub(super) fn read_environment(id: ProcessId) -> anyhow::Result<EnvironmentData> {
        let AcquiredData::Environment(data) = acquire(id, ProcessResource::Environment)? else {
            anyhow::bail!("expected environment")
        };
        Ok(data)
    }
    pub(super) fn read_auxiliary_vector(id: ProcessId) -> anyhow::Result<AuxData> {
        let AcquiredData::Auxv(data) = acquire(id, ProcessResource::Auxv)? else {
            anyhow::bail!("expected auxv")
        };
        Ok(data)
    }
}

#[path = "acquisition_tests/process.rs"]
mod process;
#[path = "acquisition_tests/system.rs"]
mod system;

/// Check symbolication, register classification and disassembly after real IPC.
#[tokio::test(flavor = "multi_thread")]
async fn live_samples_are_interpreted_by_main() {
    use crate::{
        http_server::{
            client::{create_monitor_client, observe_monitor_client, poll_observation_session},
            protocol::MonitorEvent,
        },
        test_support::process::{assert_detached_target, create_target},
    };
    for name in [
        "sleeping",
        "busy_loop",
        "recursive",
        "recursive_no_fp",
        "recursive_no_fp_nopie",
        "shared_no_fp",
        "blocked_stack",
    ] {
        let target = create_target(name);
        let mut helper = start_helper_process();
        let MonitorResponse::Data(crate::ipc::schema::AcquiredData::Maps(maps)) =
            request_helper_process(
                &mut helper,
                MonitorRequest::Process {
                    id: target.id,
                    resource: crate::ipc::schema::ProcessResource::Maps,
                },
            )
            .unwrap()
        else {
            panic!("expected mappings")
        };
        let client = create_monitor_client(helper.socket.try_clone().unwrap(), false).unwrap();
        let mut session =
            observe_monitor_client(&client, MonitorRequest::ObserveProcess { id: target.id })
                .await
                .unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut event = session.initial.take();
        let mut first_timestamp = None;
        let mut complete_blocked_stack = false;
        let mut bounded_blocked_stack = false;
        let mut interpreted = false;
        let mut advanced = false;
        let mut latest = serde_json::Value::Null;
        while Instant::now() < deadline {
            if let Some(MonitorEvent::Observation(value)) = event.take() {
                for sample in value["live_samples"].as_array().unwrap() {
                    latest = sample.clone();
                    if sample["sampled_at"].is_null() {
                        continue;
                    }
                    let registers = sample["registers"].as_array().unwrap();
                    assert!(
                        if cfg!(target_arch = "aarch64") {
                            matches!(registers.len(), 33 | 34)
                        } else {
                            registers.len() == 18
                        },
                        "{sample}"
                    );
                    assert_eq!(sample["architecture"], std::env::consts::ARCH);
                    let code = &sample["disassembly"];
                    assert!(!code["bytes"].as_array().unwrap().is_empty());
                    assert!(code.get("preceding_bytes").is_none());
                    assert_eq!(code["instructions"][0]["address"], code["address"]);
                    assert_eq!(code["instructions"][0]["current"], true);
                    let frames = sample["call_stack"].as_array().unwrap();
                    let main = frames.iter().any(|f| f["symbol"] == "main");
                    interpreted |= match name {
                        "busy_loop" => true,
                        "shared_no_fp" => {
                            main && frames
                                .iter()
                                .filter(|f| f["symbol"] == "shared_recurse")
                                .count()
                                >= 13
                                && frames.iter().any(|f| {
                                    f["address"]
                                        .as_str()
                                        .and_then(|address| {
                                            u64::from_str_radix(
                                                address.trim_start_matches("0x"),
                                                16,
                                            )
                                            .ok()
                                        })
                                        .is_some_and(|address| {
                                            maps.maps.iter().any(|m| {
                                                crate::ipc::model::memory::memory_map_contains(
                                                    &m.mapping, address,
                                                ) && m
                                                    .mapping
                                                    .pathname
                                                    .as_deref()
                                                    .is_some_and(|p| p.contains("libc.so"))
                                            })
                                        })
                                })
                        }
                        "blocked_stack" => {
                            let names = if cfg!(target_arch = "aarch64") {
                                ["X19", "X20", "X21", "X22"]
                            } else {
                                ["R12", "R13", "R14", "R15"]
                            };
                            if frames.iter().any(|f| f["symbol"] == "blocked_leaf") {
                                for (register_name, expected) in names.into_iter().zip([
                                    0x12345678_u64,
                                    0x23456789,
                                    0x3456789a,
                                    0x456789ab,
                                ]) {
                                    let register = registers
                                        .iter()
                                        .find(|r| r["name"] == register_name)
                                        .unwrap();
                                    assert_eq!(register["value"], format!("0x{expected:016x}"));
                                }
                                complete_blocked_stack |= main;
                                bounded_blocked_stack |= sample["unwind_stop"]
                                    .as_str()
                                    .unwrap()
                                    .contains("stack snapshot exhausted");
                            }
                            complete_blocked_stack && bounded_blocked_stack
                        }
                        "sleeping" => main,
                        _ => {
                            main && frames.len() >= 4
                                && frames.iter().any(|f| f["symbol"] == "foo")
                                && frames
                                    .iter()
                                    .any(|f| f["source_file"].is_string() && f["line"].is_u64())
                        }
                    };
                    let timestamp = sample["sampled_at"].as_u64().unwrap();
                    if let Some(first) = first_timestamp {
                        advanced |= timestamp > first;
                    } else {
                        first_timestamp = Some(timestamp);
                    }
                }
            }
            if interpreted && advanced {
                break;
            }
            if name == "blocked_stack" && advanced {
                // The fixture alternates shallow/deep stacks every 100 ms, while
                // the helper publishes once per second. Fresh bootstrap captures
                // sample both phases without aliasing the publication cadence.
                drop(session);
                tokio::time::sleep(Duration::from_millis(137)).await;
                session = observe_monitor_client(
                    &client,
                    MonitorRequest::ObserveProcess { id: target.id },
                )
                .await
                .unwrap();
                event = session.initial.take();
            } else {
                tokio::time::sleep(Duration::from_millis(20)).await;
                let (next, closed) = poll_observation_session(&session).await.unwrap();
                assert!(!closed);
                event = next;
            }
        }
        assert!(
            interpreted && advanced,
            "{name}: interpreted={interpreted}, advanced={advanced}: {latest}"
        );
        assert_detached_target(&target);
        drop(session);
        drop(client);
        drop(helper);
        assert_detached_target(&target);
    }
}
