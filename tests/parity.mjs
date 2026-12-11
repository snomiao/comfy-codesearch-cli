import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "comfy-search-"));
const binary = join(
  process.env.RUSTIFY_BIN_DIR ?? join(root, "rs/target/debug"),
  process.platform === "win32" ? "comfy-codesearch.exe" : "comfy-codesearch",
);
const hits = [];
const rows = [
  {
    repository: { name: "fixture" },
    file: { path: "example.py" },
    lineMatches: [{ lineNumber: 3, preview: "text" }],
    nested: true,
  },
];
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const query = url.searchParams.get("query");
  hits.push(req.url);
  if (query.includes("busy")) {
    res.writeHead(429);
    res.end("slow down");
    return;
  }
  if (query.includes("empty")) {
    res.end("{}");
    return;
  }
  const results = query.includes("numbers")
    ? [{ score: 1e-7, large: 9007199254740992, 2: "two", 1: "one" }]
    : rows;
  res.end(
    JSON.stringify({
      data: { search: { results: { results, matchCount: 1 } } },
    }),
  );
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
// The npm registry `upgrade` asks: `latest` is 9.9.9, any other version is itself.
const asked = [];
const registry = createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  asked.push(pathname);
  const version = /^\/comfy-codesearch\/([^/]+)$/.exec(pathname)?.[1];
  res.writeHead(version ? 200 : 404, { "content-type": "application/json" });
  res.end(version ? JSON.stringify({ version: version === "latest" ? "9.9.9" : decodeURIComponent(version) }) : "{}");
});
registry.listen(0, "127.0.0.1");
await once(registry, "listening");
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  XDG_CACHE_HOME: join(home, "cache"),
  LOCALAPPDATA: join(home, "cache"),
  npm_config_registry: `http://127.0.0.1:${registry.address().port}/`,
  CS_SERVICE: `http://127.0.0.1:${server.address().port}`,
  COMFY_CODESEARCH_PACKAGE_ROOT: root,
  RUSTIFY_HANDBACK_TRACE: "1",
  NO_COLOR: "1",
};
delete env.NPM_CONFIG_REGISTRY;
// The fixture is a direct loopback service with no external proxy or CA.
for (const key of [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "NODE_USE_SYSTEM_CA",
  "SSL_CERT_FILE",
  "BUN_OPTIONS",
  "NODE_OPTIONS",
])
  delete env[key];
async function execute(command, args, overrides = {}) {
  const child = spawn(command, args, { env: { ...env, ...overrides }, cwd: home });
  const stdout = [],
    stderr = [];
  child.stdout.on("data", (data) => stdout.push(data));
  child.stderr.on("data", (data) => stderr.push(data));
  const [status] = await once(child, "close");
  return {
    status,
    stdout: Buffer.concat(stdout).toString(),
    stderr: Buffer.concat(stderr).toString(),
  };
}
try {
  const cases = [
    ["search", "widgets", "--full", "-f", "json"],
    ["count:42 Café #()/&", "--format", "json", "--full"],
    ["search", "empty", "-c", "8", "--full", "--format", "json"],
    ["search", "numbers", "--full", "-f", "json"],
    ["search", "busy", "--full", "-f", "json"],
    ["widgets", "-f", "yaml"],
  ];
  for (const args of cases) {
    const start = hits.length;
    const expected = await execute("bun", [join(root, "cli.ts"), ...args]);
    const actual = await execute(binary, args);
    const handback = actual.stderr.includes(
      "rustify: handed back to the JavaScript",
    );
    actual.stderr = actual.stderr.replace(
      "rustify: handed back to the JavaScript\n",
      "",
    );
    assert.deepEqual(actual, expected, args.join(" "));
    assert.equal(handback, args.includes("yaml"), args.join(" "));
    assert.equal(hits.length, start + 2, "one request per implementation");
    assert.equal(hits[start + 1], hits[start]);
  }
  for (const [key, value] of [
    ["NODE_TLS_REJECT_UNAUTHORIZED", "0"],
    ["NODE_USE_SYSTEM_CA", "1"],
    ["NODE_TLS_REJECT_UNAUTHORIZED", ""],
  ]) {
    const start = hits.length;
    const actual = await execute(binary, ["search", "widgets", "--full", "-f", "json"], { [key]: value });
    assert.equal(actual.status, 0);
    assert.deepEqual(JSON.parse(actual.stdout), rows);
    assert.match(actual.stderr, /rustify: handed back to the JavaScript/);
    assert.equal(hits.length, start + 1);
  }
  // `upgrade` is the upgrade command only when nothing but its own options
  // follow it. Any other line that starts with `upgrade` stays a search in
  // both halves, as before, and asks no registry.
  // [arguments, whether the binary hands the search back]
  for (const [args, handsBack] of [
    [["upgrade", "path"], true],
    [["upgrade", "--full", "--format", "json"], false],
    [["UPGRADE", "--full", "-f", "json", "-c", "8"], false],
    [["upgrade", "--check", "-f", "yaml"], true],
    [["search", "upgrade"], true],
    [["search", "upgrade", "--check"], true],
  ]) {
    const start = hits.length;
    const expected = await execute("bun", [join(root, "cli.ts"), ...args]);
    const actual = await execute(binary, args);
    const handback = actual.stderr.includes(
      "rustify: handed back to the JavaScript",
    );
    actual.stderr = actual.stderr.replace(
      "rustify: handed back to the JavaScript\n",
      "",
    );
    assert.deepEqual(actual, expected, args.join(" "));
    assert.equal(expected.status, 0, args.join(" "));
    assert.equal(handback, handsBack, args.join(" "));
    assert.equal(hits.length, start + 2, "one request per implementation");
    assert.equal(hits[start + 1], hits[start]);
    assert.deepEqual(asked, [], `no registry for ${args.join(" ")}`);
  }
  // Both halves run updates.mjs's `upgrade`: they ask the registry and not
  // the search service, and leave this checkout alone. Each says its own
  // version, the JavaScript package.json's and the binary the one it was built
  // with, which a release build stamps into the binary and not into this
  // checkout; so it is put aside here, and tests/updates.test.mjs holds each
  // half to its own.
  const unversioned = ({ status, stdout, stderr }, paths) => ({
    status,
    stdout: stdout.replace(/\(this is [^)]*\)/g, "(this is <version>)"),
    stderr,
    paths: paths.map((path) =>
      path.replace(/^\/comfy-codesearch\/(?!latest$).+$/, "/comfy-codesearch/<version>"),
    ),
  });
  const checkout = /^comfy-codesearch upgrade: this copy is a checkout, not a global install, so I leave it alone\./;
  for (const [args, status, says] of [
    [["upgrade", "--check"], 0, /^comfy-codesearch 9\.9\.9 is available \(this is <version>\)\.\nUpdate it where it was installed \(a checkout\)\.\n$/],
    [["UPGRADE", "--to", "1.2.3", "--check"], 0, /^comfy-codesearch 9\.9\.9 is available/],
    [["upgrade", "--help"], 0, /^usage: comfy-codesearch upgrade \[--check\]/],
    [["--", "upgrade", "-h"], 0, /^usage: comfy-codesearch upgrade \[--check\]/],
    [["upgrade"], 1, checkout],
    [["upgrade", "--to=next"], 1, checkout],
    [["upgrade", "--to"], 2, /^comfy-codesearch upgrade: --to takes a version or a dist-tag/],
  ]) {
    const start = hits.length;
    const expected = unversioned(
      await execute("bun", [join(root, "cli.ts"), ...args]),
      asked.splice(0),
    );
    const actual = unversioned(await execute(binary, args), asked.splice(0));
    assert.deepEqual(actual, expected, args.join(" "));
    assert.equal(expected.status, status, args.join(" "));
    assert.match(expected.stdout + expected.stderr, says, args.join(" "));
    assert.equal(hits.length, start, `no search for ${args.join(" ")}`);
  }
  console.log(
    "PASS Rust/TypeScript status, stdout, stderr, exact request URLs and dispatch for six fixture queries, and which lines are `upgrade`",
  );
} finally {
  server.closeAllConnections();
  server.close();
  registry.closeAllConnections();
  registry.close();
  rmSync(home, { recursive: true, force: true });
}

// The update check and `upgrade` against a registry of their own, in both
// halves.
const updates = spawnSync(
  process.execPath,
  ["--test", join(root, "tests/updates.test.mjs")],
  { stdio: "inherit" },
);
assert.equal(updates.status, 0, "tests/updates.test.mjs");
