import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const sourceScriptPath = join(process.cwd(), "scripts/process-dropbox.sh");

function createSandbox() {
  const root = mkdtempSync(join(tmpdir(), "finance-tracker-dropbox-"));
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "dropbox"), { recursive: true });
  mkdirSync(join(root, "bin"), { recursive: true });

  const scriptPath = join(root, "scripts/process-dropbox.sh");
  copyFileSync(sourceScriptPath, scriptPath);
  chmodSync(scriptPath, 0o755);

  return { root, scriptPath, logPath: join(root, "commands.log") };
}

function writeStub(root, name) {
  const stubPath = join(root, "bin", name);
  writeFileSync(
    stubPath,
    `#!/usr/bin/env bash\nprintf '%s\\n' '${name} '"$*" >> "$TEST_COMMAND_LOG"\n`,
    "utf8",
  );
  chmodSync(stubPath, 0o755);
}

function runDropbox({ root, scriptPath, logPath }, args = [], env = {}) {
  const baseEnv = { ...process.env };
  delete baseEnv.ETL_MAX_FILES;
  delete baseEnv.WAREHOUSE_IMPORT_USER_ID;
  delete baseEnv.WAREHOUSE_LANDING_BUCKET;

  return spawnSync("bash", [scriptPath, ...args], {
    cwd: root,
    env: {
      ...baseEnv,
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      TEST_COMMAND_LOG: logPath,
      ...env,
    },
    encoding: "utf8",
  });
}

function readCommandLog(logPath) {
  return existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
}

test("Dropbox ingest refuses non-dry-run processing without a user id before side effects", () => {
  const sandbox = createSandbox();
  writeStub(sandbox.root, "gcloud");
  writeStub(sandbox.root, "npm");
  writeStub(sandbox.root, "npx");

  const csvPath = join(sandbox.root, "dropbox/chase-activity.csv");
  writeFileSync(csvPath, "Transaction Date,Description,Amount\n2026-04-01,Coffee,-4.50\n", "utf8");

  const result = runDropbox(sandbox);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /Refusing to ingest without a user id/);
  assert.equal(readCommandLog(sandbox.logPath), "");
  assert.equal(existsSync(csvPath), true);
});

test("Dropbox ingest dry-run remains safe without credentials or user id", () => {
  const sandbox = createSandbox();
  writeStub(sandbox.root, "gcloud");
  writeStub(sandbox.root, "npm");
  writeStub(sandbox.root, "npx");

  const csvPath = join(sandbox.root, "dropbox/discover-export.csv");
  writeFileSync(csvPath, "Trans. Date,Post Date,Description,Amount\n04/01/2026,04/02/2026,Cafe,-9.10\n", "utf8");
  writeFileSync(`${csvPath}.context.json`, '{"sourceAccountId":"discover_card"}\n', "utf8");

  const result = runDropbox(sandbox, ["--dry-run"]);

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Dry run complete/);
  assert.match(result.stdout, /\(\+ sidecar discover-export\.csv\.context\.json\)/);
  assert.equal(readCommandLog(sandbox.logPath), "");
  assert.equal(existsSync(csvPath), true);
  assert.equal(existsSync(`${csvPath}.context.json`), true);
});

test("Dropbox ingest loads env defaults, uploads sidecars, archives files, and forwards user id", () => {
  const sandbox = createSandbox();
  writeStub(sandbox.root, "gcloud");
  writeStub(sandbox.root, "npm");
  writeStub(sandbox.root, "npx");

  writeFileSync(
    join(sandbox.root, ".env.local"),
    [
      "WAREHOUSE_IMPORT_USER_ID=env-user-123",
      "WAREHOUSE_LANDING_BUCKET=finance-test-bucket",
      "",
    ].join("\n"),
    "utf8",
  );

  const csvPath = join(sandbox.root, "dropbox/apple_card-april.csv");
  writeFileSync(csvPath, "Transaction Date,Clearing Date,Description,Amount\n04/01/2026,04/02/2026,Store,-12.34\n", "utf8");
  writeFileSync(`${csvPath}.context.json`, '{"sourceAccountId":"apple_card"}\n', "utf8");

  const result = runDropbox(sandbox);

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Uploaded 1 file\(s\)/);

  const commandLog = readCommandLog(sandbox.logPath);
  assert.match(
    commandLog,
    /gcloud storage cp .+apple_card-april\.csv gs:\/\/finance-test-bucket\/incoming\/apple_card\/\d{4}\/\d{2}\/\d{2}\/apple_card-april\.csv/,
  );
  assert.match(
    commandLog,
    /gcloud storage cp .+apple_card-april\.csv\.context\.json gs:\/\/finance-test-bucket\/incoming\/apple_card\/\d{4}\/\d{2}\/\d{2}\/apple_card-april\.csv\.context\.json/,
  );
  assert.match(
    commandLog,
    /npm run etl:runner -- --gcs-bucket finance-test-bucket --max-files 50 --user-id env-user-123/,
  );
  assert.match(commandLog, /npx dataform run dataform/);

  assert.equal(existsSync(csvPath), false);
  assert.equal(existsSync(`${csvPath}.context.json`), false);
  assert.equal(existsSync(join(sandbox.root, "dropbox/_uploaded")), true);
});

test("Dropbox ingest lets CLI user id override env and can skip Dataform", () => {
  const sandbox = createSandbox();
  writeStub(sandbox.root, "gcloud");
  writeStub(sandbox.root, "npm");
  writeStub(sandbox.root, "npx");

  writeFileSync(
    join(sandbox.root, ".env.local"),
    "WAREHOUSE_IMPORT_USER_ID=env-user-123\nWAREHOUSE_LANDING_BUCKET=finance-test-bucket\n",
    "utf8",
  );
  writeFileSync(
    join(sandbox.root, "dropbox/capital_one-checking.csv"),
    "Transaction Date,Posted Date,Card No.,Description,Category,Debit,Credit\n04/01/2026,04/02/2026,,ACH,Payment,,100.00\n",
    "utf8",
  );

  const result = runDropbox(sandbox, ["--no-dataform", "--user-id", "cli-user-456"], {
    ETL_MAX_FILES: "7",
  });

  assert.equal(result.status, 0);

  const commandLog = readCommandLog(sandbox.logPath);
  assert.match(
    commandLog,
    /npm run etl:runner -- --gcs-bucket finance-test-bucket --max-files 7 --user-id cli-user-456/,
  );
  assert.doesNotMatch(commandLog, /npx dataform/);
});
