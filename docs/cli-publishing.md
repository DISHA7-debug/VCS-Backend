# Publishing `@disha7-debug/reposphere` to npm

## Package Naming & Bundling Design

- **npm package name:** `@disha7-debug/reposphere`
- **Executable binary:** `reposphere` (`"bin": { "reposphere": "dist/cli.js" }` in [`cli/package.json`](../cli/package.json))
- **Why scoped:** Checking `npm view reposphere` returned `404 Unpublished on 2024-02-06T18:02:03.828Z`. Previously unpublished unscoped names on the public npm registry cannot generally be re-registered cleanly by a new publisher. Checking `npm view @disha7-debug/reposphere` confirmed the scoped name is available, while preserving the `reposphere` binary command name when installed.
- **Zero external runtime dependencies:** Running `npm -w @disha7-debug/reposphere run build` executes `cli/scripts/build.mjs` (`esbuild`), bundling `@reposphere/core` and all TypeScript sources into a single CommonJS file `dist/cli.js` (~81 KB uncompressed, ~19.6 KB `.tgz`). Because `"dependencies": {}` is empty and `@reposphere/core` is kept in `"devDependencies"`, `npm install -g @disha7-debug/reposphere` works standalone without publishing `@reposphere/core` separately.

## Pre-Publish Checklist (Run from `VCS-Backend/` Root)

1. Ensure clean git status on the release commit (`main`) and run all checks:
   ```bash
   npm run lint
   npm run typecheck
   npm run build
   npm test
   npm audit --omit=dev --audit-level=high
   ```
   *(The test suite includes [`test/cli-pack.test.ts`](../test/cli-pack.test.ts), which verifies `npm pack`, inspects tarball contents, installs into an isolated temp folder without workspace links, and runs `init`, `add`, `commit`, `status`, and `log`.)*

2. Optional manual tarball dry run:
   ```bash
   TMP_DIR=$(mktemp -d)
   npm -w @disha7-debug/reposphere pack --pack-destination "$TMP_DIR"
   tar -tzf "$TMP_DIR"/disha7-debug-reposphere-*.tgz
   # Expected contents:
   # package/package.json
   # package/dist/cli.js
   # package/README.md
   rm -rf "$TMP_DIR"
   ```

3. Review what npm would publish without uploading:
   ```bash
   npm publish -w @disha7-debug/reposphere --dry-run --access public
   ```

## Publishing with Your Own npm Account

> Never store npm tokens in the repository or paste them into chat logs.

1. Ensure you have an npm user/organization scope matching `@disha7-debug` (or update `"name"` in [`cli/package.json`](../cli/package.json), root `package.json` checks if any, and [`cli/README.md`](../cli/README.md) to match your npm username `@<your-npm-handle>/reposphere`).
2. Bump the version cleanly before tagging a release:
   ```bash
   npm version patch -w @disha7-debug/reposphere --no-git-tag-version
   ```
   *(Keep `CLI_VERSION` in [`cli/src/index.ts`](../cli/src/index.ts) matching `"version"` in `cli/package.json`.)*
3. Rebuild so `dist/cli.js` is freshly bundled for the release:
   ```bash
   npm -w @disha7-debug/reposphere run build
   ```
4. Authenticate locally and publish:
   ```bash
   npm login
   npm publish -w @disha7-debug/reposphere --access public
   ```

## Post-Publish Verification

Test in a clean directory outside this repository:

```bash
npx -p @disha7-debug/reposphere reposphere --version
npx -p @disha7-debug/reposphere reposphere --help
```

Or install globally:

```bash
npm install -g @disha7-debug/reposphere
reposphere --help
```
