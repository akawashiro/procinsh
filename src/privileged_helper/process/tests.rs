use super::{maps, memory};
#[test]
fn memory_partial_reads_and_map_statistics() {
    use crate::{ipc::model::memory::memory_map_contains, test_support::process::create_target};

    let target = create_target("mmap_test");
    let data = memory::read_process_memory(target.id.pid, target.address, 25).unwrap();
    assert!(data.starts_with(b"procinsh mmap fixture"));
    let page = super::procfs::page_size();
    let data = memory::read_process_memory(target.id.pid, target.address + page - 8, 16).unwrap();
    assert_eq!(data.len(), 8);
    assert!(memory::read_process_memory(target.id.pid, target.address + page, 16).is_err());
    let maps = maps::read_smaps(target.id).unwrap();
    assert!(
        maps.iter()
            .any(|m| memory_map_contains(&m.mapping, target.address) && m.rss_bytes.is_some())
    );
}

#[test]
fn raw_namespace_descriptor_acquisition_keeps_identity_and_owned_endpoints() {
    use crate::{
        privileged_helper::process::collect_file_descriptors,
        test_support::process::{create_network_namespace_target, read_process_id},
    };
    use std::os::fd::AsRawFd;
    let fixture = create_network_namespace_target(true);
    assert!(fixture.inherited.as_raw_fd() >= 0);
    let peer = read_process_id(fixture.peer_id.pid).unwrap();
    assert_eq!(peer, fixture.peer_id);
    let acquired = collect_file_descriptors(fixture.target.id).unwrap();
    assert_eq!(acquired.process_id, fixture.target.id);
    assert!(acquired.entries.iter().any(|entry| entry.fd == 61));
    assert!(!acquired.raw_fd_owners.is_empty());
}
