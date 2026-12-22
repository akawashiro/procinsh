//! Translate runtime addresses into ELF offsets and resolve frame symbols.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`SymbolInfo`] | `pub(crate)` | `struct SymbolInfo` |
//! | [`instruction_address`] | `pub(crate)` | `fn instruction_address(address: u64, return_address: bool) -> u64` |
//! | [`elf_address`] | `pub(crate)` | `fn elf_address(address: u64, map: &`[`MemoryMap`]`, elf: &`[`ElfSymbols`]`, page: u64) -> `[`Option`]`<u64>` |
//! | [`resolve_frame`] | `pub(crate)` | `fn resolve_frame(address: u64, elf: &`[`ElfSymbols`]`) -> `[`Option`]`<`[`SymbolInfo`]`>` |

use super::cache::ElfSymbols;
use crate::ipc::{model::memory::MemoryMap, stack::SourceFrame};
use std::borrow::Cow;

/// Symbol and source information for one ELF address.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct SymbolInfo {
    pub(crate) name: Option<String>,
    pub(crate) offset: Option<u64>,
    pub(crate) file: Option<String>,
    pub(crate) line: Option<u32>,
    pub(crate) inline_frames: Vec<SourceFrame>,
}

/// Correct a saved return address before selecting its mapping.
/// The currently executing instruction must be passed with `return_address = false`.
pub(crate) fn instruction_address(address: u64, return_address: bool) -> u64 {
    address.saturating_sub(u64::from(return_address))
}

/// Convert a corrected runtime address into an ELF address, accounting for the
/// mapping offset, PIE/ASLR load bias, and page-aligned segment mappings.
pub(crate) fn elf_address(
    address: u64,
    map: &MemoryMap,
    elf: &ElfSymbols,
    page: u64,
) -> Option<u64> {
    use crate::ipc::model::memory::memory_map_contains;

    if page == 0 || !memory_map_contains(map, address) {
        return None;
    }
    let offset = address
        .checked_sub(map.start)?
        .checked_add(map.file_offset)?;
    let &(file_offset, _, virtual_address) = elf.segments.iter().find(|&&(off, size, _)| {
        offset >= off / page * page
            && (offset as u128) < (off as u128 + size as u128).div_ceil(page as u128) * page as u128
    })?;
    (offset as i128 + virtual_address as i128 - file_offset as i128)
        .try_into()
        .ok()
}

fn demangle_function_name(name: Cow<'_, str>, language: Option<gimli::DwLang>) -> String {
    let language = match language {
        Some(gimli::DW_LANG_C_plus_plus_17 | gimli::DW_LANG_C_plus_plus_20) => {
            Some(gimli::DW_LANG_C_plus_plus)
        }
        language => language,
    };
    addr2line::demangle_auto(name, language)
        .chars()
        .take(4096)
        .collect()
}

/// Resolve an ELF address without changing a frame or the ELF cache.
/// Demangle function names from DWARF and the ELF symbol table when possible.
/// Returns `None` only when no symbol, source location, or inline frame is found.
/// DWARF reads only bounded in-memory sections under the ELF's private lock.
pub(crate) fn resolve_frame(address: u64, elf: &ElfSymbols) -> Option<SymbolInfo> {
    let end = elf
        .symbols
        .partition_point(|(start, _, _)| *start <= address);
    let symbol = elf.symbols[..end]
        .iter()
        .rev()
        .find(|(start, size, _)| *size == 0 || address < start.saturating_add(*size));
    let mut info = SymbolInfo {
        offset: symbol.map(|(start, _, _)| address - start),
        ..Default::default()
    };
    if let Some(loader) = &elf.dwarf {
        let loader = loader.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(mut iter) = loader.find_frames(address).skip_all_loads() {
            while info.inline_frames.len() < 256 {
                let Ok(Some(f)) = iter.next() else {
                    break;
                };
                let function = f.function.and_then(|f| {
                    f.raw_name()
                        .ok()
                        .map(|name| demangle_function_name(name, f.language))
                });
                let file = f
                    .location
                    .as_ref()
                    .and_then(|l| l.file.map(|v| v.chars().take(4096).collect()));
                let line = f.location.and_then(|l| l.line);
                info.inline_frames.push(SourceFrame {
                    function,
                    file,
                    line,
                });
            }
        }
        if let Some(source) = info.inline_frames.first() {
            info.name = source.function.clone();
            info.file = source.file.clone();
            info.line = source.line;
        } else if let Ok(Some(location)) = loader.find_location(address) {
            info.file = location.file.map(|v| v.chars().take(4096).collect());
            info.line = location.line;
        }
    }
    if info.name.is_none() {
        info.name = symbol.map(|(_, _, name)| demangle_function_name(Cow::Borrowed(name), None));
    }
    (info.name.is_some()
        || info.file.is_some()
        || info.line.is_some()
        || !info.inline_frames.is_empty())
    .then_some(info)
}
