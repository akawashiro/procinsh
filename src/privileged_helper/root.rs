//! Helper-private inspection modules, acquisition service and collection timestamps.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`launch_privileged_helper`] | `pub(crate)` | `fn launch_privileged_helper() -> `[`Result`](anyhow::Result)`<()>` |
//!
//! Shared resource identities live in [`crate::ipc::model::resource`]; socket metadata and descriptor
//! capabilities live in [`crate::ipc::model::socket_types`]; bounded netlink dumps live in [`netlink`].

mod launch;
mod privacy;
mod privileges;
pub(crate) use launch::launch_privileged_helper;
mod helper_service;
mod netlink;
mod process;
mod system;
mod users;

#[cfg(test)]
mod helper_tests;

fn timestamp_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
