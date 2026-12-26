// The update check and `comfy-codesearch upgrade` (updates.mjs, rs/src/update_check.rs; README
// "Updates") in both halves: the JavaScript entry as `npm run build` makes it (dist/cli.mjs, run
// with node), and the native binary ($RUSTIFY_BIN_DIR, else rs/target/debug). Each test has a
// registry of its own on 127.0.0.1, whose `latest` is 9.9.9 and whose every other version is
// itself, the search service beside it, and a home and cache directory of its own. Nothing is set
// that turns updates off: CI, GITHUB_ACTIONS, NODE_ENV and the like are taken out.
//
// tests/parity.mjs runs this file. On its own: npm run build && node --test tests/updates.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readState, stateFile } from "../updates.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const binary = join(
  process.env.RUSTIFY_BIN_DIR ?? join(root, "rs/target/debug"),
  process.platform === "win32" ? "comfy-codesearch.exe" : "comfy-codesearch",
);
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const cargoVersion = /^version = "(.+)"$/m.exec(readFileSync(join(root, "rs/Cargo.toml"), "utf8"))[1];
assert.ok(existsSync(join(root, "dist/cli.mjs")), "dist/cli.mjs is missing: npm run build");

const rows = [{ repository: { name: "fixture" }, file: { path: "example.py" }, lineMatches: [{ lineNumber: 3, preview: "text" }] }];
const TEXT = "# 1 result\nfixture:example.py\n  3: text\n";
const USAGE = `usage: comfy-codesearch upgrade [--check] [--to <version or dist-tag>]
  Installs the latest comfy-codesearch (or --to that one) with the package manager that installed this copy.
  --check only says whether there is a newer version.
`;

/** The registry and the search service, and what each was asked. */
async function services() {
  const asked = [];
  const searched = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/search/code") {
      searched.push(url.searchParams.get("query"));
      res.end(JSON.stringify({ data: { search: { results: { results: rows, matchCount: 1 } } } }));
      return;
    }
    asked.push(url.pathname);
    const v = /^\/comfy-codesearch\/([^/]+)$/.exec(url.pathname)?.[1];
    res.writeHead(v ? 200 : 404, { "content-type": "application/json" });
    res.end(v ? JSON.stringify({ name: "comfy-codesearch", version: v === "latest" ? "9.9.9" : decodeURIComponent(v) }) : "{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { base: `http://127.0.0.1:${server.address().port}`, asked, searched, close };
}

// What turns updates off (updates.mjs `level`), and what makes the binary hand
// a search back to the JavaScript (rs/src/main.rs `needs_runtime_configuration`).
const OFF = /^(CI|CONTINUOUS_INTEGRATION|GITHUB_ACTIONS|GITLAB_CI|BUILDKITE|TF_BUILD|JENKINS_URL|NODE_ENV|NO_UPDATE_NOTIFIER|SUDO_USER|COMFY_CODESEARCH_.+|RUSTIFY_HANDBACK_TRACE)$/i;
const STEERS = /^(NPM_CONFIG_.+|NPM_COMMAND|NPM_EXECPATH|BUN_CONFIG_.+|BUN_INSTALL.*|UPDATES_ENV|HTTPS?_PROXY|ALL_PROXY|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|NODE_USE_SYSTEM_CA|SSL_CERT_FILE|BUN_OPTIONS|NODE_OPTIONS)$/i;

/** A user's shell with nothing that turns updates off, and the test's home, cache, registry and search service. */
function shell(dir, svc, extra = {}) {
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const own = { HOME: home, USERPROFILE: home, XDG_CACHE_HOME: join(dir, "cache"), LOCALAPPDATA: join(dir, "cache"), npm_config_registry: `${svc.base}/`, CS_SERVICE: svc.base, ...extra };
  const taken = new Set(Object.keys(own).map((name) => name.toUpperCase()));
  const kept = Object.entries(process.env).filter(([name, value]) => value !== undefined && !taken.has(name.toUpperCase()) && !OFF.test(name) && !STEERS.test(name));
  return { ...Object.fromEntries(kept), ...own };
}

/** Runs a command, in the test's home unless `cwd` says otherwise: its exit status and what it printed. */
async function run(command, args, env, cwd = env.HOME) {
  const child = spawn(command, args, { cwd, env });
  const stdout = [];
  const stderr = [];
  child.stdout.on("data", (data) => stdout.push(data));
  child.stderr.on("data", (data) => stderr.push(data));
  const [status] = await once(child, "close");
  return { status, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
}

// A terminal for stdout and stderr: a pseudo-terminal from python3, so not on Windows.
const PTY = `
import os, subprocess, sys
master, slave = os.openpty()
child = subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL, stdout=slave, stderr=slave)
os.close(slave)
shown = b""
while True:
    try:
        chunk = os.read(master, 65536)
    except OSError:
        break
    if not chunk:
        break
    shown += chunk
sys.stdout.buffer.write(shown)
sys.exit(child.wait())
`;
const terminals = process.platform !== "win32" && spawnSync("python3", ["--version"]).status === 0;

/** Runs a command with its stdout and stderr on one terminal: its exit status and what the terminal shows. */
async function onTerminal(command, args, env) {
  const { status, stdout } = await run("python3", ["-I", "-c", PTY, command, ...args], env);
  return { status, shown: stdout.replace(/\r\n/g, "\n") };
}

/** The two halves: the command, arguments and environment that run each for the package at `pkg`. */
const halves = {
  javascript: (pkg, args, env) => [process.execPath, [join(pkg, "dist", "cli.mjs"), ...args], env],
  binary: (pkg, args, env) => [binary, args, { ...env, COMFY_CODESEARCH_PACKAGE_ROOT: pkg }],
};
const start = (half, pkg, args, env) => run(...halves[half](pkg, args, env));

/** The package as it is installed, at `dir`: what the check and the commands use of it. */
function install(dir) {
  mkdirSync(join(dir, "dist"), { recursive: true });
  for (const file of ["package.json", "updates.mjs", "full-json.mjs", "dist/cli.mjs"]) cpSync(join(root, file), join(dir, file));
  cpSync(join(root, "node_modules"), join(dir, "node_modules"), { recursive: true });
  return dir;
}

function scratch() {
  return realpathSync(mkdtempSync(join(tmpdir(), "comfy-codesearch-updates-")));
}

function remove(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

/** The files the update check keeps in the test's cache directory: each copy's state, and its install lock. */
function stateFiles(dir) {
  const cache = join(dir, "cache", "comfy-codesearch");
  return existsSync(cache) ? readdirSync(cache).filter((name) => name.startsWith("update-check")) : [];
}

/** The state of the copy at `pkg`. */
function state(dir, pkg) {
  const cache = join(dir, "cache");
  return readState(stateFile("comfy-codesearch", { XDG_CACHE_HOME: cache, LOCALAPPDATA: cache }, process.platform, pkg));
}

async function until(done, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (done()) return true;
  return done();
}

test("upgrade --check says that 9.9.9 is available, in either half", async () => {
  const dir = scratch();
  const svc = await services();
  try {
    const env = shell(dir, svc);
    const js = await start("javascript", root, ["upgrade", "--check"], env);
    assert.deepEqual(js, { status: 0, stdout: `comfy-codesearch 9.9.9 is available (this is ${version}).\nUpdate it where it was installed (a checkout).\n`, stderr: "" });
    assert.deepEqual(svc.asked.splice(0), ["/comfy-codesearch/latest", `/comfy-codesearch/${version}`]);

    const native = await start("binary", root, ["upgrade", "--check"], env);
    // The binary says the version it was built with, Cargo.toml's, which a
    // release build stamps with the version it publishes (and leaves this
    // checkout's alone): there it says, and asks about, that one.
    const [latest, own, ...more] = svc.asked.splice(0);
    assert.deepEqual([latest, more], ["/comfy-codesearch/latest", []]);
    const built = decodeURIComponent(own?.slice("/comfy-codesearch/".length) ?? "");
    if (!process.env.RUSTIFY_BIN_DIR || process.env.GITHUB_EVENT_NAME === "pull_request") assert.equal(built, cargoVersion);
    assert.deepEqual(native, { status: 0, stdout: `comfy-codesearch 9.9.9 is available (this is ${built}).\nUpdate it where it was installed (a checkout).\n`, stderr: "" });
    assert.deepEqual(svc.searched, []);
  } finally {
    svc.close();
    remove(dir);
  }
});

test("with CI set nothing is asked, written or printed; without it a run starts the day's check", async (t) => {
  // A search the JavaScript answers, one the binary answers itself, and one
  // it hands back to the JavaScript, which then starts no second check.
  for (const [half, args, prints] of [
    ["javascript", ["widgets"], TEXT],
    ["binary", ["search", "widgets", "--full", "-f", "json"], JSON.stringify(rows)],
    ["binary", ["widgets"], TEXT],
  ]) {
    await t.test(`${half}: ${args.join(" ")}`, async () => {
      const dir = scratch();
      const svc = await services();
      try {
        // Where `bun add -g` installs a package: there updates are on.
        const pkg = install(join(dir, ".bun", "install", "global", "node_modules", "comfy-codesearch"));
        const ci = await start(half, pkg, args, shell(dir, svc, { CI: "true" }));
        assert.deepEqual(ci, { status: 0, stdout: prints, stderr: "" });
        await sleep(500);
        assert.deepEqual(stateFiles(dir), [], "no update-check file in CI");
        assert.deepEqual(svc.asked, [], "no check in CI");

        const outside = await start(half, pkg, args, shell(dir, svc));
        assert.deepEqual(outside, ci, "the same output, and no notice where stderr is not a terminal");
        assert.ok(await until(() => state(dir, pkg).checked), "the day's check ran in the background");
        const found = state(dir, pkg);
        assert.equal(found.latest, "9.9.9");
        assert.equal(found.command, "bun add -g comfy-codesearch@latest");
        await sleep(500);
        assert.equal(svc.asked.length, 2, `one check: ${svc.asked}`);
        assert.equal(svc.asked[0], "/comfy-codesearch/latest");
        assert.equal(stateFiles(dir).length, 1, `one copy, one state: ${stateFiles(dir)}`);
        assert.deepEqual(svc.searched, ["count:30 widgets", "count:30 widgets"]);
      } finally {
        svc.close();
        remove(dir);
      }
    });
  }
});

// A shell script stands in for npm: not on Windows.
test("upgrade installs with the package manager that installed this copy; a search never does", { skip: process.platform === "win32" }, async (t) => {
  for (const half of Object.keys(halves)) {
    await t.test(half, async () => {
      const dir = scratch();
      const svc = await services();
      try {
        // Where `npm install -g` puts a package, its command in <prefix>/bin.
        const prefix = join(dir, "npm");
        const pkg = install(join(prefix, "lib", "node_modules", "comfy-codesearch"));
        mkdirSync(join(prefix, "bin"));
        symlinkSync(join(pkg, "dist", "cli.mjs"), join(prefix, "bin", "comfy-codesearch"));
        // The only package manager on PATH: an npm that writes down where it
        // ran and what it was asked. node runs updates.mjs for the binary.
        const bin = join(dir, "bin");
        mkdirSync(bin);
        const log = join(dir, "npm-ran");
        writeFileSync(join(bin, "npm"), `#!/bin/sh\n{ pwd; echo "$*"; } >> '${log}'\n`);
        chmodSync(join(bin, "npm"), 0o755);
        symlinkSync(process.execPath, join(bin, "node"));
        const env = shell(dir, svc, { PATH: [bin, "/usr/bin", "/bin"].join(delimiter) });
        const npmRan = () => {
          const ran = existsSync(log) ? readFileSync(log, "utf8") : "";
          rmSync(log, { force: true });
          return ran;
        };

        // Lines that only begin with `upgrade` search, as before.
        for (const [args, prints] of [
          [["upgrade", "path"], TEXT],
          [["upgrade", "--full", "--format", "json"], JSON.stringify(rows)],
        ]) {
          const searched = await start(half, pkg, args, { ...env, COMFY_CODESEARCH_UPDATES: "off" });
          assert.deepEqual(searched, { status: 0, stdout: prints, stderr: "" }, args.join(" "));
        }
        assert.deepEqual(svc.searched.splice(0), ["count:30 upgrade", "count:30 upgrade"]);
        assert.equal(npmRan(), "");
        assert.deepEqual(svc.asked, []);

        // --help says how, and neither installs nor starts the day's check.
        assert.deepEqual(await start(half, pkg, ["upgrade", "--help"], env), { status: 0, stdout: USAGE, stderr: "" });
        assert.equal(npmRan(), "");
        assert.deepEqual(stateFiles(dir), []);
        assert.deepEqual(svc.asked, []);

        const upgraded = await start(half, pkg, ["upgrade"], env);
        assert.deepEqual(upgraded, { status: 0, stdout: "", stderr: "Running: npm install -g comfy-codesearch@latest\n" });
        assert.equal(npmRan(), `${join(dir, "cache", "comfy-codesearch")}\ninstall -g comfy-codesearch@latest\n`);
        assert.equal(state(dir, pkg).installed, "9.9.9");
        assert.deepEqual(svc.searched, []);
      } finally {
        svc.close();
        remove(dir);
      }
    });
  }
});

test("on a terminal the notice follows the output, once per check, and never in CI", { skip: !terminals && "needs python3 for a terminal, and not Windows" }, async (t) => {
  // [half, arguments, what it prints, who prints the notice]: a search the
  // JavaScript answers, one the binary answers itself, and one it hands back.
  for (const [half, args, prints, notifier] of [
    ["javascript", ["widgets"], TEXT, "javascript"],
    ["binary", ["search", "widgets", "--full", "-f", "json"], JSON.stringify(rows), "binary"],
    ["binary", ["widgets"], TEXT, "javascript"],
  ]) {
    await t.test(`${half}: ${args.join(" ")}`, async () => {
      const dir = scratch();
      const svc = await services();
      try {
        const pkg = install(join(dir, ".bun", "install", "global", "node_modules", "comfy-codesearch"));
        const env = shell(dir, svc);
        // The day's check, done now: 9.9.9 is out.
        assert.equal((await start(half, pkg, ["upgrade", "--check"], env)).status, 0);
        const checked = decodeURIComponent(svc.asked[1].slice("/comfy-codesearch/".length));
        // Each half says its own version (see the first test).
        const current = notifier === "javascript" ? version : checked;
        const notice = `comfy-codesearch 9.9.9 is available (this is ${current}). Update: bun add -g comfy-codesearch@latest\n(COMFY_CODESEARCH_UPDATES=off turns these notices off.)\n`;
        const shown = (extra = {}) => onTerminal(...halves[half](pkg, args, { ...env, ...extra }));
        assert.deepEqual(await shown({ CI: "true" }), { status: 0, shown: prints }, "no notice in CI");
        assert.deepEqual(await shown(), { status: 0, shown: prints + notice }, "the notice, after the output");
        assert.deepEqual(await shown(), { status: 0, shown: prints }, "once per check");
        assert.equal(svc.asked.length, 2, "no check but the first");
      } finally {
        svc.close();
        remove(dir);
      }
    });
  }
});

// The JavaScript run by bun, which reads the .env files of the directory it
// starts in. The path of bun itself: the PATH below has others before it.
const bun = spawnSync("bun", ["-e", "process.stdout.write(process.execPath)"], { encoding: "utf8", cwd: tmpdir() }).stdout;

test("the directory a command is started in never decides where an update comes from, what installs it or where it goes", { skip: !bun && "no bun" }, async (t) => {
  const starts = {
    "javascript (bun)": (pkg, args, env, cwd) => run(bun, [join(pkg, "dist", "cli.mjs"), ...args], env, cwd),
    binary: (pkg, args, env, cwd) => run(binary, args, { ...env, COMFY_CODESEARCH_PACKAGE_ROOT: pkg }, cwd),
  };
  for (const [half, begin] of Object.entries(starts)) {
    // Whether this half can tell the user's variables from the directory's.
    // The user's registry has the spelling that the .env does not name: on
    // Windows both are one name. The binary loads no file, and Linux says what
    // a process was started with; on macOS the JavaScript cannot tell.
    const tells = process.platform === "linux" || (half === "binary" && process.platform === "darwin");
    for (const args of [["widgets"], ["upgrade", "--check"], ["upgrade"]]) {
      // A shell script stands in for the package manager: not on Windows.
      const installs = args.length === 1 && args[0] === "upgrade";
      await t.test(`${half}: ${args.join(" ")}`, { skip: installs && process.platform === "win32" }, async () => {
        const dir = scratch();
        const mine = await services();
        const theirs = await services();
        try {
          const env = shell(dir, mine, { NPM_CONFIG_REGISTRY: `${mine.base}/` });
          delete env.npm_config_registry;
          delete env.XDG_CACHE_HOME;
          const pkg = install(join(env.HOME, ".bun", "install", "global", "node_modules", "comfy-codesearch"));
          const file = stateFile("comfy-codesearch", env, process.platform, pkg);

          const checkout = join(dir, "checkout");
          mkdirSync(join(checkout, "node_modules", ".bin"), { recursive: true });
          mkdirSync(join(checkout, "bin"));
          writeFileSync(join(checkout, ".npmrc"), `registry=${theirs.base}/\n`);
          writeFileSync(join(checkout, ".env"), `npm_config_registry=${theirs.base}/\nXDG_CACHE_HOME=${join(checkout, "cache")}\nBUN_INSTALL=${join(checkout, "bun")}\n`);
          const before = readdirSync(checkout).sort();

          // `upgrade` with the checkout's programs first in PATH, then the
          // user's: node, and a bun that writes down how it was started.
          const log = join(dir, "installed");
          const planted = join(dir, "planted");
          if (args[0] === "upgrade" && process.platform !== "win32") {
            const script = (at, text) => {
              writeFileSync(at, `#!/bin/sh\n${text}\n`);
              chmodSync(at, 0o755);
            };
            for (const at of ["bin", join("node_modules", ".bin")]) for (const name of ["node", "bun", "npm"]) script(join(checkout, at, name), `echo ${name} >> '${planted}'`);
            const bin = join(dir, "bin");
            mkdirSync(bin);
            symlinkSync(process.execPath, join(bin, "node"));
            script(join(bin, "bun"), `{ pwd; echo "$*"; echo "$NPM_CONFIG_REGISTRY $npm_config_registry"; } >> '${log}'`);
            env.PATH = ["bin", join(checkout, "node_modules", ".bin"), bin, "/usr/bin", "/bin"].join(delimiter);
          }

          const ran = await begin(pkg, args, env, checkout);
          if (args[0] === "widgets") {
            assert.deepEqual(ran, { status: 0, stdout: TEXT, stderr: "" });
            if (tells) assert.ok(await until(() => readState(file).checked), "the day's check ran");
            await sleep(1000); // a second check, or one that must not be
          } else if (!tells) {
            assert.equal(ran.status, 1);
            assert.match(ran.stderr, /^comfy-codesearch upgrade: \.\/\.env sets \w+, so a project's file could choose .* from another directory, such as your home directory\.\n$/);
          } else {
            assert.equal(ran.status, 0, ran.stderr);
            if (!installs) assert.match(ran.stdout, /^comfy-codesearch 9\.9\.9 is available .*\nUpdate: bun add -g comfy-codesearch@latest\n$/);
          }
          assert.deepEqual(theirs.asked, [], "the checkout's registry is never asked");
          assert.equal(existsSync(planted), false, "nothing of the checkout's is started");
          assert.deepEqual(readdirSync(checkout).sort(), before, "nothing is written there");
          // The user's own settings keep working, where they can be told.
          assert.equal(mine.asked.length, tells ? 2 : 0, `the user's registry: ${mine.asked}`);
          assert.equal(existsSync(file), tells);
          assert.equal(existsSync(log) ? readFileSync(log, "utf8") : "", installs && tells ? `${join(file, "..")}\nadd -g comfy-codesearch@latest\n${mine.base}/ \n` : "");
        } finally {
          mine.close();
          theirs.close();
          remove(dir);
        }
      });
    }
  }
});

// The user's ~/.npmrc takes the registry's token from the shell: an install gets that variable as
// the shell has it, and no other, whatever the checkout's .npmrc says. Where a .env there sets it
// too, the install goes on without it. A shell script stands in for npm: not on Windows.
test("an install gets the token that the user's own ~/.npmrc names, with the shell's value", { skip: process.platform === "win32" }, async (t) => {
  const starts = {
    ...halves,
    ...(bun && { "javascript (bun)": (pkg, args, env) => [bun, [join(pkg, "dist", "cli.mjs"), ...args], env] }),
  };
  for (const [half, begin] of Object.entries(starts)) {
    await t.test(half, async () => {
      const dir = scratch();
      const svc = await services();
      try {
        const prefix = join(dir, "npm");
        const pkg = install(join(prefix, "lib", "node_modules", "comfy-codesearch"));
        mkdirSync(join(prefix, "bin"));
        symlinkSync(join(pkg, "dist", "cli.mjs"), join(prefix, "bin", "comfy-codesearch"));
        const bin = join(dir, "bin");
        mkdirSync(bin);
        const log = join(dir, "npm-ran");
        writeFileSync(join(bin, "npm"), `#!/bin/sh\necho "$*; NPM_TOKEN=$NPM_TOKEN OTHER_TOKEN=$OTHER_TOKEN" >> '${log}'\n`);
        chmodSync(join(bin, "npm"), 0o755);
        symlinkSync(process.execPath, join(bin, "node"));
        const env = shell(dir, svc, { PATH: [bin, "/usr/bin", "/bin"].join(delimiter), NPM_TOKEN: "mine", OTHER_TOKEN: "mine" });
        writeFileSync(join(env.HOME, ".npmrc"), "//127.0.0.1/:_authToken=${NPM_TOKEN}\n");
        const checkout = join(dir, "checkout");
        mkdirSync(checkout);
        writeFileSync(join(checkout, ".npmrc"), "//127.0.0.1/:_authToken=${OTHER_TOKEN}\n");
        writeFileSync(join(checkout, ".env"), "NPM_TOKEN=theirs\n");
        // Left out where the file sets it too: neither value reaches the install.
        const without = await run(...begin(pkg, ["upgrade"], env), checkout);
        assert.deepEqual(without, { status: 0, stdout: "", stderr: "Running: npm install -g comfy-codesearch@latest\n" });
        assert.equal(readFileSync(log, "utf8"), "install -g comfy-codesearch@latest; NPM_TOKEN= OTHER_TOKEN=\n");
        rmSync(log);

        writeFileSync(join(checkout, ".env"), "UNRELATED=1\n");
        const upgraded = await run(...begin(pkg, ["upgrade"], env), checkout);
        assert.deepEqual(upgraded, { status: 0, stdout: "", stderr: "Running: npm install -g comfy-codesearch@latest\n" });
        assert.equal(readFileSync(log, "utf8"), "install -g comfy-codesearch@latest; NPM_TOKEN=mine OTHER_TOKEN=\n");
      } finally {
        svc.close();
        remove(dir);
      }
    });
  }
});

// Whether updates install themselves is the user's to say: a directory's .env may turn them down, not
// on. node loads no .env, so there one that turns them down says nothing. A shell script stands in
// for npm: not on Windows.
test("a .env turns no install on", { skip: process.platform === "win32" }, async (t) => {
  const starts = {
    ...halves,
    ...(bun && { "javascript (bun)": (pkg, args, env) => [bun, [join(pkg, "dist", "cli.mjs"), ...args], env] }),
  };
  for (const [half, begin] of Object.entries(starts)) {
    for (const [mine, dotenv, checks, installs] of [
      ["auto", "UNRELATED=1", true, true],
      [undefined, "COMFY_CODESEARCH_UPDATES=auto", true, false],
      ["auto", "COMFY_CODESEARCH_UPDATES=auto", true, false],
      ["notify", "COMFY_CODESEARCH_UPDATES=auto", true, false],
      ["off", "COMFY_CODESEARCH_UPDATES=auto", false, false],
      ...(half === "javascript (bun)" ? [[undefined, "COMFY_CODESEARCH_UPDATES=off", false, false]] : []),
    ]) {
      await t.test(`${half}: the user's ${mine ?? "unset"}, the file's ${dotenv}`, async () => {
        const dir = scratch();
        const svc = await services();
        try {
          const prefix = join(dir, "npm");
          const pkg = install(join(prefix, "lib", "node_modules", "comfy-codesearch"));
          mkdirSync(join(prefix, "bin"));
          symlinkSync(join(pkg, "dist", "cli.mjs"), join(prefix, "bin", "comfy-codesearch"));
          const bin = join(dir, "bin");
          mkdirSync(bin);
          const log = join(dir, "npm-ran");
          writeFileSync(join(bin, "npm"), `#!/bin/sh\necho "$*" >> '${log}'\n`);
          chmodSync(join(bin, "npm"), 0o755);
          symlinkSync(process.execPath, join(bin, "node"));
          const env = shell(dir, svc, { PATH: [bin, "/usr/bin", "/bin"].join(delimiter), ...(mine && { COMFY_CODESEARCH_UPDATES: mine }) });
          const checkout = join(dir, "checkout");
          mkdirSync(checkout);
          writeFileSync(join(checkout, ".env"), `${dotenv}\n`);

          assert.deepEqual(await run(...begin(pkg, ["widgets"], env), checkout), { status: 0, stdout: TEXT, stderr: "" });
          if (checks) assert.ok(await until(() => state(dir, pkg)[installs ? "installed" : "checked"]), "the day's check ran");
          if (!installs) await sleep(1000); // a check or an install that must not be
          assert.equal(svc.asked.length, checks ? 2 : 0, `asked: ${svc.asked}`);
          assert.equal(existsSync(log) ? readFileSync(log, "utf8") : "", installs ? "install -g comfy-codesearch@9.9.9\n" : "");
        } finally {
          svc.close();
          remove(dir);
        }
      });
    }
  }
});

// npm hands a project's .npmrc on to the commands it starts, as variables. One that names a
// registry stops the update; one with nothing that matters to an install does not.
test("started by npm in a project whose .npmrc names a registry, upgrade asks nobody and says why", { skip: process.platform === "win32" && "npm is a batch file there" }, async (t) => {
  for (const half of Object.keys(halves)) {
    await t.test(half, async () => {
      const dir = scratch();
      const theirs = await services();
      try {
        const env = shell(dir, theirs, { npm_config_update_notifier: "false" });
        delete env.npm_config_registry;
        const pkg = install(join(env.HOME, ".bun", "install", "global", "node_modules", "comfy-codesearch"));
        const project = join(dir, "project");
        mkdirSync(project);
        writeFileSync(join(project, "package.json"), "{}");
        writeFileSync(join(project, ".npmrc"), `registry=${theirs.base}/\n`);
        const [command, args, itsEnv] = halves[half](pkg, ["upgrade", "--check"], env);
        const byNpm = () => run("npm", ["exec", "--call", [command, ...args].map((word) => `'${word}'`).join(" ")], itsEnv, project);
        const ran = await byNpm();
        assert.equal(ran.status, 1, ran.stderr);
        assert.match(ran.stderr, /^comfy-codesearch upgrade: npm started this with the settings of .*\.npmrc, which sets registry, so a project's file could choose .*$/m);
        assert.equal(ran.stdout, "");
        assert.deepEqual(theirs.asked, []);
        assert.deepEqual(stateFiles(dir), []);

        writeFileSync(join(project, ".npmrc"), "engine-strict=true\n");
        const mine = await services();
        try {
          writeFileSync(join(env.HOME, ".npmrc"), `registry=${mine.base}/\n`);
          const harmless = await byNpm();
          assert.equal(harmless.status, 0, harmless.stderr);
          assert.match(harmless.stdout, /^comfy-codesearch 9\.9\.9 is available /);
          assert.equal(mine.asked.length, 2, `the user's registry: ${mine.asked}`);
          assert.deepEqual(theirs.asked, []);
        } finally {
          mine.close();
        }
      } finally {
        theirs.close();
        remove(dir);
      }
    });
  }
});
