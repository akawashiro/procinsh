//! Parse bounded ELF/DWARF bytes and retain symbol and unwind data in main.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`DebugFileId`] | `pub(super)` | `struct DebugFileId` |
//! | [`ElfSymbols`] | `pub(crate)` | `struct ElfSymbols` |
//! | [`ElfCache`] | `pub(crate)` | `struct ElfCache` |
//! | [`parse_reader_elf_symbols`] | `pub(super)` | `fn parse_reader_elf_symbols<'a, R: `[`object::read::ReadRef`]`<'a>>( bytes: R, expected: `[`Option`]`<&`[`DebugFileId`]`>, ) -> `[`Option`]`<`[`ElfSymbols`]`>` |
//! | [`cache_elf_symbols_from_image`] | `pub(crate)` | `fn cache_elf_symbols_from_image( state: &mut `[`ElfCache`]`, map: &`[`MemoryMap`]`, file: &`[`super::image::ElfImage`]`, ) -> `[`Option`]`<`[`Arc`]`<`[`ElfSymbols`]`>>` |
//! | [`lookup_cached_elf_file_identity`] | `pub(crate)` | `fn lookup_cached_elf_file_identity(state: &`[`ElfCache`]`, map: &`[`MemoryMap`]`) -> `[`Option`]`<`[`ElfFileId`]`>` |
//! | [`lookup_elf_symbols`] | `pub(crate)` | `fn lookup_elf_symbols(state: &`[`ElfCache`]`, map: &`[`MemoryMap`]`) -> `[`Option`]`<`[`Arc`]`<`[`ElfSymbols`]`>>` |

use super::image::MAX_SECTION_SIZE;
use crate::ipc::model::memory::MemoryMap;
use object::{Object, ObjectSection, ObjectSegment, ObjectSymbol};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
type DwarfReader = gimli::EndianArcSlice<gimli::RunTimeEndian>;

/// The build ID is rendered as lowercase hex. A companion must also match
/// the mapped file's machine, word size and byte order.
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(super) struct DebugFileId {
    pub(super) hex: String,
    architecture: object::Architecture,
    is_64: bool,
    little_endian: bool,
}

/// Parsed module data. Only the mapped file supplies load bias and unwind
/// rules. A separate debug file can supply names and source locations.
pub(crate) struct ElfSymbols {
    pub(in crate::http_server::analysis::snapshot) unwind:
        framehop::ExplicitModuleSectionInfo<Arc<[u8]>>,
    pub(super) segments: Vec<(u64, u64, u64)>,
    pub(super) symbols: Vec<(u64, u64, String)>,
    pub(super) dwarf: Option<Mutex<addr2line::Context<DwarfReader>>>,
    pub(super) debug_id: Option<DebugFileId>,
    pub(super) retained_bytes: u64,
}

#[cfg(test)]
pub(super) fn parse_elf_symbols(bytes: &[u8]) -> Option<ElfSymbols> {
    parse_reader_elf_symbols(bytes, None)
}

fn load_section<'a>(section: impl ObjectSection<'a>, remaining: &mut u64) -> Option<Arc<[u8]>> {
    // Check the declared expansion *before* decompression. Only object's
    // fixed-output zlib decoder is suitable for untrusted compressed input.
    let compression = section.compressed_file_range().ok()?;
    let size = compression.uncompressed_size;
    if !matches!(
        compression.format,
        object::CompressionFormat::None | object::CompressionFormat::Zlib
    ) || size > MAX_SECTION_SIZE
        || size > *remaining
    {
        return None;
    }
    let data = section.uncompressed_data().ok()?;
    if data.len() as u64 != size {
        return None;
    }
    *remaining -= size;
    Some(Arc::from(data.as_ref()))
}

fn load_dwarf<'a>(
    file: &impl Object<'a>,
    remaining: &mut u64,
) -> Option<Mutex<addr2line::Context<DwarfReader>>> {
    if !file.has_debug_symbols() {
        return None;
    }
    let endian = if file.is_little_endian() {
        gimli::RunTimeEndian::Little
    } else {
        gimli::RunTimeEndian::Big
    };
    let mut budget = *remaining;
    let dwarf = gimli::Dwarf::load(|id| {
        let bytes = match file.section_by_name(id.name()) {
            Some(section) => load_section(section, &mut budget).ok_or(gimli::Error::Io)?,
            None => Arc::default(),
        };
        Ok::<_, gimli::Error>(DwarfReader::new(bytes, endian))
    })
    .ok()?;
    let mut units = dwarf.units();
    let mut count = 0;
    while units.next().ok()?.is_some() {
        count += 1;
        if count > MAX_UNITS {
            return None;
        }
    }
    if count == 0 {
        return None;
    }
    let context = addr2line::Context::from_dwarf(dwarf).ok()?;
    *remaining = budget;
    Some(Mutex::new(context))
}

fn load_unwind_sections<'a>(
    file: &impl Object<'a>,
    remaining: &mut u64,
) -> framehop::ExplicitModuleSectionInfo<Arc<[u8]>> {
    let range = |name| {
        file.section_by_name(name)
            .and_then(|s| Some(s.address()..s.address().checked_add(s.size())?))
    };
    let mut data = |name| {
        file.section_by_name(name)
            .and_then(|s| load_section(s, remaining))
            .filter(|bytes| !bytes.is_empty())
    };
    // framehop selects one format per module and prefers .eh_frame. When
    // -fno-unwind-tables produces .debug_frame, CRT-only .eh_frame would
    // shadow the application's CFI. Prefer its complete debug frame data.
    let debug_frame = data(".debug_frame");
    let prefer_debug = debug_frame.is_some();
    framehop::ExplicitModuleSectionInfo {
        text_svma: range(".text"),
        got_svma: range(".got"),
        eh_frame_svma: range(".eh_frame"),
        eh_frame: (!prefer_debug).then(|| data(".eh_frame")).flatten(),
        eh_frame_hdr_svma: range(".eh_frame_hdr"),
        eh_frame_hdr: (!prefer_debug).then(|| data(".eh_frame_hdr")).flatten(),
        debug_frame,
        ..Default::default()
    }
}

pub(super) fn parse_reader_elf_symbols<'a, R: object::read::ReadRef<'a>>(
    bytes: R,
    expected: Option<&DebugFileId>,
) -> Option<ElfSymbols> {
    if bytes.read_bytes_at(0, 4).ok()? != b"\x7fELF" {
        return None;
    }
    let file = object::File::parse(bytes).ok()?;
    let debug_id = file
        .build_id()
        .ok()
        .flatten()
        .filter(|id| (2..=64).contains(&id.len()))
        .map(|id| DebugFileId {
            hex: id.iter().map(|b| format!("{b:02x}")).collect(),
            architecture: file.architecture(),
            is_64: file.is_64(),
            little_endian: file.is_little_endian(),
        });
    if expected.is_some() && debug_id.as_ref() != expected {
        return None;
    }
    let mut remaining = MAX_EXPANDED_SIZE;
    let mut segments = Vec::new();
    let unwind = if expected.is_none() {
        // Adjacent LOAD segments can share a file page with different virtual
        // addresses. Only executable segments describe our instruction maps.
        for segment in file.segments() {
            if matches!(segment.flags(), object::SegmentFlags::Elf { p_flags } if p_flags & object::elf::PF_X != 0)
            {
                let (offset, size) = segment.file_range();
                segments.push((offset, size, segment.address()));
            }
        }
        load_unwind_sections(&file, &mut remaining)
    } else {
        Default::default()
    };
    let mut symbols = Vec::new();
    let mut name_bytes = 0_usize;
    for symbol in file
        .symbols()
        .chain(file.dynamic_symbols())
        .take(MAX_SYMBOLS)
        .filter(|s| s.is_definition() && s.kind() == object::SymbolKind::Text)
    {
        let Ok(name) = symbol.name() else {
            continue;
        };
        if name.is_empty() || name.len() > 4096 {
            continue;
        }
        if name_bytes + name.len() > MAX_NAME_BYTES {
            break;
        }
        name_bytes += name.len();
        symbols.push((symbol.address(), symbol.size(), name.to_owned()));
    }
    symbols.sort_by_key(|s| s.0);
    let dwarf = load_dwarf(&file, &mut remaining);
    if expected.is_some() && symbols.is_empty() && dwarf.is_none() {
        return None;
    }
    let retained_bytes = MAX_EXPANDED_SIZE - remaining
        + (name_bytes
            + symbols.capacity() * size_of::<(u64, u64, String)>()
            + segments.capacity() * size_of::<(u64, u64, u64)>()) as u64;
    Some(ElfSymbols {
        unwind,
        segments,
        symbols,
        dwarf,
        debug_id,
        retained_bytes,
    })
}

const MAX_FILES: usize = 64;
const MAX_NAME_BYTES: usize = 24 * 1024 * 1024;
const MAX_EXPANDED_SIZE: u64 = 64 * 1024 * 1024;
const MAX_SYMBOLS: usize = 262_144;
const MAX_UNITS: usize = 16_384;
const MAX_CACHE_BYTES: u64 = 128 * 1024 * 1024;

use crate::ipc::elf::ElfFileId;
#[cfg(test)]
pub(crate) struct ElfFile {
    pub(crate) identity: ElfFileId,
    pub(crate) bytes: Vec<u8>,
}
type MappedFileId = (u32, u32, u64);

/// Main-owned parsed modules keyed by verified file versions and mapping identities.
/// The cache bounds retained section, name and table bytes to 128 MiB and parsed entries to 64;
/// it also retains at most 64 rejected versions without their file bytes.
/// Unwinder-held `Arc`s may outlive cache eviction.
#[derive(Default)]
pub(crate) struct ElfCache {
    entries: HashMap<ElfFileId, Arc<ElfSymbols>>,
    mappings: HashMap<MappedFileId, ElfFileId>,
    failures: HashMap<MappedFileId, ElfFileId>,
}
#[cfg(test)]
pub(crate) fn cache_elf_symbols_from_bytes(
    state: &mut ElfCache,
    map: &MemoryMap,
    file: ElfFile,
) -> Option<Arc<ElfSymbols>> {
    if file.identity.2 != file.bytes.len() as u64 {
        return None;
    }
    insert_reader_elf_cache(state, map, file.identity, file.bytes.as_slice())
}

pub(crate) fn cache_elf_symbols_from_image(
    state: &mut ElfCache,
    map: &MemoryMap,
    file: &super::image::ElfImage,
) -> Option<Arc<ElfSymbols>> {
    insert_reader_elf_cache(state, map, file.identity, file)
}

fn insert_reader_elf_cache<'a, R: object::read::ReadRef<'a>>(
    state: &mut ElfCache,
    map: &MemoryMap,
    key: ElfFileId,
    bytes: R,
) -> Option<Arc<ElfSymbols>> {
    if key.1 != map.inode
        || libc::major(key.0) != map.device.major
        || libc::minor(key.0) != map.device.minor
    {
        return None;
    }
    let elf = if let Some(elf) = state.entries.get(&key) {
        Arc::clone(elf)
    } else {
        let Some(parsed) = parse_reader_elf_symbols(bytes, None) else {
            state
                .mappings
                .remove(&(map.device.major, map.device.minor, map.inode));
            if state.failures.len() >= MAX_FILES {
                state.failures.clear();
            }
            state
                .failures
                .insert((map.device.major, map.device.minor, map.inode), key);
            return None;
        };
        state
            .failures
            .remove(&(map.device.major, map.device.minor, map.inode));
        let elf = Arc::new(parsed);
        if state.entries.len() >= MAX_FILES
            || state
                .entries
                .values()
                .map(|elf| elf.retained_bytes)
                .sum::<u64>()
                .saturating_add(elf.retained_bytes)
                > MAX_CACHE_BYTES
        {
            state.entries.clear();
            state.mappings.clear();
        }
        state.entries.insert(key, Arc::clone(&elf));
        elf
    };
    state
        .mappings
        .insert((map.device.major, map.device.minor, map.inode), key);
    Some(elf)
}

/// Version known to main, including unsupported files cached as failures.
pub(crate) fn lookup_cached_elf_file_identity(
    state: &ElfCache,
    map: &MemoryMap,
) -> Option<ElfFileId> {
    let key = (map.device.major, map.device.minor, map.inode);
    state
        .mappings
        .get(&key)
        .filter(|id| state.entries.contains_key(id))
        .or_else(|| state.failures.get(&key))
        .copied()
}

pub(crate) fn lookup_elf_symbols(state: &ElfCache, map: &MemoryMap) -> Option<Arc<ElfSymbols>> {
    state
        .entries
        .get(
            state
                .mappings
                .get(&(map.device.major, map.device.minor, map.inode))?,
        )
        .cloned()
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
