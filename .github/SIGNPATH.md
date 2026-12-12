# SignPath code signing

The Windows installer can be Authenticode-signed for free through
[SignPath Foundation](https://signpath.org/), which issues the certificate to
SignPath Foundation and ties each signature to this public repository.

Signing is optional: the release workflow only runs the SignPath steps when the
`SIGNPATH_PROJECT_SLUG` repository variable is set. Without it, releases stay
unsigned and publish `SHA256SUMS.txt` as before.

> SignPath accepts projects at its discretion. Its terms require verifiable
> project reputation, a **Code signing policy** section on the project home
> page, a privacy policy, defined author/reviewer/approver roles, MFA for the
> team, and manual approval for every signed release. This repository is
> MIT-licensed; keep the license and copyright notice in the application.
> Approval is not guaranteed.

## One-time setup

1. Apply at <https://signpath.org/apply> with the project name
   **Personal Agent**, the repository URL
   `https://github.com/Micoer11/Elhadry-Agent`, the MIT license, and GitHub
   Actions as the build system. The repository and update feed keep the
   `Elhadry-Agent` name; only the public product name is Personal Agent.
   Approval is at SignPath's discretion.
2. Install the [SignPath GitHub App](https://github.com/apps/signpath) on the
   repository.
3. In SignPath, add the predefined trusted build system **GitHub.com** to the
   organization and link it to the project.
4. Create a project named **Personal Agent** for this repository, a signing
   policy (for example `release-signing`), and an artifact configuration with
   this content, then
   mark it as the project's default configuration:

   ```xml
   <artifact-configuration xmlns="http://signpath.io/artifact-configuration/v1">
     <parameters>
       <parameter name="version" required="true" />
     </parameters>
     <zip-file>
       <pe-file path="elhadry-desktop-windows-*.exe" product-name="Personal Agent" product-version="${version}">
         <authenticode-sign/>
       </pe-file>
     </zip-file>
   </artifact-configuration>
   ```

   The `<parameters>` block enforces the installer metadata that SignPath
   requires for OSS projects; the workflow passes the release version to it.
   The workflow uploads only the NSIS installer, which GitHub stores as a ZIP,
   hence the `<zip-file>` root. See SignPath's
   [artifact configuration docs](https://docs.signpath.io/artifact-configuration/examples).

5. Add the repository variable and secrets (values come from SignPath):

   ```bash
   gh variable set SIGNPATH_ORGANIZATION_ID --repo Micoer11/Elhadry-Agent --body "<organization id>"
   gh variable set SIGNPATH_PROJECT_SLUG --repo Micoer11/Elhadry-Agent --body "<project slug>"
   gh variable set SIGNPATH_SIGNING_POLICY_SLUG --repo Micoer11/Elhadry-Agent --body "release-signing"
   gh secret set SIGNPATH_API_TOKEN --repo Micoer11/Elhadry-Agent
   ```

   The API token needs submitter permission for the project and signing policy.

## How the workflow signs

1. Electron Builder produces the unsigned installer, ZIP, blockmap, and
   `latest.yml`.
2. `desktop-windows-unsigned` is uploaded as a GitHub Actions artifact and
   submitted to SignPath.
3. The signed installer replaces the unsigned one in `dist/`.
4. `scripts/write-update-metadata.mjs` rebuilds the installer blockmap and
   `latest.yml` from the signed file, so `electron-updater` hashes match the
   published installer.
5. `Verify code signature` fails the build unless Windows reports a valid
   Authenticode signature.
6. The release job writes `version.json` and `SHA256SUMS.txt` from the signed
   assets and publishes the release.

The signing request waits up to 30 minutes because a signing policy can require
manual approval. The action also requires all jobs to run on GitHub-hosted
runners, which this workflow already does.

## Verifying a release

```powershell
Get-AuthenticodeSignature .\elhadry-desktop-windows-x64.exe | Format-List Status, StatusMessage, SignerCertificate
```

The signer is `SignPath Foundation`. The portable ZIP remains unsigned; signing
the application executable inside it would require a separate unpacked build
and is not part of this workflow.

## Notes

- SmartScreen reputation is tied to the certificate and the file. A new
  certificate can still warn until reputation builds; SignPath Foundation's
  shared certificate usually has reputation.
- If SignPath declines the project, remove the `SIGNPATH_PROJECT_SLUG` variable
  and the workflow falls back to unsigned releases.
- Rotating `SIGNPATH_API_TOKEN` requires no workflow change.
