import { existsSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"

// electron-builder does not export its blockmap helper publicly. Importing the
// implementation keeps the regenerated map compatible with the one the packager
// wrote before the installer was signed, so differential updates stay valid.
import { buildBlockMap } from "app-builder-lib/out/targets/blockmap/blockmap.js"

const [distDirectory = "dist", version] = process.argv.slice(2)

if (!version) {
  console.error("usage: bun run scripts/write-update-metadata.mjs <dist-directory> <version>")
  process.exit(1)
}

const installers = readdirSync(distDirectory).filter((name) => /^elhadry-desktop-windows-.+\.exe$/.test(name))

if (installers.length !== 1) {
  console.error(`expected exactly one Windows installer in ${distDirectory}, found ${installers.length}`)
  process.exit(1)
}

const installer = installers[0]

const installerPath = path.join(distDirectory, installer)

const installerStat = statSync(installerPath)

if (!installerStat.isFile() || installerStat.size === 0) {
  console.error(`installer is missing or empty: ${installerPath}`)
  process.exit(1)
}

const blockmapPath = `${installerPath}.blockmap`

// The packager generated this map for the unsigned installer; signing changes
// the bytes, so rebuild it from the signed file before publishing.
if (existsSync(blockmapPath)) unlinkSync(blockmapPath)

const { sha512, size } = await buildBlockMap(installerPath, "gzip", blockmapPath)

const latest = [
  `version: ${version}`,
  "files:",
  `  - url: ${installer}`,
  `    sha512: ${sha512}`,
  `    size: ${size}`,
  `path: ${installer}`,
  `sha512: ${sha512}`,
  `releaseDate: '${new Date().toISOString()}'`,
  "",
].join("\n")

writeFileSync(path.join(distDirectory, "latest.yml"), latest)

console.log(`wrote latest.yml and ${path.basename(blockmapPath)} for ${installer}`)
