use crate::http_server::router::router;
use axum::{Router, extract::Request};
use std::{sync::Arc, time::Duration};

use axum::body::Body;
use tower::ServiceExt;

fn build_test_app() -> Router {
    use crate::http_server::{hosts::create_host_registry, state::remote_app_state};
    let client = super::scripted_helper(
        "local",
        super::create_tcp_listener("x", ("10.0.0.1", 100), ("10.0.0.2", 200)),
        Arc::new(std::sync::Mutex::new(Vec::new())),
    );
    let hosts = Arc::new(create_host_registry(super::host_info_fixture("local")));
    router(
        Arc::new(remote_app_state(Duration::from_millis(20), client, hosts)),
        "127.0.0.1:8080".parse().unwrap(),
        Some("node.example:9090".parse().unwrap()),
    )
}

#[tokio::test]
async fn headers_report_the_binary_revision_on_all_pages() {
    let sha = env!("PROCINSH_BUILD_GIT_SHA");
    let dirty = env!("PROCINSH_BUILD_GIT_DIRTY") == "true";
    for path in ["/", "/process/1", "/space"] {
        let response = build_test_app()
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header("host", "localhost:8080")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let html = std::str::from_utf8(&body).unwrap();
        assert!(html.contains(&format!("procinsh v{}", env!("CARGO_PKG_VERSION"))));
        assert!(html.contains("href=\"/\" id=\"brand\""));
        if path == "/" || path == "/space" {
            assert!(html.contains("id=\"world\""), "{path} displays SPACE");
            assert!(!html.contains("id=\"process-list\""));
        }
        if sha.is_empty() {
            assert!(!html.contains("id=\"build-commit\""));
        } else {
            assert!(html.contains(&format!("/commit/{sha}")));
            let suffix = if dirty { "-dirty" } else { "" };
            assert!(html.contains(&format!(">{}{suffix}</a>", &sha[..7])));
        }
    }
}

#[tokio::test]
async fn security_and_embedded_resources() {
    for (host, origin, path, status) in [
        ("evil.test:8080", None, "/api/processes", 403),
        (
            "127.0.0.1:8080",
            Some("https://evil.test"),
            "/api/processes",
            403,
        ),
        ("127.0.0.1:8080", None, "/", 200),
        (
            "localhost:8080",
            None,
            "/replay/space/?url=https://example.org/demo",
            200,
        ),
        ("localhost:8080", None, "/THREE-LICENSE.txt", 200),
        ("localhost:8080", None, "/assets/missing.js", 404),
        ("node.example:9090", None, "/api/config", 200),
        (
            "node.example:9090",
            Some("https://node.example:9090"),
            "/api/config",
            200,
        ),
        (
            "node.example:9090",
            Some("http://node.example:9090"),
            "/api/config",
            403,
        ),
        ("node.example", None, "/api/config", 403),
    ] {
        let mut req = Request::builder()
            .uri(path)
            .header("host", host)
            .header("x-forwarded-host", "node.example:9090")
            .header("x-forwarded-proto", "https");
        if let Some(origin) = origin {
            req = req.header("origin", origin);
        }
        let response = build_test_app()
            .oneshot(req.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), status);
        if status == 200 {
            let csp = response.headers()["content-security-policy"]
                .to_str()
                .unwrap();
            let directive = if path.starts_with("/replay/space/") {
                "connect-src 'self' https:;"
            } else {
                "connect-src 'self';"
            };
            assert!(csp.contains(directive), "{path}: {csp}");
        }
    }
}

#[tokio::test]
async fn public_origin_accepts_external_links_to_pages() {
    let app = build_test_app();
    for (site, method, path, mode, dest, origin, status) in [
        ("cross-site", "GET", "/", "navigate", "document", None, 200),
        (
            "same-site",
            "GET",
            "/process/1",
            "navigate",
            "document",
            None,
            200,
        ),
        (
            "cross-site",
            "GET",
            "/api/processes",
            "navigate",
            "document",
            None,
            403,
        ),
        ("cross-site", "GET", "/", "navigate", "iframe", None, 403),
        ("cross-site", "GET", "/", "cors", "empty", None, 403),
        ("cross-site", "POST", "/", "navigate", "document", None, 403),
        (
            "cross-site",
            "GET",
            "/",
            "navigate",
            "document",
            Some("https://evil.test"),
            403,
        ),
    ] {
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header("host", "node.example:9090")
            .header("sec-fetch-site", site)
            .header("sec-fetch-mode", mode)
            .header("sec-fetch-dest", dest);
        if let Some(origin) = origin {
            request = request.header("origin", origin);
        }
        let response = app
            .clone()
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(
            response.status().as_u16(),
            status,
            "{site} {method} {path} {mode} {dest}"
        );
    }
}

#[tokio::test]
async fn static_assets_support_head_and_preserve_unknown_method_responses() {
    for (method, path, status) in [
        ("HEAD", "/THREE-LICENSE.txt", 200),
        ("POST", "/THREE-LICENSE.txt", 405),
        ("POST", "/api/missing", 404),
        ("GET", "/assets/missing.js", 404),
    ] {
        let response = build_test_app()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .header("host", "localhost:8080")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), status, "{method} {path}");
        if method == "HEAD" {
            assert_eq!(
                response.headers()["content-type"],
                "text/plain; charset=utf-8"
            );
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            assert!(body.is_empty());
        }
    }
}

#[tokio::test]
async fn gzip_negotiation_and_resources() {
    use std::io::Read;
    let mut paths = std::collections::BTreeSet::from([
        "/".to_owned(),
        "/space".to_owned(),
        "/api/processes".to_owned(),
    ]);
    for page in ["/process/1", "/space"] {
        let response = build_test_app()
            .oneshot(
                Request::builder()
                    .uri(page)
                    .header("host", "localhost:8080")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let html = std::str::from_utf8(&body).unwrap();
        for attribute in ["src=\"", "href=\""] {
            for value in html.split(attribute).skip(1) {
                let path = value.split('"').next().unwrap();
                if path.starts_with("/assets/") {
                    paths.insert(path.to_owned());
                }
            }
        }
    }
    for path in paths {
        let request = |encoding: &str| {
            Request::builder()
                .uri(&path)
                .header("host", "localhost:8080")
                .header("accept-encoding", encoding)
                .body(Body::empty())
                .unwrap()
        };
        let plain = build_test_app().oneshot(request("identity")).await.unwrap();
        assert_eq!(plain.status(), 200);
        assert!(!plain.headers().contains_key("content-encoding"));
        let plain = axum::body::to_bytes(plain.into_body(), usize::MAX)
            .await
            .unwrap();
        let gzip = build_test_app().oneshot(request("gzip")).await.unwrap();
        if plain.len() <= 256 {
            assert!(!gzip.headers().contains_key("content-encoding"));
            let body = axum::body::to_bytes(gzip.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(body, plain);
            continue;
        }
        assert_eq!(gzip.headers()["content-encoding"], "gzip");
        assert!(
            gzip.headers()["vary"]
                .to_str()
                .unwrap()
                .contains("accept-encoding")
        );
        let compressed = axum::body::to_bytes(gzip.into_body(), usize::MAX)
            .await
            .unwrap();
        let mut decoded = Vec::new();
        flate2::read::GzDecoder::new(&compressed[..])
            .read_to_end(&mut decoded)
            .unwrap();
        // The live process list can change between requests.
        if path == "/api/processes" {
            serde_json::from_slice::<serde_json::Value>(&decoded).unwrap();
        } else {
            assert_eq!(decoded, plain);
        }
    }
    for encoding in ["identity", "gzip;q=0", "br"] {
        let response = build_test_app()
            .oneshot(
                Request::builder()
                    .uri("/")
                    .header("host", "localhost:8080")
                    .header("accept-encoding", encoding)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(!response.headers().contains_key("content-encoding"));
    }
    for path in ["/missing", "/api/config"] {
        let response = build_test_app()
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header("host", "localhost:8080")
                    .header("accept-encoding", "gzip")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(!response.headers().contains_key("content-encoding"));
    }
}

#[tokio::test]
async fn native_acquisition_gap_forces_full_sse_resynchronization_and_close() {
    use crate::{
        http_server::{
            client::create_monitor_client, hosts::create_host_registry, state::remote_app_state,
        },
        ipc::{model::system::SystemSnapshot, schema::*, transport},
    };
    use std::{os::unix::net::UnixStream, sync::Mutex};
    let (application, mut peer) = UnixStream::pair().unwrap();
    let closed = Arc::new(Mutex::new(Vec::new()));
    let recorded = closed.clone();
    let worker = std::thread::spawn(move || {
        let snapshot = Arc::new(SystemSnapshot {
            captured_at: 1,
            ..Default::default()
        });
        let mut sent_gap = false;
        while let Ok(request) = transport::read::<MonitorRequest>(&mut peer, MAX_REQUEST) {
            let response: WireResponse = Ok(match request {
                MonitorRequest::ObserveSystem => MonitorResponse::Started {
                    session: 7,
                    initial: MonitorEvent::AcquiredSnapshot(snapshot.clone()),
                },
                MonitorRequest::Poll { session: 7 } if !sent_gap => {
                    sent_gap = true;
                    MonitorResponse::Event {
                        event: Some(MonitorEvent::AcquisitionGap {
                            dropped: 3,
                            snapshot: snapshot.clone(),
                        }),
                        closed: false,
                    }
                }
                MonitorRequest::Poll { session: 7 } => MonitorResponse::Event {
                    event: None,
                    closed: true,
                },
                MonitorRequest::Close { session } => {
                    recorded.lock().unwrap().push(session);
                    MonitorResponse::Closed
                }
                _ => panic!("unexpected IPC request"),
            });
            if transport::send(&mut peer, &response, MAX_RESPONSE).is_err() {
                break;
            }
        }
    });
    let client = create_monitor_client(application, false).unwrap();
    let hosts = Arc::new(create_host_registry(super::host_info_fixture("local")));
    let app = router(
        Arc::new(remote_app_state(Duration::from_millis(20), client, hosts)),
        "127.0.0.1:8080".parse().unwrap(),
        None,
    );
    let mut body = super::decode_sse_events(&app, "/api/system/events").await;
    let (name, first) = super::receive_next_sse_event(&mut body).await;
    assert_eq!(name, "snapshot");
    assert_eq!(first["kind"], "full");
    let (name, gap) = super::receive_next_sse_event(&mut body).await;
    assert_eq!(name, "gap");
    assert_eq!(gap["dropped_frames"], 3);
    let (name, recovery) = super::receive_next_sse_event(&mut body).await;
    assert_eq!(name, "snapshot");
    assert_eq!(recovery["kind"], "full");
    assert_eq!(recovery["sequence"], 2);
    assert!(recovery.get("base_sequence").is_none());
    drop(body);
    super::wait_until("native gap session closed", || {
        closed.lock().unwrap().as_slice() == [7]
    })
    .await;
    drop(app);
    worker.join().unwrap();
}

#[tokio::test]
async fn active_process_link_redirects_to_a_specific_identity() {
    let response = build_test_app()
        .oneshot(
            Request::builder()
                .uri("/process/active")
                .header("host", "node.example:9090")
                .header("sec-fetch-site", "cross-site")
                .header("sec-fetch-mode", "navigate")
                .header("sec-fetch-dest", "document")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), 307);
    assert_eq!(
        response.headers()["location"],
        "/process/7?start_time_ticks=1"
    );
    assert_eq!(response.headers()["cache-control"], "no-store");
}
