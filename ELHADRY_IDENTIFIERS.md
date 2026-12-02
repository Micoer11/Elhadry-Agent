# Naming and hosting

Elhadry Agent is its own product. The workspace package scope (`@elhadry/*`),
launcher binaries (`elhadry`, `elhadry2`), directory names (`elhadry`,
`.elhadry`), documentation, desktop app, and release feed all use the Elhadry
name. Public copy should never introduce another product name.

## Public names

- Product: **Elhadry Agent**
- Desktop app: **Elhadry Agent**
- Command line: **Elhadry CLI**
- Workspace packages: `@elhadry/*`
- Launchers: `elhadry`, `elhadry2`
- Configuration directory: `.elhadry`
- Environment prefix: `ELHADRY_*`
- Winget ID: `Elhadry.Agent`

## Hosting

Elhadry Agent owns its source and release hosting:

- Source repository: `Micoer11/Elhadry-Agent` (public).
- Releases: `releases/latest/download/version.json`, `latest.yml`, the Windows
  installer, and its `.blockmap` file.
- Website and documentation: `https://elhadry.ai`.
- Releases are published with the workflow's `GITHUB_TOKEN`; no separate
  release token is needed.

## Pending

- Add Linux and macOS desktop build jobs.
- Publish the desktop package under the Elhadry name on every supported store.
- Keep release notes, screenshots, and store listings on the Elhadry brand.
