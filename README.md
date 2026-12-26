# comfy-codesearch-cli

CLI for [ComfyUI Code Search](https://cs.comfy.org) — search code across ComfyUI repositories from your terminal.

## Install

```bash
npm i -g comfy-codesearch    # or bun i -g / pnpm add -g comfy-codesearch
```

## Usage

```bash
# Search code (default command)
comfy-codesearch "repo:Comfy-Org/ComfyUI last_node_id"

# Explicit search command
comfy-codesearch search "video audio transcription"

# Limit results
comfy-codesearch search "python" --count 200

# Output as JSON
comfy-codesearch search "python" --format json

# Raw Sourcegraph records as JSON
comfy-codesearch search "python" --full --format json
```

## Options

| Flag | Alias | Description |
|------|-------|-------------|
| `--count <n>` | `-c` | Max results (default: 30) |
| `--format <fmt>` | `-f` | Output format: `text` (default), `yaml`, or `json` |
| `--help` | `-h` | Show help |

## Updates

A global install (`npm i -g`, `bun i -g`, `pnpm add -g`) asks the npm registry for a newer version at most once a day, in the background, so no search waits for it. When there is one, `comfy-codesearch` says so on stderr after the command's output, and only when stderr is a terminal. The command it names is for the package manager that installed this copy:

```
comfy-codesearch 2.1.0 is available (this is 2.0.0). Update: npm install -g comfy-codesearch@latest
(COMFY_CODESEARCH_UPDATES=off turns these notices off.)
```

```bash
comfy-codesearch upgrade                 # update with the package manager that installed it
comfy-codesearch upgrade --check         # only say whether a newer version is out
comfy-codesearch upgrade --to 2.1.0      # a version or a dist-tag instead of latest
```

`upgrade` is the upgrade command only when nothing but its own options (`--check`, `--to <version>`, `--help`) follow it. So a bare `comfy-codesearch upgrade`, which used to search for the word "upgrade", now upgrades; `comfy-codesearch search upgrade` searches for it. Any other line that starts with `upgrade`, such as `comfy-codesearch upgrade --format json`, is still a search.

- `COMFY_CODESEARCH_UPDATES=off|notify|auto` picks what happens; `notify` is the default. `auto` also installs the update in the background, and the new version runs from the next start. It counts only when it is your own setting, from your shell, and no `.env` file where you run the command sets it too: such a file may turn updates down, never on.
- `COMFY_CODESEARCH_NO_UPDATE_NOTIFIER=1` or `NO_UPDATE_NOTIFIER=1` turns it off.
- It is off in CI (when `CI` is set), when `NODE_ENV=test`, and under `sudo`.
- A copy that is not a global install (a project's dependency, `npx`, `bunx`, a checkout) gets no notice and is never touched: there the project's lockfile decides. `comfy-codesearch upgrade` leaves it alone and says how to update it.

Each installed copy keeps its last check in `~/.cache/comfy-codesearch/update-check-<id>.txt` (`%LOCALAPPDATA%\comfy-codesearch\` on Windows). The registry is told the package name and the version that runs, nothing else. The check and any install run in that directory with only the variables they need.

The directory you run a command in never decides where an update comes from, which program installs it or where it goes: your own registry, proxy and package manager settings count, from your shell or `~/.npmrc`, and those of a project's `.env`, `.npmrc` or `node_modules/.bin` do not. Where the two cannot be told apart, nothing is checked or installed, and `comfy-codesearch upgrade` says so and exits with 1. That is the case when npm starts the command (`npx`, `npm run`) in a project whose `.npmrc` sets something that matters to an install, such as a registry (one with other settings, such as `engine-strict`, stops nothing), and when a `.env` file where you run it sets such a setting that you have set too (on macOS and Windows also one that only the file sets, when bun loads it). Run `upgrade` by itself from another directory then.

If your own `~/.npmrc` takes a value from your shell, such as a registry token written as `${NPM_TOKEN}`, an install gets that variable, with your shell's value. A project's files cannot name one or change its value. Where a `.env` file there sets it too, the install goes on without the token and says so if it fails. A variable used for more than signing in, such as in `registry=${MY_REGISTRY}`, counts as such a setting and stops the update.

The levels and the rules behind them: [docs/updates.md](https://github.com/snomiao/rustify/blob/main/docs/updates.md).

## Native npm release

The release workflow builds for Linux, macOS and Windows on x64 and arm64. A full JSON search such as `comfy-codesearch search "python" --full --format json` runs its HTTP query in Rust. The output keeps the original record ordering and fields. JSON values that need JavaScript number or object-key formatting use the existing runtime to render the same HTTP response. Other formats and command-line forms use the JavaScript CLI.

The launcher prefers Bun. A Node-only install selects Node via the package's install script. pnpm users can approve the package's script when prompted (`pnpm approve-builds -g` for a global install). Where the optional platform package is absent, Node or Bun runs the JavaScript entry.

Pull requests rehearse builds, parity and package installs. To publish a reviewed version, configure the npm trusted publisher for this repository and `rust-npm-release.yml`, then dispatch the workflow from `main` with an explicit unused stable version and **Publish** enabled. The first native release is 2.0.0 or later because the `repo` command was removed and the search defaults changed from YAML and 100 results to text and 30 results. The workflow checks the main version and all six platform versions before publishing. It stamps the version it releases into `package.json` and into the binary (`rs/Cargo.toml`), which the repository keeps at 1.0.0: that is the version the update check compares.

## Environment

Set `CS_SERVICE` to override the API endpoint (defaults to `https://comfy-codesearch.vercel.app`).

## License

MIT
