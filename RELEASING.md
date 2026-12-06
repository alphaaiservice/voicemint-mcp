# Releasing @voicemint/mcp

Releases are cut by pushing a tag. `.github/workflows/release.yml` then:

1. checks the version, runs CI (`ci.yml`, including the Docker smoke test),
   `npm publish --dry-run` and `mcp-publisher validate`;
2. publishes [`@voicemint/mcp`](https://www.npmjs.com/package/@voicemint/mcp)
   with npm trusted publishing (OIDC, with provenance);
3. pushes `ghcr.io/alphaaiservice/voicemint-mcp` (linux/amd64 + linux/arm64)
   tagged `vX.Y.Z`, `X.Y.Z`, `X.Y` and `latest` (not `latest` for pre-releases);
4. publishes `server.json` to the [MCP registry](https://registry.modelcontextprotocol.io)
   as `com.alphaaiservice/voicemint-mcp`;
5. creates the GitHub Release with the `CHANGELOG.md` section as notes.

## Cut a release

1. Bump the version in **all four** places (the workflow fails if any differs):
   - `package.json` → `version` (`npm version X.Y.Z --no-git-tag-version`
     also updates `package-lock.json`)
   - `src/version.ts` → `VERSION`
   - `server.json` → `version` **and** `packages[0].version`

   While the major version is 0, a breaking change bumps the minor version.
   A pre-release (`X.Y.Z-rc.1`) goes to the npm dist-tag `next`, gets no
   `latest` image tag and is marked as a pre-release on GitHub.
2. Add a `## X.Y.Z` section at the top of `CHANGELOG.md`. It becomes the
   GitHub Release notes, and the release fails without it.
3. Check locally, then merge to `main` through a pull request:

   ```bash
   .github/scripts/release-verify.sh X.Y.Z   # prints the release notes
   npm ci && npm run build && npm test && npm pack --dry-run
   ```
4. Tag the merged commit on `main` and push the tag:

   ```bash
   git switch main && git pull
   git tag -a vX.Y.Z -m "@voicemint/mcp X.Y.Z"
   git push origin vX.Y.Z
   ```
5. Approve the `npm` and `mcp-registry` environment deployments in the run if
   they have required reviewers.

### Dry run

Actions → **Release** → Run workflow, leave **dry_run** ticked: every check,
an amd64 image build (not pushed) and `npm publish --dry-run`. A manual run
on a tag with **dry_run** unticked publishes, which is how a failed release is
retried (npm refuses a version it already has, so if npm succeeded and a later
step failed, re-run only the failed jobs from the Actions UI).

## One-time setup

### GitHub (repository settings)

- **Environments**: `npm` and `mcp-registry`. Recommended: required reviewers,
  and deployment tags limited to `v*`.
- Secrets:
  - `MCP_PRIVATE_KEY` (environment `mcp-registry`): the Ed25519 private key,
    hex, matching the DNS record below.
  - `NPM_TOKEN` (environment `npm`): **only for the first publish**, see
    below. Delete it once trusted publishing works.
- The image is pushed with the workflow's own `GITHUB_TOKEN`
  (`packages: write`); nothing to add.

### npm

1. The `@voicemint` scope must be an npm organization (`voicemint`) owned by
   the Alpha AI Service npm account.
2. **First publish.** npm can only attach a trusted publisher to a package
   that exists. Either publish once by hand from a clean checkout of the tag
   (`npm publish --access public`), or create a short-lived granular access
   token (packages: read and write, scope `@voicemint`), store it as the
   `NPM_TOKEN` environment secret, push the tag, then delete secret and token.
3. **Trusted publisher.** npmjs.com → `@voicemint/mcp` → Settings → Trusted
   publishing → GitHub Actions:

   | field | value |
   |---|---|
   | Organization or user | `alphaaiservice` |
   | Repository | `voicemint-mcp` |
   | Workflow filename | `release.yml` |
   | Environment name | `npm` |

4. Then Settings → Publishing access → **Require two-factor authentication and
   disallow tokens**.

### MCP registry (DNS authentication for `com.alphaaiservice`)

GitHub OIDC login only grants `io.github.<owner>/*` names, so the
`com.alphaaiservice/*` namespace is proven by DNS. Once, on a trusted machine
with OpenSSL 3:

```bash
openssl genpkey -algorithm Ed25519 -out mcp-registry-key.pem

# 1. TXT record value for the apex of alphaaiservice.com (not a subdomain):
echo "v=MCPv1; k=ed25519; p=$(openssl pkey -in mcp-registry-key.pem -pubout -outform DER | tail -c 32 | base64)"

# 2. Value of the MCP_PRIVATE_KEY secret (hex private key):
openssl pkey -in mcp-registry-key.pem -noout -text | grep -A3 "priv:" | tail -n +2 | tr -d ' :\n'
```

Add the TXT record on `alphaaiservice.com` (other TXT records stay), store the
hex key as the `MCP_PRIVATE_KEY` secret, then keep the PEM in the company
password manager or delete it. The registry also accepts HTTP proof
(`https://alphaaiservice.com/.well-known/mcp-registry-auth`) if DNS is not an
option; the workflow would then use `mcp-publisher login http`.

The registry checks that the npm package's `mcpName` in `package.json`
equals `server.json`'s `name`, so the npm publish has to come first (the
workflow waits until npm serves the new version).

`MCP_PUBLISHER_VERSION` in `release.yml` pins the publisher CLI; its download
is verified with cosign. Bump it deliberately.

### GitHub Container Registry

After the first release, open the `voicemint-mcp` package on
github.com/alphaaiservice → Package settings → **Change visibility → Public**
(new packages start private). The image's `org.opencontainers.image.source`
label links it to this repository.

The image also carries `io.modelcontextprotocol.server.name`, so an `oci`
entry for `ghcr.io/alphaaiservice/voicemint-mcp:X.Y.Z` can be added to
`server.json` later; it is left out for now because the image serves
Streamable HTTP (each caller sends their own key) rather than stdio, and the
registry validates the image only once it is public.
