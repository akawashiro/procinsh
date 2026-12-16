//! Launch the HTTP runtime and supervise its privileged helper.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`launch_http_server`] | `pub(crate)` | `fn launch_http_server(config: `[`super::ServerConfig`]`) -> `[`Result`]`<()>` |

use super::privileges;
use crate::ipc::schema::{HelperIdentity, MAX_REQUEST};
use crate::ipc::transport;
use anyhow::{Context, Result, ensure};
use std::{
    net::Shutdown,
    os::{
        fd::AsRawFd,
        unix::{net::UnixStream, process::CommandExt},
    },
    path::Path,
    process::{Child, Command, Stdio},
    time::Duration,
};

fn validate_helper_path(path: &Path) -> Result<()> {
    ensure!(path.is_absolute(), "helper path must be absolute");
    Ok(())
}

struct HelperGuard {
    child: Child,
    socket: UnixStream,
}
impl Drop for HelperGuard {
    fn drop(&mut self) {
        let _ = self.socket.shutdown(Shutdown::Both);
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while std::time::Instant::now() < deadline {
            if self.child.try_wait().ok().flatten().is_some() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct HelperSupervisor {
    stop: Option<std::sync::mpsc::Sender<()>>,
    worker: Option<std::thread::JoinHandle<()>>,
}
fn create_helper_supervisor(mut guard: HelperGuard) -> Result<HelperSupervisor> {
    let (stop, stopping) = std::sync::mpsc::channel();
    let worker = std::thread::Builder::new()
        .name("helper-supervisor".into())
        .spawn(move || {
            loop {
                match guard.child.try_wait() {
                    Ok(Some(status)) => {
                        log::info!("privileged helper exited: {status}");
                        break;
                    }
                    Err(error) => {
                        log::warn!("helper wait failed: {error}");
                        break;
                    }
                    Ok(None) => {}
                }
                if stopping.recv_timeout(Duration::from_millis(50))
                    != Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                {
                    break;
                }
            }
            // Guard closes IPC and bounds shutdown, including on worker panic.
        })?;
    Ok(HelperSupervisor {
        stop: Some(stop),
        worker: Some(worker),
    })
}
impl Drop for HelperSupervisor {
    fn drop(&mut self) {
        self.stop.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

pub(crate) fn launch_http_server(config: super::ServerConfig) -> Result<()> {
    use crate::http_server::client::{create_monitor_client, create_unavailable_monitor_client};

    let path = std::env::current_exe()?.with_file_name("procinsh-privileged-helper");
    if let Some(level) = config.privacy_level {
        super::privacy::configure_privacy(level)?;
        log::info!("privacy mode at level {level}: environments and process memory are not read");
    }
    privileges::close_inherited()?;
    // This runs before Tokio creates any threads. Keep no_new_privs unset until
    // after helper exec, otherwise Linux suppresses its file capabilities.
    privileges::drop_application_capabilities()?;
    let connection = (|| -> Result<(UnixStream, HelperGuard)> {
        validate_helper_path(&path)?;
        let (mut application, helper) = UnixStream::pair()?;
        let inherited = helper.as_raw_fd();
        let mut command = Command::new(&path);
        command
            .env_clear()
            .env(
                "RUST_LOG",
                std::env::var("RUST_LOG").unwrap_or_else(|_| "info".into()),
            )
            .stdin(Stdio::null())
            .args([
                "--ipc-fd",
                "3",
                "--parent-pid",
                &std::process::id().to_string(),
            ]);
        if super::privacy::privacy_enabled() {
            command.arg("--privacy");
        }
        // Only the private endpoint and stdio survive exec. No inspection FDs
        // exist in this process, and none are ever passed over the socket.
        unsafe {
            command.pre_exec(move || {
                if inherited != 3 && libc::dup2(inherited, 3) < 0 {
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
        let child = command.spawn().context("execute privileged helper")?;
        drop(helper);
        let guard = HelperGuard {
            child,
            socket: application.try_clone()?,
        };
        let hello: HelperIdentity =
            transport::read_timeout(&mut application, MAX_REQUEST, Duration::from_secs(5))?;
        ensure!(hello.pid == guard.child.id(), "helper identity mismatch");
        log::info!(
            "privileged helper pid={} capabilities={:#x}",
            hello.pid,
            hello.capabilities
        );
        Ok((application, guard))
    })();
    privileges::seal_application()?;
    let (client, _helper) = match connection {
        Ok((socket, guard)) => (
            create_monitor_client(socket, config.debuginfod)?,
            Some(create_helper_supervisor(guard)?),
        ),
        Err(error) => {
            log::warn!(
                "privileged helper unavailable: {error:#}; inspection requests will report unavailable"
            );
            (create_unavailable_monitor_client(), None)
        }
    };
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let result = runtime.block_on(super::server::serve_http_requests(config, client));
    runtime.shutdown_timeout(Duration::from_secs(1));
    result
}
