//! Serve process metadata and observation HTTP endpoints.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`ApiError`] | `pub(super)` | `struct ApiError` |
//! | [`ProcessQuery`] | `pub(super)` | `struct ProcessQuery` |
//! | [`create_api_error`] | `pub(super)` | `fn create_api_error(status: `[`StatusCode`]`, message: `[`String`]`) -> `[`ApiError`] |
//! | [`get_server_config`] | `pub(super)` | `async fn get_server_config(`[`State`]`(s): `[`State`]`<`[`Arc`]`<`[`AppState`]`>>) -> `[`Json`]`<`[`Value`]`>` |
//! | [`list_processes`] | `pub(super)` | `async fn list_processes( `[`State`]`(s): `[`State`]`<`[`Arc`]`<`[`AppState`]`>>, `[`Query`]`(query): `[`Query`]`<`[`HostQuery`]`>, ) -> `[`ApiResult`] |
//! | [`get_process_observation`] | `pub(super)` | `async fn get_process_observation( `[`State`]`(s): `[`State`]`<`[`Arc`]`<`[`AppState`]`>>, `[`Query`]`(query): `[`Query`]`<`[`ProcessQuery`]`>, ) -> `[`ApiResult`] |
//! | [`get_process_threads`] | `pub(super)` | `async fn get_process_threads( `[`State`]`(s): `[`State`]`<`[`Arc`]`<`[`AppState`]`>>, `[`Query`]`(query): `[`Query`]`<`[`ProcessQuery`]`>, ) -> `[`ApiResult`] |
//! | [`get_process_memory`] | `pub(super)` | `async fn get_process_memory(`[`State`]`(s): `[`State`]`<`[`Arc`]`<`[`AppState`]`>>, `[`Query`]`(query): `[`Query`]`<`[`MemoryQuery`]`>) -> `[`ApiResult`]` |
//! | [`MemoryQuery`] | `pub(super)` | `struct MemoryQuery` |
//! | [`get_process_maps`] | `pub(super)` | `async fn get_process_maps( `[`State`]`(s): `[`State`]`<`[`Arc`]`<`[`AppState`]`>>, `[`Query`]`(query): `[`Query`]`<`[`ProcessQuery`]`>, ) -> `[`ApiResult`] |
//! | [`get_process_environment`] | `pub(super)` | `async fn get_process_environment( `[`State`]`(s): `[`State`]`<`[`Arc`]`<`[`AppState`]`>>, `[`Query`]`(query): `[`Query`]`<`[`ProcessQuery`]`>, ) -> `[`ApiResult`] |
//! | [`get_process_file_descriptors`] | `pub(super)` | `async fn get_process_file_descriptors( `[`State`]`(s): `[`State`]`<`[`Arc`]`<`[`AppState`]`>>, `[`Query`]`(query): `[`Query`]`<`[`ProcessQuery`]`>, ) -> `[`ApiResult`] |
//! | [`get_process_auxiliary_vector`] | `pub(super)` | `async fn get_process_auxiliary_vector( `[`State`]`(s): `[`State`]`<`[`Arc`]`<`[`AppState`]`>>, `[`Query`]`(query): `[`Query`]`<`[`ProcessQuery`]`>, ) -> `[`ApiResult`] |
//! | [`stream_process_events`] | `pub(super)` | `async fn stream_process_events( `[`State`]`(s): `[`State`]`<`[`Arc`]`<`[`AppState`]`>>, `[`Query`]`(query): `[`Query`]`<`[`ProcessQuery`]`>, ) -> `[`Result`](anyhow::Result)`<`[`Response`]`, `[`ApiError`]`>` |

use super::super::AppState;
use super::hosts::{HostQuery, resolve_host_client};
use crate::{
    http_server::protocol::MonitorResponse,
    ipc::schema::{MonitorRequest, ProcessId, ProcessResource},
};
use axum::{
    Json,
    extract::{Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

pub(super) struct ApiError(StatusCode, String);
pub(super) fn create_api_error(status: StatusCode, message: String) -> ApiError {
    ApiError(status, message)
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        log::debug!("API error status={} detail={}", self.0, self.1);
        (self.0, Json(json!({"error":self.1}))).into_response()
    }
}
impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        let message = format!("{e:#}");
        let status = if message.contains("Server is stopping")
            || message.contains("monitor IPC")
            || message.contains("helper unavailable")
            || message.contains("agent link")
        {
            StatusCode::SERVICE_UNAVAILABLE
        } else if message.contains("Too many viewers") {
            StatusCode::TOO_MANY_REQUESTS
        } else if message == "Process memory is unavailable in privacy mode." {
            StatusCode::FORBIDDEN
        } else if message == "This agent does not support process memory inspection." {
            StatusCode::NOT_IMPLEMENTED
        } else if message == "Memory mapping changed." {
            StatusCode::CONFLICT
        } else if message.contains("Process exited") {
            StatusCode::GONE
        } else {
            StatusCode::UNPROCESSABLE_ENTITY
        };
        Self(status, message)
    }
}
type ApiResult = Result<Json<Value>, ApiError>;

pub(super) async fn get_server_config(State(s): State<Arc<AppState>>) -> Json<Value> {
    Json(
        json!({"version":env!("CARGO_PKG_VERSION"),"interval_ms":s.interval.as_millis(),"history_seconds":60}),
    )
}

/// A process on `host`, which defaults to this machine.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ProcessQuery {
    host: Option<String>,
    scene: Option<bool>,
    pid: i32,
    start_time_ticks: u64,
}
fn id_process_query(state: &ProcessQuery) -> ProcessId {
    ProcessId {
        pid: state.pid,
        start_time_ticks: state.start_time_ticks,
    }
}

async fn request_process_data(
    state: &AppState,
    host: Option<&str>,
    request: MonitorRequest,
) -> ApiResult {
    use crate::http_server::client::request_monitor_client;

    match request_monitor_client(&(resolve_host_client(state, host)?), request).await? {
        MonitorResponse::Data(value) => Ok(Json(value)),
        _ => Err(anyhow::anyhow!("unexpected monitor IPC response").into()),
    }
}

pub(super) async fn list_processes(
    State(s): State<Arc<AppState>>,
    Query(query): Query<HostQuery>,
) -> ApiResult {
    request_process_data(&s, query.host.as_deref(), MonitorRequest::Processes).await
}

pub(super) async fn get_process_observation(
    State(s): State<Arc<AppState>>,
    Query(query): Query<ProcessQuery>,
) -> ApiResult {
    request_process_resource(&s, query, ProcessResource::Observation).await
}

pub(super) async fn get_process_threads(
    State(s): State<Arc<AppState>>,
    Query(query): Query<ProcessQuery>,
) -> ApiResult {
    request_process_resource(&s, query, ProcessResource::Threads).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MemoryQuery {
    host: Option<String>,
    pid: i32,
    start_time_ticks: u64,
    mapping_start: String,
    mapping_end: String,
    address: String,
    #[serde(default)]
    instruction_context: bool,
}

fn parse_memory_address(value: &str) -> Result<u64, ApiError> {
    value
        .strip_prefix("0x")
        .filter(|digits| {
            (1..=16).contains(&digits.len()) && digits.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
        .and_then(|digits| u64::from_str_radix(digits, 16).ok())
        .ok_or_else(|| {
            create_api_error(
                StatusCode::BAD_REQUEST,
                "Expected a 0x-prefixed 64-bit hexadecimal address.".into(),
            )
        })
}

pub(super) async fn get_process_memory(
    State(s): State<Arc<AppState>>,
    Query(query): Query<MemoryQuery>,
) -> ApiResult {
    let mapping_start = parse_memory_address(&query.mapping_start)?;
    let mapping_end = parse_memory_address(&query.mapping_end)?;
    let address = parse_memory_address(&query.address)?;
    if query.pid <= 0 || !(mapping_start..mapping_end).contains(&address) {
        return Err(create_api_error(
            StatusCode::BAD_REQUEST,
            "Expected a positive PID and an address inside the mapping.".into(),
        ));
    }
    let request = MonitorRequest::ProcessMemory {
        id: ProcessId {
            pid: query.pid,
            start_time_ticks: query.start_time_ticks,
        },
        mapping_start,
        mapping_end,
        address,
        instruction_context: query.instruction_context,
    };
    let client = resolve_host_client(&s, query.host.as_deref())?;
    match crate::http_server::client::request_monitor_client(&client, request).await? {
        MonitorResponse::MemoryWindow(value) => Ok(Json(value)),
        _ => Err(anyhow::anyhow!("unexpected monitor IPC response").into()),
    }
}

pub(super) async fn get_process_maps(
    State(s): State<Arc<AppState>>,
    Query(query): Query<ProcessQuery>,
) -> ApiResult {
    request_process_resource(&s, query, ProcessResource::Maps).await
}

pub(super) async fn get_process_environment(
    State(s): State<Arc<AppState>>,
    Query(query): Query<ProcessQuery>,
) -> ApiResult {
    request_process_resource(&s, query, ProcessResource::Environment).await
}

pub(super) async fn get_process_file_descriptors(
    State(s): State<Arc<AppState>>,
    Query(query): Query<ProcessQuery>,
) -> ApiResult {
    request_process_resource(&s, query, ProcessResource::Fds).await
}

pub(super) async fn get_process_auxiliary_vector(
    State(s): State<Arc<AppState>>,
    Query(query): Query<ProcessQuery>,
) -> ApiResult {
    request_process_resource(&s, query, ProcessResource::Auxv).await
}

async fn request_process_resource(
    state: &AppState,
    query: ProcessQuery,
    resource: ProcessResource,
) -> ApiResult {
    let id = id_process_query(&query);
    request_process_data(
        state,
        query.host.as_deref(),
        MonitorRequest::Process { id, resource },
    )
    .await
}

pub(super) async fn stream_process_events(
    State(s): State<Arc<AppState>>,
    Query(query): Query<ProcessQuery>,
) -> Result<Response, ApiError> {
    use crate::http_server::client::observe_monitor_client;

    let id = id_process_query(&query);
    let request = if query.scene == Some(true) {
        MonitorRequest::ObserveProcessScene { id }
    } else {
        MonitorRequest::ObserveProcess { id }
    };
    let session =
        observe_monitor_client(&(resolve_host_client(&s, query.host.as_deref())?), request).await?;
    Ok(super::stream::build_sse_response(
        s,
        session,
        std::time::Duration::from_millis(if query.scene == Some(true) { 50 } else { 100 }),
    ))
}
