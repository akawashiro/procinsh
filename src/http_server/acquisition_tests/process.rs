use super::native_process;
use std::time::Duration;

#[derive(Debug, serde::Serialize, serde::Deserialize)]
struct EnvironmentSnapshot {
    process_id: crate::ipc::schema::ProcessId,
    captured_at: u64,
    entries: Vec<crate::http_server::analysis::details::EnvironmentEntry>,
    lossy_utf8: bool,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
struct AuxVectorSnapshot {
    process_id: crate::ipc::schema::ProcessId,
    captured_at: u64,
    word_bits: u8,
    entries: Vec<crate::http_server::analysis::details::AuxEntry>,
}

#[test]
fn netns_fd_list_resolves_peers_separately_from_shared_holders() {
    use crate::test_support::process::create_network_namespace_target;

    use {
        crate::ipc::model::socket_types::{SocketConnectionStatus, SocketState},
        std::os::fd::AsRawFd,
    };
    for separate in [false, true] {
        let fixture = create_network_namespace_target(separate);
        let details = native_process::collect_file_descriptors(fixture.target.id).unwrap();
        let entry = details.entries.iter().find(|entry| entry.fd == 61).unwrap();
        assert_eq!(entry.state, Some(SocketState::Connected));
        assert_eq!(
            entry.connection_status,
            Some(SocketConnectionStatus::PeerPresent)
        );
        assert!(entry.peer_inode.is_some(), "{:?}", details.warnings);
        assert!(
            entry
                .peers
                .iter()
                .any(|peer| peer.process_id == fixture.peer_id && peer.fd == 61),
            "{entry:?}"
        );
        assert!(!entry.peers.iter().any(|peer| peer.fd == 63));
        assert!(
            entry
                .holders
                .iter()
                .any(|holder| holder.process_id == fixture.peer_id && holder.fd == 63)
        );
        let inherited = details.entries.iter().find(|entry| entry.fd == 0).unwrap();
        let self_id =
            crate::test_support::process::read_process_id(std::process::id() as i32).unwrap();
        assert!(
            inherited
                .holders
                .iter()
                .any(|holder| holder.process_id == self_id
                    && holder.fd == fixture.inherited.as_raw_fd() as u32)
        );
    }
}

#[test]
fn environment_and_auxv_read_child_metadata_and_reject_stale_identity() {
    use crate::test_support::process::create_target;

    let mut target = create_target("sleeping");
    let environment: EnvironmentSnapshot = serde_json::from_value(
        serde_json::to_value(native_process::read_environment(target.id).unwrap()).unwrap(),
    )
    .unwrap();
    assert_eq!(environment.process_id, target.id);
    assert!(environment.captured_at > 0);
    assert!(!environment.lossy_utf8);
    let entry = environment
        .entries
        .iter()
        .find(|e| e.name == "PROCINSH_TEST_ENV")
        .unwrap();
    assert_eq!(
        entry.value.as_deref(),
        Some("value=with\nline <b>literal</b>")
    );
    assert_eq!(
        environment
            .entries
            .iter()
            .find(|e| e.name == "PROCINSH_TEST_EMPTY")
            .unwrap()
            .value
            .as_deref(),
        Some("")
    );
    let auxv: AuxVectorSnapshot = serde_json::from_value(
        serde_json::to_value(native_process::read_auxiliary_vector(target.id).unwrap()).unwrap(),
    )
    .unwrap();
    assert_eq!(auxv.process_id, target.id);
    assert!(auxv.captured_at > 0);
    assert_eq!(auxv.word_bits, 64);
    assert_eq!(
        auxv.entries
            .iter()
            .find(|e| e.name == "AT_PAGESZ")
            .unwrap()
            .value,
        (unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as u64)
    );
    assert!(
        auxv.entries
            .iter()
            .find(|e| e.name == "AT_EXECFN")
            .unwrap()
            .text
            .as_deref()
            .unwrap()
            .ends_with("/sleeping")
    );
    assert_eq!(auxv.entries.last().unwrap().name, "AT_NULL");
    let json = serde_json::to_value(&auxv).unwrap();
    assert!(
        json["entries"][0]["value"]
            .as_str()
            .unwrap()
            .starts_with("0x")
    );
    let stale = crate::ipc::schema::ProcessId {
        start_time_ticks: target.id.start_time_ticks + 1,
        ..target.id
    };
    assert!(native_process::read_environment(stale).is_err());
    assert!(native_process::read_auxiliary_vector(stale).is_err());
    target.child.kill().unwrap();
    target.child.wait().unwrap();
    assert!(native_process::read_environment(target.id).is_err());
    assert!(native_process::read_auxiliary_vector(target.id).is_err());
}

#[test]
fn pipe_unix_tcp_udp_peers_are_distinct_from_shared_descriptors() {
    use crate::test_support::process::create_target;

    let target = create_target("ipc");
    let child: i32 = std::fs::read_to_string(format!(
        "/proc/{}/task/{}/children",
        target.id.pid, target.id.pid
    ))
    .unwrap()
    .split_whitespace()
    .next()
    .unwrap()
    .parse()
    .unwrap();
    let child_id = crate::test_support::process::read_process_id(child).unwrap();
    let details = native_process::collect_file_descriptors(target.id).unwrap();
    for fd in [60, 61, 62, 64] {
        let entry = details.entries.iter().find(|e| e.fd == fd).unwrap();
        assert!(
            entry
                .peers
                .iter()
                .any(|p| p.process_id == child_id && p.fd == fd),
            "missing peer for FD {fd}: {entry:?}; {:?}",
            details.warnings
        );
    }
    let unix = details.entries.iter().find(|e| e.fd == 61).unwrap();
    assert!(unix.peer_inode.is_some());
    assert!(
        unix.holders
            .iter()
            .any(|p| p.process_id == child_id && p.fd == 63)
    );
    assert!(!unix.peers.iter().any(|p| p.fd == 63));
    let listener = details.entries.iter().find(|e| e.fd == 65).unwrap();
    assert_eq!(
        listener.state,
        Some(crate::ipc::model::socket_types::SocketState::Listen)
    );
    assert!(listener.peers.is_empty());
    let stale = crate::ipc::schema::ProcessId {
        start_time_ticks: target.id.start_time_ticks + 1,
        ..target.id
    };
    assert!(native_process::collect_file_descriptors(stale).is_err());
    unsafe {
        libc::kill(child, libc::SIGTERM);
    }
    for _ in 0..100 {
        if crate::test_support::process::read_process_id(child_id.pid).is_err() {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let after = native_process::collect_file_descriptors(target.id).unwrap();
    assert!(
        !after
            .entries
            .iter()
            .flat_map(|e| &e.peers)
            .any(|p| p.process_id == child_id)
    );
}
