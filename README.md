# vscode-mcp-installer

This project is being built with the hope of eventual adoption by Microsoft.

A VS Code extension and release toolkit for installing MCP-related assets from a URL or local path, with pre-install security checks, artifact detection, and guided install targets.

## What This Project Does

The extension command `MCP: MCP Installer` can accept:

- URL (downloadable file or git repository)
- Local file path
- Local folder path

It then processes input as follows:

1. URL input:
- If URL looks like a git repository, clone to temp.
- Otherwise, download to temp.
- If downloaded file is `.vsix`, install extension.
- If downloaded file is `.zip`, extract to temp and scan.

2. Local input:
- If `.vsix`, install extension.
- If `.zip`, extract to temp and scan.
- If directory or file, scan directly.

3. Artifact scanning:
- `.mcp` files
- `skills/` folders
- `.rules/` folders

4. For each artifact class, prompts separately for install target:
- Workspace
- Global
- Both
- Skip

5. Cleans temp files/folders created during URL download, ZIP extraction, and git clone.

## Pre-Install Security/Validation Step

Before install begins, the wizard asks if you want to configure pre-install checks.

If enabled, it opens a multiline editor where each line can be:

- A terminal command (sent to a dedicated pre-install terminal)
- A skill command using either format:
  - `#skill [command]`
  - `/skill [command]`

Skill lines are dispatched to Copilot Chat using the currently selected model context. After dispatching steps, the wizard asks for confirmation before continuing installation.

## Workspace And Global Install Paths

Workspace installs go under:

- `.vscode/mcp`
- `.vscode/skills`
- `.vscode/.rules`

Global installs go under VS Code user data:

- Windows: `%APPDATA%/Code/User`
- macOS: `~/Library/Application Support/Code/User`
- Linux: `~/.config/Code/User`

## Extension Command

After loading the extension:

1. Press `Ctrl+P`
2. Type `>MCP: MCP Installer`
3. Provide URL or file/folder path

## Repository Tooling

This repository includes cross-platform helper scripts for setup, build, install, version bump, and publish.

### Configure

- Windows: `./configure.cmd`
- Git Bash: `bash ./configure.sh`

Runs `npm install` and `npm run compile`.

### Build VSIX

- Windows: `./build.cmd`
- Git Bash: `bash ./build.sh`

Builds and packages a `.vsix` in repository root.

### Install VSIX Locally

- Windows: `./install.cmd`
- Git Bash: `bash ./install.sh`

Installs the latest VSIX via VS Code CLI.

### Bump Version

- Windows: `./bump-version.cmd [flag] [value]`
- Git Bash: `bash ./bump-version.sh [flag] [value]`

Flags:

- no flag: patch +1
- `-major`: major +1 (resets minor/patch)
- `-minor`: minor +1 (resets patch)
- `-patch`: patch +1
- `-major N`, `-minor N`, `-patch N`: set explicit value

### Publish

- Windows: `./publish.cmd [--target microsoft|openvsx|both] [--reconfigure]`
- Git Bash: `bash ./publish.sh [--target microsoft|openvsx|both] [--reconfigure]`

Targets:

- Visual Studio Marketplace
- Open VSX

Auth tokens are read from environment variables only:

- `VSCE_PAT` for Microsoft Marketplace
- `OVSX_PAT` for Open VSX

Non-secret publish defaults are cached in `.vscode/publish.config.json`.

## Development

### Prerequisites

- Node.js 20+
- npm
- VS Code
- git (for git URL clone flow)

### Install dependencies

```bash
npm install
```

### Compile

```bash
npm run compile
```

### Debug extension

Use the workspace debug configuration in `.vscode/launch.json` and run `Run Extension`.

## File Layout

- `src/extension.ts`: command registration
- `src/sourceWizard.ts`: source processing and install wizard
- `scripts/`: configure/build/install/bump/publish automation
- `*.cmd` and `*.sh`: wrappers for Windows cmd and Git Bash

## Notes And Limitations

- URL type detection is heuristic for git vs download.
- Existing file collision handling currently uses overwrite behavior in copy operations.
- Publishing requires valid publisher identity and marketplace tokens.

## License

MIT. See `LICENSE`.
