# RepoSphere CLI (`@disha7-debug/reposphere`)

Standalone TypeScript command-line client for RepoSphere (provides the `reposphere` executable) with `@reposphere/core` bundled directly into `dist/cli.js` (zero external runtime dependencies).

> Note: Unscoped `reposphere` was previously unpublished on npm (`Unpublished on 2024-02-06`), so we publish under `@disha7-debug/reposphere` with `"bin": { "reposphere": "dist/cli.js" }`.

## Usage

From the repository root:

```bash
npm run build
npm link -w @disha7-debug/reposphere
reposphere --help
```

Or invoke directly via `node cli/dist/cli.js --help` (or `npx -p @disha7-debug/reposphere reposphere --help` once published).

## Authentication & Security

- Tokens are stored outside repositories in `$XDG_CONFIG_HOME/reposphere/credentials.json` (default `~/.config/reposphere/credentials.json`) with file mode **`0600`** and directory mode **`0700`**.
- Tokens can **never** be passed via `--token` / `-t` CLI flags. Supply them via interactive hidden prompt, `--token-stdin`, or `REPOSPHERE_TOKEN`.
- Non-HTTPS API URLs are refused except `localhost`, `127.0.0.1`, and `::1`.

## Supported Commands

- `reposphere login [--api <url>] [--token-stdin] [--profile <name>]`
- `reposphere init [--remote <url>] [-b <branch>] [dir]`
- `reposphere add <paths...>`
- `reposphere status`
- `reposphere commit -m <message> [--author-name <name>] [--author-email <email>]`
- `reposphere log [-n <limit>]`
- `reposphere branch [name] [-d <name>]`
- `reposphere checkout <branch|commit>`
- `reposphere diff [refA] [refB]`
- `reposphere push [branch] [--remote <url>]`
- `reposphere pull [branch] [--remote <url>]`
- `reposphere clone <remote> [dir] [-b <branch>]`

## Publishing

See [`docs/cli-publishing.md`](https://github.com/DISHA7-debug/VCS-Backend/blob/main/docs/cli-publishing.md) in the `VCS-Backend` repository for the full `npm pack` verification checklist and `npm publish` instructions.

