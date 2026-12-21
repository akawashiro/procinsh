use crate::{
    http_server::{
        router::router,
        state::{remote_app_state, stop_app_state},
    },
    test_support::{HelperProcess, start_helper_process},
};
use axum::{
    body::{Body, to_bytes},
    http::Request,
};
use std::{sync::Arc, time::Duration};
use tower::ServiceExt;
struct HttpFixture {
    app: axum::Router,
    state: Arc<crate::http_server::AppState>,
    _helper: HelperProcess,
}
fn create_http_fixture() -> HttpFixture {
    use crate::http_server::{
        client::create_monitor_client,
        hosts::{create_host_registry, local_host_info},
    };
    let helper = start_helper_process();
    let client = create_monitor_client(helper.socket.try_clone().unwrap(), false).unwrap();
    let hosts = Arc::new(create_host_registry(local_host_info(None)));
    let state = Arc::new(remote_app_state(Duration::from_millis(100), client, hosts));
    let app = router(state.clone(), "127.0.0.1:8080".parse().unwrap(), None);
    HttpFixture {
        app,
        state,
        _helper: helper,
    }
}
fn build_http_request(path: &str) -> Request<Body> {
    Request::builder()
        .uri(path)
        .header("host", "127.0.0.1:8080")
        .body(Body::empty())
        .unwrap()
}

fn process_query_string(id: crate::ipc::schema::ProcessId) -> String {
    format!("pid={}&start_time_ticks={}", id.pid, id.start_time_ticks)
}

async fn read_next_sse_json(body: &mut Body) -> serde_json::Value {
    use axum::body::HttpBody;
    let frame = tokio::time::timeout(
        Duration::from_secs(3),
        std::future::poll_fn(|cx| std::pin::Pin::new(&mut *body).poll_frame(cx)),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap()
    .into_data()
    .unwrap();
    let text = std::str::from_utf8(&frame).unwrap();
    assert!(text.contains("event: observation"));
    serde_json::from_str(
        text.lines()
            .find_map(|line| line.strip_prefix("data: "))
            .unwrap(),
    )
    .unwrap()
}

#[tokio::test]
async fn explicit_identity_is_required_without_selection() {
    use crate::test_support::process::create_target;

    let fixture = create_http_fixture();
    let state = fixture.state.clone();
    let app = fixture.app.clone();
    // Observe a child to exercise explicit process selection through the API.
    let target = create_target("sleeping");
    let id = target.id;
    for method in ["GET", "POST", "DELETE"] {
        let mut req = build_http_request("/api/target");
        *req.method_mut() = method.parse().unwrap();
        assert_eq!(app.clone().oneshot(req).await.unwrap().status(), 404);
    }
    for path in [
        "/api/target/process",
        "/api/target/threads",
        "/api/target/maps",
        "/api/target/memory",
        "/api/target/fds",
        "/api/target/environment",
        "/api/target/auxv",
        "/api/target/signals",
        "/api/processes/signals",
        "/api/processes/signals?pid=1&start_time_ticks=1",
        "/api/target/snapshot",
        "/api/target/events",
        "/api/space/status",
        "/api/space/snapshot",
        "/api/space/events",
        "/api/processes/process",
        "/api/system/snapshot",
    ] {
        let mut req = build_http_request(path);
        if path == "/api/target/snapshot" {
            *req.method_mut() = "POST".parse().unwrap();
        }
        assert_eq!(
            app.clone().oneshot(req).await.unwrap().status(),
            404,
            "{path}"
        );
    }
    assert_eq!(
        app.clone()
            .oneshot(build_http_request("/api/processes"))
            .await
            .unwrap()
            .status(),
        200
    );
    for path in [
        "observation",
        "threads",
        "maps",
        "fds",
        "environment",
        "auxv",
        "events",
    ] {
        for args in [
            "",
            "?pid=1",
            "?start_time_ticks=1",
            "?pid=abc&start_time_ticks=1",
        ] {
            let uri = format!("/api/processes/{path}{args}");
            assert_eq!(
                app.clone()
                    .oneshot(build_http_request(&uri))
                    .await
                    .unwrap()
                    .status(),
                400,
                "{uri}"
            );
        }
        let stale = crate::ipc::schema::ProcessId {
            start_time_ticks: id.start_time_ticks + 1,
            ..id
        };
        let uri = format!("/api/processes/{path}?{}", process_query_string(stale));
        assert_eq!(
            app.clone()
                .oneshot(build_http_request(&uri))
                .await
                .unwrap()
                .status(),
            410,
            "{uri}"
        );
    }
    for body in ["{}", "{\"pid\":1}", "{\"start_time_ticks\":1}"] {
        let mut req = build_http_request("/api/processes/snapshot");
        *req.method_mut() = "POST".parse().unwrap();
        req.headers_mut()
            .insert("content-type", "application/json".parse().unwrap());
        *req.body_mut() = Body::from(body);
        assert_eq!(app.clone().oneshot(req).await.unwrap().status(), 404);
    }
    for path in [
        "observation",
        "threads",
        "maps",
        "fds",
        "environment",
        "auxv",
    ] {
        let response = app
            .clone()
            .oneshot(build_http_request(&format!(
                "/api/processes/{path}?{}",
                process_query_string(id)
            )))
            .await
            .unwrap();
        assert_eq!(response.status(), 200, "{path}");
        let json: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        if path == "observation" {
            assert!(json["cpu_percent"].is_null());
            assert!(json["rates"]["read_bytes"].is_null());
        }
        if path == "threads" {
            assert!(
                json.as_array()
                    .unwrap()
                    .iter()
                    .all(|t| t["cpu_percent"].is_null())
            );
        }
    }
    stop_app_state(&state);
    fixture
        ._helper
        .socket
        .shutdown(std::net::Shutdown::Both)
        .unwrap();
}

#[tokio::test]
async fn target_streams_have_independent_lifetimes_and_histories() {
    use crate::test_support::process::create_target;

    let fixture = create_http_fixture();
    let state = fixture.state.clone();
    let app = fixture.app.clone();
    // Keep the observed thread set fixed: inspecting this test process would
    // also sample the collector threads created by each additional session.
    let target = create_target("sleeping");
    let id = target.id;
    let uri = format!("/api/processes/events?{}", process_query_string(id));
    let mut a = app
        .clone()
        .oneshot(build_http_request(&uri))
        .await
        .unwrap()
        .into_body();
    assert_eq!(
        read_next_sse_json(&mut a).await["history"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(
        read_next_sse_json(&mut a).await["history"]
            .as_array()
            .unwrap()
            .len()
            >= 2
    );
    let mut b = app
        .clone()
        .oneshot(build_http_request(&uri))
        .await
        .unwrap()
        .into_body();
    assert_eq!(
        read_next_sse_json(&mut b).await["history"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    drop(a);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        read_next_sse_json(&mut b).await["summary"]["identity"]["pid"],
        id.pid
    );
    let mut bodies = vec![b];
    for _ in 1..32 {
        let response = app.clone().oneshot(build_http_request(&uri)).await.unwrap();
        assert_eq!(response.status(), 200);
        bodies.push(response.into_body());
    }
    assert_eq!(
        app.clone()
            .oneshot(build_http_request(&uri))
            .await
            .unwrap()
            .status(),
        429
    );
    drop(bodies.pop()); // Unpolled streams must release their slot too.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let response = app.clone().oneshot(build_http_request(&uri)).await.unwrap();
    assert_eq!(response.status(), 200);
    bodies.push(response.into_body());
    stop_app_state(&state);
    fixture
        ._helper
        .socket
        .shutdown(std::net::Shutdown::Both)
        .unwrap();
    assert_eq!(
        app.clone()
            .oneshot(build_http_request(&uri))
            .await
            .unwrap()
            .status(),
        503
    );
    for body in bodies {
        tokio::time::timeout(Duration::from_secs(3), to_bytes(body, usize::MAX))
            .await
            .unwrap()
            .unwrap();
    }
}

#[tokio::test]
async fn api_explicit_identity_validation_and_removed_snapshot() {
    use crate::test_support::process::create_target;
    let target = create_target("sleeping");
    let fixture = create_http_fixture();
    let app = fixture.app.clone();
    for path in ["environment", "auxv", "fds"] {
        for (start, expected) in [
            (target.id.start_time_ticks, 200),
            (target.id.start_time_ticks + 1, 410),
        ] {
            let uri = format!(
                "/api/processes/{path}?pid={}&start_time_ticks={start}",
                target.id.pid
            );
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(uri)
                        .header("host", "127.0.0.1:8080")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), expected);
            assert_eq!(response.headers()["cache-control"], "no-store");
        }
    }
    let process_query = process_query_string(target.id);
    for query in [
        format!("{process_query}&address={:#x}&length=8", target.address),
        format!("{process_query}&mapping_start=0x1000&mapping_end=0x2000&address=0x1000&length=8"),
    ] {
        let uri = format!("/api/processes/disassembly?{query}");
        let response = app.clone().oneshot(build_http_request(&uri)).await.unwrap();
        assert_eq!(response.status(), 400);
    }
    let response = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/processes/snapshot")
                .header("host", "127.0.0.1:8080")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), 404);
}

#[tokio::test]
async fn sse_connections_own_viewer_lifetimes() {
    use {
        axum::{
            body::{Body, HttpBody},
            http::{Request, StatusCode},
        },
        tower::ServiceExt,
    };
    let fixture = create_http_fixture();
    let state = fixture.state.clone();
    let app = fixture.app.clone();
    let request = |path: &str| {
        Request::builder()
            .uri(path)
            .header("host", "127.0.0.1:8080")
            .body(Body::empty())
            .unwrap()
    };
    for path in ["/api/system/status", "/api/system/snapshot"] {
        assert_eq!(
            app.clone().oneshot(request(path)).await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
    }
    for method in ["POST", "DELETE"] {
        let mut req = request("/api/system/leases");
        *req.method_mut() = method.parse().unwrap();
        assert_eq!(
            app.clone().oneshot(req).await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
    }
    let mut responses = Vec::new();
    for _ in 0..32 {
        let response = app
            .clone()
            .oneshot(request("/api/system/events"))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        responses.push(response);
    }
    assert_eq!(
        app.clone()
            .oneshot(request("/api/system/events"))
            .await
            .unwrap()
            .status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    // Unpolled response bodies must also release their registration.
    drop(responses.pop());
    tokio::time::sleep(Duration::from_millis(100)).await;
    let response = app
        .clone()
        .oneshot(request("/api/system/events"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let mut body = response.into_body();
    let frame = std::future::poll_fn(|cx| std::pin::Pin::new(&mut body).poll_frame(cx))
        .await
        .unwrap()
        .unwrap()
        .into_data()
        .unwrap();
    assert!(
        std::str::from_utf8(&frame)
            .unwrap()
            .contains("event: snapshot")
    );
    let text = std::str::from_utf8(&frame).unwrap();
    let payload: serde_json::Value = serde_json::from_str(
        text.lines()
            .find_map(|line| line.strip_prefix("data: "))
            .unwrap(),
    )
    .unwrap();
    assert!(payload["processes"].is_array());
    assert!(payload["fd_relations"].is_array());
    assert!(payload["hardware_devices"].is_array());
    assert!(payload["hardware_paths"].is_array());
    assert!(payload["device_handles"].is_array());
    assert!(payload.get("nodes").is_none());
    assert!(payload.get("edges").is_none());
    // Exercise the HTTP boundary as well as the payload serialization fixtures.
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut saw_activity = false;
        while !saw_activity {
            let frame = std::future::poll_fn(|cx| std::pin::Pin::new(&mut body).poll_frame(cx))
                .await
                .unwrap()
                .unwrap()
                .into_data()
                .unwrap();
            let text = std::str::from_utf8(&frame).unwrap();
            let Some(data) = text.lines().find_map(|line| line.strip_prefix("data: ")) else {
                continue;
            };
            let payload: serde_json::Value = serde_json::from_str(data).unwrap();
            assert!(!text.contains("event: metrics\n"));
            if text.contains("event: activity\n") {
                assert!(payload["captured_at"].is_u64());
                assert!(payload["window_ms"].is_u64());
                for key in ["files", "ipc", "cpu"] {
                    assert!(payload[key].is_array());
                    let sensor = &payload["status"][key];
                    let state = sensor["state"].as_str().unwrap();
                    assert!(matches!(
                        state,
                        "idle" | "observing" | "unavailable" | "error"
                    ));
                    assert_eq!(
                        sensor.get("message").is_some(),
                        matches!(state, "unavailable" | "error")
                    );
                }
                for key in ["lost", "unresolved", "files_lost", "signals_lost"] {
                    assert!(payload["status"][key].is_u64());
                }
                assert!(payload["status"]["active"].is_boolean());
                saw_activity = true;
            }
        }
    })
    .await
    .unwrap();
    // Observe two newly collected snapshots; the initial cached snapshot does not count.
    tokio::time::timeout(Duration::from_secs(10), async {
        let mut previous_capture = None;
        loop {
            let frame = std::future::poll_fn(|cx| std::pin::Pin::new(&mut body).poll_frame(cx))
                .await
                .unwrap()
                .unwrap()
                .into_data()
                .unwrap();
            let text = std::str::from_utf8(&frame).unwrap();
            if !text.contains("event: snapshot\n") {
                continue;
            }
            let payload: serde_json::Value = serde_json::from_str(
                text.lines()
                    .find_map(|line| line.strip_prefix("data: "))
                    .unwrap(),
            )
            .unwrap();
            let captured_at = payload["captured_at"].as_u64().unwrap();
            if let Some(previous) = previous_capture {
                assert!(captured_at > previous);
                assert!(
                    captured_at - previous < 5000,
                    "snapshot update still waits five seconds"
                );
                break;
            }
            previous_capture = Some(captured_at);
        }
    })
    .await
    .unwrap();
    responses.clear();
    drop(body);
    let response = app
        .clone()
        .oneshot(request("/api/system/events"))
        .await
        .unwrap();
    stop_app_state(&state);
    fixture
        ._helper
        .socket
        .shutdown(std::net::Shutdown::Both)
        .unwrap();
    assert_eq!(
        app.clone()
            .oneshot(request("/api/system/events"))
            .await
            .unwrap()
            .status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    tokio::time::timeout(
        Duration::from_secs(3),
        axum::body::to_bytes(response.into_body(), usize::MAX),
    )
    .await
    .unwrap()
    .unwrap();
}

#[tokio::test]
async fn gzip_sse_flushes_before_stream_ends() {
    use axum::body::HttpBody;
    let fixture = create_http_fixture();
    let response = fixture
        .app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/system/events")
                .header("host", "localhost:8080")
                .header("accept-encoding", "gzip")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.headers()["content-encoding"], "gzip");
    let mut body = response.into_body();
    use std::io::Write;
    let mut decoder = flate2::write::GzDecoder::new(Vec::new());
    let started = std::time::Instant::now();
    let mut saw_snapshot = false;
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let frame = std::future::poll_fn(|cx| std::pin::Pin::new(&mut body).poll_frame(cx))
                .await
                .unwrap()
                .unwrap()
                .into_data()
                .unwrap();
            decoder.write_all(&frame).unwrap();
            decoder.flush().unwrap();
            let output = std::str::from_utf8(decoder.get_ref()).unwrap();
            if !saw_snapshot && output.contains("event: snapshot\n") {
                assert!(started.elapsed() < Duration::from_secs(2));
                saw_snapshot = true;
            }
            if output.contains("event: activity\n") {
                assert!(saw_snapshot);
                break;
            }
        }
    })
    .await
    .expect("gzip must flush an open SSE stream");
}

#[tokio::test]
async fn disassembly_checks_identity_and_mapping_and_only_returns_instructions() {
    use crate::ipc::schema::ProcessId;
    use axum::http::{StatusCode, header};

    let fixture = create_http_fixture();
    let pid = std::process::id() as i32;
    let stat = std::fs::read_to_string("/proc/self/stat").unwrap();
    let id = ProcessId {
        pid,
        start_time_ticks: stat
            .rsplit_once(')')
            .unwrap()
            .1
            .split_whitespace()
            .nth(19)
            .unwrap()
            .parse()
            .unwrap(),
    };
    struct Mapping(*mut libc::c_void, usize);
    impl Drop for Mapping {
        fn drop(&mut self) {
            // SAFETY: this guard owns the entire mapping.
            unsafe { libc::munmap(self.0, self.1) };
        }
    }
    let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as usize;
    // SAFETY: the new anonymous mapping has no alias and spans three pages.
    let base = unsafe {
        libc::mmap(
            std::ptr::null_mut(),
            page * 3,
            libc::PROT_NONE,
            libc::MAP_PRIVATE | libc::MAP_ANONYMOUS,
            -1,
            0,
        )
    };
    assert_ne!(base, libc::MAP_FAILED);
    let _mapping = Mapping(base, page * 3);
    // SAFETY: reserve the middle page for the fixture and leave the adjacent pages inaccessible.
    let data_page = unsafe { base.cast::<u8>().add(page) };
    assert_eq!(
        unsafe { libc::mprotect(data_page.cast(), page, libc::PROT_READ | libc::PROT_WRITE) },
        0
    );
    #[cfg(target_arch = "x86_64")]
    let nop: &[u8] = &[0x90];
    #[cfg(target_arch = "aarch64")]
    let nop: &[u8] = &[0x1f, 0x20, 0x03, 0xd5];
    // SAFETY: the middle page is writable and holds an integral number of NOPs.
    unsafe {
        std::ptr::copy_nonoverlapping(nop.repeat(page / nop.len()).as_ptr(), data_page, page)
    };
    let address = data_page as u64;
    let maps = std::fs::read_to_string("/proc/self/maps").unwrap();
    let maps: Vec<_> = maps
        .lines()
        .map(|line| crate::ipc::model::memory::parse_map(line).unwrap())
        .collect();
    let data = maps
        .iter()
        .find(|map| (map.start..map.end).contains(&address))
        .unwrap();
    let path = |id, start, end, at| {
        format!(
            "/api/processes/disassembly?{}&mapping_start={start:#x}&mapping_end={end:#x}&address={at:#x}",
            process_query_string(id)
        )
    };
    let request = |path: String| fixture.app.clone().oneshot(build_http_request(&path));
    let uri = path(id, data.start, data.end, address);
    assert_eq!(
        request(uri.replace("/disassembly", "/memory"))
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    for extra in [
        "instruction_context=true",
        "before=1",
        "after=1",
        "length=10",
    ] {
        assert_eq!(
            request(format!("{uri}&{extra}")).await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );
    }
    assert_eq!(
        request(uri.clone()).await.unwrap().status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    // SAFETY: this test owns the page and never executes its contents.
    assert_eq!(
        unsafe { libc::mprotect(data_page.cast(), page, libc::PROT_READ | libc::PROT_EXEC) },
        0
    );
    for (at, before, forward) in [
        (address, 0, 5),
        (address + 128, 4, 5),
        (data.end - nop.len() as u64, 4, 1),
    ] {
        let response = request(path(id, data.start, data.end, at)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let body = to_bytes(response.into_body(), 8192).await.unwrap();
        let reply: serde_json::Value = serde_json::from_slice(&body).unwrap();
        for field in ["bytes", "requested_length", "executable", "preceding_bytes"] {
            assert!(reply.get(field).is_none());
        }
        assert_eq!(
            reply["previous_instructions"].as_array().unwrap().len(),
            before
        );
        assert_eq!(reply["instructions"].as_array().unwrap().len(), forward);
        assert_eq!(
            reply["instructions"][0],
            serde_json::json!({"address":format!("0x{at:016x}"), "bytes":nop, "text":"nop"})
        );
    }
    let reused = ProcessId {
        start_time_ticks: id.start_time_ticks + 1,
        ..id
    };
    assert_eq!(
        request(path(reused, data.start, data.end, address))
            .await
            .unwrap()
            .status(),
        StatusCode::GONE
    );
    assert_eq!(
        request(path(id, data.start, data.end, data.end))
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        request(path(id, data.start, data.end + 1, address))
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );

    let unreadable = maps
        .iter()
        .find(|map| !map.readable && (map.start..map.end).contains(&(base as u64)))
        .expect("fixture has a guard mapping");
    assert_eq!(
        request(path(id, unreadable.start, unreadable.end, unreadable.start))
            .await
            .unwrap()
            .status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    stop_app_state(&fixture.state);
}
