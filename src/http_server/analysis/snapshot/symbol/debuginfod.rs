//! Fetch bounded ELF companions from operator-configured debuginfod servers.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`DebuginfodClient`] | `pub(super)` | `struct DebuginfodClient` |
//! | [`configured_servers`] | `pub(super)` | `fn configured_servers() -> `[`String`] |
//! | [`create_debuginfod_client`] | `pub(super)` | `fn create_debuginfod_client(urls: &str) -> `[`Option`]`<`[`DebuginfodClient`]`>` |
//! | [`download_debug_symbols`] | `pub(super)` | `async fn download_debug_symbols(client: &`[`DebuginfodClient`]`, id: &`[`DebugFileId`]`) -> `[`Option`]`<`[`ElfSymbols`]`>` |

use super::cache::{DebugFileId, ElfSymbols, parse_reader_elf_symbols};
use crate::ipc::elf::MAX_READ_SIZE;
use axum::{
    body::{Body, to_bytes},
    http::{StatusCode, Uri, header},
};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::TokioExecutor,
};
use std::{fs, io::Read, time::Duration};

const DEFAULT_SERVER: &str = "https://debuginfod.elfutils.org";
const MAX_SERVERS: usize = 8;

#[derive(Clone)]
pub(super) struct DebuginfodClient {
    http: Client<HttpsConnector<HttpConnector>, Body>,
    servers: Vec<String>,
}

pub(super) fn configured_servers() -> String {
    if let Some(urls) = std::env::var_os("DEBUGINFOD_URLS") {
        // An explicitly empty value disables all debuginfod requests.
        return urls.into_string().unwrap_or_default();
    }
    let mut paths: Vec<_> = fs::read_dir("/etc/debuginfod")
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "urls"))
        .collect();
    if paths.is_empty() {
        return DEFAULT_SERVER.into();
    }
    paths.sort();
    let mut servers = String::new();
    for path in paths.into_iter().take(MAX_SERVERS) {
        if let Ok(file) = fs::File::open(path) {
            let mut text = String::new();
            if file.take(8192).read_to_string(&mut text).is_ok() {
                for line in text.lines() {
                    servers.push_str(line.split('#').next().unwrap_or_default());
                    servers.push(' ');
                }
            }
        }
    }
    servers
}

pub(super) fn create_debuginfod_client(urls: &str) -> Option<DebuginfodClient> {
    let mut servers = Vec::new();
    let mut require_signature = false;
    for word in urls.split_ascii_whitespace() {
        if word.starts_with("ima:") {
            // Do not silently downgrade a policy requiring IMA verification.
            require_signature = word != "ima:ignore" && word != "ima:permissive";
            continue;
        }
        if require_signature || word.len() > 2048 || word.contains(['?', '#']) {
            continue;
        }
        let Ok(uri) = word.parse::<Uri>() else {
            continue;
        };
        if matches!(uri.scheme_str(), Some("http" | "https"))
            && uri
                .authority()
                .is_some_and(|a| !a.host().is_empty() && !a.as_str().contains('@'))
        {
            servers.push(word.trim_end_matches('/').to_owned());
            if servers.len() == MAX_SERVERS {
                break;
            }
        }
    }
    log::debug!("debuginfod servers configured: {}", servers.len());
    if servers.is_empty() {
        return None;
    }
    let mut transport = HttpConnector::new();
    transport.enforce_http(false);
    transport.set_connect_timeout(Some(Duration::from_secs(15)));
    let connector = HttpsConnectorBuilder::new()
        .with_provider_and_webpki_roots(rustls::crypto::aws_lc_rs::default_provider())
        .ok()?
        .https_or_http()
        .enable_http1()
        .wrap_connector(transport);
    let http = Client::builder(TokioExecutor::new())
        .pool_max_idle_per_host(2)
        .build(connector);
    Some(DebuginfodClient { http, servers })
}

async fn fetch_debug_file(client: &DebuginfodClient, uri: Uri) -> Option<axum::body::Bytes> {
    // Retry one interrupted transfer. A missing, redirected, or oversized
    // response is final for this server. Only the build ID goes on the wire.
    for attempt in 0..2 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        let response = match client.http.get(uri.clone()).await {
            Ok(response) => response,
            Err(error) => {
                log::debug!("debuginfod request failed: {error}");
                continue;
            }
        };
        log::debug!("debuginfod response: {}", response.status());
        if response.status() != StatusCode::OK {
            return None;
        }
        let length = response.headers().get(header::CONTENT_LENGTH);
        if let Some(header) = length
            && header.to_str().ok()?.parse::<u64>().ok()? > MAX_READ_SIZE
        {
            return None;
        }
        let known_length = length.is_some();
        match to_bytes(Body::new(response.into_body()), MAX_READ_SIZE as usize).await {
            Ok(data) => return Some(data),
            Err(error) => {
                log::debug!("debuginfod response body unavailable: {error}");
                if !known_length {
                    return None;
                }
            }
        }
    }
    None
}

pub(super) async fn download_debug_symbols(
    client: &DebuginfodClient,
    id: &DebugFileId,
) -> Option<ElfSymbols> {
    for server in &client.servers {
        let Ok(uri) = format!("{server}/buildid/{}/debuginfo", id.hex).parse() else {
            continue;
        };
        let Ok(Some(bytes)) =
            tokio::time::timeout(Duration::from_secs(60), fetch_debug_file(client, uri))
                .await
                .inspect_err(|_| log::debug!("debuginfod request timed out"))
        else {
            continue;
        };
        log::debug!("debuginfod downloaded {} bytes", bytes.len());
        let expected = id.clone();
        if let Ok(Some(symbols)) = tokio::task::spawn_blocking(move || {
            parse_reader_elf_symbols(bytes.as_ref(), Some(&expected))
        })
        .await
        {
            return Some(symbols);
        }
        log::debug!("debuginfod returned an unusable or mismatched debug file");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_or_unsupported_configuration_never_falls_back_to_a_public_service() {
        for urls in [
            "",
            " ",
            "file:///tmp",
            "http://user:secret@example.com",
            "https://host/?key=secret",
            "ima:enforcing https://signed.example.com",
        ] {
            assert!(create_debuginfod_client(urls).is_none());
        }
        let client =
            create_debuginfod_client("http://127.0.0.1:9090/prefix/ https://example.org/").unwrap();
        assert_eq!(
            client.servers,
            ["http://127.0.0.1:9090/prefix", "https://example.org"]
        );
    }
}
