use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

fn split_scheme(url: &str) -> Option<(&str, &str)> {
  let idx = url.find(':')?;
  let scheme = &url[..idx];
  if scheme.is_empty()
    || !scheme
      .chars()
      .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
  {
    return None;
  }
  Some((scheme, &url[idx + 1..]))
}

struct ParsedHttpUrl<'a> {
  host: &'a str,
  port: Option<u16>,
  path: &'a str,
  query: Option<&'a str>,
}

fn parse_http_url(url: &str) -> Option<ParsedHttpUrl<'_>> {
  let (scheme, rest) = split_scheme(url)?;
  if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
    return None;
  }
  let after_slashes = rest.strip_prefix("//")?;
  let authority_end = after_slashes
    .find(['/', '?', '#'])
    .unwrap_or(after_slashes.len());
  let authority = &after_slashes[..authority_end];
  if authority.is_empty() {
    return None;
  }
  // Reject embedded userinfo (e.g., http://127.0.0.1@evil.com)
  if authority.contains('@') {
    return None;
  }

  let (host, port) = if let Some(bracket_end) = authority.strip_prefix('[').and_then(|s| s.find(']')) {
    let host_end = bracket_end + 2;
    let host = &authority[..host_end];
    let rem = &authority[host_end..];
    if rem.is_empty() {
      (host, None)
    } else {
      let p_str = rem.strip_prefix(':')?;
      let p = p_str.parse::<u16>().ok()?;
      (host, Some(p))
    }
  } else if let Some(colon) = authority.rfind(':') {
    let host = &authority[..colon];
    let p_str = &authority[colon + 1..];
    if host.is_empty() || p_str.is_empty() {
      return None;
    }
    let p = p_str.parse::<u16>().ok()?;
    (host, Some(p))
  } else {
    (authority, None)
  };

  let remainder = &after_slashes[authority_end..];
  let without_frag = remainder.split('#').next().unwrap_or("");
  let (path, query) = match without_frag.split_once('?') {
    Some((p, q)) => (if p.is_empty() { "/" } else { p }, Some(q)),
    None => (
      if without_frag.is_empty() {
        "/"
      } else {
        without_frag
      },
      None,
    ),
  };

  Some(ParsedHttpUrl {
    host,
    port,
    path,
    query,
  })
}

fn parse_legacy_ipv4_part(part: &str) -> Option<u32> {
  if part.is_empty() {
    return None;
  }
  if let Some(hex) = part.strip_prefix("0x").or_else(|| part.strip_prefix("0X")) {
    if hex.is_empty() {
      return None;
    }
    u32::from_str_radix(hex, 16).ok()
  } else if part.starts_with('0') && part.len() > 1 {
    u32::from_str_radix(&part[1..], 8).ok()
  } else {
    part.parse::<u32>().ok()
  }
}

fn parse_legacy_ipv4(host: &str) -> Option<std::net::Ipv4Addr> {
  let parts: Vec<&str> = host.split('.').collect();
  if parts.is_empty() || parts.len() > 4 {
    return None;
  }
  let mut nums = Vec::with_capacity(parts.len());
  for p in parts {
    nums.push(parse_legacy_ipv4_part(p)?);
  }
  let combined = match nums.as_slice() {
    [a] => *a,
    [a, b] if *a <= 0xff && *b <= 0x00ff_ffff => (a << 24) | b,
    [a, b, c] if *a <= 0xff && *b <= 0xff && *c <= 0xffff => (a << 24) | (b << 16) | c,
    [a, b, c, d] if *a <= 0xff && *b <= 0xff && *c <= 0xff && *d <= 0xff => {
      (a << 24) | (b << 16) | (c << 8) | d
    }
    _ => return None,
  };
  Some(std::net::Ipv4Addr::from(combined))
}

fn is_loopback_host(host: &str) -> bool {
  let lower = host.trim().to_ascii_lowercase();
  let inner = lower
    .strip_prefix('[')
    .and_then(|s| s.strip_suffix(']'))
    .unwrap_or(&lower);
  let trimmed = inner.trim_end_matches('.');
  if trimmed == "localhost" || trimmed.ends_with(".localhost") {
    return true;
  }
  if let Ok(ip) = inner.parse::<std::net::IpAddr>() {
    return match ip {
      std::net::IpAddr::V4(v4) => v4.is_loopback() || v4.is_unspecified(),
      std::net::IpAddr::V6(v6) => {
        if v6.is_loopback() || v6.is_unspecified() {
          return true;
        }
        let segs = v6.segments();
        if matches!(segs, [0, 0, 0, 0, 0, 0xffff | 0, _, _]) {
          let v4 = std::net::Ipv4Addr::from((u32::from(segs[6]) << 16) | u32::from(segs[7]));
          return v4.is_loopback() || v4.is_unspecified();
        }
        false
      }
    };
  }
  parse_legacy_ipv4(inner).is_some_and(|v4| v4.is_loopback() || v4.is_unspecified())
}

pub fn is_local_app_url(url_str: &str, sidecar_port: u16) -> bool {
  let trimmed = url_str.trim();
  if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
    return false;
  }
  let Some((scheme, rest)) = split_scheme(trimmed) else {
    return false;
  };
  if scheme.eq_ignore_ascii_case("tauri") {
    return true;
  }
  if scheme.eq_ignore_ascii_case("about") {
    return rest.eq_ignore_ascii_case("blank");
  }
  if scheme.eq_ignore_ascii_case("blob") {
    return is_local_app_url(rest, sidecar_port);
  }
  if let Some(parsed) = parse_http_url(trimmed) {
    if parsed.host.eq_ignore_ascii_case("tauri.localhost") {
      return true;
    }
    if matches!(
      parsed.host.to_ascii_lowercase().as_str(),
      "127.0.0.1" | "localhost" | "[::1]"
    ) {
      return sidecar_port > 0 && parsed.port == Some(sidecar_port);
    }
  }
  false
}

pub fn is_audit_report_url(url_str: &str, sidecar_port: u16) -> bool {
  if !is_local_app_url(url_str, sidecar_port) {
    return false;
  }
  let Some(parsed) = parse_http_url(url_str.trim()) else {
    return false;
  };
  parsed
    .path
    .strip_prefix("/api/audit/")
    .and_then(|rest| rest.strip_suffix("/report.html"))
    .is_some_and(|id| {
      !id.is_empty()
        && id
          .chars()
          .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    })
}

fn query_contains_token_param(query: &str) -> bool {
  query.split('&').any(|pair| {
    let key = pair.split('=').next().unwrap_or("");
    key.eq_ignore_ascii_case("token")
  })
}

pub fn is_allowed_external_url(url_str: &str) -> bool {
  let trimmed = url_str.trim();
  if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
    return false;
  }
  let Some((scheme, rest)) = split_scheme(trimmed) else {
    return false;
  };
  if scheme.eq_ignore_ascii_case("mailto") {
    return !rest.is_empty() && rest.contains('@');
  }
  if let Some(parsed) = parse_http_url(trimmed) {
    if parsed.host.is_empty()
      || is_loopback_host(parsed.host)
      || parsed.host.eq_ignore_ascii_case("tauri.localhost")
    {
      return false;
    }
    if parsed.query.is_some_and(query_contains_token_param) {
      return false;
    }
    return true;
  }
  false
}

/// Reads JSON from the engine on this machine. `None` unless it answers 200 in time.
fn get_json(port: u16, path: &str, token: &str, wait: Duration) -> Option<serde_json::Value> {
  let addr = SocketAddr::from(([127, 0, 0, 1], port));
  let mut stream = TcpStream::connect_timeout(&addr, wait).ok()?;
  stream.set_read_timeout(Some(wait)).ok()?;
  stream.set_write_timeout(Some(wait)).ok()?;
  let auth = if token.is_empty() {
    String::new()
  } else {
    format!("Authorization: Bearer {token}\r\n")
  };
  let request =
    format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n{auth}Connection: close\r\n\r\n");
  stream.write_all(request.as_bytes()).ok()?;
  let mut buf = Vec::with_capacity(512);
  let mut chunk = [0u8; 512];
  while buf.len() < 4096 {
    match stream.read(&mut chunk) {
      Ok(0) | Err(_) => break,
      Ok(n) => buf.extend_from_slice(&chunk[..n]),
    }
  }
  let resp = String::from_utf8_lossy(&buf);
  if !resp.starts_with("HTTP/1.1 200") && !resp.starts_with("HTTP/1.0 200") {
    return None;
  }
  let (_, body) = resp.split_once("\r\n\r\n")?;
  // The body may be chunked, so parse from the first to the last brace.
  let (start, end) = (body.find('{')?, body.rfind('}')?);
  serde_json::from_str(body.get(start..=end)?).ok()
}

/// True only when the engine this shell started answers: `instance` is the SHA-256 of the nonce
/// passed to that engine, so another process that took the port cannot produce it.
pub fn probe_health(port: u16, instance: &str) -> bool {
  get_json(port, "/api/health", "", Duration::from_millis(250))
    .is_some_and(|v| v["ok"] == true && v["instance"] == instance)
}

/// How many changes the engine is writing now. `None` when it does not say.
pub fn running_changes(port: u16, token: &str) -> Option<u64> {
  get_json(port, "/api/running", token, Duration::from_secs(2))?["changes"].as_u64()
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::net::TcpListener;

  #[test]
  fn classifies_local_app_and_audit_urls_strictly() {
    assert!(is_local_app_url("http://127.0.0.1:17420/?token=abc", 17420));
    assert!(is_local_app_url("http://localhost:17420/api/state", 17420));
    assert!(is_local_app_url("http://[::1]:17420/", 17420));
    assert!(is_local_app_url("tauri://localhost/index.html", 17420));
    assert!(is_local_app_url("about:blank", 17420));
    assert!(is_local_app_url(
      "blob:http://127.0.0.1:17420/1234-5678",
      17420
    ));

    // Wrong port or spoofed host rejected
    assert!(!is_local_app_url("http://127.0.0.1:9999/", 17420));
    assert!(!is_local_app_url("http://127.0.0.1@evil.com:17420/", 17420));
    assert!(!is_local_app_url("https://github.com/hxddh", 17420));

    // Exact audit report path check
    assert!(is_audit_report_url(
      "http://127.0.0.1:17420/api/audit/0a1b2c3d4e5f6071/report.html",
      17420
    ));
    assert!(is_audit_report_url(
      "http://127.0.0.1:17420/api/audit/demo/report.html",
      17420
    ));
    for path in ["report.html", "/report.html", "a/b/report.html", "../report.html", "a%2Fb/report.html"] {
      assert!(!is_audit_report_url(
        &format!("http://127.0.0.1:17420/api/audit/{path}"),
        17420
      ));
    }
    assert!(!is_audit_report_url(
      "http://127.0.0.1:17420/api/audit/demo/report.html.evil",
      17420
    ));
    assert!(!is_audit_report_url(
      "https://evil.example/api/audit/demo/report.html",
      17420
    ));
  }

  #[test]
  fn validates_external_urls_and_blocks_token_leaks() {
    assert!(is_allowed_external_url(
      "https://github.com/hxddh/storage-agent-workbench/releases"
    ));
    assert!(is_allowed_external_url("http://example.com/docs"));
    assert!(is_allowed_external_url("mailto:ops@example.com"));

    // Dangerous schemes and token leaks blocked
    assert!(!is_allowed_external_url("file:///etc/passwd"));
    assert!(!is_allowed_external_url("javascript:alert(1)"));
    assert!(!is_allowed_external_url("data:text/html,<h1>hi</h1>"));
    assert!(!is_allowed_external_url(
      "http://127.0.0.1:17420/?token=sa_secret"
    ));
    assert!(!is_allowed_external_url(
      "https://evil.example/?foo=1&token=sa_secret"
    ));
    assert!(!is_allowed_external_url("https://evil.example/\r\ncalc"));
    // IPv6, IPv4-mapped IPv6, *.localhost, and legacy IPv4 loopback forms blocked
    assert!(!is_allowed_external_url("http://[::ffff:127.0.0.1]:17420/"));
    assert!(!is_allowed_external_url("http://[0:0:0:0:0:0:0:1]:17420/"));
    assert!(!is_allowed_external_url("http://[::]:17420/"));
    assert!(!is_allowed_external_url("http://sub.localhost:17420/"));
    assert!(!is_allowed_external_url("http://2130706433/"));
    assert!(!is_allowed_external_url("http://0x7f000001/"));
    assert!(!is_allowed_external_url("http://0177.0.0.1/"));
    assert!(!is_allowed_external_url("http://127.1/"));
  }

  fn serve_once(response: &'static str) -> (u16, std::thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = std::thread::spawn(move || {
      if let Ok((mut stream, _)) = listener.accept() {
        let mut req = [0u8; 256];
        let _ = stream.read(&mut req);
        let _ = stream.write_all(response.as_bytes());
      }
    });
    (port, handle)
  }

  #[test]
  fn health_probe_requires_ok_status_and_our_instance() {
    let cases = [
      ("HTTP/1.1 200 OK\r\n\r\n{\"ok\":true,\"instance\":\"abc\"}", true),
      (
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1e\r\n{\"ok\":true,\"instance\":\"abc\"}\r\n0\r\n\r\n",
        true,
      ),
      // A healthy answer from some other process
      ("HTTP/1.1 200 OK\r\n\r\n{\"ok\":true}", false),
      ("HTTP/1.1 200 OK\r\n\r\n{\"ok\":true,\"instance\":\"other\"}", false),
      ("HTTP/1.1 200 OK\r\n\r\n{\"ok\":false,\"instance\":\"abc\"}", false),
      ("HTTP/1.1 503 Unavailable\r\n\r\n{\"ok\":true,\"instance\":\"abc\"}", false),
      ("HTTP/1.1 200 OK\r\n\r\nabc", false),
    ];
    for (response, expected) in cases {
      let (port, handle) = serve_once(response);
      assert_eq!(probe_health(port, "abc"), expected, "{response}");
      handle.join().unwrap();
    }
  }
  #[test]
  fn asks_the_engine_how_many_changes_run() {
    let cases = [
      ("HTTP/1.1 200 OK\r\n\r\n{\"changes\":2}", Some(2)),
      ("HTTP/1.1 200 OK\r\n\r\n{\"changes\":0}", Some(0)),
      ("HTTP/1.1 200 OK\r\n\r\n}{", None),
      ("HTTP/1.1 401 Unauthorized\r\n\r\n{\"error\":\"Unauthorized\"}", None),
    ];
    for (response, expected) in cases {
      let (port, handle) = serve_once(response);
      assert_eq!(running_changes(port, "sa_x"), expected, "{response}");
      handle.join().unwrap();
    }
  }
}
