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

## Native npm release

The release workflow builds for Linux, macOS and Windows on x64 and arm64. A full JSON search such as `comfy-codesearch search "python" --full --format json` runs its HTTP query in Rust. The output keeps the original record ordering and fields. JSON values that need JavaScript number or object-key formatting use the existing runtime to render the same HTTP response. Other formats and command-line forms use the JavaScript CLI.

The launcher prefers Bun. A Node-only install selects Node via the package's install script. pnpm users can approve the package's script when prompted (`pnpm approve-builds -g` for a global install). Where the optional platform package is absent, Node or Bun runs the JavaScript entry.

Pull requests rehearse builds, parity and package installs. To publish a reviewed version, configure the npm trusted publisher for this repository and `rust-npm-release.yml`, then dispatch the workflow from `main` with an explicit unused stable version and **Publish** enabled. The first native release is 2.0.0 or later because the `repo` command was removed and the search defaults changed from YAML and 100 results to text and 30 results. The workflow checks the main version and all six platform versions before publishing.

## Environment

Set `CS_SERVICE` to override the API endpoint (defaults to `https://comfy-codesearch.vercel.app`).

## License

MIT
