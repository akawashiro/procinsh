use super::super::{
    cache::parse_elf_symbols,
    fixtures::{Fixture, compile_fixture, create_fixture},
};
use super::*;
use crate::ipc::elf::MAX_READ_SIZE;
use std::process::Command;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};

struct SplitFixture {
    _files: Fixture,
    mapped: ElfSymbols,
    debug_path: PathBuf,
    root: PathBuf,
    address: u64,
    expected: SymbolInfo,
}

fn split_fixture() -> SplitFixture {
    let files = create_fixture();
    let path = compile_fixture(&files, "-g", "full");
    let original = parse_elf_symbols(&fs::read(&path).unwrap()).unwrap();
    let id = &original.debug_id.as_ref().unwrap().hex;
    let root = files.0.join("debug");
    let dir = root.join(".build-id").join(&id[..2]);
    fs::create_dir_all(&dir).unwrap();
    let debug_path = dir.join(format!("{}.debug", &id[2..]));
    let stripped = files.0.join("stripped");
    for (flag, output) in [
        ("--only-keep-debug", &debug_path),
        ("--strip-all", &stripped),
    ] {
        assert!(
            Command::new("objcopy")
                .arg(flag)
                .arg(&path)
                .arg(output)
                .status()
                .unwrap()
                .success()
        );
    }
    let mapped = parse_elf_symbols(&fs::read(&stripped).unwrap()).unwrap();
    assert_eq!(mapped.debug_id, original.debug_id);
    assert!(mapped.dwarf.is_none());
    let (start, size, _) = original.symbols.iter().find(|s| s.2 == "outer").unwrap();
    let address = (*start..start + size)
        .find(|&pc| resolve_frame(pc, &original).is_some_and(|info| info.inline_frames.len() >= 2))
        .unwrap();
    let expected = resolve_frame(address, &original).unwrap();
    assert_eq!(resolve_frame(address, &mapped), None);
    SplitFixture {
        _files: files,
        mapped,
        debug_path,
        root,
        address,
        expected,
    }
}

#[test]
fn local_build_id_recovers_inline_frames_but_never_replaces_unwind_data() {
    let fixture = split_fixture();
    let id = fixture.mapped.debug_id.as_ref().unwrap();
    // A separate file can be large too. No allocation should depend on its length.
    fs::OpenOptions::new()
        .write(true)
        .open(&fixture.debug_path)
        .unwrap()
        .set_len(256 * 1024 * 1024)
        .unwrap();
    let debug = read_local_symbols(&fixture.root, id).unwrap();
    assert!(debug.segments.is_empty());
    assert!(debug.unwind.eh_frame.is_none());
    assert!(fixture.mapped.unwind.eh_frame.is_some());
    assert_eq!(
        resolve_frame(fixture.address, &debug),
        Some(fixture.expected)
    );
}

#[test]
fn rejects_untrusted_paths_wrong_build_id_and_wrong_machine() {
    let fixture = split_fixture();
    let id = fixture.mapped.debug_id.as_ref().unwrap();
    let bytes = fs::read(&fixture.debug_path).unwrap();
    let mut wrong_machine = bytes.clone();
    let machine = u16::from_le_bytes(bytes[18..20].try_into().unwrap());
    let other = if machine == object::elf::EM_AARCH64 {
        object::elf::EM_X86_64
    } else {
        object::elf::EM_AARCH64
    };
    wrong_machine[18..20].copy_from_slice(&other.to_le_bytes());
    assert!(parse_reader_elf_symbols(&*wrong_machine, Some(id)).is_none());
    let mut wrong_id = id.clone();
    wrong_id.hex.push_str("00");
    assert!(parse_reader_elf_symbols(&*bytes, Some(&wrong_id)).is_none());
    let outside = fixture.root.parent().unwrap().join("other.debug");
    fs::rename(&fixture.debug_path, &outside).unwrap();
    std::os::unix::fs::symlink(&outside, &fixture.debug_path).unwrap();
    assert!(read_local_symbols(&fixture.root, id).is_none());
}

async fn settle_lookup(state: &mut DebugFileCache) {
    tokio::time::timeout(Duration::from_secs(8), async {
        while !state.pending.is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
            finish_lookups(state);
        }
    })
    .await
    .expect("background symbol lookup");
}

#[tokio::test]
async fn installed_companion_wins_and_disabled_client_still_uses_it() {
    let fixture = split_fixture();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    for enabled in [false, true] {
        let mut state = create_debug_file_cache(false);
        assert!(state.client.is_none());
        state.root = Some(fixture.root.clone());
        if enabled {
            state.client = Some(create_debuginfod_client(&url).unwrap());
        }
        assert_eq!(
            resolve_cached_frame(&mut state, fixture.address, &fixture.mapped),
            None
        );
        settle_lookup(&mut state).await;
        assert_eq!(
            resolve_cached_frame(&mut state, fixture.address, &fixture.mapped),
            Some(fixture.expected.clone())
        );
        assert!(state.pending.is_empty());
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(30), listener.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn background_download_retries_a_cut_transfer_once_and_reuses_the_result() {
    let fixture = split_fixture();
    let id = fixture.mapped.debug_id.clone().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/symbols/", listener.local_addr().unwrap());
    let debug = fs::read(&fixture.debug_path).unwrap();
    let server = tokio::spawn(async move {
        for partial in [true, false] {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut lines = BufReader::new(&mut stream).lines();
            assert_eq!(
                lines.next_line().await.unwrap().unwrap(),
                format!("GET /symbols/buildid/{}/debuginfo HTTP/1.1", id.hex)
            );
            while !lines.next_line().await.unwrap().unwrap().is_empty() {}
            stream
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        debug.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            stream
                .write_all(if partial { &debug[..8] } else { &debug })
                .await
                .unwrap();
        }
    });
    let mut state = DebugFileCache {
        root: Some(fixture.root.join("missing")),
        client: Some(create_debuginfod_client(&url).unwrap()),
        ..Default::default()
    };
    let lookup =
        |state: &mut DebugFileCache| resolve_cached_frame(state, fixture.address, &fixture.mapped);
    assert_eq!(lookup(&mut state), None);
    settle_lookup(&mut state).await;
    for _ in 0..8 {
        assert_eq!(lookup(&mut state), None);
    }
    assert_eq!(state.pending.len(), 1);
    settle_lookup(&mut state).await;
    server.await.unwrap();
    for _ in 0..3 {
        assert_eq!(lookup(&mut state), Some(fixture.expected.clone()));
    }
    assert!(state.pending.is_empty());
    assert_eq!(state.entries.len(), 1);
}

#[tokio::test]
async fn no_download_for_named_frames_or_cached_misses() {
    let fixture = split_fixture();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let mut state = DebugFileCache {
        root: Some(fixture.root.join("missing")),
        client: Some(create_debuginfod_client(&url).unwrap()),
        ..Default::default()
    };
    let id = fixture.mapped.debug_id.as_ref().unwrap();
    assert!(lookup_debug_file(&mut state, id, false).is_none());
    settle_lookup(&mut state).await;
    assert!(lookup_debug_file(&mut state, id, false).is_none());
    assert!(state.pending.is_empty());
    let server = tokio::spawn(async move {
        for response in [
            "404 Not Found".to_owned(),
            format!("200 OK\r\nContent-Length: {}", MAX_READ_SIZE + 1),
        ] {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut lines = BufReader::new(&mut stream).lines();
            while !lines.next_line().await.unwrap().unwrap().is_empty() {}
            stream
                .write_all(format!("HTTP/1.1 {response}\r\nConnection: close\r\n\r\n").as_bytes())
                .await
                .unwrap();
        }
    });
    for _ in 0..2 {
        assert!(lookup_debug_file(&mut state, id, true).is_none());
        assert_eq!(state.pending.len(), 1);
        settle_lookup(&mut state).await;
        assert!(lookup_debug_file(&mut state, id, true).is_none());
        assert!(state.pending.is_empty());
        state.misses.get_mut(id).unwrap().0 -= RETRY_AFTER;
        assert!(lookup_debug_file(&mut state, id, false).is_none());
        settle_lookup(&mut state).await;
    }
    server.await.unwrap();
}
