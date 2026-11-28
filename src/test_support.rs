//! Shared fixture compilation for tests of acquisition and analysis.
//!
//! # Interface
//! Test-only helpers; this module is absent from normal builds.

use std::{process::Command, sync::OnceLock};

pub(super) fn build_targets() {
    static BUILD: OnceLock<()> = OnceLock::new();
    BUILD.get_or_init(|| {
        assert!(
            Command::new("sh")
                .arg("tests/targets/build.sh")
                .status()
                .unwrap()
                .success()
        );
    });
}

#[path = "test_support/process.rs"]
pub(crate) mod process;

/// Owns a real helper subprocess and its private native IPC endpoint.
pub(crate) struct HelperProcess {
    child: std::process::Child,
    pub(crate) socket: std::os::unix::net::UnixStream,
}

pub(crate) fn start_helper_process() -> HelperProcess {
    use crate::ipc::{
        schema::{HelperIdentity, MAX_REQUEST},
        transport,
    };
    use std::os::{
        fd::AsRawFd,
        unix::{net::UnixStream, process::CommandExt},
    };
    let executable = std::env::current_exe().unwrap();
    let binary = executable
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("procinsh-privileged-helper");
    let (mut socket, inherited) = UnixStream::pair().unwrap();
    let fd = inherited.as_raw_fd();
    let mut command = std::process::Command::new(binary);
    command.args([
        "--ipc-fd",
        "3",
        "--parent-pid",
        &std::process::id().to_string(),
    ]);
    command.env_clear().stdin(std::process::Stdio::null());
    unsafe {
        command.pre_exec(move || {
            if fd != 3 && libc::dup2(fd, 3) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::fcntl(3, libc::F_SETFD, 0) < 0
                || libc::syscall(libc::SYS_close_range, 4_u32, u32::MAX, 0_u32) < 0
            {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = command
        .spawn()
        .expect("the built helper must be installed with test capabilities");
    drop(inherited);
    let guard = HelperProcess {
        child,
        socket: socket.try_clone().unwrap(),
    };
    let hello: HelperIdentity =
        transport::read_timeout(&mut socket, MAX_REQUEST, std::time::Duration::from_secs(5))
            .unwrap();
    assert_eq!(hello.pid, guard.child.id());
    guard
}

pub(crate) fn request_helper_process(
    helper: &mut HelperProcess,
    request: crate::ipc::schema::MonitorRequest,
) -> anyhow::Result<crate::ipc::schema::MonitorResponse> {
    use crate::ipc::{
        schema::{MAX_REQUEST, MAX_RESPONSE, WireResponse},
        transport,
    };
    transport::send(&mut helper.socket, &request, MAX_REQUEST)?;
    let reply: WireResponse = transport::read_timeout(
        &mut helper.socket,
        MAX_RESPONSE,
        std::time::Duration::from_secs(20),
    )?;
    reply.map_err(anyhow::Error::msg)
}

impl Drop for HelperProcess {
    fn drop(&mut self) {
        let _ = self.socket.shutdown(std::net::Shutdown::Both);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            if self.child.try_wait().ok().flatten().is_some() {
                break;
            }
            if std::time::Instant::now() >= deadline {
                let _ = self.child.kill();
                let _ = self.child.wait();
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
}
