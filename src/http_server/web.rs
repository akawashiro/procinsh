//! Embedded SPACE, SPACE replay, process pages, and static assets.
//!
//! # Interface
//! - [`router`]: `pub(super) fn router() -> Router<Arc<AppState>>`; supplies the
//!   page and asset routes for [`super::AppState`].

use super::{AppState, client::exchange_monitor_client};
use crate::ipc::{
    acquisition::ProcessSummary,
    schema::{AcquiredData, MonitorRequest, MonitorResponse, ProcessId},
};
use axum::{
    Router,
    body::Body,
    extract::State,
    http::{Method, StatusCode, Uri, header},
    response::{Html, IntoResponse, Redirect, Response},
    routing::get,
};
use std::{collections::HashMap, sync::Arc, time::Duration};

fn versioned_html(template: &str) -> Html<String> {
    Html(build_html(
        template,
        env!("PROCINSH_BUILD_GIT_SHA"),
        env!("PROCINSH_BUILD_GIT_DIRTY") == "true",
    ))
}

fn build_html(template: &str, sha: &str, dirty: bool) -> String {
    // The build script accepts only full hexadecimal SHAs before embedding them.
    let revision = if sha.is_empty() {
        String::new()
    } else {
        let suffix = if dirty { "-dirty" } else { "" };
        let note = if dirty {
            " (local changes to tracked files)"
        } else {
            ""
        };
        format!(
            " · <a id=\"build-commit\" href=\"https://github.com/akawashiro/procinsh/commit/{sha}\" target=\"_blank\" rel=\"noopener noreferrer\" aria-label=\"Build commit {sha}{note}\">{}{suffix}</a>",
            &sha[..7],
        )
    };
    template
        .replace("{{PROCINSH_VERSION}}", env!("CARGO_PKG_VERSION"))
        .replace("{{PROCINSH_BUILD_REVISION}}", &revision)
}

/// Assets are embedded in debug builds too; execution never reads `web/dist`.
#[derive(rust_embed::Embed)]
#[folder = "web/dist/"]
struct WebAssets;

fn embedded_asset(path: &str) -> Response {
    let Some(asset) = WebAssets::get(path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if path.ends_with(".html") {
        let template = std::str::from_utf8(asset.data.as_ref()).expect("Vite HTML is UTF-8");
        return versioned_html(template).into_response();
    }
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    let content_type = if mime.type_() == "text" || mime.essence_str() == "application/javascript" {
        format!("{mime}; charset=utf-8")
    } else {
        mime.to_string()
    };
    (
        [(header::CONTENT_TYPE, content_type)],
        Body::from(asset.data.into_owned()),
    )
        .into_response()
}

async fn local_processes(state: &AppState) -> Result<Vec<ProcessSummary>, StatusCode> {
    match exchange_monitor_client(&state.client, MonitorRequest::Processes).await {
        Ok(MonitorResponse::Data(AcquiredData::Processes(processes))) => Ok(processes),
        _ => Err(StatusCode::SERVICE_UNAVAILABLE),
    }
}

fn active_process(
    previous: &HashMap<ProcessId, u64>,
    current: &[ProcessSummary],
) -> Option<ProcessId> {
    // Sampling itself consumes CPU in the server and its helper child.
    let server = std::process::id() as i32;
    current
        .iter()
        .filter(|p| {
            p.executable.is_some()
                && !matches!(p.state.as_str(), "Z" | "X" | "T" | "t")
                && p.identity.pid != server
                && p.parent_pid != server
        })
        .filter_map(|p| {
            let delta = p.raw_ticks.checked_sub(*previous.get(&p.identity)?)?;
            Some(((delta, p.state == "R", p.raw_ticks), p.identity))
        })
        .max_by_key(|&(score, _)| score)
        .map(|(_, id)| id)
}

async fn redirect_to_active_process(
    State(state): State<Arc<AppState>>,
) -> Result<Redirect, StatusCode> {
    let previous = local_processes(&state)
        .await?
        .into_iter()
        .map(|p| (p.identity, p.raw_ticks))
        .collect();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let current = local_processes(&state).await?;
    Ok(match active_process(&previous, &current) {
        Some(id) => Redirect::temporary(&format!(
            "/process/{}?start_time_ticks={}",
            id.pid, id.start_time_ticks
        )),
        None => Redirect::temporary("/space"),
    })
}

pub(super) fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/", get(|| async { embedded_asset("space/index.html") }))
        .route("/process/active", get(redirect_to_active_process))
        .route(
            "/process/{pid}",
            get(|| async { embedded_asset("process/index.html") }),
        )
        .route(
            "/space",
            get(|| async { embedded_asset("space/index.html") }),
        )
        .route(
            "/replay/space/",
            get(|| async { embedded_asset("replay/space/index.html") }),
        )
        .route(
            "/replay/space",
            get(|| async { axum::response::Redirect::permanent("/replay/space/") }),
        )
        .fallback(|method: Method, uri: Uri| async move {
            let path = uri.path().trim_start_matches('/');
            if method == Method::GET || method == Method::HEAD {
                embedded_asset(path)
            } else if WebAssets::get(path).is_some() {
                StatusCode::METHOD_NOT_ALLOWED.into_response()
            } else {
                StatusCode::NOT_FOUND.into_response()
            }
        })
}

#[cfg(test)]
mod tests {
    use {
        super::{WebAssets, build_html, embedded_asset},
        axum::{body::to_bytes, http::StatusCode},
    };

    #[test]
    fn ranks_recent_cpu_only_for_live_matching_processes() {
        use super::{ProcessId, active_process};
        use crate::http_server::hosts_link_tests::process_summary_fixture;
        let process = |pid, ticks| {
            let mut p = process_summary_fixture(
                "example",
                ProcessId {
                    pid,
                    start_time_ticks: 1,
                },
            );
            p.raw_ticks = ticks;
            p
        };
        let mut current = [
            process(100001, 1001),
            process(100002, 15),
            process(100003, 100),
            process(100004, 100),
        ];
        let previous = current
            .iter()
            .zip([1000, 10, 1, 1])
            .map(|(p, ticks)| (p.identity, ticks))
            .collect();
        current[2].identity.start_time_ticks += 1;
        current[3].state = "Z".into();
        assert_eq!(
            active_process(&previous, &current),
            Some(current[1].identity)
        );
        current[1].raw_ticks = 10;
        current[0].raw_ticks = 1000;
        assert_eq!(
            active_process(&previous, &current),
            Some(current[0].identity)
        );
        assert_eq!(active_process(&previous, &current[2..]), None);
    }

    const SHA: &str = "0123456789abcdef0123456789abcdef01234567";
    fn templates() -> Vec<String> {
        ["process", "space"]
            .into_iter()
            .map(|page| {
                String::from_utf8(
                    WebAssets::get(&format!("{page}/index.html"))
                        .unwrap()
                        .data
                        .into_owned(),
                )
                .unwrap()
            })
            .collect()
    }

    #[tokio::test]
    async fn every_bundled_asset_is_served_with_its_content_type_and_bytes() {
        let mut scripts = 0;
        let mut styles = 0;
        for path in WebAssets::iter() {
            let response = embedded_asset(&path);
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            let content_type = response.headers()["content-type"].to_str().unwrap();
            if path.ends_with(".html") {
                assert_eq!(content_type, "text/html; charset=utf-8");
            } else {
                if path.ends_with(".js") {
                    assert!(content_type.contains("javascript"));
                    scripts += 1;
                } else if path.ends_with(".css") {
                    assert_eq!(content_type, "text/css; charset=utf-8");
                    styles += 1;
                }
                let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
                assert_eq!(body.as_ref(), WebAssets::get(&path).unwrap().data.as_ref());
            }
        }
        assert!(scripts > 0 && styles > 0);
        for path in ["assets/missing.js", "../Cargo.toml", "src/process/app.ts"] {
            assert_eq!(embedded_asset(path).status(), StatusCode::NOT_FOUND);
        }
    }

    #[test]
    fn known_revision_links_to_embedded_commit_on_every_page() {
        for template in templates() {
            let html = build_html(&template, SHA, false);
            assert!(html.contains(&format!("procinsh v{}", env!("CARGO_PKG_VERSION"))));
            assert!(html.contains("href=\"/\" id=\"brand\""));
            assert!(html.contains(&format!(
                "href=\"https://github.com/akawashiro/procinsh/commit/{SHA}\""
            )));
            assert!(!html.contains(" title="));
            assert!(html.contains(&format!("aria-label=\"Build commit {SHA}\"")));
            assert!(html.contains(">0123456</a>"));
            assert!(html.contains("target=\"_blank\" rel=\"noopener noreferrer\""));
            assert!(!html.contains("{{PROCINSH_"));
            assert!(!html.contains("-dirty"));
        }
    }

    #[test]
    fn tracked_changes_are_visible_and_gitless_builds_keep_only_version() {
        for template in templates() {
            let dirty = build_html(&template, SHA, true);
            assert!(dirty.contains(">0123456-dirty</a>"));
            assert!(dirty.contains(&format!("/commit/{SHA}")));
            assert!(dirty.contains("local changes to tracked files"));
            assert!(!dirty.contains(" title="));
            let gitless = build_html(&template, "", false);
            assert!(gitless.contains(&format!("procinsh v{}", env!("CARGO_PKG_VERSION"))));
            assert!(!gitless.contains("id=\"build-commit\""));
            assert!(!gitless.contains("/commit/"));
            assert!(!gitless.contains("{{PROCINSH_"));
            assert!(gitless.contains(&format!(
                "<div class=\"brand\"><a href=\"/\" id=\"brand\">procinsh v{}</a></div>",
                env!("CARGO_PKG_VERSION")
            )));
        }
    }
}
