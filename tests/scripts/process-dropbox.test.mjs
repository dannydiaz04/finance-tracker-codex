import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const scriptSourcePath = join(process.cwd(), "scripts/process-dropbox.sh");

function createHarness({ envLocal = "" } = {}) {
  const root = mkdirTempRepo();
  const scriptsDirectory = join(root, "scripts");
  const dropboxDirectory = join(root, "dropbox");
  const binDirectory = join(root, "bin");
  const commandLogPath = join(root, "command-log.jsonl");
  const scriptPath = join(scriptsDirectory, "process-dropbox.sh");

  mkdirSync(scriptsDirectory, { recursive: true });
  mkdirSync(dropboxDirectory, { recursive: true });
  mkdirSync(binDirectory, { recursive: true });
  copyFileSync(scriptSourcePath, scriptPath);

  if (envLocal) {
    writeFileSync(join(root, ".env.local"), envLocal, "utf8");
  }

  writeFileSync(
    join(binDirectory, "date"),
    `#!/usr/bin/env bash
case "$1" in
  +%Y) echo 2027 ;;
  +%m) echo 01 ;;
  +%d) echo 02 ;;
  *) /bin/date "$@" ;;
esac
`,
    { mode: 0o755 },
  );

  for (const command of ["gcloud", "npm", "npx"]) {
    writeFileSync(
      join(binDirectory, command),
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
fs.appendFileSync(
  process.env.COMMAND_LOG,
  JSON.stringify({
    command: path.basename(process.argv[1]),
    args: process.argv.slice(2),
    cwd: process.cwd(),
  }) + "\\n",
);
`,
      { mode: 0o755 },
    );
  }

  function run(args = [], envOverrides = {}) {
    const env = {
      ...process.env,
      PATH: `${binDirectory}:${process.env.PATH}`,
      COMMAND_LOG: commandLogPath,
      ...envOverrides,
    };
    delete env.WAREHOUSE_IMPORT_USER_ID;
    delete env.WAREHOUSE_LANDING_BUCKET;
    delete env.ETL_MAX_FILES;
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }

    return spawnSync("bash", [scriptPath, ...args], {
      cwd: root,
      env,
      encoding: "utf8",
    });
  }

  return {
    root,
    dropboxDirectory,
    commandLogPath,
    run,
  };
}

function mkdirTempRepo() {
  return mkdtempSync(join(tmpdir(), "finance-tracker-dropbox-"));
}

function writeDropboxFile(dropboxDirectory, fileName = "discover-export.csv") {
  const filePath = join(dropboxDirectory, fileName);
  writeFileSync(filePath, "Date,Description,Amount\n2027-01-01,Coffee,-4.50\n", "utf8");
  return filePath;
}

function readCommandLog(commandLogPath) {
  if (!existsSync(commandLogPath)) {
    return [];
  }

  return readFileSync(commandLogPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function findCommand(commands, command) {
  return commands.find((entry) => entry.command === command);
}

test("Dropbox ingest refuses real uploads without a user id before side effects", () => {
  const harness = createHarness();
  const csvPath = writeDropboxFile(harness.dropboxDirectory);

  const result = harness.run(["--no-dataform"]);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /Refusing to ingest without a user id/);
  assert.match(result.stderr, /Set WAREHOUSE_IMPORT_USER_ID in \.env\.local or pass --user-id/);
  assert.deepEqual(readCommandLog(harness.commandLogPath), []);
  assert.equal(existsSync(csvPath), true);
  assert.equal(existsSync(join(harness.dropboxDirectory, "_uploaded")), false);
});

test("Dropbox ingest dry run remains safe without a configured user id", () => {
  const harness = createHarness();
  const csvPath = writeDropboxFile(harness.dropboxDirectory, "capital_one-checking.csv");

  const result = harness.run(["--dry-run"]);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Dry run complete\. No files were uploaded or processed\./);
  assert.match(
    result.stdout,
    /gs:\/\/finance-tracker-cdx-etl-landing\/incoming\/capital_one\/2027\/01\/02\/capital_one-checking\.csv/,
  );
  assert.deepEqual(readCommandLog(harness.commandLogPath), []);
  assert.equal(existsSync(csvPath), true);
});

test(".env.local user and bucket defaults are forwarded through upload and ETL", () => {
  const harness = createHarness({
    envLocal: [
      'WAREHOUSE_IMPORT_USER_ID="env-user-123"',
      "WAREHOUSE_LANDING_BUCKET=custom-finance-bucket",
      "",
    ].join("\n"),
  });
  const csvPath = writeDropboxFile(harness.dropboxDirectory, "discover-export.csv");
  writeFileSync(
    `${csvPath}.context.json`,
    `${JSON.stringify({ sourceAccountId: "discover_card" })}\n`,
    "utf8",
  );

  const result = harness.run(["--no-dataform"]);

  assert.equal(result.status, 0, result.stderr);
  const commands = readCommandLog(harness.commandLogPath);
  const gcloudCommands = commands.filter((entry) => entry.command === "gcloud");
  assert.deepEqual(
    gcloudCommands.map((entry) => entry.args),
    [
      [
        "storage",
        "cp",
        csvPath,
        "gs://custom-finance-bucket/incoming/discover/2027/01/02/discover-export.csv",
      ],
      [
        "storage",
        "cp",
        `${csvPath}.context.json`,
        "gs://custom-finance-bucket/incoming/discover/2027/01/02/discover-export.csv.context.json",
      ],
    ],
  );

  const npmCommand = findCommand(commands, "npm");
  assert.deepEqual(npmCommand.args, [
    "run",
    "etl:runner",
    "--",
    "--gcs-bucket",
    "custom-finance-bucket",
    "--max-files",
    "50",
    "--user-id",
    "env-user-123",
  ]);
  assert.equal(npmCommand.cwd, harness.root);
  assert.equal(findCommand(commands, "npx"), undefined);
  assert.deepEqual(
    readdirSync(join(harness.dropboxDirectory, "_uploaded", "2027-01-02")).sort(),
    ["discover-export.csv", "discover-export.csv.context.json"],
  );
});

test("--user-id overrides .env.local when building ETL runner arguments", () => {
  const harness = createHarness({
    envLocal: [
      "WAREHOUSE_IMPORT_USER_ID=env-user-123",
      "WAREHOUSE_LANDING_BUCKET=custom-finance-bucket",
      "",
    ].join("\n"),
  });
  writeDropboxFile(harness.dropboxDirectory, "manual-upload.csv");

  const result = harness.run(["--no-dataform", "--user-id", "cli-user-456"]);

  assert.equal(result.status, 0, result.stderr);
  const npmCommand = findCommand(readCommandLog(harness.commandLogPath), "npm");
  assert.deepEqual(npmCommand.args.slice(-2), ["--user-id", "cli-user-456"]);
});
