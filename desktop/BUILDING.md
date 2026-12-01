# Desktop builds

Run the **Desktop build** workflow manually. The default target is `both`, which
builds Mac and Windows. Choose `mac` or `win` to build just one platform.
It uses Node 22 and the public `macos-15` / `windows-latest` runners to package
unsigned Mac arm64 DMGs and Windows x64 NSIS installers. No release is published.
Artifacts expire after three days.

`brand_profile=default` keeps the open-source configuration. Private `stage` and
`prod` profiles require these repository Actions secrets:

| Secret | Purpose |
| --- | --- |
| `DESKTOP_BRAND_REPO` | SSH clone URL for the brand repository |
| `DESKTOP_BRAND_DEPLOY_KEY` | Read-only SSH deploy key for that repository |
| `DESKTOP_ARTIFACT_PASSPHRASE` | Strong password for artifact encryption |

The private repository supplies `desktop/resolve-brand.mjs` and
`desktop/resources/`. The resolver prints a JSON object, given `stage` for the
stage profile or an empty argument for production. Its fields override the
default configuration; omitted fields (including login origins) are preserved.
An optional `desktop/stage-icons.mjs` receives the copied resources directory
when building stage. These scripts execute trusted code: restrict write access
to the brand repository. Symlinked resources are rejected.

The checkout lives outside the workspace. Its deploy key is restricted to the
current user and removed immediately after cloning. The checkout is deleted
after applying the brand, including on failure; an unconditional cleanup step
also removes temporary keys, the checkout and branded build files. Subprocess
output is captured, never printed, including errors. Failures deliberately give
only a generic message so private names and addresses cannot reach public logs.

Private profiles always encrypt, even when `encrypt_artifact=false`. The default
profile also encrypts unless explicitly disabled. Missing required secrets stop
the build; there is no fallback to plaintext. Only the `upload/` directory can be
uploaded, after deleting intermediate plaintext archives and the release tree.

Encrypted outputs are named `workpartner-desktop-mac-arm64.tar.enc` and
`workpartner-desktop-win-x64.tar.enc`. Each contains a tar archive with the
installer and `SHA256SUMS.txt`. Only a default, explicitly unencrypted build
uploads the installer and checksum directly.

## Decryption

Use Node 22 or later. Set `DESKTOP_ARTIFACT_PASSPHRASE` in your environment using
your secret manager (never put it in command arguments), then run:

```sh
node desktop/scripts/artifact-crypto.mjs decrypt workpartner-desktop-mac-arm64.tar.enc desktop.tar
tar -xf desktop.tar
```

For Windows, substitute `workpartner-desktop-win-x64.tar.enc`. Verify the extracted
installer against `SHA256SUMS.txt`. To encrypt an existing archive:

```sh
node desktop/scripts/artifact-crypto.mjs encrypt desktop.tar desktop.tar.enc
```

The versioned binary format is `WPDENC01` (8 bytes), random salt (16 bytes),
random IV (12 bytes), AES-256-GCM ciphertext, and authentication tag (16 bytes).
The header is authenticated as additional data. The key is derived with scrypt
(`N=32768`, `r=8`, `p=1`, 32-byte output). This format uses only Node standard
libraries and is identical across platforms; it is not an OpenSSL `enc` file.
Wrong passwords, modified headers/data/tags and truncated files fail authentication.
Decryption streams to a private temporary file and publishes the output only
after successful authentication. An existing output is rejected.

## Verification

```sh
cd desktop
npm ci --no-fund --no-audit
npm test
```

The **Desktop tests** workflow runs the full desktop suite on Linux, packaging
script tests on macOS and Windows, and real neutral installer/encryption smoke
builds on both native platforms. It uses no private secrets and uploads nothing.
