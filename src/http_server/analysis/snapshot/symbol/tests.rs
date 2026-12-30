use super::super::fixtures::{compile_fixture, create_fixture};
use super::super::image::{
    ElfImage, create_elf_image, extend_elf_image, names_elf_image, sections_elf_image,
    tables_elf_image,
};
use super::super::{SymbolInfo, elf_address, instruction_address, resolve_frame};
use super::*;
use crate::ipc::elf::{FileChunk, FileRange, MappedFileData};
use crate::ipc::model::memory::parse_map;
use std::{fs, os::unix::fs::MetadataExt, path::Path, sync::Arc};

fn empty_elf() -> ElfSymbols {
    ElfSymbols {
        unwind: Default::default(),
        segments: vec![(0x1100, 0x800, 0x2100)],
        symbols: vec![],
        dwarf: None,
        retained_bytes: 0,
        debug_id: None,
    }
}

#[test]
fn addresses_account_for_load_bias_offsets_pages_and_returns() {
    let elf = empty_elf();
    for base in [0x400000, 0x7f1234000000] {
        let map = parse_map(&format!(
            "{base:x}-{:x} r-xp 1000 00:00 1 /fixture",
            base + 0x1000
        ))
        .unwrap();
        assert_eq!(elf_address(base + 0x123, &map, &elf, 4096), Some(0x2123));
        // A return address at the end belongs to the preceding mapping.
        assert_eq!(
            elf_address(instruction_address(map.end, true), &map, &elf, 4096),
            Some(0x2fff)
        );
        assert_eq!(
            elf_address(instruction_address(map.end, false), &map, &elf, 4096),
            None
        );
        assert_eq!(elf_address(base - 1, &map, &elf, 4096), None);
        assert_eq!(elf_address(base, &map, &elf, 0), None);
    }
    assert_eq!(instruction_address(0, true), 0);
    let mut map = parse_map("1000-2000 r-xp 3000 00:00 1 /fixture").unwrap();
    assert_eq!(elf_address(0x1000, &map, &elf, 4096), None);
    map.file_offset = u64::MAX;
    assert_eq!(elf_address(0x1001, &map, &elf, 4096), None);
}

#[test]
fn absent_and_symbol_only_frames_respect_symbol_bounds() {
    let mut elf = empty_elf();
    assert_eq!(resolve_frame(0x100, &elf), None);
    for (raw, display) in [
        ("function", "function"),
        ("_ZN4demo3run17h0123456789abcdefE", "demo::run"),
        ("_ZN4demo3runEi", "demo::run(int)"),
    ] {
        elf.symbols = vec![(0x100, 0x20, raw.into())];
        let expected = SymbolInfo {
            name: Some(display.into()),
            offset: Some(3),
            ..Default::default()
        };
        assert_eq!(resolve_frame(0x103, &elf), Some(expected));
        assert_eq!(resolve_frame(0x120, &elf), None);
    }
}

fn file_map(path: &Path) -> MemoryMap {
    let meta = fs::metadata(path).unwrap();
    parse_map(&format!(
        "1000-2000 r-xp 0 {:x}:{:x} {} {}",
        libc::major(meta.dev()),
        libc::minor(meta.dev()),
        meta.ino(),
        path.display()
    ))
    .unwrap()
}

#[test]
fn dwarf_inline_source_only_and_cache_lifecycle() {
    let fixture = create_fixture();
    let path = compile_fixture(&fixture, "-g", "full");
    let map = file_map(&path);
    let mut cache = ElfCache::default();
    let miss = load_cached_elf_symbols(&mut cache, &map).unwrap();
    let hit = load_cached_elf_symbols(&mut cache, &map).unwrap();
    assert!(Arc::ptr_eq(&miss, &hit));
    let (start, size, _) = miss.symbols.iter().find(|s| s.2 == "outer").unwrap();
    let address = (*start..start + size)
        .find(|&a| resolve_frame(a, &miss).is_some_and(|i| i.inline_frames.len() >= 2))
        .expect("inlined inner and outer DWARF frames");
    let info = resolve_frame(address, &miss).unwrap();
    assert_eq!(info.inline_frames[0].function.as_deref(), Some("inner"));
    assert!(info.file.as_ref().unwrap().ends_with("fixture.c"));
    assert!(info.line.is_some());
    assert_eq!(Some(info.clone()), resolve_frame(address, &hit));

    // No ELF symbols: DWARF alone must still produce a result.
    let mut dwarf_only = load_elf_symbols(&path).unwrap();
    dwarf_only.symbols.clear();
    let dwarf_info = resolve_frame(address, &dwarf_only).unwrap();
    assert_eq!(dwarf_info.inline_frames, info.inline_frames);
    assert_eq!(dwarf_info.offset, None);

    // Line tables without function DIEs or an ELF symbol table.
    let lines_path = compile_fixture(&fixture, "-gline-tables-only", "lines");
    let mut lines = load_elf_symbols(&lines_path).unwrap();
    let line_address = lines.symbols.iter().find(|s| s.2 == "main").unwrap().0;
    lines.symbols.clear();
    let source = resolve_frame(line_address, &lines).unwrap();
    assert_eq!(source.name, None);
    assert!(source.file.unwrap().ends_with("fixture.c"));
    assert!(source.line.is_some());

    // Eviction does not invalidate data already held by a resolver.
    cache.entries.clear();
    for i in 0..MAX_FILES {
        cache
            .entries
            .insert((0, i as u64, 0, 0, 0), Arc::clone(&miss));
    }
    let reloaded = load_cached_elf_symbols(&mut cache, &map).unwrap();
    assert!(cache.entries.len() <= MAX_FILES);
    assert_eq!(Some(info), resolve_frame(address, &reloaded));
    assert!(resolve_frame(address, &miss).is_some());

    let mut wrong_identity = map.clone();
    wrong_identity.inode += 1;
    assert!(load_cached_elf_symbols(&mut cache, &wrong_identity).is_none());
}

#[test]
fn compressed_debug_sections_reject_decompression_bombs() {
    let fixture = create_fixture();
    let path = compile_fixture(&fixture, "-g", "compressed");
    let mut bytes = fs::read(&path).unwrap();
    let file = object::File::parse(bytes.as_slice()).unwrap();
    let section = file.section_by_name(".debug_info").unwrap();
    let index = section.index().0;
    let (offset, size) = section.file_range().unwrap();
    assert!(size >= 24);
    let table = u64::from_le_bytes(bytes[40..48].try_into().unwrap()) as usize;
    let entry_size = u16::from_le_bytes(bytes[58..60].try_into().unwrap()) as usize;
    let flags_at = table + index * entry_size + 8;
    let flags = u64::from_le_bytes(bytes[flags_at..flags_at + 8].try_into().unwrap());
    bytes[flags_at..flags_at + 8].copy_from_slice(&(flags | 0x800).to_le_bytes());
    let offset = offset as usize;
    bytes[offset..offset + 4].copy_from_slice(&1_u32.to_le_bytes());
    bytes[offset + 4..offset + 8].fill(0);
    bytes[offset + 8..offset + 16].copy_from_slice(&(MAX_SECTION_SIZE + 1).to_le_bytes());
    bytes[offset + 16..offset + 24].copy_from_slice(&1_u64.to_le_bytes());
    fs::write(&path, bytes).unwrap();
    let elf = load_elf_symbols(&path).unwrap();
    assert!(elf.dwarf.is_none());
    assert!(elf.unwind.eh_frame.is_some());
    assert!(elf.symbols.iter().any(|s| s.2 == "outer"));
}

fn load_elf_symbols(path: &Path) -> Option<ElfSymbols> {
    use crate::http_server::analysis::snapshot::symbol::cache::parse_elf_symbols;

    parse_elf_symbols(&fs::read(path).ok()?)
}

fn load_cached_elf_symbols(cache: &mut ElfCache, map: &MemoryMap) -> Option<Arc<ElfSymbols>> {
    use crate::http_server::analysis::snapshot::symbol::cache_elf_symbols_from_bytes;

    let path = Path::new(map.pathname.as_deref()?);
    let meta = fs::metadata(path).ok()?;
    if meta.len() > crate::ipc::elf::MAX_READ_SIZE {
        return None;
    }
    cache_elf_symbols_from_bytes(
        &mut *cache,
        map,
        ElfFile {
            identity: (
                meta.dev(),
                meta.ino(),
                meta.len(),
                meta.mtime(),
                meta.mtime_nsec(),
            ),
            bytes: fs::read(path).ok()?,
        },
    )
}

#[test]
fn rejected_file_versions_do_not_reuse_stale_symbols() {
    use crate::http_server::analysis::snapshot::symbol::{
        lookup_cached_elf_file_identity, lookup_elf_symbols,
    };

    let fixture = create_fixture();
    let path = compile_fixture(&fixture, "-g", "changed");
    let map = file_map(&path);
    let mut cache = ElfCache::default();
    assert!(load_cached_elf_symbols(&mut cache, &map).is_some());
    let old = lookup_cached_elf_file_identity(&cache, &map).unwrap();
    fs::write(&path, b"not an ELF").unwrap();
    assert!(load_cached_elf_symbols(&mut cache, &map).is_none());
    assert!(lookup_elf_symbols(&cache, &map).is_none());
    let rejected = lookup_cached_elf_file_identity(&cache, &map).unwrap();
    assert_ne!(rejected, old);
    assert_eq!(rejected.2, 10);
}

fn capture_image(bytes: &[u8], identity: ElfFileId) -> (ElfImage, u64) {
    let capture = |ranges: Vec<FileRange>| MappedFileData {
        identity,
        chunks: ranges
            .into_iter()
            .map(|range| FileChunk {
                offset: range.offset,
                bytes: bytes[range.offset as usize..(range.offset + range.length) as usize]
                    .to_vec(),
            })
            .collect(),
    };
    let mut image = create_elf_image(capture(vec![FileRange {
        offset: 0,
        length: 64,
    }]))
    .unwrap();
    let mut transferred = 64;
    for stage in 0..3 {
        let ranges = match stage {
            0 => tables_elf_image(&image).unwrap(),
            1 => names_elf_image(&image).unwrap(),
            _ => sections_elf_image(&image).unwrap(),
        };
        transferred += ranges.iter().map(|range| range.length).sum::<u64>();
        extend_elf_image(&mut image, capture(ranges)).unwrap();
    }
    (image, transferred)
}

#[test]
fn selected_elf_ranges_preserve_symbols_sources_and_unwind_data() {
    let fixture = create_fixture();
    for flag in ["-g", "-gline-tables-only"] {
        let path = compile_fixture(&fixture, flag, "sparse");
        let bytes = fs::read(&path).unwrap();
        let identity = (1, 2, bytes.len() as u64, 3, 4);
        let (mut image, transferred) = capture_image(&bytes, identity);
        assert!(
            transferred < bytes.len() as u64,
            "unneeded file bytes should stay in helper"
        );
        let complete = parse_elf_symbols(&bytes).unwrap();
        let sparse = parse_reader_elf_symbols(&image, None).unwrap();
        assert_eq!(complete.symbols, sparse.symbols);
        assert_eq!(complete.segments, sparse.segments);
        assert!(complete.debug_id.is_some());
        assert_eq!(complete.debug_id, sparse.debug_id);
        assert_eq!(complete.unwind.eh_frame, sparse.unwind.eh_frame);
        assert_eq!(complete.unwind.eh_frame_hdr, sparse.unwind.eh_frame_hdr);
        for (start, size, _) in &complete.symbols {
            for address in *start..start + size {
                assert_eq!(
                    resolve_frame(address, &complete),
                    resolve_frame(address, &sparse)
                );
            }
        }
        let mut changed = MappedFileData {
            identity,
            chunks: vec![],
        };
        changed.identity.4 += 1;
        assert!(extend_elf_image(&mut image, changed).is_err());
    }
}

#[test]
fn large_elf_with_oversized_dwarf_retains_names_cfi_and_other_cache_entries() {
    let fixture = create_fixture();
    let path = compile_fixture(&fixture, "-g", "large");
    let mut bytes = fs::read(&path).unwrap();
    let file = object::File::parse(bytes.as_slice()).unwrap();
    let index = file.section_by_name(".debug_info").unwrap().index().0;
    let table = u64::from_le_bytes(bytes[40..48].try_into().unwrap()) as usize;
    let header = table + index * 64;
    // Model a large file without allocating the unused DWARF section. The
    // range fixture panics on any read outside the original small binary.
    bytes[header + 24..header + 32].copy_from_slice(&(160_u64 << 20).to_le_bytes());
    bytes[header + 32..header + 40].copy_from_slice(&(48_u64 << 20).to_le_bytes());
    let map = file_map(&path);
    let meta = fs::metadata(&path).unwrap();
    let identity = (
        meta.dev(),
        meta.ino(),
        256 << 20,
        meta.mtime(),
        meta.mtime_nsec(),
    );
    let (image, total) = capture_image(&bytes, identity);
    assert!(total < bytes.len() as u64);
    let mut cache = ElfCache::default();
    let elf = cache_elf_symbols_from_image(&mut cache, &map, &image).unwrap();
    assert!(elf.dwarf.is_none());
    assert!(elf.unwind.eh_frame.is_some());
    assert!(elf.retained_bytes < 1024 * 1024);
    let address = elf.symbols.iter().find(|s| s.2 == "outer").unwrap().0;
    assert_eq!(
        resolve_frame(address, &elf).unwrap().name.as_deref(),
        Some("outer")
    );
    let small = compile_fixture(&fixture, "-g", "small");
    assert!(load_cached_elf_symbols(&mut cache, &file_map(&small)).is_some());
    assert!(Arc::ptr_eq(
        &elf,
        &lookup_elf_symbols(&cache, &map).unwrap()
    ));
}
