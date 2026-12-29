# Security

## Reporting a problem

Please report security problems privately: open [Report a vulnerability](https://github.com/fanferly/dermaga/security/advisories/new) (on the repository page: **Security**, then **Advisories**). Do not open a public issue for them.

Say which version you used, what you did, what happened and what you expected. Use example host names and accounts. Never send real passwords, private keys or server addresses.

## Checking a download

`SHA256SUMS.txt` in a release lists the checksums of its files. From version 0.5.1 the installer, the zip, the AppImage and the `.deb` also carry a build provenance attestation: a signed statement that the file was built from this repository by its release workflow. With the [GitHub CLI](https://cli.github.com/):

```
gh attestation verify Dermaga-Setup-<version>.exe --repo fanferly/dermaga
```

Each release also has `Dermaga-<version>-sbom.cdx.json`, a CycloneDX list of the components the build used.

## Supported versions

Only the latest release gets fixes.
