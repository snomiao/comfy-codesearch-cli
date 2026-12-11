import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  CS_SERVICE: `http://127.0.0.1:${server.address().port}`,
  COMFY_CODESEARCH_PACKAGE_ROOT: root,
  RUSTIFY_HANDBACK_TRACE: "1",
  NO_COLOR: "1",
};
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
  console.log(
    "PASS Rust/TypeScript status, stdout, stderr, exact request URLs and dispatch for six fixture queries",
  );
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(home, { recursive: true, force: true });
}
