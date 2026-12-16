//! Test-only ELF files with known functions and DWARF inline frames.

use std::{fs, path::PathBuf, process::Command};

pub(super) struct Fixture(pub(super) PathBuf);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
pub(super) fn create_fixture() -> Fixture {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let serial = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "procinsh-symbol-tests-{}-{serial}",
        std::process::id()
    ));
    fs::create_dir(&dir).unwrap();
    Fixture(dir)
}

pub(super) fn compile_fixture(state: &Fixture, debug: &str, name: &str) -> PathBuf {
    let source = state.0.join("fixture.c");
    fs::write(
        &source,
        r#"
static inline __attribute__((always_inline)) int inner(int x) {
    volatile int y = x + 7;
    return y * 3;
}
__attribute__((noinline)) int outer(int x) { return inner(x) + 1; }
int main(int argc, char **argv) { return outer(argc); }
"#,
    )
    .unwrap();
    let path = state.0.join(name);
    let output = Command::new("clang")
        .args([debug, "-O2", "-fPIE", "-pie", "-Wl,--build-id=sha1"])
        .arg(&source)
        .arg("-o")
        .arg(&path)
        .output()
        .expect("clang is required for DWARF fixtures");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    path
}
