<p align="center">
  <img src="docs/app-icon.png" width="112" alt="Elhadry Agent" />
</p>

<h1 align="center">Elhadry Agent</h1>

<p align="center">
  A local-first AI agent for coding, automation, and everyday computer work.
</p>

<p align="center">
  <strong>Current release: 2.0.0</strong> · Windows 10/11
</p>

<p align="center">
  <a href="README.md">English</a> |
  <a href="README.ar.md">العربية</a>
</p>

---

Elhadry Agent is a Windows desktop app with a built-in terminal agent. It works
with the files on your computer: explain a codebase, make an edit, run tests,
inspect a failing build, or automate a repetitive task. It can read, edit, and
execute tools with your approval, and it keeps long work running when you move a
session to the background.

The app is built for people who want their own tools and models instead of a
locked cloud workspace. Projects, sessions, and settings stay on your machine.
Model requests go only to the provider you choose.

## Screenshots

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/home.png" alt="Elhadry Agent home screen with the unified sidebar" />
      <br />
      <sub>Home and unified sidebar</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/session-context.png" alt="Arabic session view with the redesigned context tab" />
      <br />
      <sub>Session and the redesigned context tab</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/session-details.png" alt="Session details popover and workspace menu" />
      <br />
      <sub>Session details and workspace menu</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/providers.png" alt="Provider settings with account management" />
      <br />
      <sub>Providers and account management</sub>
    </td>
  </tr>
</table>

## What's new in 2.0.0

- **New branding and a cleaner shell.** A new application icon with soft rounded
  corners, a calmer dark interface, and a unified sidebar that brings projects,
  sessions, scheduled tasks, and connections together. Settings and session
  panels were restyled, and the conversations sidebar folds away while Settings
  is open.
- **Arabic-first experience.** An expanded Arabic interface with right-to-left
  layout, a first-launch language picker, localized provider settings and
  context details, and corrected RTL alignment for message metadata and menus.
- **DeepSeek Account provider.** Sign in with a DeepSeek account from the app,
  keep several accounts on hand, use DeepSeek Flash, get clear notices when a
  login or verification is needed, and keep each DeepSeek conversation locked to
  its provider so its context stays consistent.
- **A smarter composer.** Switch between Build, Plan, and Ask modes, pick the
  model's reasoning effort, search models, dictate messages by voice, attach
  images and videos with full previews, and check context usage while writing.
- **Redesigned context tab.** Session details, usage and token statistics, and
  raw messages now live on one frameless page in a calm neutral palette.
- **Better providers and connections.** Sign in to OpenCode Go and OpenCode
  Console, refresh model lists, browse connected and popular provider sections,
  rename or remove custom providers, switch accounts, and explore an expanded
  MCP connections catalog with entries for local tools such as Windows-MCP,
  Chrome, Blender, and Playwright.
- **Everyday improvements.** Quote selected text in a reply, pin sessions,
  create files and folders from the file explorer menu, keep reasoning collapsed
  by default, and use a cleaner details popover and settings scrollbar.

## What it does

- **Understands your project.** Search across files, follow references, read
  diffs, and work with the language servers already installed on your machine.
- **Acts, not just chats.** Edit files, run commands and tests, use git, open a
  browser, and connect to MCP servers. Risky actions ask for permission first.
- **Keeps work moving.** Move a long session to the background, or run parallel
  sessions in separate git worktrees without touching your main checkout.
- **Gives you model choice.** Connect your own keys for Anthropic, OpenAI,
  Google, OpenRouter, OpenCode, and other providers, sign in with a DeepSeek
  account, or use free models when available.
- **Extends with your workflow.** Add skills, plugins, custom commands, and MCP
  servers. The same agent can work in the desktop app or in a terminal.
- **Stays local by default.** Your project files and history live on your
  computer. Nothing is uploaded to a Elhadry Agent account.

## Features you might miss

### Use it from another device

Run Elhadry Agent on your PC, then open **Settings → Server → Public link** to
create a password-protected link that works from a phone, tablet, or another
computer. You can create several links, each with its own password, and they
stop working when the app closes.

For a device on your network, use **Settings → Pairing** or run `elhadry pair`
on the host to get a pairing link or QR code. No account is required.

### Work on a remote machine

Add an SSH server from the app and run the agent on a Linux or macOS host while
you keep the desktop interface in front of you. On Windows, the same workflow
works with a WSL distribution. The remote session survives a disconnect, so you
can reconnect and continue where you left off.

### Parallel branches without stashing

Create a worktree for a session and let the agent work on a separate branch
while your main checkout stays clean. Worktrees are listed in Settings, where
you can review them and clean up disk space.

### A portable build

The portable zip runs without an installer. Extract it and start
`Elhadry Agent.exe`; settings and sessions still live in your user profile.

## How it compares

|               | Elhadry Agent                                       | Cursor                                | GitHub Copilot           | Claude Code                  |
| ------------- | ---------------------------------------------------- | ------------------------------------- | ------------------------ | ---------------------------- |
| Style         | Desktop app + terminal agent                         | AI code editor                        | IDE and GitHub assistant | Terminal agent               |
| Open source   | Yes, MIT                                             | No                                    | No                       | No                           |
| Model choice  | Many providers; bring your own key                   | Curated set                           | GitHub/OpenAI models     | Anthropic models             |
| Remote access | Pairing link/QR, password-protected public link, SSH | Remote development through the editor | Browser and IDE          | SSH/terminal                 |
| Project data  | Stays on your machine                                | Cloud features                        | Cloud features           | Local project, Anthropic API |

This table is a quick orientation, not a feature-by-feature benchmark.
Third-party products change often.

## Download

Every version is built automatically on GitHub and published on the
[Releases page](https://github.com/Micoer11/Elhadry-Agent/releases/latest).
Nothing needs to be compiled on your machine.

| What                          | File                              |
| ----------------------------- | --------------------------------- |
| Windows installer             | `elhadry-desktop-windows-x64.exe` |
| Windows portable (no install) | `elhadry-desktop-windows-x64.zip` |
| Update metadata               | `latest.yml`, `version.json`      |
| Checksums                     | `SHA256SUMS.txt`                  |

These links always point at the newest release:

- Installer: `https://github.com/Micoer11/Elhadry-Agent/releases/latest/download/elhadry-desktop-windows-x64.exe`
- Portable: `https://github.com/Micoer11/Elhadry-Agent/releases/latest/download/elhadry-desktop-windows-x64.zip`
- Checksums: `https://github.com/Micoer11/Elhadry-Agent/releases/latest/download/SHA256SUMS.txt`

### First run on Windows

The builds are not code signed yet, so Windows SmartScreen may show a warning:

1. Click **More info**.
2. Click **Run anyway**.

The portable zip only needs to be extracted and `Elhadry Agent.exe` started.

## Updates

Elhadry Agent checks the newest release when it starts and again every 30
minutes. When a newer version exists, it downloads the installer quietly in the
background, then shows an **Update now** button in the sidebar above Settings
once the download is ready. Press it to install and restart; your settings and
chats are kept. Every download is checked before it is installed, and a damaged
or partial file is fetched again automatically.

You can also check by hand from **Settings → Updates**, which shows the newest
published version, or download the newest installer from the
[Releases page](https://github.com/Micoer11/Elhadry-Agent/releases/latest) and
run it.

**Settings → About** shows the version you are running, so you can confirm that
an update was applied.

## Build from source

The build runs on GitHub Actions (`.github/workflows/build-release.yml`) and
publishes the result as a release. To build locally:

```bash
bun install
bun run --cwd packages/desktop dev
```

The repository contains source code only. `node_modules`, build output, and
binaries are never committed.

## License

MIT. See [LICENSE](./LICENSE).
