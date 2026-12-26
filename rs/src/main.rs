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
// Update notices and `comfy-codesearch upgrade` (README "Updates"). Unused
// here: its `poll` and the `version_on_disk` it reads, for long-running
// processes, which this command has none of; `remember_environment` and
// `mark`, for a binary that loads `.env` files, which this one leaves to the
// JavaScript; and `TEMPLATE`, which names the template version the file was
// copied from.
#[allow(dead_code)]
#[rustfmt::skip]
mod update_check;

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

/// The arguments of `upgrade` when the command line is `upgrade` (after a
/// leading `--`, as `update_check::is_upgrade` reads it) followed only by
/// upgrade's own options, as updates.mjs reads them: `--check`, `--to <v>`,
/// `--to=<v>`, `--help` and `-h`. None for every other line, which stays a
/// search: `upgrade path` and `upgrade --format json` search as before, and so
/// does `search upgrade`. cli.ts has the same rule.
fn upgrade_args(args: &[String]) -> Option<&[String]> {
    if !update_check::is_upgrade(args) {
        return None;
    }
    let rest = &args[if args[0] == "--" { 2 } else { 1 }..];
    let mut it = rest.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--to" => {
                it.next();
            }
            "--check" | "--help" | "-h" => {}
            arg if arg.starts_with("--to=") => {}
            _ => return None,
        }
    }
    Some(rest)
}

fn main() {
    let config = update_check::Config {
        tool: "comfy-codesearch",
        package: "comfy-codesearch",
        // Cargo.toml's version, which the release build stamps with the
        // version it publishes (rust-npm-release.yml's `version` input).
        current: env!("CARGO_PKG_VERSION"),
        // Absolute, since the check and `upgrade` start in the cache directory.
        root: js_fallback::package_root().map(|root| std::path::absolute(&root).unwrap_or(root)),
        level: update_check::Level::Notify,
        interval: update_check::DAY,
    };
    // `upgrade` is updates.mjs's, run with node or bun, as in cli.ts. The
    // words are read as text, as the JavaScript reads them: one that is not
    // UTF-8 can only be the value of `--to`, which updates.mjs turns down.
    let words: Vec<String> = env::args_os()
        .skip(1)
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    if let Some(rest) = upgrade_args(&words) {
        std::process::exit(update_check::upgrade(&config, rest));
    }
    // Before anything runs: starts the day's update check in the background
    // when it is due, and keeps the notice for after the output. A command
    // handed back gets the notice from cli.ts instead.
    let updates = update_check::start(&config);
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
    let code = match run(query) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("Error: {e}");
            1
        }
    };
    // The search's output, which may not end in a line break and so still be
    // buffered, then the notice, if any, on stderr.
    let _ = io::stdout().flush();
    updates.finish();
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::upgrade_args;

    fn words(list: &[&str]) -> Vec<String> {
        list.iter().map(|word| word.to_string()).collect()
    }

    #[test]
    fn upgrade_takes_only_its_own_options_and_the_rest_searches() {
        let upgrades: [(&[&str], &[&str]); 9] = [
            (&["upgrade"], &[]),
            (&["upgrade", "--check"], &["--check"]),
            (&["UPGRADE", "--check"], &["--check"]),
            (&["--", "upgrade", "-h"], &["-h"]),
            (&["upgrade", "--help"], &["--help"]),
            (
                &["upgrade", "--to", "1.2.3", "--check"],
                &["--to", "1.2.3", "--check"],
            ),
            (&["upgrade", "--to=next"], &["--to=next"]),
            // updates.mjs answers these: a version or a dist-tag, or exit 2.
            (&["upgrade", "--to", "path"], &["--to", "path"]),
            (&["upgrade", "--to"], &["--to"]),
        ];
        for (line, rest) in upgrades {
            let (line, rest) = (words(line), words(rest));
            assert_eq!(upgrade_args(&line), Some(&rest[..]), "{line:?}");
        }
        let searches: [&[&str]; 9] = [
            &["search", "upgrade"],
            &["upgrade", "path"],
            &["upgrade", "--full", "--format", "json"],
            &["upgrade", "--check", "-c", "5"],
            &["upgrade", "--check=true"],
            &["upgrade", "--", "--check"],
            &["--", "--", "upgrade"],
            &["upgrades"],
            &[],
        ];
        for line in searches {
            assert_eq!(upgrade_args(&words(line)), None, "{line:?}");
        }
    }
}
