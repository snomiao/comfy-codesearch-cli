use percent_encoding::{utf8_percent_encode, AsciiSet, CONTROLS};
use serde_json::Value;
use std::{
    env,
    io::{self, Read, Write},
    process::{Command, Stdio},
};

#[allow(dead_code)]
#[rustfmt::skip]
mod js_fallback;

// encodeURIComponent leaves A-Z, a-z, digits, -_.!~*'() unescaped.
const QUERY: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'$')
    .add(b'%')
    .add(b'&')
    .add(b'+')
    .add(b',')
    .add(b'/')
    .add(b':')
    .add(b';')
    .add(b'<')
    .add(b'=')
    .add(b'>')
    .add(b'?')
    .add(b'@')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');

// Let yargs continue to handle its entire grammar. Take only the undisputed
// full-JSON form, with one query and at most one copy of each option.
fn full_query(args: &[String]) -> Option<String> {
    let args = args.strip_prefix(&[String::from("search")]).unwrap_or(args);
    let (query, flags) = args.split_first()?;
    if query.starts_with('-') || query.is_empty() || query == "help" {
        return None;
    }
    let mut count = None;
    let mut full = false;
    let mut json = false;
    let mut it = flags.iter();
    while let Some(flag) = it.next() {
        match flag.as_str() {
            "--full" if !full => full = true,
            "-f" | "--format" if !json && it.next()?.as_str() == "json" => json = true,
            "-c" | "--count" if count.is_none() => {
                let value = it.next()?;
                let parsed = value.parse::<u32>().ok()?;
                if parsed.to_string() != *value {
                    return None;
                }
                count = Some(parsed);
            }
            _ => return None,
        }
    }
    if !full || !json {
        return None;
    }
    Some(if query.contains("count:") {
        query.clone()
    } else {
        format!("count:{} {}", count.unwrap_or(30), query)
    })
}

// Most search records contain text, booleans and small integers. Delegate the
// exceptional JSON coercions to JSON.parse/stringify on the *same response*.
// No retry of a search that already reached the remote service is necessary.
fn simple_json(v: &Value) -> bool {
    match v {
        Value::Number(n) => n.as_i64().is_some_and(|i| {
            i.unsigned_abs() <= 9_007_199_254_740_991 && n.to_string() == i.to_string()
        }),
        Value::Array(a) => a.iter().all(simple_json),
        Value::Object(o) => o.iter().all(|(key, v)| {
            !(key
                .parse::<u32>()
                .is_ok_and(|n| n != u32::MAX && n.to_string() == *key))
                && simple_json(v)
        }),
        _ => true,
    }
}

fn js_render(body: &[u8]) -> Result<i32, String> {
    let root = js_fallback::package_root()
        .ok_or("Install the npm package to display this JSON response.")?;
    for runtime in ["bun", "node"] {
        let mut child = match Command::new(runtime)
            .arg(root.join("full-json.mjs"))
            .stdin(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.to_string()),
        };
        let written = child.stdin.take().expect("piped stdin").write_all(body);
        let status = child.wait().map_err(|e| e.to_string())?;
        written.map_err(|e| e.to_string())?;
        return Ok(status.code().unwrap_or(1));
    }
    Err("Install Node or Bun to display this JSON response.".into())
}

fn run(query: String) -> Result<i32, String> {
    let base = env::var("CS_SERVICE")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "https://comfy-codesearch.vercel.app".into());
    let url = format!(
        "{base}/api/search/code?query={}",
        utf8_percent_encode(&query, QUERY)
    );
    let res = match ureq::get(&url).call() {
        Ok(r) | Err(ureq::Error::Status(_, r)) => r,
        Err(_) => return Err("fetch failed".into()),
    };
    let status = res.status();
    let mut body = Vec::new();
    res.into_reader()
        .read_to_end(&mut body)
        .map_err(|e| e.to_string())?;
    if !(200..300).contains(&status) {
        return Err(format!(
            "API error {status}: {}",
            String::from_utf8_lossy(&body)
        ));
    }
    let text = String::from_utf8_lossy(&body);
    if let Ok(data) = serde_json::from_str::<Value>(text.strip_prefix('\u{feff}').unwrap_or(&text))
    {
        let result = data.pointer("/data/search/results/results");
        match result {
            None | Some(Value::Null) => {
                print!("[]");
                return Ok(0);
            }
            Some(v) if simple_json(v) => {
                serde_json::to_writer(io::stdout().lock(), v).map_err(|e| e.to_string())?;
                return Ok(0);
            }
            _ => {}
        }
    }
    js_render(&body)
}

fn needs_runtime_configuration() -> bool {
    // The existing runtime owns proxy, custom CA, dotenv and Bun preload
    // behavior. Choose that path before opening any network connection.
    let tls_option = ["NODE_TLS_REJECT_UNAUTHORIZED", "NODE_USE_SYSTEM_CA"]
        .iter()
        .any(|name| env::var_os(name).is_some());
    let custom_transport = [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE",
        "BUN_OPTIONS",
        "NODE_OPTIONS",
    ]
    .iter()
    .any(|name| env::var_os(name).is_some_and(|v| !v.is_empty()));
    let mode = env::var("NODE_ENV")
        .ok()
        .filter(|v| matches!(v.as_str(), "production" | "test" | "development"))
        .unwrap_or_else(|| "development".into());
    let project_config = [".env", ".env.local", "bunfig.toml", &format!(".env.{mode}")]
        .iter()
        .any(|name| std::path::Path::new(name).exists());
    let user_config = env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .is_some_and(|dir| std::path::PathBuf::from(dir).join(".bunfig.toml").exists());
    tls_option || custom_transport || project_config || user_config
}

fn main() {
    let args: Option<Vec<_>> = env::args_os()
        .skip(1)
        .map(|v| v.into_string().ok())
        .collect();
    let Some(query) = args
        .as_deref()
        .and_then(full_query)
        .filter(|_| !needs_runtime_configuration())
    else {
        js_fallback::run("dist/cli.mjs");
    };
    match run(query) {
        Ok(code) => std::process::exit(code),
        Err(e) => {
            eprintln!("Error: {e}");
            std::process::exit(1);
        }
    }
}
