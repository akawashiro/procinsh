use std::{
    io::{BufRead, BufReader},
    process::{Child, Command, Stdio},
    time::Duration,
};
pub(crate) struct Target {
    pub(crate) child: Child,
    pub(crate) id: crate::ipc::schema::ProcessId,
    pub(crate) address: u64,
}
pub(crate) fn create_target(name: &str) -> Target {
    crate::test_support::build_targets();
    let mut child = Command::new(format!("tests/targets/bin/{name}"))
        .env("PROCINSH_TEST_ENV", "value=with\nline <b>literal</b>")
        .env("PROCINSH_TEST_EMPTY", "")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let address = line
        .split_whitespace()
        .nth(1)
        .and_then(|v| u64::from_str_radix(v.trim_start_matches("0x"), 16).ok())
        .unwrap_or(0);
    let id = read_process_id(child.id() as i32).unwrap();
    std::thread::sleep(Duration::from_millis(30));
    Target { child, id, address }
}

pub(crate) fn read_process_id(pid: i32) -> anyhow::Result<crate::ipc::schema::ProcessId> {
    anyhow::ensure!(pid > 0, "PID must be positive");
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat"))?;
    let fields = stat
        .rsplit_once(')')
        .ok_or_else(|| anyhow::anyhow!("invalid stat"))?
        .1;
    let start_time_ticks = fields
        .split_whitespace()
        .nth(19)
        .ok_or_else(|| anyhow::anyhow!("missing start time"))?
        .parse()?;
    Ok(crate::ipc::schema::ProcessId {
        pid,
        start_time_ticks,
    })
}

pub(crate) fn assert_detached_target(state: &Target) {
    for task in std::fs::read_dir(format!("/proc/{}/task", state.id.pid))
        .unwrap()
        .flatten()
    {
        if let Ok(status) = std::fs::read_to_string(task.path().join("status")) {
            let field = |name: &str| status.lines().find_map(|line| line.strip_prefix(name));
            assert_eq!(
                field("TracerPid:").unwrap().trim(),
                "0",
                "thread remained traced"
            );
            assert!(
                !field("State:").unwrap().trim().starts_with('t'),
                "thread remained stopped"
            );
        }
    }
}

impl Drop for Target {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Two UNIX endpoints in a fresh network namespace, plus a host socket inherited
/// by the parent. The host endpoint remains owned by the test process as well.
pub(crate) struct NetworkNamespaceTarget {
    pub(crate) target: Target,
    pub(crate) peer_id: crate::ipc::schema::ProcessId,
    pub(crate) inherited: std::os::unix::net::UnixStream,
    _inherited_peer: std::os::unix::net::UnixStream,
}

pub(crate) fn create_network_namespace_target(separate: bool) -> NetworkNamespaceTarget {
    use std::os::{
        fd::OwnedFd,
        unix::{net::UnixStream, process::CommandExt},
    };
    crate::test_support::build_targets();
    let (inherited, inherited_peer) = UnixStream::pair().unwrap();
    let stdin: OwnedFd = inherited.try_clone().unwrap().into();
    let mut command = Command::new("tests/targets/bin/netns_ipc");
    command
        .arg("--allow-inspector")
        .stdin(Stdio::from(stdin))
        .stdout(Stdio::piped());
    if separate {
        // Only an async-signal-safe syscall runs between fork and exec.
        unsafe {
            command.pre_exec(|| {
                if libc::unshare(libc::CLONE_NEWNET) == 0 {
                    Ok(())
                } else {
                    Err(std::io::Error::last_os_error())
                }
            });
        }
    }
    let mut child = command
        .spawn()
        .expect("network namespaces are required in the Docker test container");
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let id = read_process_id(child.id() as i32).unwrap();
    let peer_id =
        read_process_id(line.split_whitespace().nth(1).unwrap().parse().unwrap()).unwrap();
    NetworkNamespaceTarget {
        target: Target {
            child,
            id,
            address: 0,
        },
        peer_id,
        inherited,
        _inherited_peer: inherited_peer,
    }
}
