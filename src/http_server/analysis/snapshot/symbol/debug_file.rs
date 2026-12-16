//! Resolve frames using matching local or downloaded ELF companions.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`DebugFileCache`] | `pub(crate)` | `struct DebugFileCache` |
//! | [`create_debug_file_cache`] | `pub(crate)` | `fn create_debug_file_cache(debuginfod: bool) -> `[`DebugFileCache`] |
//! | [`resolve_cached_frame`] | `pub(crate)` | `fn resolve_cached_frame(state: &mut `[`DebugFileCache`]`, address: u64, elf: &`[`ElfSymbols`]`) -> `[`Option`]`<`[`SymbolInfo`]`>` |

use super::{
    cache::{DebugFileId, ElfSymbols, parse_reader_elf_symbols},
    debuginfod::{
        DebuginfodClient, configured_servers, create_debuginfod_client, download_debug_symbols,
    },
    image::{
        create_elf_image, extend_elf_image, names_elf_image, sections_elf_image, tables_elf_image,
    },
    resolve::{SymbolInfo, resolve_frame},
};
use crate::ipc::elf::{FileChunk, FileRange, MappedFileData};
use std::{
    collections::{HashMap, VecDeque},
    fs,
    os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tokio::sync::oneshot;

const MAX_PENDING_PER_SOURCE: usize = 2;
const MAX_FILES: usize = 64;
const MAX_BYTES: u64 = 128 * 1024 * 1024;
const RETRY_AFTER: Duration = Duration::from_secs(300);

fn read_local_symbols(root: &Path, id: &DebugFileId) -> Option<ElfSymbols> {
    // Some distributions use symlinks into the package's debug directory.
    // The only variable path components are derived from a hex build ID.
    let path = root
        .join(".build-id")
        .join(&id.hex[..2])
        .join(format!("{}.debug", &id.hex[2..]))
        .canonicalize()
        .ok()?;
    if !path.starts_with(root) || !path.is_file() {
        return None;
    }
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_NOCTTY)
        .open(path)
        .ok()?;
    let identity = || {
        let meta = file.metadata().ok()?;
        meta.is_file().then(|| {
            (
                meta.dev(),
                meta.ino(),
                meta.len(),
                meta.mtime(),
                meta.mtime_nsec(),
            )
        })
    };
    let before = identity()?;
    let read = |ranges: Vec<FileRange>| {
        let mut chunks = Vec::with_capacity(ranges.len());
        for range in ranges {
            let mut bytes = vec![0; range.length as usize];
            file.read_exact_at(&mut bytes, range.offset).ok()?;
            chunks.push(FileChunk {
                offset: range.offset,
                bytes,
            });
        }
        Some(MappedFileData {
            identity: before,
            chunks,
        })
    };
    let mut image = create_elf_image(read(vec![FileRange {
        offset: 0,
        length: 64,
    }])?)
    .ok()?;
    for plan in [tables_elf_image, names_elf_image, sections_elf_image] {
        let ranges = plan(&image).ok()?;
        extend_elf_image(&mut image, read(ranges)?).ok()?;
    }
    if before != identity()? {
        return None;
    }
    parse_reader_elf_symbols(&image, Some(id))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DebugSource {
    Local,
    Debuginfod,
}

struct PendingLookup {
    id: DebugFileId,
    source: DebugSource,
    result: oneshot::Receiver<Option<ElfSymbols>>,
}

/// Each host checks installed debug files first. Background jobs own their
/// input bytes and never need the observation processor lock. Completed
/// results become visible on subsequent samples, even within one maps epoch.
#[derive(Default)]
pub(crate) struct DebugFileCache {
    root: Option<PathBuf>,
    client: Option<DebuginfodClient>,
    entries: VecDeque<Box<ElfSymbols>>,
    misses: HashMap<DebugFileId, (Instant, DebugSource)>,
    pending: Vec<PendingLookup>,
}

pub(crate) fn create_debug_file_cache(debuginfod: bool) -> DebugFileCache {
    DebugFileCache {
        root: Some("/usr/lib/debug".into()),
        client: debuginfod
            .then(|| create_debuginfod_client(&configured_servers()))
            .flatten(),
        ..Default::default()
    }
}

fn finish_lookups(state: &mut DebugFileCache) {
    for index in (0..state.pending.len()).rev() {
        let symbols = match state.pending[index].result.try_recv() {
            Ok(result) => result,
            Err(oneshot::error::TryRecvError::Empty) => continue,
            Err(oneshot::error::TryRecvError::Closed) => None,
        };
        let lookup = state.pending.swap_remove(index);
        if let Some(symbols) = symbols {
            let mut bytes = state.entries.iter().map(|e| e.retained_bytes).sum::<u64>();
            while state.entries.len() >= MAX_FILES || bytes + symbols.retained_bytes > MAX_BYTES {
                let Some(evicted) = state.entries.pop_front() else {
                    break;
                };
                bytes -= evicted.retained_bytes;
            }
            state.entries.push_back(Box::new(symbols));
        } else {
            if state.misses.len() >= 256
                && let Some(oldest) = state
                    .misses
                    .iter()
                    .min_by_key(|(_, (time, _))| time)
                    .map(|(key, _)| key.clone())
            {
                state.misses.remove(&oldest);
            }
            state
                .misses
                .insert(lookup.id, (Instant::now(), lookup.source));
        }
    }
}

fn lookup_debug_file<'a>(
    state: &'a mut DebugFileCache,
    id: &DebugFileId,
    missing_name: bool,
) -> Option<&'a ElfSymbols> {
    finish_lookups(state);
    if let Some(index) = state
        .entries
        .iter()
        .position(|e| e.debug_id.as_ref() == Some(id))
    {
        let hit = state.entries.remove(index)?;
        state.entries.push_back(hit);
        return state.entries.back().map(Box::as_ref);
    }
    if state.pending.iter().any(|job| &job.id == id) {
        return None;
    }
    // Local searches have their own slots. Slow network requests cannot
    // keep an installed companion from improving a different frame.
    let source = match state.misses.get(id) {
        Some((time, last)) if time.elapsed() < RETRY_AFTER => {
            if *last == DebugSource::Debuginfod || !missing_name || state.client.is_none() {
                return None;
            }
            DebugSource::Debuginfod
        }
        _ => DebugSource::Local,
    };
    if state
        .pending
        .iter()
        .filter(|job| job.source == source)
        .count()
        >= MAX_PENDING_PER_SOURCE
    {
        return None;
    }
    let (sender, result) = oneshot::channel();
    let expected = id.clone();
    match source {
        DebugSource::Local => {
            let root = state.root.clone()?;
            tokio::task::spawn_blocking(move || {
                let _ = sender.send(read_local_symbols(&root, &expected));
            });
        }
        DebugSource::Debuginfod => {
            let client = state.client.clone()?;
            tokio::spawn(async move {
                let _ = sender.send(download_debug_symbols(&client, &expected).await);
            });
        }
    }
    state.misses.remove(id);
    state.pending.push(PendingLookup {
        id: id.clone(),
        source,
        result,
    });
    None
}

pub(crate) fn resolve_cached_frame(
    state: &mut DebugFileCache,
    address: u64,
    elf: &ElfSymbols,
) -> Option<SymbolInfo> {
    let primary = resolve_frame(address, elf);
    let missing_name = primary.as_ref().is_none_or(|frame| frame.name.is_none());
    if (missing_name || elf.dwarf.is_none())
        && let Some(id) = &elf.debug_id
        && let Some(debug) = lookup_debug_file(state, id, missing_name)
        && let Some(mut frame) = resolve_frame(address, debug)
    {
        if let Some(base) = primary {
            frame.name = frame.name.or(base.name);
            frame.offset = frame.offset.or(base.offset);
        }
        return Some(frame);
    }
    primary
}

#[cfg(test)]
#[path = "debug_file_tests.rs"]
mod tests;
