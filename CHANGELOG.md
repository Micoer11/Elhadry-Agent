# Changelog

Release notes for Elhadry Agent, newest first.

## v0.2.8 — 2026-12-02

### Highlights

- **Silent Background Updates**: Elhadry Agent downloads a new release quietly in the background. Nothing appears in the title bar or the settings page while it transfers; the **Update now** button appears only when the installer is ready.
- **Full Installer Downloads**: Every update downloads one complete installer instead of a patch. A stale or missing cache can no longer stall the transfer or leave a half-merged install behind.
- **One-Click Install**: Pressing **Update now** closes the app, installs the downloaded release silently, and reopens the new version automatically.
- **Cleaner Update Settings**: The updates page now explains the background flow in plain language and no longer offers a separate automatic-install switch.
- **Arabic and English Copy**: Update status, menus, and dialogs were rewritten in both languages to match the silent download and one-click install behavior.

### Core

#### Improvements

- The updater checks on launch and every 30 minutes, then stages the complete installer without showing download progress.
- Installing uses the installer already on disk; it never checks or downloads again after the button appears.
- A failed background download reports an error and retries on the next check.
- Update settings keep the installed version visible while a download runs, so the page never flashes a progress bar.

## v0.2.7 — 2026-12-01

### Highlights

- **Free Provider Defaults**: New installs start with the free Elhadry Agent provider selected.
- **Sidebar Sessions**: The session list keeps its layout and selection across restarts.
- **Polish Pass**: Smaller spacing, focus, and keyboard fixes across the desktop shell.

## v0.2.6 — 2026-12-01

### Highlights

- **Stable Desktop Packaging**: Windows builds bundle the runtime and update metadata in one release.
- **Update Feed Fixes**: Release checks read the published manifest from the project repository.

## v0.2.5 — 2026-11-10

### Highlights

- **Desktop Terminals**: Terminal sessions survive navigation and keep their scrollback.
- **Better Settings**: Settings pages load lazily and keep their scroll position.

## v0.2.4 — 2026-11-09

### Highlights

- **Provider Picker**: Model and provider selection was rebuilt for the desktop layout.
- **Session Recovery**: Interrupted sessions resume from their last durable step.

## v0.2.3 — 2026-11-09

### Highlights

- **Composer Improvements**: Drafts, attachments, and queued prompts behave consistently.
- **Theme Fixes**: Light and dark themes share the same semantic tokens.

## v0.2.2 — 2026-11-08

### Highlights

- **Faster Startup**: Heavy settings and session chunks load only when needed.
- **Release Notes**: The What's New dialog reads highlights from the latest release.

## v0.2.1 — 2026-11-07

### Highlights

- **Desktop Shell**: Window controls, menus, and title bar actions were aligned.
- **Update Checks**: The app reports a clear error when the release feed is unreachable.

## v0.2.0 — 2026-11-07

### Highlights

- **Elhadry Agent Desktop**: The first public desktop build with the Elhadry Agent name and icons.
- **Project Workspaces**: Sessions, files, and terminals share one workspace model.

## v0.1.0 — 2026-11-05

### Highlights

- **First Build**: The initial Elhadry Agent development build.
