use axum::{
    Json,
    extract::{MatchedPath, Request},
    http::{Method, StatusCode, header, uri::Authority},
    middleware::Next,
    response::{IntoResponse, Response},
};
use serde_json::json;
use std::net::SocketAddr;

pub(super) async fn log_request(request: Request, next: Next) -> Response {
    let method = request.method().clone();
    let path = request.uri().path().to_owned();
    let started = std::time::Instant::now();
    let response = next.run(request).await;
    let status = response.status();
    if status.is_server_error() {
        log::error!(
            "HTTP {method} {path:?} status={} elapsed_ms={}",
            status.as_u16(),
            started.elapsed().as_millis()
        );
    } else {
        log::debug!(
            "HTTP {method} {path:?} status={} elapsed_ms={}",
            status.as_u16(),
            started.elapsed().as_millis()
        );
    }
    response
}

pub(super) async fn guard_http(
    request: Request,
    next: Next,
    address: SocketAddr,
    public_origin: Option<Authority>,
) -> Response {
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .unwrap_or("");
    let authority = host.parse::<axum::http::uri::Authority>().ok();
    let valid_host = authority.as_ref().is_some_and(|a| {
        let port = a.port_u16().unwrap_or(80);
        let name = a.host().trim_matches(['[', ']']);
        port == address.port()
            && if address.ip().is_unspecified() {
                // Explicit remote binding permits numeric host addresses only (no DNS rebinding).
                name.parse::<std::net::IpAddr>().is_ok() || name == "localhost"
            } else {
                name == address.ip().to_string()
                    || address.ip().is_loopback() && name == "localhost"
            }
    });
    let origin = request.headers().get(header::ORIGIN);
    let public_host = public_origin
        .as_ref()
        .filter(|public| public.as_str().eq_ignore_ascii_case(host));
    let valid_origin = valid_host && origin.is_none_or(|o| o == format!("http://{host}").as_str())
        || public_host
            .is_some_and(|public| origin.is_none_or(|o| o == format!("https://{public}").as_str()));
    let fetch_ok = request.headers().get("sec-fetch-site").is_none_or(|site| {
        site == "same-origin"
            || site == "none"
            || (site == "same-site" || site == "cross-site")
                && public_host.is_some()
                && is_document_navigation(&request)
    });
    if !valid_origin || !fetch_ok {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"error":"Only requests from this inspector's origin are accepted"})),
        )
            .into_response();
    }
    // Only the standalone replay document loads recordings from remote HTTPS URLs.
    let connect = if request.uri().path() == "/replay/space/" {
        "'self' https:"
    } else {
        "'self'"
    };
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        format!("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src {connect}; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'").parse().unwrap(),
    );
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    headers.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    response
}

fn is_document_navigation(request: &Request) -> bool {
    request.method() == Method::GET
        && request
            .headers()
            .get("sec-fetch-mode")
            .is_some_and(|v| v == "navigate")
        && request
            .headers()
            .get("sec-fetch-dest")
            .is_some_and(|v| v == "document")
        && request
            .extensions()
            .get::<MatchedPath>()
            .is_some_and(|route| {
                matches!(
                    route.as_str(),
                    "/" | "/space"
                        | "/process/active"
                        | "/process/{pid}"
                        | "/replay/space"
                        | "/replay/space/"
                )
            })
}
