//! Discover user-space data address events from kernel PMU descriptions.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`detect_events`] | `pub(super)` | `fn detect_events(read: impl Fn(&str) -> `[`Option`]`<`[`String`]`>) -> `[`Vec`]`<`[`MemoryEvent`]`>` |

use super::{
    ADDRESS_SAMPLE, Attr, MemoryEvent, PERF_ATTR_EXCLUDE_HV, PERF_ATTR_EXCLUDE_KERNEL,
    PERF_ATTR_FREQ, PERF_ATTR_PRECISE_IP_2, PERF_ATTR_USE_CLOCKID, PERF_SAMPLE_DATA_SRC,
};

// Sample frequency per running thread, shared between loads and stores on IBS.
// The kernel adjusts the period. There is no per-access trap or memory read.
const HZ: u64 = 500;

fn data_attr(pmu_type: u32) -> Attr {
    Attr {
        r#type: pmu_type,
        size: std::mem::size_of::<Attr>() as u32,
        period: HZ,
        sample_type: ADDRESS_SAMPLE | PERF_SAMPLE_DATA_SRC,
        flags: PERF_ATTR_EXCLUDE_KERNEL
            | PERF_ATTR_EXCLUDE_HV
            | PERF_ATTR_FREQ
            | PERF_ATTR_USE_CLOCKID,
        clock: libc::CLOCK_MONOTONIC,
        ..Attr::default()
    }
}

pub(super) fn detect_events(read: impl Fn(&str) -> Option<String>) -> Vec<MemoryEvent> {
    let number = |path| read(path)?.trim().parse::<u32>().ok();
    // IBS needs software privilege filtering. Never retry without it.
    if let Some(pmu_type) = number("ibs_op/type")
        && read("ibs_op/format/swfilt").is_some_and(|s| s.trim() == "config2:0")
    {
        return vec![MemoryEvent {
            attr: Attr {
                config2: 1,
                ..data_attr(pmu_type)
            },
            loads: true,
            stores: true,
        }];
    }

    // Only use direct PEBS events with the standard x86 event/umask layout.
    // Hybrid PMUs and load events requiring an auxiliary group are omitted.
    let Some(pmu_type) = number("cpu/type") else {
        return Vec::new();
    };
    if number("cpu/caps/max_precise").unwrap_or(0) < 2 {
        return Vec::new();
    }
    let mut events = Vec::new();
    for (loads, path) in [
        (true, "cpu/events/mem-loads"),
        (false, "cpu/events/mem-stores"),
    ] {
        if loads && read("cpu/events/mem-loads-aux").is_some() {
            continue;
        }
        if let Some(attr) = read(path).and_then(|spec| pebs_attr(pmu_type, &spec, loads)) {
            events.push(MemoryEvent {
                attr,
                loads,
                stores: !loads,
            });
        }
    }
    events
}

fn pebs_attr(pmu_type: u32, spec: &str, loads: bool) -> Option<Attr> {
    let (mut event, mut mask, mut latency) = (None, None, None);
    for field in spec.trim().split(',') {
        let (key, value) = field.trim().split_once('=')?;
        let value = match value.strip_prefix("0x") {
            Some(hex) => u64::from_str_radix(hex, 16).ok()?,
            None => value.parse().ok()?,
        };
        match key {
            "event" if value <= 255 => event = Some(value),
            "umask" if value <= 255 => mask = Some(value),
            "ldlat" if loads && (3..=65535).contains(&value) => latency = Some(value),
            _ => return None,
        }
    }
    let mut attr = data_attr(pmu_type);
    attr.period /= 2;
    attr.flags |= PERF_ATTR_PRECISE_IP_2;
    attr.config = event? | (mask? << 8);
    attr.config1 = if loads { latency? } else { 0 };
    Some(attr)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_user_filtering_and_only_requests_virtual_data_addresses() {
        let events = detect_events(|key| match key {
            "ibs_op/type" => Some("11\n".into()),
            "ibs_op/format/swfilt" => Some("config2:0\n".into()),
            _ => None,
        });
        assert_eq!(events.len(), 1);
        let event = &events[0];
        assert!(event.loads && event.stores);
        assert_eq!(event.attr.r#type, 11);
        assert_eq!(
            event.attr.sample_type,
            ADDRESS_SAMPLE | PERF_SAMPLE_DATA_SRC
        );
        assert_ne!(event.attr.flags & (1 << 5), 0);
        assert_eq!(event.attr.config2, 1);
        assert!(detect_events(|key| (key == "ibs_op/type").then(|| "11".into())).is_empty());
    }

    #[test]
    fn pebs_uses_advertised_events_and_omits_unsupported_encodings() {
        let read = |key: &str| match key {
            "cpu/type" => Some("4".into()),
            "cpu/caps/max_precise" => Some("3".into()),
            "cpu/events/mem-loads" => Some("event=0xcd,umask=0x1,ldlat=3\n".into()),
            "cpu/events/mem-stores" => Some("event=0xcd,umask=0x2\n".into()),
            _ => None,
        };
        let events = detect_events(read);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].attr.config, 0x1cd);
        assert_eq!(events[0].attr.config1, 3);
        assert_eq!(events[1].attr.config, 0x2cd);
        assert_eq!(events[1].attr.config1, 0);
        let events = detect_events(|key| {
            read(key).or_else(|| (key == "cpu/events/mem-loads-aux").then(String::new))
        });
        assert_eq!(events.len(), 1);
        assert!(events[0].stores && !events[0].loads);
        assert!(pebs_attr(4, "event=0x1cd,umask=2", false).is_none());
        assert!(pebs_attr(4, "event=1,umask=2,unknown=3", false).is_none());
    }
}
