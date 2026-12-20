//! Stateless conversation API. The UI and the extension ship separately.
use axum::{
    body::{to_bytes, Body},
    extract::{Path, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode, Uri},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::json;
use std::{
    env,
    io::{self, BufRead, Write},
    net::{SocketAddr, TcpStream},
    sync::Arc,
    time::Duration,
};
use threadpick::{valid_id, Conversation};
use tokio::sync::Semaphore;

const LIMIT: usize = 24 * 1024 * 1024;
const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Clone)]
struct Api {
    nonce: String,
    public_origin: Option<String>,
    slots: Arc<Semaphore>,
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

fn error(code: StatusCode, msg: &str) -> Response {
    (code, Json(json!({"error":msg}))).into_response()
}

// Both Nginx and the Vite proxy preserve the browser's original Host.
fn same_site(headers: &HeaderMap, public: Option<&str>) -> bool {
    let Some(host) = header(headers, "host") else {
        return false;
    };
    let Ok(authority) = host.parse::<axum::http::uri::Authority>() else {
        return false;
    };
    if host.contains('@') || header(headers, "sec-fetch-site") == Some("cross-site") {
        return false;
    }
    let local = matches!(authority.host(), "127.0.0.1" | "localhost" | "[::1]");
    let http = format!("http://{host}");
    let https = format!("https://{host}");
    let extra = public.filter(|v| *v == http || *v == https);
    if !local && extra.is_none() {
        return false;
    }
    if !headers.contains_key("origin") {
        return true;
    }
    header(headers, "origin")
        .is_some_and(|s| (local && (s == http || s == https)) || Some(s) == extra)
}

async fn guard(State(api): State<Api>, req: Request, next: Next) -> Response {
    let mut response = if same_site(req.headers(), api.public_origin.as_deref()) {
        next.run(req).await
    } else {
        error(StatusCode::FORBIDDEN, "请通过同源 Web 入口访问。")
    };
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; frame-ancestors 'none'"),
    );
    response
}

async fn status(State(api): State<Api>) -> Json<serde_json::Value> {
    Json(json!({"name":"ThreadPick","version":VERSION,"maxBytes":LIMIT,"nonce":api.nonce}))
}
async fn convert(
    State(api): State<Api>,
    Path((id, cmd)): Path<(String, String)>,
    req: Request<Body>,
) -> Response {
    let headers = req.headers();
    if header(headers, "x-threadpick") != Some(api.nonce.as_str()) {
        return error(StatusCode::FORBIDDEN, "服务已重启，请重试。");
    }
    if !valid_id(&id) || !matches!(cmd.as_str(), "preview" | "reference" | "markdown") {
        return error(StatusCode::NOT_FOUND, "无效的会话或操作。");
    }
    if !header(headers, "content-type")
        .and_then(|s| s.split(';').next())
        .is_some_and(|t| t.trim().eq_ignore_ascii_case("application/json"))
    {
        return error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "只接收单条会话 JSON。");
    }
    let gap = header(headers, "x-archive-gap") == Some("1");
    let branches = header(headers, "x-include-branches") != Some("0");
    // Bound memory before buffering, and do not block the async worker on JSON parsing.
    let Ok(permit) = api.slots.try_acquire_owned() else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "服务繁忙，请稍后重试。");
    };
    let body = match tokio::time::timeout(Duration::from_secs(90), to_bytes(req.into_body(), LIMIT))
        .await
    {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(_)) => {
            return error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "请求体读取失败或超过 24 MiB。",
            )
        }
        Err(_) => return error(StatusCode::REQUEST_TIMEOUT, "接收超时。"),
    };
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let chat = match Conversation::parse(&id, &body, gap) {
            Ok(chat) => chat,
            Err(msg) => return error(StatusCode::UNPROCESSABLE_ENTITY, msg),
        };
        match cmd.as_str() {
            "preview" => Json(chat.preview()).into_response(),
            "reference" => Json(chat.reference()).into_response(),
            _ => (
                [(header::CONTENT_TYPE, "text/markdown; charset=utf-8")],
                chat.markdown(branches),
            )
                .into_response(),
        }
    })
    .await
    .unwrap_or_else(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "会话转换失败。"))
}

fn router(api: Api) -> Router {
    Router::new()
        .route("/api/v1/status", get(status))
        .route(
            "/api/v1/openapi.json",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "application/json")],
                    include_str!("../openapi.json"),
                )
            }),
        )
        .route("/api/v1/conversations/{id}/{cmd}", post(convert))
        .fallback(|| async { error(StatusCode::NOT_FOUND, "未找到接口。") })
        .layer(middleware::from_fn_with_state(api.clone(), guard))
        .route("/healthz", get(|| async { "ok" }))
        .with_state(api)
}

fn probe(port: u16) -> io::Result<()> {
    let timeout = Duration::from_secs(2);
    let mut conn = TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), timeout)?;
    conn.set_read_timeout(Some(timeout))?;
    conn.write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")?;
    let mut first = String::new();
    io::BufReader::new(conn).read_line(&mut first)?;
    if !first.starts_with("HTTP/1.1 200 ") {
        return Err(io::Error::other("unhealthy"));
    }
    Ok(())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let addr: SocketAddr = env::var("THREADPICK_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:8787".into())
        .parse()?;
    if env::args().nth(1).as_deref() == Some("--healthcheck") {
        return Ok(probe(addr.port())?);
    }
    let public_origin = env::var("THREADPICK_PUBLIC_ORIGIN")
        .ok()
        .filter(|s| !s.is_empty());
    if let Some(s) = &public_origin {
        let uri: Uri = s.parse()?;
        if !matches!(uri.scheme_str(), Some("https" | "http"))
            || uri.authority().is_none()
            || s.contains('@')
            || uri.path() != "/"
            || uri.query().is_some()
            || s.ends_with('/')
        {
            return Err("Use an exact http(s) origin without a trailing slash".into());
        }
    }
    let mut buf = [0u8; 24];
    getrandom::fill(&mut buf).map_err(|_| io::Error::other("No OS randomness"))?;
    let api = Api {
        nonce: buf.iter().map(|b| format!("{b:02x}")).collect(),
        public_origin,
        slots: Arc::new(Semaphore::new(2)),
    };
    let listener = tokio::net::TcpListener::bind(addr).await?;
    println!(
        "ThreadPick API {VERSION} | http://{}/",
        listener.local_addr()?
    );
    axum::serve(listener, router(api)).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restrict_external_hosts_and_mismatched_origins() {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, "localhost:8080".parse().unwrap());
        h.insert(header::ORIGIN, "http://localhost:8080".parse().unwrap());
        assert!(same_site(&h, None));
        h.insert(header::ORIGIN, "http://localhost:9000".parse().unwrap());
        assert!(!same_site(&h, None));
        h.insert(header::HOST, "example.test".parse().unwrap());
        h.insert(header::ORIGIN, "https://example.test".parse().unwrap());
        assert!(!same_site(&h, None));
        assert!(same_site(&h, Some("https://example.test")));
        h.insert("sec-fetch-site", "cross-site".parse().unwrap());
        assert!(!same_site(&h, Some("https://example.test")));
    }
}
