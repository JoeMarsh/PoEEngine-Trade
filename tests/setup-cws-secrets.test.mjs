import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("setup-cws-secrets.mjs prints usage help cleanly", () => {
  const res = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts", "setup-cws-secrets.mjs"), "--help"], {
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /--extension-id/);
  assert.match(res.stdout, /--client-id/);
  assert.match(res.stdout, /--client-secret/);
});
