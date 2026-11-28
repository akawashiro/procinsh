//! Acquire process structure and raw descriptor observations for main-side interpretation.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`collect_system_snapshot`] | `pub(super)` | `fn collect_system_snapshot() -> `[`SystemSnapshot`] |

use super::rdma;
use crate::ipc::model::resource::{IpcIdentity, IpcKind};
use crate::ipc::model::socket_types::FdKind;
use crate::ipc::model::socket_types::{
    AddressFamily, SocketConnectionStatus, SocketProtocol, SocketType,
};
use crate::ipc::model::system::{FdEndpoint, NeighborSnapshot, ProcessSnapshot, SystemSnapshot};
use crate::{
    ipc::{acquisition::ProcessSummary, model::sockets::SocketInfo, schema::ProcessId},
    privileged_helper::process,
};
use std::{
    collections::{HashMap, HashSet},
    fs,
    os::unix::fs::{FileTypeExt, MetadataExt},
    time::{Duration, Instant},
};

struct HardwareSources {
    sys: std::path::PathBuf,
    proc: std::path::PathBuf,
}
impl Default for HardwareSources {
    fn default() -> Self {
        Self {
            sys: "/sys".into(),
            proc: "/proc".into(),
        }
    }
}

/// Adds IPoIB remote GIDs to network destinations of the collector's own network
/// namespace. Neighbors are read only when an IPoIB interface exists.
fn add_remote_gids(
    result: &mut SystemSnapshot,
    _inode_ns: &HashMap<u64, (u64, u64)>,
    sources: &HardwareSources,
) {
    if !super::ipoib::has_ipoib_interface(&sources.sys) {
        return;
    }
    let Ok(own) = fs::metadata("/proc/thread-self/ns/net") else {
        return;
    };
    let neighbors = match super::ipoib::ipoib_gids(Instant::now() + Duration::from_millis(200)) {
        Ok(neighbors) => neighbors,
        Err(error) => {
            result
                .warnings
                .push(format!("IPoIB neighbors unavailable: {error:#}"));
            return;
        }
    };
    result.raw_neighbors = Some(NeighborSnapshot {
        entries: neighbors
            .iter()
            .map(|(ip, gid)| (*ip, gid.clone()))
            .collect(),
        namespace: (own.dev(), own.ino()),
    });
}

fn process_from_summary(summary: ProcessSummary, parent_id: Option<ProcessId>) -> ProcessSnapshot {
    ProcessSnapshot {
        identity: summary.identity,
        parent_id,
        name: summary.name,
        command_line: summary.command_line,
        uid: summary.uid,
        username: summary.username,
        euid: summary.euid,
        effective_username: summary.effective_username,
        maps: vec![],
        maps_epoch: 0,
        maps_error: None,
    }
}

pub(super) fn collect_system_snapshot() -> SystemSnapshot {
    collect_system_snapshot_from_sources(&HardwareSources::default())
}

/// Collects with hardware read from `sources`, which tests point at fixtures.
fn collect_system_snapshot_from_sources(sources: &HardwareSources) -> SystemSnapshot {
    use {
        crate::ipc::model::resource::device_id_from_stat,
        crate::ipc::model::socket_types::fd_access_from_flags, crate::ipc::rdma::ip_rdma_address,
        crate::privileged_helper::process::create_socket_metadata_reader,
        crate::privileged_helper::process::read_socket_metadata,
        crate::privileged_helper::process::socket_metadata_has_observation,
        crate::privileged_helper::system::resolver::create_reverse_dns_resolver,
        crate::privileged_helper::system::resolver::lookup_reverse_dns_resolver,
    };

    let mut result = SystemSnapshot {
        captured_at: crate::privileged_helper::timestamp_ms(),
        ..Default::default()
    };
    result.raw_hardware =
        super::hardware_capture::collect_hardware_files(&sources.sys, &sources.proc);
    if result.raw_hardware.truncated {
        result
            .warnings
            .push("Hardware acquisition size limit reached".into());
    }

    let summaries = match process::collect_processes() {
        Ok(v) => v,
        Err(e) => {
            result.warnings.push(e.to_string());
            return result;
        }
    };
    let identities: HashMap<_, _> = summaries
        .iter()
        .map(|summary| (summary.identity.pid, summary.identity))
        .collect();
    let mut owners: HashMap<IpcIdentity, Vec<FdEndpoint>> = HashMap::new();
    let mut infos = HashMap::new();
    let mut inode_ns = HashMap::new();
    let mut namespaces = HashSet::new();
    let mut network_namespaces = Vec::new();
    let mut denied = 0;
    let mut metadata: HashMap<IpcIdentity, process::SocketMetadata> = HashMap::new();
    let mut truncated = false;
    let deadline = Instant::now() + Duration::from_secs(8);
    for summary in summaries {
        let parent_id = identities
            .get(&summary.parent_pid)
            .copied()
            .filter(|parent| *parent != summary.identity);
        let mut n = process_from_summary(summary, parent_id);
        let pid = n.identity.pid;
        let mut metadata_reader = create_socket_metadata_reader(n.identity);
        if Instant::now() >= deadline {
            n.maps_error = Some("Scan time limit reached. Retrying on the next update.".into());
            truncated = true;
            result.processes.push(n);
            continue;
        }
        n.maps_epoch = super::monotonic_ns();
        match process::read_maps(n.identity) {
            Ok(mut m) => {
                if m.len() > 4096 {
                    m.truncate(4096);
                    truncated = true;
                }
                n.maps = m;
            }
            Err(e) => n.maps_error = Some(e.to_string()),
        }
        if let Ok(ns) = fs::metadata(format!("/proc/{pid}/ns/net"))
            && namespaces.insert((ns.dev(), ns.ino()))
        {
            match process::open_network_namespace(n.identity) {
                Ok(namespace) => network_namespaces.push((n.identity, namespace)),
                Err(e) => result
                    .warnings
                    .push(format!("UNIX peer namespace for PID {pid}: {e:#}")),
            }
            for (file, protocol) in [
                (
                    "tcp",
                    SocketProtocol::Tcp {
                        family: AddressFamily::Ipv4,
                    },
                ),
                (
                    "tcp6",
                    SocketProtocol::Tcp {
                        family: AddressFamily::Ipv6,
                    },
                ),
                (
                    "udp",
                    SocketProtocol::Udp {
                        family: AddressFamily::Ipv4,
                    },
                ),
                (
                    "udp6",
                    SocketProtocol::Udp {
                        family: AddressFamily::Ipv6,
                    },
                ),
                (
                    "unix",
                    SocketProtocol::Unix {
                        socket_type: SocketType::Unknown(0),
                    },
                ),
            ] {
                if let Ok(text) = process::read_socket_table(&format!("/proc/{pid}/net/{file}")) {
                    let table = if file == "unix" {
                        process::parse_unix_socket_table(&text)
                    } else {
                        process::parse_inet_socket_table(&text, protocol)
                    };
                    for inode in table.keys() {
                        inode_ns.insert(*inode, (ns.dev(), ns.ino()));
                    }
                    infos.extend(table);
                }
            }
            infos.extend(process::additional_sockets(n.identity));
        }
        let mut endpoints = Vec::new();
        match fs::read_dir(format!("/proc/{pid}/fd")) {
            Ok(fds) => {
                result.inspected_processes += 1;
                for fd in fds.flatten() {
                    if result.inspected_fds >= 100_000 || Instant::now() >= deadline {
                        truncated = true;
                        break;
                    }
                    result.inspected_fds += 1;
                    let Ok(number) = fd.file_name().to_string_lossy().parse::<u32>() else {
                        continue;
                    };
                    let meta = match fs::metadata(fd.path()) {
                        Ok(m) => m,
                        Err(e) => {
                            if e.kind() == std::io::ErrorKind::PermissionDenied {
                                denied += 1;
                            }
                            continue;
                        }
                    };
                    let kind = if meta.file_type().is_socket() {
                        FdKind::Socket
                    } else if meta.file_type().is_fifo() {
                        FdKind::Pipe
                    } else {
                        if meta.file_type().is_char_device() {
                            result
                                .raw_device_handles
                                .push((n.identity, number, meta.rdev()));
                        }
                        continue;
                    };
                    let resource = IpcIdentity {
                        kind: if kind == FdKind::Pipe {
                            IpcKind::Pipe
                        } else {
                            IpcKind::Socket
                        },
                        device: device_id_from_stat(meta.dev()),
                        inode: meta.ino(),
                    };
                    if kind == FdKind::Socket
                        && !metadata.contains_key(&resource)
                        && let Ok(observed) = read_socket_metadata(
                            &mut metadata_reader,
                            number,
                            meta.dev(),
                            meta.ino(),
                        )
                        && socket_metadata_has_observation(&observed)
                    {
                        metadata.insert(resource, observed);
                    }
                    let flags =
                        process::read_procfs_fields(&format!("/proc/{pid}/fdinfo/{number}"))
                            .ok()
                            .and_then(|f| {
                                f.get("flags").and_then(|v| u32::from_str_radix(v, 8).ok())
                            })
                            .unwrap_or(u32::MAX);
                    endpoints.push(FdEndpoint {
                        process_id: n.identity,
                        fd: number,
                        fd_count: 1,
                        resource,
                        connection_status: (kind == FdKind::Socket)
                            .then_some(SocketConnectionStatus::Unknown),
                        kind,
                        access: fd_access_from_flags(flags),
                    });
                }
            }
            Err(e) => {
                if e.kind() == std::io::ErrorKind::PermissionDenied {
                    denied += 1;
                }
            }
        }
        if process::validate_process_id(n.identity).is_ok() {
            for p in endpoints {
                let list = owners.entry(p.resource).or_default();
                if let Some(existing) = list
                    .iter_mut()
                    .find(|e| e.process_id == p.process_id && e.access == p.access)
                {
                    existing.fd = existing.fd.min(p.fd);
                    existing.fd_count += 1;
                } else {
                    list.push(p);
                }
            }
            result.processes.push(n);
        }
    }
    let diag_deadline = Instant::now() + Duration::from_millis(500);
    for (id, namespace) in network_namespaces {
        if Instant::now() >= diag_deadline {
            result.warnings.push(
                "UNIX peer namespace scan reached its 500ms limit. Some peers may be missing."
                    .into(),
            );
            break;
        }
        match process::collect_unix_socket_peers(&namespace, diag_deadline) {
            Ok(diag) => infos.extend(diag),
            Err(e) => result.warnings.push(format!(
                "UNIX peer for PID {} / namespace {:?}: {e:#}",
                id.pid,
                (namespace.device, namespace.inode)
            )),
        }
    }
    // Enrich after all table/diag reads so direct observations cannot be overwritten.
    for (resource, observed) in &metadata {
        if let Some(protocol) = observed.protocol {
            infos
                .entry(resource.inode)
                .and_modify(|info| {
                    if matches!(
                        info.protocol,
                        SocketProtocol::Other {
                            socket_type: None,
                            ..
                        }
                    ) {
                        info.protocol = protocol;
                    }
                })
                .or_insert(SocketInfo {
                    protocol,
                    state: None,
                    local: None,
                    remote: None,
                    path: None,
                    peer_inode: None,
                });
        }
    }
    result.raw_owners = owners.into_iter().collect();
    let resolver = {
        static RESOLVER: std::sync::OnceLock<super::resolver::ReverseDnsResolver> =
            std::sync::OnceLock::new();
        RESOLVER.get_or_init(create_reverse_dns_resolver)
    };
    let ips: HashSet<_> = infos
        .values()
        .filter_map(|socket| socket.remote.map(|address| address.ip()))
        .collect();
    result.raw_hostnames = ips
        .into_iter()
        .filter_map(|ip| lookup_reverse_dns_resolver(resolver, ip).map(|name| (ip, name)))
        .collect();
    result.raw_sockets = infos.into_iter().collect();
    result.raw_namespaces = inode_ns.iter().map(|(inode, ns)| (*inode, *ns)).collect();
    result.raw_connections = metadata
        .into_iter()
        .map(|(id, meta)| (id, meta.connection_status))
        .collect();

    add_remote_gids(&mut result, &inode_ns, sources);
    let pids = result
        .processes
        .iter()
        .map(|p| (p.identity.pid, p.identity))
        .collect();
    let observed = rdma::collect_rdma_observation(
        &sources.sys,
        &pids,
        Instant::now() + Duration::from_millis(300),
    );
    result.rdma_ports = observed.ports;
    result.rdma_relations = observed.relations;
    for relation in &mut result.rdma_relations {
        if relation.peer.is_none() {
            relation.remote_hostname = relation
                .cm
                .as_ref()
                .and_then(|cm| ip_rdma_address(&(cm.destination?)))
                .and_then(|ip| lookup_reverse_dns_resolver(resolver, ip));
        }
    }
    result.warnings.extend(observed.warnings);

    if denied > 0 {
        result
            .warnings
            .push(format!("Access denied for {denied} processes/FDs"));
    }
    if truncated {
        result
            .warnings
            .push("Scan, mapping, or connection limit reached. Some process or FD information is missing.".into());
    }
    result
}
