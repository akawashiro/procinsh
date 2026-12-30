//! Manage the helper-wide privacy setting for process acquisition.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`enable_privacy`] | `pub(super)` | `fn enable_privacy()` |
//! | [`privacy_enabled`] | `pub(super)` | `fn privacy_enabled() -> bool` |

use std::sync::atomic::{AtomicBool, Ordering};

/// Set once at startup by `--privacy`: no process memory or environment is read.
static PRIVACY: AtomicBool = AtomicBool::new(false);

pub(super) fn enable_privacy() {
    PRIVACY.store(true, Ordering::Relaxed);
}

pub(super) fn privacy_enabled() -> bool {
    PRIVACY.load(Ordering::Relaxed)
}
