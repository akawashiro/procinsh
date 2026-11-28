//! Encode snapshot and activity events with delivery rate limits and gap reporting.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`SnapshotEncoder`] | `pub(super)` | `struct SnapshotEncoder` |
//! | [`encode_snapshot_encoder`] | `pub(super)` | `fn encode_snapshot_encoder( state: &mut `[`SnapshotEncoder`]`, snapshot: `[`Arc`]`<`[`Value`]`>, force_full: bool, now: `[`Instant`]`, ) -> `[`serde_json::Result`]`<`[`String`]`>` |

use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

/// Application-side full/delta selection over complete structured observations.
#[derive(Default)]
pub(super) struct SnapshotEncoder {
    previous: Option<Arc<Value>>,
    last_full: Option<Instant>,
    epochs: HashMap<String, Value>,
    sequence: u64,
}

fn field_identity_key(value: &Value, field: &str) -> String {
    value[field].to_string()
}

fn build_array_delta(old: &[Value], current: &[Value], field: &str) -> Option<Value> {
    let previous: HashMap<_, _> = old
        .iter()
        .map(|v| (field_identity_key(v, field), v))
        .collect();
    let live: std::collections::HashSet<_> = current
        .iter()
        .map(|v| field_identity_key(v, field))
        .collect();
    let upsert: Vec<_> = current
        .iter()
        .filter(|v| {
            previous
                .get(&field_identity_key(v, field))
                .is_none_or(|p| *p != *v)
        })
        .collect();
    let remove: Vec<_> = old
        .iter()
        .filter(|v| !live.contains(&field_identity_key(v, field)))
        .map(|v| &v[field])
        .collect();
    let delta = json!({"upsert":upsert,"remove":remove});
    (delta.to_string().len() + 6 < serde_json::to_vec(current).unwrap().len()).then_some(delta)
}

fn snapshot_array_entries(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

pub(super) fn encode_snapshot_encoder(
    state: &mut SnapshotEncoder,
    snapshot: Arc<Value>,
    force_full: bool,
    now: Instant,
) -> serde_json::Result<String> {
    let full = force_full
        || state
            .last_full
            .is_none_or(|last| now.duration_since(last) >= Duration::from_secs(60));
    let mut output = (*snapshot).clone();
    let old = state.previous.as_deref().unwrap_or(&Value::Null);
    let previous: HashMap<_, _> = snapshot_array_entries(&old["processes"])
        .iter()
        .map(|p| (field_identity_key(p, "identity"), p))
        .collect();
    let mut epochs = HashMap::new();
    if let Some(processes) = output["processes"].as_array_mut() {
        for p in processes {
            let id = field_identity_key(p, "identity");
            let before = previous.get(&id);
            let unchanged = !full && before.is_some_and(|old| old["maps"] == p["maps"]);
            if unchanged {
                p["maps_epoch"] = state.epochs[&id].clone();
                p.as_object_mut().unwrap().remove("maps");
            } else if !full
                && let Some(before) = before
                && let Some(change) = build_array_delta(
                    snapshot_array_entries(&before["maps"]),
                    snapshot_array_entries(&p["maps"]),
                    "start",
                )
            {
                p.as_object_mut().unwrap().remove("maps");
                p["maps_delta"] = change;
            }
            epochs.insert(id, p["maps_epoch"].clone());
        }
    }
    // RDMA ports are small and always sent whole.
    for field in ["fd_relations", "rdma_relations", "device_handles"] {
        if !full
            && let Some(change) = build_array_delta(
                snapshot_array_entries(&old[field]),
                snapshot_array_entries(&output[field]),
                "id",
            )
        {
            output.as_object_mut().unwrap().remove(field);
            output[format!("{field}_delta")] = change;
        }
    }
    state.sequence += 1;
    output["kind"] = json!(if full { "full" } else { "delta" });
    output["sequence"] = json!(state.sequence);
    if !full {
        output["base_sequence"] = json!(state.sequence - 1);
    }
    let data = serde_json::to_string(&output)?;
    log::debug!(
        "snapshot_delta kind={} payload_bytes={}",
        if full { "full" } else { "delta" },
        data.len()
    );
    state.previous = Some(snapshot);
    state.epochs = epochs;
    if full {
        state.last_full = Some(now);
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn delta_baseline_refresh_and_pid_reuse() {
        let now = Instant::now();
        let sample = |start, epoch| {
            Arc::new(
                json!({"processes":[{"identity":{"pid":42,"start_time_ticks":start},"maps":[{"start":"0x1000"}],"maps_epoch":epoch}], "fd_relations":[],"device_handles":[]}),
            )
        };
        let mut encoder = SnapshotEncoder::default();
        let parse = |s: String| serde_json::from_str::<Value>(&s).unwrap();
        assert_eq!(
            parse(super::encode_snapshot_encoder(&mut encoder, sample(1, 1), false, now).unwrap())
                ["kind"],
            "full"
        );
        let next =
            parse(super::encode_snapshot_encoder(&mut encoder, sample(1, 2), false, now).unwrap());
        assert!(next["processes"][0].get("maps").is_none());
        assert_eq!(next["processes"][0]["maps_epoch"], 1);
        assert!(
            parse(super::encode_snapshot_encoder(&mut encoder, sample(2, 3), false, now).unwrap())
                ["processes"][0]["maps"]
                .is_array()
        );
        assert_eq!(
            parse(
                super::encode_snapshot_encoder(
                    &mut encoder,
                    sample(2, 4),
                    false,
                    now + Duration::from_secs(60)
                )
                .unwrap()
            )["kind"],
            "full"
        );
        assert_eq!(
            parse(
                super::encode_snapshot_encoder(
                    &mut encoder,
                    sample(2, 5),
                    true,
                    now + Duration::from_secs(61)
                )
                .unwrap()
            )["kind"],
            "full"
        );
    }

    #[test]
    fn rdma_relations_use_id_deltas_and_ports_are_sent_whole() {
        let now = Instant::now();
        let relation = |qpn: u32, label: &str| json!({"id": format!("rdma:ib0/1:{qpn}"), "label": label, "padding": "x".repeat(40)});
        let snapshot = |relations: Vec<Value>| {
            Arc::new(
                json!({"processes": [], "fd_relations": [], "device_handles": [],
                "rdma_ports": [{"device": "ib0", "port": 1}], "rdma_relations": relations}),
            )
        };
        let initial: Vec<_> = (0..20).map(|q| relation(q, "a")).collect();
        let mut encoder = SnapshotEncoder::default();
        let parse = |s: String| serde_json::from_str::<Value>(&s).unwrap();
        let full = parse(
            super::encode_snapshot_encoder(&mut encoder, snapshot(initial.clone()), false, now)
                .unwrap(),
        );
        assert_eq!(full["rdma_relations"].as_array().unwrap().len(), 20);
        let mut current = initial.clone();
        current.remove(3);
        current[0] = relation(0, "changed");
        let delta = parse(
            super::encode_snapshot_encoder(&mut encoder, snapshot(current), false, now).unwrap(),
        );
        assert!(delta.get("rdma_relations").is_none());
        assert_eq!(
            delta["rdma_relations_delta"],
            json!({"upsert": [relation(0, "changed")], "remove": ["rdma:ib0/1:3"]})
        );
        assert_eq!(delta["rdma_ports"], full["rdma_ports"]);
    }
}

#[cfg(test)]
mod acquisition_contract_tests {
    use {
        super::*,
        crate::ipc::model::{memory::MemoryMap, system::ProcessSnapshot},
        crate::ipc::{
            model::system::{FdRelation, SystemSnapshot},
            rdma::{RdmaEndpoint, RdmaEndpointOwner, RdmaPortInfo, RdmaRelation},
            schema::ProcessId,
        },
    };

    fn test_relation(qpn: u32) -> RdmaRelation {
        use crate::ipc::rdma::{RdmaQpState, RdmaQpType};
        RdmaRelation {
            id: format!("rdma:ib0/1:{qpn}"),
            endpoint: RdmaEndpoint {
                owner: RdmaEndpointOwner::Unknown { pid: Some(1) },
                device: "ib0".into(),
                port: Some(1),
                qpn,
                qp_type: RdmaQpType::Rc,
                state: RdmaQpState::Rts,
            },
            peer: None,
            remote_qpn: Some(qpn + 1000),
            cm: None,
            remote_gid: None,
            remote_hostname: None,
            label: format!("RDMA RC QP {qpn}"),
        }
    }

    fn fixture(start: u64, mapped: bool, epoch: u64) -> Arc<SystemSnapshot> {
        use crate::ipc::model::resource::device_id_from_stat;

        Arc::new(SystemSnapshot {
            processes: vec![ProcessSnapshot {
                identity: ProcessId {
                    pid: 42,
                    start_time_ticks: start,
                },
                parent_id: None,
                name: "test".into(),
                command_line: Some(vec!["/usr/bin/test".into(), "--worker".into()]),
                uid: None,
                username: None,
                euid: None,
                effective_username: None,
                maps_epoch: epoch,
                maps_error: None,
                maps: if mapped {
                    vec![MemoryMap {
                        start: 4096,
                        end: 8192,
                        readable: true,
                        writable: false,
                        executable: false,
                        private: true,
                        file_offset: 0,
                        device: device_id_from_stat(0),
                        inode: 1,
                        pathname: None,
                    }]
                } else {
                    vec![]
                },
            }],
            ..Default::default()
        })
    }
    fn payload(
        delivery: &mut SnapshotEncoder,
        data: Arc<SystemSnapshot>,
        full: bool,
        now: Instant,
    ) -> serde_json::Value {
        serde_json::from_str(
            &super::encode_snapshot_encoder(
                &mut *delivery,
                Arc::new(serde_json::to_value(&*data).unwrap()),
                full,
                now,
            )
            .unwrap(),
        )
        .unwrap()
    }
    #[test]
    fn command_line_is_included_in_full_and_delta_snapshots() {
        let now = Instant::now();
        let mut delivery = SnapshotEncoder::default();
        let first = payload(&mut delivery, fixture(1, true, 10), false, now);
        assert_eq!(
            first["processes"][0]["command_line"],
            serde_json::json!(["/usr/bin/test", "--worker"])
        );
        let mut updated = (*fixture(1, true, 20)).clone();
        let arguments = vec!["/usr/bin/test".to_string(), "long argument ".repeat(100)];
        updated.processes[0].command_line = Some(arguments.clone());
        let next = payload(&mut delivery, Arc::new(updated.clone()), false, now);
        assert_eq!(next["kind"], "delta");
        assert!(next["processes"][0].get("maps").is_none());
        assert_eq!(
            next["processes"][0]["command_line"],
            serde_json::json!(arguments)
        );
        updated.processes[0].command_line = None;
        let unavailable = payload(&mut delivery, Arc::new(updated), false, now);
        assert!(unavailable["processes"][0]["command_line"].is_null());
    }
    #[test]
    fn unchanged_maps_are_omitted_until_refresh_or_gap() {
        let now = Instant::now();
        let mut delivery = SnapshotEncoder::default();
        let first = payload(&mut delivery, fixture(1, true, 10), false, now);
        let map = &first["processes"][0]["maps"][0];
        assert_eq!(map["start"], "0x0000000000001000");
        assert!(map.get("rss_bytes").is_none() && map.get("pss_bytes").is_none());
        for second in [1, 10, 59] {
            let next = payload(
                &mut delivery,
                fixture(1, true, 20),
                false,
                now + Duration::from_secs(second),
            );
            assert!(next["processes"][0].get("maps").is_none());
            assert_eq!(next["processes"][0]["maps_epoch"], 10);
        }
        let full = payload(
            &mut delivery,
            fixture(1, true, 30),
            false,
            now + Duration::from_secs(60),
        );
        assert!(full["processes"][0]["maps"].is_array());
        let gap = payload(
            &mut delivery,
            fixture(1, true, 40),
            true,
            now + Duration::from_secs(61),
        );
        assert_eq!(gap["processes"][0]["maps_epoch"], 40);
        let next = payload(
            &mut delivery,
            fixture(1, true, 50),
            false,
            now + Duration::from_secs(120),
        );
        assert!(next["processes"][0].get("maps").is_none());
        let refresh = payload(
            &mut delivery,
            fixture(1, true, 60),
            false,
            now + Duration::from_secs(121),
        );
        assert_eq!(refresh["kind"], "full");
        assert!(refresh["processes"][0]["maps"].is_array());
    }
    #[test]
    fn changed_empty_reused_and_new_connections_send_maps() {
        let now = Instant::now();
        let mut delivery = SnapshotEncoder::default();
        payload(&mut delivery, fixture(1, true, 1), false, now);
        let empty = payload(&mut delivery, fixture(1, false, 2), false, now);
        assert_eq!(empty["processes"][0]["maps"], serde_json::json!([]));
        let changed = payload(&mut delivery, fixture(1, true, 3), false, now);
        assert!(changed["processes"][0]["maps"].is_array());
        let reused = payload(&mut delivery, fixture(2, true, 4), false, now);
        assert!(reused["processes"][0]["maps"].is_array());
        payload(
            &mut delivery,
            Arc::new(SystemSnapshot::default()),
            false,
            now,
        );
        let returned = payload(&mut delivery, fixture(2, true, 5), false, now);
        assert!(returned["processes"][0]["maps"].is_array());
        let other = payload(
            &mut SnapshotEncoder::default(),
            fixture(2, true, 5),
            false,
            now,
        );
        assert!(other["processes"][0]["maps"].is_array());
    }
    #[test]
    fn entry_deltas_reconstruct_maps_and_relations() {
        use crate::ipc::model::resource::device_id_from_stat;

        let now = Instant::now();
        let mut initial = (*fixture(1, true, 1)).clone();
        initial.processes[0].maps = (0..100)
            .map(|i| {
                let mut m = initial.processes[0].maps[0].clone();
                m.start = 4096 + i * 8192;
                m.end = m.start + 4096;
                m
            })
            .collect();
        initial.fd_relations = (0..100)
            .map(|i| FdRelation {
                id: format!("edge-{i}"),
                endpoint: crate::ipc::model::system::FdEndpoint {
                    process_id: initial.processes[0].identity,
                    fd: i,
                    fd_count: 1,
                    resource: crate::ipc::model::resource::IpcIdentity {
                        kind: crate::ipc::model::resource::IpcKind::Pipe,
                        device: device_id_from_stat(0),
                        inode: 1,
                    },
                    kind: crate::ipc::model::socket_types::FdKind::Pipe,
                    access: crate::ipc::model::socket_types::FdAccess::Read,
                    connection_status: None,
                },
                peer: None,
                label: "pipe".into(),
                socket: None,
                candidate: false,
                shared: false,
            })
            .collect();
        initial.fd_relations[2].endpoint.kind = crate::ipc::model::socket_types::FdKind::Socket;
        initial.fd_relations[2].endpoint.resource.kind =
            crate::ipc::model::resource::IpcKind::Socket;
        initial.fd_relations[2].endpoint.connection_status =
            Some(crate::ipc::model::socket_types::SocketConnectionStatus::Unknown);
        let mut delivery = SnapshotEncoder::default();
        let full = payload(&mut delivery, Arc::new(initial.clone()), false, now);
        assert_eq!(full["kind"], "full");
        let mut current = initial.clone();
        current.processes[0].maps[1].writable = true;
        current.processes[0].maps.remove(2);
        let mut added_map = current.processes[0].maps[0].clone();
        added_map.start = 1_000_000;
        added_map.end = 1_004_096;
        current.processes[0].maps.push(added_map);
        current.processes[0].maps_epoch = 2;
        current.fd_relations[0].label = "changed".into();
        // A status-only change must upsert a relation even when its label is stable.
        current.fd_relations[2].endpoint.connection_status =
            Some(crate::ipc::model::socket_types::SocketConnectionStatus::Unconnected);
        current.fd_relations.remove(1);
        let mut added_relation = current.fd_relations[0].clone();
        added_relation.id = "new-edge".into();
        current.fd_relations.push(added_relation);
        let delta = payload(&mut delivery, Arc::new(current.clone()), false, now);
        assert_eq!(delta["base_sequence"], full["sequence"]);
        assert!(delta["processes"][0].get("maps").is_none());
        assert!(delta.get("fd_relations").is_none());
        fn apply(
            old: &serde_json::Value,
            delta: &serde_json::Value,
            key: &str,
        ) -> serde_json::Value {
            let mut entries: std::collections::BTreeMap<String, serde_json::Value> = old
                .as_array()
                .unwrap()
                .iter()
                .map(|v| (v[key].as_str().unwrap().into(), v.clone()))
                .collect();
            for k in delta["remove"].as_array().unwrap() {
                entries.remove(k.as_str().unwrap());
            }
            for v in delta["upsert"].as_array().unwrap() {
                entries.insert(v[key].as_str().unwrap().into(), v.clone());
            }
            serde_json::json!(entries.into_values().collect::<Vec<_>>())
        }
        assert_eq!(
            apply(
                &full["processes"][0]["maps"],
                &delta["processes"][0]["maps_delta"],
                "start"
            ),
            serde_json::to_value(&current.processes[0].maps).unwrap()
        );
        let expected = serde_json::to_value(&current.fd_relations).unwrap();
        let actual = apply(&full["fd_relations"], &delta["fd_relations_delta"], "id");
        let canonical = apply(
            &expected,
            &serde_json::json!({"upsert":[],"remove":[]}),
            "id",
        );
        assert_eq!(actual, canonical);
        let forced = payload(&mut delivery, Arc::new(current), true, now);
        assert_eq!(forced["kind"], "full");
        assert!(forced.get("base_sequence").is_none());
    }
    #[test]
    fn rdma_relations_use_id_deltas_and_ports_are_always_sent() {
        let now = Instant::now();
        let mut initial = (*fixture(1, false, 1)).clone();
        initial.rdma_relations = (0..50).map(test_relation).collect();
        initial.rdma_ports = vec![RdmaPortInfo {
            device: "ib0".into(),
            port: 1,
            link_layer: Some("InfiniBand".into()),
            state: Some("ACTIVE".into()),
            lid: Some(2),
            gid: None,
            rate: None,
        }];
        let mut delivery = SnapshotEncoder::default();
        let full = payload(&mut delivery, Arc::new(initial.clone()), false, now);
        assert_eq!(full["rdma_relations"].as_array().unwrap().len(), 50);
        assert!(full.get("rdma_relations_delta").is_none());
        let mut current = initial.clone();
        current.rdma_relations.remove(3);
        current.rdma_relations[0].label = "changed".into();
        let delta = payload(&mut delivery, Arc::new(current), false, now);
        assert_eq!(delta["kind"], "delta");
        assert!(delta.get("rdma_relations").is_none());
        let mut changed = test_relation(0);
        changed.label = "changed".into();
        assert_eq!(
            delta["rdma_relations_delta"],
            serde_json::json!({
                "upsert": [serde_json::to_value(&changed).unwrap()],
                "remove": ["rdma:ib0/1:3"],
            })
        );
        assert_eq!(delta["rdma_ports"], full["rdma_ports"]);
    }
}
