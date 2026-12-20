//! Loopback-only API + embedded front end. No server-side archive or history.
use serde_json::json;
use std::{
    env,
    io::{self, Read},
    process::Command,
};
use threadpick::{valid_id, Conversation};
use tiny_http::{Header, Method, Request, Response, Server};

const LIMIT: usize = 24 * 1024 * 1024;
const VERSION: &str = env!("CARGO_PKG_VERSION");

fn header(req: &Request, field: &'static str) -> Option<String> {
    req.headers()
        .iter()
        .find(|h| h.field.equiv(field))
        .map(|h| h.value.as_str().to_owned())
}
fn reply(req: Request, code: u16, kind: &str, data: impl Into<Vec<u8>>) {
    let mut r = Response::from_data(data.into()).with_status_code(code);
    for (k,v) in [
        ("Content-Type",kind),("Cache-Control","no-store"),("X-Content-Type-Options","nosniff"),
        ("Referrer-Policy","no-referrer"),("Cross-Origin-Resource-Policy","same-origin"),
        ("Content-Security-Policy","default-src 'self'; script-src 'self'; connect-src 'self'; style-src 'self'; worker-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'")
    ]{r.add_header(Header::from_bytes(k.as_bytes(),v.as_bytes()).unwrap());}
    let _ = req.respond(r);
}
fn error(req: Request, status: u16, message: &str) -> bool {
    reply(
        req,
        status,
        "application/json",
        json!({"error":message}).to_string(),
    );
    false
}
fn asset(route: &str) -> Option<(&'static str, &'static [u8])> {
    let js = "text/javascript; charset=utf-8";
    Some(match route {
        "/" | "/index.html" => (
            "text/html; charset=utf-8",
            include_bytes!("../../frontend/index.html"),
        ),
        "/styles.css" => (
            "text/css; charset=utf-8",
            include_bytes!("../../frontend/styles.css"),
        ),
        "/app.js" => (js, include_bytes!("../../frontend/app.js")),
        "/archive-worker.js" => (js, include_bytes!("../../frontend/archive-worker.js")),
        "/logic.js" => (js, include_bytes!("../../frontend/logic.js")),
        "/sample.json" => (
            "application/json",
            include_bytes!("../../frontend/sample.json"),
        ),
        "/bookmark.js" => (js, include_bytes!("../../extension/scan.js")),
        "/logo.svg" => ("image/svg+xml", include_bytes!("../../frontend/logo.svg")),
        _ => return None,
    })
}
fn handle(mut req: Request, authority: &str, nonce: &str) -> bool {
    if header(&req, "Host").as_deref() != Some(authority)
        || header(&req, "Origin").is_some_and(|s| s != format!("http://{authority}"))
        || header(&req, "Sec-Fetch-Site").is_some_and(|s| s == "cross-site")
    {
        return error(req, 403, "仅接受本机同源请求。");
    }
    let route = req.url().split('?').next().unwrap_or("").to_owned();
    if req.method() == &Method::Get {
        if route == "/api/v1/status" {
            reply(
                req,
                200,
                "application/json",
                json!({"name":"ThreadPick","version":VERSION,"nonce":nonce,"maxBytes":LIMIT})
                    .to_string(),
            );
        } else if let Some((kind, data)) = asset(&route) {
            reply(req, 200, kind, data);
        } else {
            return error(req, 404, "未找到资源。");
        }
        return false;
    }
    if req.method() != &Method::Post {
        return error(req, 405, "不支持此方法。");
    }
    if header(&req, "X-ThreadPick").as_deref() != Some(nonce) {
        return error(req, 403, "本机服务已更换，请刷新页面。");
    }
    if route == "/api/v1/stop" {
        reply(req, 200, "application/json", r#"{"stopped":true}"#);
        return true;
    }
    let Some((id, cmd)) = route
        .strip_prefix("/api/v1/conversations/")
        .and_then(|r| r.split_once('/'))
        .filter(|(i, c)| valid_id(i) && matches!(*c, "preview" | "markdown" | "reference"))
    else {
        return error(req, 404, "未找到接口。");
    };
    if !header(&req, "Content-Type")
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .eq_ignore_ascii_case("application/json")
    {
        return error(req, 415, "只接收单条会话 JSON。");
    }
    if req.body_length().is_some_and(|n| n > LIMIT) {
        return error(req, 413, "单会话超过 24 MiB。");
    }
    let mut bytes = Vec::new();
    if req
        .as_reader()
        .take((LIMIT + 1) as u64)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return error(req, 400, "读取会话失败。");
    }
    if bytes.len() > LIMIT {
        return error(req, 413, "单会话超过 24 MiB。");
    }
    let gap = header(&req, "X-Archive-Gap").as_deref() == Some("1");
    let branches = header(&req, "X-Include-Branches").as_deref() != Some("0");
    let chat = match Conversation::parse(id, &bytes, gap) {
        Ok(c) => c,
        Err(e) => return error(req, 422, e),
    };
    if cmd == "reference" {
        reply(req, 200, "application/json", chat.reference().to_string());
    } else if cmd == "preview" {
        reply(req, 200, "application/json", chat.preview().to_string());
    } else {
        reply(
            req,
            200,
            "text/markdown; charset=utf-8",
            chat.markdown(branches),
        );
    }
    false
}

fn open(url: &str) {
    #[cfg(target_os = "macos")]
    let r = Command::new("open").arg(url).spawn();
    #[cfg(target_os = "windows")]
    let r = Command::new("rundll32.exe")
        .args(["url.dll,FileProtocolHandler", url])
        .spawn();
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let r = Command::new("xdg-open").arg(url).spawn();
    if r.is_err() {
        eprintln!("Open the local URL printed above in your browser.");
    }
}

fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut port = 0u16;
    let mut launch = true;
    for arg in env::args().skip(1) {
        if arg == "--no-open" {
            launch = false;
        } else if let Some(n) = arg.strip_prefix("--port=") {
            port = n.parse()?;
        } else {
            return Err("Use --no-open or --port=PORT".into());
        }
    }
    let server = Server::http(("127.0.0.1", port))?;
    let authority = server.server_addr().to_ip().unwrap().to_string();
    let mut random = [0u8; 24];
    getrandom::fill(&mut random).map_err(|_| io::Error::other("No OS randomness"))?;
    let nonce: String = random.iter().map(|b| format!("{b:02x}")).collect();
    let url = format!("http://{authority}/");
    println!("ThreadPick {VERSION} | {url}");
    if launch {
        open(&url);
    }
    for req in server.incoming_requests() {
        if handle(req, &authority, &nonce) {
            break;
        }
    }
    Ok(())
}
