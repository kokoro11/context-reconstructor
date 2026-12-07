# Releasing

[Development guide](../DEV.md)

The npm package is `context-reconstructor`, published by `nullish-dev`. The source repository is [kokoro11/context-reconstructor](https://github.com/kokoro11/context-reconstructor), whose default branch is `master`.

## Prepare

1. Review `git status` and the diff. Set the intended version in `package.json`.
2. Update `CHANGELOG.md` with end-user-visible changes since the last published release. For the first release, describe the available features.
3. Check README commands and settings against the implementation. Keep detailed settings and Edit-Script behavior in their reference documents.
4. Keep the package's `files` list limited to the extension, user documentation, changelog, and license. Include every relative link target needed by the packaged README.

Run:

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun pm pack --dry-run
git diff --check
```

Review the dry-run file list. It should contain every extension module and both user reference documents, without tests, local session files, credentials, or `node_modules`.

For a package archive to inspect locally, use a new destination under `.temp/`:

```sh
bun pm pack --destination .temp/release-1.0.0
```

Choose a fresh directory if that destination already exists. Follow the interactive checks in [Development](../DEV.md#checks) before release.

## Commit and publish

Review the final diff, stage only the intended files, and create the release commit. Tag that commit with the matching version, such as `v1.0.0`.

Check the publishing account:

```sh
bun pm whoami
```

It should report `nullish-dev`. Use npm's authentication setup if the account is missing or different. Keep registry credentials out of tracked files.

Check the package name before its first publication:

```sh
bun info context-reconstructor
```

A registry “not found” response means there is no published package under that name at the time of the check. Resolve authentication, permission, or name conflicts before publishing.

When the reviewed commit is ready, publish from its checkout:

```sh
bun publish --registry https://registry.npmjs.org
```

This command publishes to npm. Complete any authentication challenge, then push the reviewed commit and version tag to GitHub and create a release using the matching changelog entry.

## Verify the release

```sh
bun info context-reconstructor@1.0.0
pi install npm:context-reconstructor@1.0.0
```

Confirm the version, MIT license, repository link, and package contents. In a fresh Pi session, verify the commands load and run the interactive checks. The GitHub tag and npm version should refer to the same reviewed source.
