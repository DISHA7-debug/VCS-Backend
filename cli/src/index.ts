import { parseArgs } from "node:util";
import {
  cmdAdd,
  cmdBranch,
  cmdCheckout,
  cmdClone,
  cmdCommit,
  cmdDiff,
  cmdInit,
  cmdLog,
  cmdLogin,
  cmdPull,
  cmdPush,
  cmdStatus,
} from "./commands";
import { CliError } from "./types";

const CLI_VERSION = "1.0.0";

const HELP_TEXT = `RepoSphere CLI v${CLI_VERSION}

Usage:
  reposphere <command> [options]

Commands:
  login      Authenticate with a Personal Access Token (prompt, stdin, or REPOSPHERE_TOKEN)
  init       Initialize a new local .reposphere repository
  add        Stage files or directories for the next commit
  status     Show staged, unstaged, and untracked changes
  commit     Create a commit from staged changes and clear staging
  log        Show commit history
  branch     List, create, or delete local branches
  checkout   Switch branches or inspect a commit (refuses dirty overwrites)
  diff       Show differences between working tree and commits
  push       Push local commits and blobs to the remote repository
  pull       Pull remote commits and blobs and update the working tree
  clone      Clone a remote repository into a directory

Options:
  -h, --help      Show help
  -v, --version   Show version
`;

function rejectCliTokenFlag(argv: string[]): void {
  for (const arg of argv) {
    if (
      arg === "--token" ||
      arg === "-t" ||
      arg.startsWith("--token=") ||
      arg.startsWith("-t=")
    ) {
      throw new CliError(
        "TOKEN_ARG_FORBIDDEN",
        "Passing tokens via --token/-t CLI arguments is forbidden (leaks in shell history and process listings). Use interactive prompt, --token-stdin, or REPOSPHERE_TOKEN."
      );
    }
  }
}

export async function runCli(argv = process.argv.slice(2)): Promise<void> {
  rejectCliTokenFlag(argv);

  const cmd = argv[0];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(HELP_TEXT);
    return;
  }
  if (cmd === "--version" || cmd === "-v") {
    console.log(CLI_VERSION);
    return;
  }

  const rest = argv.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(HELP_TEXT);
    return;
  }

  switch (cmd) {
    case "login": {
      const { values } = parseArgs({
        args: rest,
        options: {
          api: { type: "string" },
          profile: { type: "string" },
          "token-stdin": { type: "boolean", default: false },
        },
        allowPositionals: false,
      });
      await cmdLogin({
        apiUrl: values.api,
        profile: values.profile,
        tokenStdin: values["token-stdin"],
      });
      return;
    }

    case "init": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          remote: { type: "string" },
          branch: { type: "string", short: "b" },
        },
        allowPositionals: true,
      });
      await cmdInit({
        remote: values.remote,
        branch: values.branch,
        directory: positionals[0],
      });
      return;
    }

    case "add": {
      const { positionals } = parseArgs({
        args: rest,
        options: {},
        allowPositionals: true,
      });
      await cmdAdd(positionals);
      return;
    }

    case "status": {
      await cmdStatus();
      return;
    }

    case "commit": {
      const { values } = parseArgs({
        args: rest,
        options: {
          message: { type: "string", short: "m" },
          "author-name": { type: "string" },
          "author-email": { type: "string" },
        },
        allowPositionals: false,
      });
      await cmdCommit({
        message: values.message,
        authorName: values["author-name"],
        authorEmail: values["author-email"],
      });
      return;
    }

    case "log": {
      const { values } = parseArgs({
        args: rest,
        options: {
          number: { type: "string", short: "n" },
        },
        allowPositionals: false,
      });
      const limit = values.number ? Number.parseInt(values.number, 10) : 20;
      await cmdLog({ limit: Number.isFinite(limit) ? limit : 20 });
      return;
    }

    case "branch": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          delete: { type: "string", short: "d" },
        },
        allowPositionals: true,
      });
      await cmdBranch({
        name: positionals[0],
        deleteName: values.delete,
      });
      return;
    }

    case "checkout": {
      const { positionals } = parseArgs({
        args: rest,
        options: {},
        allowPositionals: true,
      });
      await cmdCheckout(positionals[0] || "");
      return;
    }

    case "diff": {
      const { positionals } = parseArgs({
        args: rest,
        options: {},
        allowPositionals: true,
      });
      await cmdDiff(positionals[0], positionals[1]);
      return;
    }

    case "push": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          remote: { type: "string" },
        },
        allowPositionals: true,
      });
      await cmdPush({
        branch: positionals[0],
        remote: values.remote,
      });
      return;
    }

    case "pull": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          remote: { type: "string" },
        },
        allowPositionals: true,
      });
      await cmdPull({
        branch: positionals[0],
        remote: values.remote,
      });
      return;
    }

    case "clone": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          branch: { type: "string", short: "b" },
        },
        allowPositionals: true,
      });
      await cmdClone({
        remoteUrl: positionals[0],
        directory: positionals[1],
        branch: values.branch,
      });
      return;
    }

    default:
      throw new CliError(
        "UNKNOWN_COMMAND",
        `Unknown command '${cmd}'. Run 'reposphere --help' for usage.`
      );
  }
}

if (require.main === module) {
  runCli().catch((err: unknown) => {
    if (err instanceof CliError) {
      console.error(`Error [${err.code}]: ${err.message}`);
      process.exit(err.exitCode);
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${msg}`);
    process.exit(1);
  });
}
