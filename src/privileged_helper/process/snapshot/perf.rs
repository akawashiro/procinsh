//! Linux perf ABI with the native register layout from `arch`. Events
//! follow a TID across CPU migration.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`PerfEventReader`] | `pub(super)` | `struct PerfEventReader` |
//! | [`MemoryEvent`] | `pub(super)` | `struct MemoryEvent` |
//! | [`MemoryReaders`] | `pub(super)` | `struct MemoryReaders` |
//! | [`memory_events`] | `pub(super)` | `fn memory_events() -> `[`Vec`]`<`[`MemoryEvent`]`>` |
//! | [`open_memory_readers`] | `pub(super)` | `fn open_memory_readers(events: &[`[`MemoryEvent`]`], pid: i32, tid: i32) -> `[`MemoryReaders`] |
//! | [`drain_memory_readers`] | `pub(super)` | `fn drain_memory_readers(readers: &mut `[`MemoryReaders`]`, record: impl FnMut(u64, u64, `[`MemorySampleKind`]`)) -> u64` |
//! | [`open_fault_reader`] | `pub(super)` | `fn open_fault_reader(pid: i32, tid: i32, major: bool) -> `[`Result`]`<`[`PerfEventReader`]`>` |
//! | [`drain_fault_reader`] | `pub(super)` | `fn drain_fault_reader(reader: &mut `[`PerfEventReader`]`, record: impl FnMut(u64, u64)) -> `[`Result`]`<()>` |
//! | [`open_perf_event_reader`] | `pub(super)` | `fn open_perf_event_reader(tid: i32) -> `[`Result`]`<`[`PerfEventReader`]`>` |
//! | [`context_switch_perf_event_reader`] | `pub(super)` | `fn context_switch_perf_event_reader(tid: i32) -> `[`Result`]`<`[`PerfEventReader`]`>` |
//! | [`drain_perf_event_reader`] | `pub(super)` | `fn drain_perf_event_reader(reader: &mut `[`PerfEventReader`]`) -> `[`Result`]`<`[`Option`]`<`[`RawSample`]`>>` |

mod pmu;

use anyhow::{Context, Result, bail, ensure};
use std::{
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    sync::atomic::{AtomicU64, Ordering},
};
use {
    super::sample::RawSample,
    crate::ipc::{
        acquisition::{MemorySampleKind, SampleSource},
        registers::RegisterSet,
    },
};

#[cfg(target_arch = "aarch64")]
use super::arch::aarch64::PERF_REGS_MASK;
#[cfg(target_arch = "x86_64")]
use super::arch::x86_64::PERF_REGS_MASK;

// Linux UAPI include/uapi/linux/perf_event.h: event type and software events.
const PERF_TYPE_SOFTWARE: u32 = 1;
const PERF_COUNT_SW_CPU_CLOCK: u64 = 0;
const PERF_COUNT_SW_CONTEXT_SWITCHES: u64 = 3;
const PERF_COUNT_SW_PAGE_FAULTS_MIN: u64 = 5;
const PERF_COUNT_SW_PAGE_FAULTS_MAJ: u64 = 6;

// Bit positions in perf_event_attr's packed flags.
const PERF_ATTR_EXCLUDE_KERNEL: u64 = 1 << 5;
const PERF_ATTR_EXCLUDE_HV: u64 = 1 << 6;
const PERF_ATTR_FREQ: u64 = 1 << 10;
const PERF_ATTR_PRECISE_IP_2: u64 = 2 << 15;
const PERF_ATTR_SAMPLE_ID_ALL: u64 = 1 << 18;
const PERF_ATTR_USE_CLOCKID: u64 = 1 << 25;
const PERF_ATTR_CONTEXT_SWITCH: u64 = 1 << 26;

const PERF_FLAG_FD_CLOEXEC: libc::c_ulong = 1 << 3;

const PERF_SAMPLE_TID: u64 = 1 << 1;
const PERF_SAMPLE_TIME: u64 = 1 << 2;
const PERF_SAMPLE_ADDR: u64 = 1 << 3;
const PERF_SAMPLE_CPU: u64 = 1 << 7;
const PERF_SAMPLE_REGS_USER: u64 = 1 << 12;
const PERF_SAMPLE_STACK_USER: u64 = 1 << 13;
const PERF_SAMPLE_DATA_SRC: u64 = 1 << 15;

const SAMPLE_TYPE: u64 = PERF_SAMPLE_TID
    | PERF_SAMPLE_TIME
    | PERF_SAMPLE_CPU
    | PERF_SAMPLE_REGS_USER
    | PERF_SAMPLE_STACK_USER;
const ADDRESS_SAMPLE: u64 = PERF_SAMPLE_TID | PERF_SAMPLE_TIME | PERF_SAMPLE_ADDR;

// Linux UAPI include/uapi/linux/perf_event.h: sizeof(struct perf_event_header).
const PERF_EVENT_HEADER_SIZE: usize = 8;
// Linux UAPI include/uapi/linux/perf_event.h: PERF_RECORD_* event types.
const PERF_RECORD_LOST: u32 = 2;
const PERF_RECORD_THROTTLE: u32 = 5;
const PERF_RECORD_UNTHROTTLE: u32 = 6;
const PERF_RECORD_SAMPLE: u32 = 9;
const PERF_RECORD_SWITCH: u32 = 14;
// Linux UAPI include/uapi/linux/perf_event.h: perf_event_header.misc flags.
const PERF_RECORD_MISC_SWITCH_OUT: u16 = 1 << 13;
const PERF_RECORD_MISC_SWITCH_OUT_PREEMPT: u16 = 1 << 14;

// perf_event_attr through PERF_ATTR_SIZE_VER3 (96 bytes); newer fields remain zero.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Attr {
    r#type: u32,
    size: u32,
    config: u64,
    period: u64,
    sample_type: u64,
    read_format: u64,
    flags: u64,
    wakeup: u32,
    bp_type: u32,
    config1: u64,
    config2: u64,
    branch: u64,
    regs: u64,
    stack: u32,
    clock: i32,
}

struct AddressTarget {
    pid: i32,
    tid: i32,
    data_source: bool,
}

struct AddressSample {
    time_ns: u64,
    address: u64,
    access: Option<MemorySampleKind>,
}

/// One kernel-advertised PMU event. Some PMUs use one event for both operations.
pub(super) struct MemoryEvent {
    attr: Attr,
    loads: bool,
    stores: bool,
}

#[derive(Default)]
pub(super) struct MemoryReaders {
    readers: Vec<PerfEventReader>,
    pub(super) loads: bool,
    pub(super) stores: bool,
}

pub(super) fn memory_events() -> Vec<MemoryEvent> {
    if !cfg!(target_arch = "x86_64") || crate::privileged_helper::process::privacy_enabled() {
        return Vec::new();
    }
    pmu::detect_events(|name| {
        std::fs::read_to_string(format!("/sys/bus/event_source/devices/{name}")).ok()
    })
}

pub(super) fn open_memory_readers(events: &[MemoryEvent], pid: i32, tid: i32) -> MemoryReaders {
    let mut result = MemoryReaders::default();
    for event in events {
        if let Ok(reader) = open_address_reader(pid, tid, event.attr) {
            result.loads |= event.loads;
            result.stores |= event.stores;
            result.readers.push(reader);
        }
    }
    result
}

/// Return losses in this interval separately from the software fault readers.
pub(super) fn drain_memory_readers(
    readers: &mut MemoryReaders,
    mut record: impl FnMut(u64, u64, MemorySampleKind),
) -> u64 {
    let mut lost = 0;
    for reader in &mut readers.readers {
        let before = reader.lost;
        let _ = drain_records(
            reader,
            Some(&mut |sample| {
                if let Some(kind) = sample.access {
                    record(sample.time_ns, sample.address, kind);
                }
            }),
        );
        lost += reader.lost.saturating_sub(before);
    }
    lost
}

/// Owns a perf event fd and mmap ring buffer and reads thread samples.
pub(super) struct PerfEventReader {
    _fd: OwnedFd,
    mapping: *mut u8,
    length: usize,
    offset: usize,
    capacity: usize,
    tail: u64,
    pub(super) lost: u64,
    context_switch: bool,
    address_target: Option<AddressTarget>,
    pending: Option<RawSample>,
}
// SAFETY: PerfEventReader exclusively owns its mmap and fd. Access requires &mut self;
// moving ownership to the observation worker does not share the mapping.
unsafe impl Send for PerfEventReader {}

/// The user stack copied with each sample; none in privacy mode.
fn user_stack_bytes() -> u32 {
    if crate::privileged_helper::process::privacy_enabled() {
        0
    } else {
        16384
    }
}

pub(super) fn open_perf_event_reader(tid: i32) -> Result<PerfEventReader> {
    let attr = Attr {
        r#type: PERF_TYPE_SOFTWARE,
        size: std::mem::size_of::<Attr>() as u32,
        config: PERF_COUNT_SW_CPU_CLOCK,
        period: 10_000_000,
        sample_type: SAMPLE_TYPE,
        // CPU clock, 100 Hz of scheduled user CPU time, CLOCK_MONOTONIC.
        flags: PERF_ATTR_EXCLUDE_KERNEL | PERF_ATTR_EXCLUDE_HV | PERF_ATTR_USE_CLOCKID,
        wakeup: 1,
        regs: PERF_REGS_MASK,
        stack: user_stack_bytes(),
        clock: libc::CLOCK_MONOTONIC,
        ..Attr::default()
    };
    open_attr_perf_event_reader(tid, attr, false)
}

pub(super) fn context_switch_perf_event_reader(tid: i32) -> Result<PerfEventReader> {
    open_attr_perf_event_reader(
        tid,
        Attr {
            r#type: PERF_TYPE_SOFTWARE,
            size: std::mem::size_of::<Attr>() as u32,
            config: PERF_COUNT_SW_CONTEXT_SWITCHES, // Includes kernel switch-out.
            period: 1,
            sample_type: SAMPLE_TYPE,
            flags: PERF_ATTR_SAMPLE_ID_ALL | PERF_ATTR_USE_CLOCKID | PERF_ATTR_CONTEXT_SWITCH,
            wakeup: 1,
            regs: PERF_REGS_MASK,
            stack: user_stack_bytes(),
            clock: libc::CLOCK_MONOTONIC,
            ..Attr::default()
        },
        true,
    )
}

pub(super) fn open_fault_reader(pid: i32, tid: i32, major: bool) -> Result<PerfEventReader> {
    open_address_reader(
        pid,
        tid,
        Attr {
            r#type: PERF_TYPE_SOFTWARE,
            size: std::mem::size_of::<Attr>() as u32,
            config: if major {
                PERF_COUNT_SW_PAGE_FAULTS_MAJ
            } else {
                PERF_COUNT_SW_PAGE_FAULTS_MIN
            },
            period: 1,
            sample_type: ADDRESS_SAMPLE,
            flags: PERF_ATTR_USE_CLOCKID,
            clock: libc::CLOCK_MONOTONIC,
            ..Attr::default()
        },
    )
}

fn open_address_reader(pid: i32, tid: i32, attr: Attr) -> Result<PerfEventReader> {
    let mut reader = open_attr_perf_event_reader(tid, attr, false)?;
    reader.address_target = Some(AddressTarget {
        pid,
        tid,
        data_source: attr.sample_type & PERF_SAMPLE_DATA_SRC != 0,
    });
    Ok(reader)
}

fn open_attr_perf_event_reader(
    tid: i32,
    attr: Attr,
    context_switch: bool,
) -> Result<PerfEventReader> {
    let fd = unsafe {
        libc::syscall(
            libc::SYS_perf_event_open,
            &attr,
            tid,
            -1,
            -1,
            PERF_FLAG_FD_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error())
            .context("perf_event_open (check CAP_PERFMON / perf_event_paranoid)");
    }
    let fd = unsafe { OwnedFd::from_raw_fd(fd as i32) };
    let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as usize;
    let length = page
        * if attr.sample_type == SAMPLE_TYPE {
            17
        } else {
            3
        };
    let mapping = unsafe {
        libc::mmap(
            std::ptr::null_mut(),
            length,
            libc::PROT_READ | libc::PROT_WRITE,
            libc::MAP_SHARED,
            fd.as_raw_fd(),
            0,
        )
    };
    if mapping == libc::MAP_FAILED {
        bail!("perf mmap: {}", std::io::Error::last_os_error());
    }
    let mapping = mapping.cast::<u8>();
    // perf_event_mmap_page ABI: head/tail at 1024/1032, offset/size at 1040/1048.
    let offset = unsafe { std::ptr::read_volatile(mapping.add(1040).cast::<u64>()) } as usize;
    let capacity = unsafe { std::ptr::read_volatile(mapping.add(1048).cast::<u64>()) } as usize;
    if offset < page || capacity == 0 || offset.checked_add(capacity).is_none_or(|end| end > length)
    {
        unsafe {
            libc::munmap(mapping.cast(), length);
        }
        bail!("invalid perf ring layout");
    }
    Ok(PerfEventReader {
        _fd: fd,
        mapping,
        length,
        offset,
        capacity,
        tail: 0,
        lost: 0,
        context_switch,
        address_target: None,
        pending: None,
    })
}

fn copy_perf_event_reader(reader: &PerfEventReader, position: u64, length: usize) -> Vec<u8> {
    (0..length)
        .map(|i| unsafe {
            std::ptr::read_volatile(reader.mapping.add(
                reader.offset + (position.wrapping_add(i as u64) % reader.capacity as u64) as usize,
            ))
        })
        .collect()
}

pub(super) fn drain_perf_event_reader(reader: &mut PerfEventReader) -> Result<Option<RawSample>> {
    drain_records(reader, None)
}
pub(super) fn drain_fault_reader(
    reader: &mut PerfEventReader,
    mut record: impl FnMut(u64, u64),
) -> Result<()> {
    drain_records(
        reader,
        Some(&mut |sample| record(sample.time_ns, sample.address)),
    )
    .map(|_| ())
}

fn parse_address_sample(
    target: &AddressTarget,
    misc: u16,
    bytes: &[u8],
) -> Result<Option<AddressSample>> {
    let mut cursor = Cursor(bytes);
    let ids = take_cursor(&mut cursor, 8)?;
    if i32::from_ne_bytes(ids[..4].try_into()?) != target.pid
        || i32::from_ne_bytes(ids[4..].try_into()?) != target.tid
    {
        return Ok(None);
    }
    let time_ns = u64_cursor(&mut cursor)?;
    let address = u64_cursor(&mut cursor)?;
    let access = if target.data_source {
        // PERF_RECORD_MISC_USER and the low five perf_mem_data_src.mem_op bits.
        // In particular, IBS also samples instructions without a data address.
        if misc & 7 != 2 || address == 0 {
            return Ok(None);
        }
        match u64_cursor(&mut cursor)? & 0x1f {
            2 => Some(MemorySampleKind::Load),
            4 => Some(MemorySampleKind::Store),
            _ => return Ok(None),
        }
    } else {
        None
    };
    Ok(Some(AddressSample {
        time_ns,
        address,
        access,
    }))
}

fn drain_records(
    reader: &mut PerfEventReader,
    mut address: Option<&mut dyn FnMut(AddressSample)>,
) -> Result<Option<RawSample>> {
    let head = unsafe { &*reader.mapping.add(1024).cast::<AtomicU64>() }.load(Ordering::Acquire);
    let mut latest = None;
    let result = (|| {
        ensure!(
            head.wrapping_sub(reader.tail) <= reader.capacity as u64,
            "perf ring overrun"
        );
        while reader.tail != head {
            ensure!(
                head.wrapping_sub(reader.tail) >= PERF_EVENT_HEADER_SIZE as u64,
                "truncated perf header"
            );
            let header = copy_perf_event_reader(reader, reader.tail, PERF_EVENT_HEADER_SIZE);
            let kind = u32::from_ne_bytes(header[..4].try_into()?);
            let size = u16::from_ne_bytes(header[6..PERF_EVENT_HEADER_SIZE].try_into()?) as usize;
            ensure!(
                size >= PERF_EVENT_HEADER_SIZE
                    && size <= reader.capacity
                    && size as u64 <= head.wrapping_sub(reader.tail),
                "invalid perf record size"
            );
            let bytes = copy_perf_event_reader(
                reader,
                reader.tail.wrapping_add(PERF_EVENT_HEADER_SIZE as u64),
                size - PERF_EVENT_HEADER_SIZE,
            );
            reader.tail = reader.tail.wrapping_add(size as u64);
            let misc = u16::from_ne_bytes(header[4..6].try_into()?);
            match kind {
                PERF_RECORD_SAMPLE => {
                    if let Some(target) = &reader.address_target {
                        if let Some(record) = address.as_mut()
                            && let Some(sample) = parse_address_sample(target, misc, &bytes)?
                        {
                            record(sample);
                        }
                        continue;
                    }
                    let sample = parse_perf_sample(&bytes)?;
                    if reader.context_switch {
                        reader.pending = sample;
                    } else if sample.is_some() {
                        latest = sample;
                    }
                }
                PERF_RECORD_SWITCH if reader.context_switch => {
                    // sample_id_all trailer: TID, TIME, CPU. A switch-in,
                    // missing sample, or loss must never classify an old sample.
                    let mut c = Cursor(&bytes);
                    let tids = take_cursor(&mut c, 8)?;
                    let tid = i32::from_ne_bytes(tids[4..].try_into()?);
                    let time = u64_cursor(&mut c)?;
                    let cpu = u64_cursor(&mut c)? as u32;
                    if let Some(mut sample) = reader.pending.take()
                        && misc & PERF_RECORD_MISC_SWITCH_OUT != 0
                        && sample.tid == tid
                        && sample.time_ns <= time
                        && sample.cpu == Some(cpu)
                    {
                        sample.source = SampleSource::ContextSwitch {
                            preempted: misc & PERF_RECORD_MISC_SWITCH_OUT_PREEMPT != 0,
                        };
                        latest = Some(sample);
                    }
                }
                PERF_RECORD_THROTTLE | PERF_RECORD_UNTHROTTLE if reader.context_switch => {
                    reader.pending = None;
                }
                PERF_RECORD_THROTTLE if address.is_some() => {
                    reader.lost = reader.lost.saturating_add(1)
                }
                PERF_RECORD_LOST => {
                    reader.pending = None;
                    let mut cursor = Cursor(&bytes);
                    u64_cursor(&mut cursor)?;
                    reader.lost = reader.lost.saturating_add(u64_cursor(&mut cursor)?);
                }
                _ => {}
            }
        }
        Ok(latest)
    })();
    if result.is_err() {
        reader.lost = reader.lost.saturating_add(1);
        reader.tail = head;
        reader.pending = None;
    }
    unsafe { &*reader.mapping.add(1032).cast::<AtomicU64>() }.store(reader.tail, Ordering::Release);
    result
}
impl Drop for PerfEventReader {
    fn drop(&mut self) {
        unsafe {
            libc::munmap(self.mapping.cast(), self.length);
        }
    }
}
struct Cursor<'a>(&'a [u8]);
fn take_cursor<'a>(state: &mut Cursor<'a>, n: usize) -> Result<&'a [u8]> {
    ensure!(n <= state.0.len(), "truncated perf sample");
    let (value, rest) = state.0.split_at(n);
    state.0 = rest;
    Ok(value)
}

fn u64_cursor<'a>(state: &mut Cursor<'a>) -> Result<u64> {
    Ok(u64::from_ne_bytes(take_cursor(state, 8)?.try_into()?))
}

fn parse_perf_sample(bytes: &[u8]) -> Result<Option<RawSample>> {
    let mut c = Cursor(bytes);
    let tids = take_cursor(&mut c, 8)?;
    let tid = i32::from_ne_bytes(tids[4..].try_into()?);
    let time_ns = u64_cursor(&mut c)?;
    let cpu = u64_cursor(&mut c)? as u32;
    let abi = u64_cursor(&mut c)?;
    if abi == 0 {
        return Ok(None);
    }
    ensure!(abi == 2, "perf sample is not 64-bit user mode");
    let mut values = vec![0; RegisterSet::COUNT];
    for (i, value) in values.iter_mut().enumerate() {
        if PERF_REGS_MASK & (1 << i) != 0 {
            *value = u64_cursor(&mut c)?;
        }
    }
    let length = usize::try_from(u64_cursor(&mut c)?)?;
    let stack = take_cursor(&mut c, length)?;
    let used = if length == 0 {
        0
    } else {
        usize::try_from(u64_cursor(&mut c)?)?
    };
    ensure!(used <= length, "invalid perf dynamic stack size");
    Ok(Some(RawSample {
        source: SampleSource::CpuClock,
        tid,
        time_ns,
        cpu: Some(cpu),
        registers: RegisterSet {
            values,
            flags_available: cfg!(target_arch = "x86_64"),
            code_pac_mask: None,
        },
        stack: stack[..used].to_vec(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn first_write_reports_the_faulting_page() {
        let tid = unsafe { libc::gettid() };
        let mut reader = open_fault_reader(std::process::id() as i32, tid, false).unwrap();
        let size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as usize;
        let page = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                size,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_PRIVATE | libc::MAP_ANONYMOUS,
                -1,
                0,
            )
        };
        assert_ne!(page, libc::MAP_FAILED);
        unsafe { std::ptr::write_volatile(page.cast::<u8>().add(17), 1) };
        let mut found = false;
        drain_fault_reader(&mut reader, |time, addr| {
            found |= time > 0 && addr / size as u64 == page as u64 / size as u64;
        })
        .unwrap();
        unsafe { libc::munmap(page, size) };
        assert!(found, "missing minor fault for first write to known page");
    }

    fn fake_event() -> PerfEventReader {
        let length = 8192;
        let mapping = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                length,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_PRIVATE | libc::MAP_ANONYMOUS,
                -1,
                0,
            )
        }
        .cast::<u8>();
        assert_ne!(mapping.cast(), libc::MAP_FAILED);
        PerfEventReader {
            _fd: std::fs::File::open("/dev/null").unwrap().into(),
            mapping,
            length,
            offset: 4096,
            capacity: 4096,
            tail: 0,
            lost: 0,
            context_switch: true,
            address_target: None,
            pending: None,
        }
    }
    fn push(event: &PerfEventReader, kind: u32, misc: u16, payload: &[u8]) {
        let head = unsafe { &*event.mapping.add(1024).cast::<AtomicU64>() };
        let position = head.load(Ordering::Acquire);
        let mut bytes = Vec::new();
        bytes.extend(kind.to_ne_bytes());
        bytes.extend(misc.to_ne_bytes());
        bytes.extend(((payload.len() + PERF_EVENT_HEADER_SIZE) as u16).to_ne_bytes());
        bytes.extend(payload);
        for (i, byte) in bytes.iter().enumerate() {
            unsafe {
                *event
                    .mapping
                    .add(event.offset + (position as usize + i) % event.capacity) = *byte;
            }
        }
        head.store(position + bytes.len() as u64, Ordering::Release);
    }
    #[test]
    fn memory_samples_require_a_user_load_or_store_from_the_observed_thread() {
        let mut event = fake_event();
        event.context_switch = false;
        event.address_target = Some(AddressTarget {
            pid: 10,
            tid: 12,
            data_source: true,
        });
        let sample = |pid: i32, tid: i32, addr: u64, source: u64| {
            let mut buf = Vec::new();
            buf.extend(pid.to_ne_bytes());
            buf.extend(tid.to_ne_bytes());
            buf.extend(123u64.to_ne_bytes());
            buf.extend(addr.to_ne_bytes());
            buf.extend(source.to_ne_bytes());
            buf
        };
        for (misc, pid, tid, addr, source) in [
            (1, 10, 12, 0x1000, 2), // kernel
            (2, 11, 12, 0x1000, 2),
            (2, 10, 11, 0x1000, 2),
            (2, 10, 12, 0, 2),
            (2, 10, 12, 0x1000, 1), // unavailable
            (2, 10, 12, 0x1000, 8), // prefetch
            (2, 10, 12, 0x1000, 0x802),
            (2 | (1 << 14), 10, 12, 0x2000, 0x104),
        ] {
            push(
                &event,
                PERF_RECORD_SAMPLE,
                misc,
                &sample(pid, tid, addr, source),
            );
        }
        push(&event, PERF_RECORD_THROTTLE, 0, &[]);
        let mut readers = MemoryReaders {
            readers: vec![event],
            loads: true,
            stores: true,
        };
        let mut samples = Vec::new();
        assert_eq!(
            drain_memory_readers(&mut readers, |time, addr, kind| samples
                .push((time, addr, kind))),
            1
        );
        assert_eq!(
            samples,
            [
                (123, 0x1000, MemorySampleKind::Load),
                (123, 0x2000, MemorySampleKind::Store),
            ]
        );
        assert_eq!(
            drain_memory_readers(&mut readers, |_, _, _| panic!("repeated sample")),
            0
        );
        push(
            &readers.readers[0],
            PERF_RECORD_SAMPLE,
            2,
            &sample(10, 12, 0x1000, 2)[..24],
        );
        assert_eq!(
            drain_memory_readers(&mut readers, |_, _, _| panic!("truncated sample")),
            1
        );
    }

    fn sample_bytes(time: u64) -> Vec<u8> {
        let mut bytes = Vec::new();
        for value in [(42u64 << 32) | 42, time, 7, 2] {
            bytes.extend(value.to_ne_bytes());
        }
        for index in 0..RegisterSet::COUNT {
            if PERF_REGS_MASK & (1 << index) != 0 {
                bytes.extend((index as u64 + 100).to_ne_bytes());
            }
        }
        bytes.extend(0u64.to_ne_bytes());
        bytes
    }
    fn switch_bytes(tid: u32, time: u64) -> Vec<u8> {
        [(u64::from(tid) << 32) | 42, time, 7]
            .into_iter()
            .flat_map(u64::to_ne_bytes)
            .collect()
    }
    #[test]
    fn switch_classification_survives_split_drain_and_rejects_loss_and_mismatch() {
        let mut event = fake_event();
        for preempted in [false, true] {
            push(&event, PERF_RECORD_SAMPLE, 0, &sample_bytes(100));
            assert!(
                super::drain_perf_event_reader(&mut event)
                    .unwrap()
                    .is_none()
            );
            push(
                &event,
                PERF_RECORD_SWITCH,
                PERF_RECORD_MISC_SWITCH_OUT
                    | if preempted {
                        PERF_RECORD_MISC_SWITCH_OUT_PREEMPT
                    } else {
                        0
                    },
                &switch_bytes(42, 101),
            );
            let sample = super::drain_perf_event_reader(&mut event).unwrap().unwrap();
            assert_eq!(sample.source, SampleSource::ContextSwitch { preempted });
            assert_eq!(sample.registers.values[8], 108);
        }
        for (kind, misc, payload) in [
            (PERF_RECORD_SWITCH, 0, switch_bytes(42, 101)), // switch-in
            (
                PERF_RECORD_SWITCH,
                PERF_RECORD_MISC_SWITCH_OUT,
                switch_bytes(43, 101),
            ), // wrong TID
            (
                PERF_RECORD_SWITCH,
                PERF_RECORD_MISC_SWITCH_OUT,
                switch_bytes(42, 99),
            ), // earlier switch
            (
                PERF_RECORD_LOST,
                0,
                [1u64, 2].into_iter().flat_map(u64::to_ne_bytes).collect(),
            ),
            (PERF_RECORD_THROTTLE, 0, Vec::new()),
            (
                PERF_RECORD_SWITCH,
                PERF_RECORD_MISC_SWITCH_OUT,
                [(42u64 << 32) | 42, 101, 8]
                    .into_iter()
                    .flat_map(u64::to_ne_bytes)
                    .collect(),
            ), // wrong CPU
        ] {
            push(&event, PERF_RECORD_SAMPLE, 0, &sample_bytes(100));
            push(&event, kind, misc, &payload);
            push(
                &event,
                PERF_RECORD_SWITCH,
                PERF_RECORD_MISC_SWITCH_OUT,
                &switch_bytes(42, 102),
            );
            assert!(
                super::drain_perf_event_reader(&mut event)
                    .unwrap()
                    .is_none()
            );
        }
        push(&event, PERF_RECORD_SAMPLE, 0, &sample_bytes(100));
        push(
            &event,
            PERF_RECORD_SWITCH,
            PERF_RECORD_MISC_SWITCH_OUT,
            &[0; 8],
        );
        assert!(super::drain_perf_event_reader(&mut event).is_err());
        push(
            &event,
            PERF_RECORD_SWITCH,
            PERF_RECORD_MISC_SWITCH_OUT,
            &switch_bytes(42, 101),
        );
        assert!(
            super::drain_perf_event_reader(&mut event)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn ring_wrap_lost_and_overrun_are_consumed() {
        let length = 8192;
        let mapping = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                length,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_PRIVATE | libc::MAP_ANONYMOUS,
                -1,
                0,
            )
        }
        .cast::<u8>();
        assert_ne!(mapping.cast(), libc::MAP_FAILED);
        let fd: OwnedFd = std::fs::File::open("/dev/null").unwrap().into();
        let mut event = PerfEventReader {
            _fd: fd,
            mapping,
            length,
            offset: 4096,
            capacity: 4096,
            tail: 4090,
            lost: 0,
            context_switch: false,
            address_target: None,
            pending: None,
        };
        let mut bytes = Vec::new();
        bytes.extend(PERF_RECORD_LOST.to_ne_bytes());
        bytes.extend(0u16.to_ne_bytes());
        bytes.extend(24u16.to_ne_bytes());
        bytes.extend(1u64.to_ne_bytes());
        bytes.extend(17u64.to_ne_bytes());
        for (i, b) in bytes.iter().enumerate() {
            unsafe {
                *mapping.add(4096 + (4090 + i) % 4096) = *b;
            }
        }
        unsafe { &*mapping.add(1024).cast::<AtomicU64>() }.store(4114, Ordering::Release);
        assert!(
            super::drain_perf_event_reader(&mut event)
                .unwrap()
                .is_none()
        );
        assert_eq!(event.lost, 17);
        assert_eq!(
            unsafe { &*mapping.add(1032).cast::<AtomicU64>() }.load(Ordering::Acquire),
            4114
        );
        unsafe { &*mapping.add(1024).cast::<AtomicU64>() }.store(10000, Ordering::Release);
        assert!(super::drain_perf_event_reader(&mut event).is_err());
        assert_eq!(event.lost, 18);
        assert_eq!(event.tail, 10000);
        assert!(
            super::drain_perf_event_reader(&mut event)
                .unwrap()
                .is_none()
        );
    }
    #[test]
    fn parses_register_order_and_dynamic_stack_and_rejects_truncation() {
        use crate::ipc::registers::{pc_register_set, sp_register_set};

        let mut b = Vec::new();
        for x in [(42u64 << 32) | 42, 123, 7, 2] {
            b.extend(x.to_ne_bytes());
        }
        for i in 0..RegisterSet::COUNT {
            if PERF_REGS_MASK & (1 << i) != 0 {
                b.extend((i as u64 + 100).to_ne_bytes());
            }
        }
        b.extend(16u64.to_ne_bytes());
        b.extend([1; 16]);
        b.extend(8u64.to_ne_bytes());
        let s = parse_perf_sample(&b).unwrap().unwrap();
        assert_eq!((s.tid, s.cpu, s.time_ns), (42, Some(7), 123));
        assert_eq!(s.registers.values[8], 108);
        assert_eq!(s.registers.flags_available, cfg!(target_arch = "x86_64"));
        assert!(s.registers.code_pac_mask.is_none());
        assert_eq!(pc_register_set(&s.registers), 100 + RegisterSet::PC as u64);
        assert_eq!(sp_register_set(&s.registers), 100 + RegisterSet::SP as u64);

        assert_eq!(s.stack.len(), 8);
        for n in 0..b.len() {
            assert!(parse_perf_sample(&b[..n]).is_err());
        }
    }
}
