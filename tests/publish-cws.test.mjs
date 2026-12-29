import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  formatItemErrors,
  loadCwsEnv,
  parseArgs,
  parseDotEnv,
  publishToCws,
  verifyZipPackage,
} from "../scripts/publish-cws.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PUBLISH_SCRIPT = path.join(REPO_ROOT, "scripts", "publish-cws.mjs");
const PACKAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "package-zip.mjs");
const EXT_MANIFEST = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "extension", "manifest.json"), "utf8")
);

function buildTempZipCopy() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pe-cws-test-"));
  const distZip = path.join(REPO_ROOT, "dist", `poeengine-trade-v${EXT_MANIFEST.version}.zip`);
  if (!fs.existsSync(distZip)) {
    execFileSync(process.execPath, [PACKAGE_SCRIPT], { cwd: REPO_ROOT, stdio: "pipe" });
  }
  const copyPath = path.join(tmpDir, `poeengine-trade-v${EXT_MANIFEST.version}.zip`);
  fs.copyFileSync(distZip, copyPath);
  return { tmpDir, zipPath: copyPath };
}

test("the release keeps both character sync and the offline PoB2 calculator", () => {
  const { tmpDir, zipPath } = buildTempZipCopy();
  try {
    const { manifest, zipBytes } = verifyZipPackage({ zipPath });
    const scripts = manifest.content_scripts;
    const trade = scripts.find(s => s.js.includes("src/content-trade.js"));
    assert.deepEqual(trade.js, ["lab/rows.js", "src/content-trade.js"]);
    const ninja = scripts.find(s => s.js.includes("src/ninja-export.js"));
    assert.equal(ninja.world, "MAIN");
    assert.equal(ninja.run_at, "document_start");
    assert.ok(scripts.some(s => s.js.includes("src/content-poeninja.js")));
    assert.deepEqual(manifest.permissions.sort(), ["offscreen", "storage"]);
    assert.deepEqual(manifest.optional_host_permissions, ["http://127.0.0.1/*"]);
    assert.deepEqual(manifest.host_permissions, EXT_MANIFEST.host_permissions);

    // Rename an entry in this temporary ZIP's directory to simulate a missing calculator.
    const nameOffset = zipBytes.lastIndexOf("lab/pob.gz");
    assert.ok(nameOffset > 0);
    zipBytes.write("lab/bad.gz", nameOffset);
    fs.writeFileSync(zipPath, zipBytes);
    assert.throws(() => verifyZipPackage({ zipPath }), /missing required file "lab\/pob\.gz"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function cleanEnvWithoutCws() {
  const env = { ...process.env };
  delete env.CWS_PUBLISHER_ID;
  delete env.CWS_EXTENSION_ID;
  delete env.CWS_CLIENT_ID;
  delete env.CWS_CLIENT_SECRET;
  delete env.CWS_REFRESH_TOKEN;
  return env;
}

test("publish-cws.mjs --dry-run validates zip and manifest without network or secrets", () => {
  const { tmpDir, zipPath } = buildTempZipCopy();
  const missingEnvFile = path.join(tmpDir, "nonexistent.env.cws");
  try {
    const out = execFileSync(
      process.execPath,
      [PUBLISH_SCRIPT, "--dry-run", "--zip", zipPath, "--cws-env", missingEnvFile],
      { cwd: REPO_ROOT, env: cleanEnvWithoutCws(), encoding: "utf8" }
    );
    assert.match(out, /Chrome Web Store API v2 publish dry-run/i);
    assert.match(out, new RegExp(`v${EXT_MANIFEST.version.replace(/\./g, "\\.")}`));
    assert.match(out, /Publish target:\s+default \(DEFAULT_PUBLISH\)/);
    assert.match(out, /chromewebstore\.googleapis\.com\/upload\/v2\/publishers\/<CWS_PUBLISHER_ID>\/items\/<CWS_EXTENSION_ID>:upload/);
    assert.match(out, /Missing env:\s+CWS_PUBLISHER_ID, CWS_EXTENSION_ID, CWS_CLIENT_ID, CWS_CLIENT_SECRET, CWS_REFRESH_TOKEN/);

    const outStaged = execFileSync(
      process.execPath,
      [
        PUBLISH_SCRIPT,
        "--dry-run",
        "--publish-target",
        "staged",
        "--zip",
        zipPath,
        "--cws-env",
        missingEnvFile,
      ],
      { cwd: REPO_ROOT, env: cleanEnvWithoutCws(), encoding: "utf8" }
    );
    assert.match(outStaged, /Publish target:\s+staged \(STAGED_PUBLISH\)/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("publish-cws.mjs fails clearly on missing env vars and invalid CLI args without network calls", () => {
  const { tmpDir, zipPath } = buildTempZipCopy();
  const missingEnvFile = path.join(tmpDir, "nonexistent.env.cws");
  try {
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [PUBLISH_SCRIPT, "--zip", zipPath, "--cws-env", missingEnvFile],
          { cwd: REPO_ROOT, env: cleanEnvWithoutCws(), encoding: "utf8", stdio: "pipe" }
        ),
      (err) => {
        assert.notEqual(err.status, 0);
        const stderr = String(err.stderr || "");
        assert.match(stderr, /Missing required Chrome Web Store environment variable/);
        assert.match(stderr, /CWS_PUBLISHER_ID/);
        assert.match(stderr, /CWS_EXTENSION_ID/);
        assert.match(stderr, /CWS_CLIENT_ID/);
        assert.match(stderr, /CWS_CLIENT_SECRET/);
        assert.match(stderr, /CWS_REFRESH_TOKEN/);
        return true;
      }
    );

    const partialEnv = {
      ...cleanEnvWithoutCws(),
      CWS_PUBLISHER_ID: "11111111-2222-3333-4444-555555555555",
      CWS_EXTENSION_ID: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      CWS_CLIENT_ID: "client-id-123",
    };
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [PUBLISH_SCRIPT, "--zip", zipPath, "--cws-env", missingEnvFile],
          { cwd: REPO_ROOT, env: partialEnv, encoding: "utf8", stdio: "pipe" }
        ),
      (err) => {
        const stderr = String(err.stderr || "");
        assert.doesNotMatch(stderr, /CWS_PUBLISHER_ID/);
        assert.doesNotMatch(stderr, /CWS_EXTENSION_ID/);
        assert.doesNotMatch(stderr, /CWS_CLIENT_ID/);
        assert.match(stderr, /CWS_CLIENT_SECRET/);
        assert.match(stderr, /CWS_REFRESH_TOKEN/);
        return true;
      }
    );

    assert.throws(
      () => parseArgs(["--publish-target", "invalidTarget"]),
      /Invalid --publish-target/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parseDotEnv, loadCwsEnv, and verifyZipPackage handle local .env.cws precedence and bad zips", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pe-cws-env-"));
  try {
    const parsed = parseDotEnv(
      [
        "# comment line",
        'CWS_PUBLISHER_ID="11111111-2222-3333-4444-555555555555"',
        'CWS_EXTENSION_ID="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
        "export CWS_CLIENT_ID='file-client-id'",
        "CWS_CLIENT_SECRET=file-secret # inline comment",
        "CWS_REFRESH_TOKEN=file-refresh",
      ].join("\n")
    );
    assert.equal(parsed.CWS_PUBLISHER_ID, "11111111-2222-3333-4444-555555555555");
    assert.equal(parsed.CWS_EXTENSION_ID, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    assert.equal(parsed.CWS_CLIENT_ID, "file-client-id");
    assert.equal(parsed.CWS_CLIENT_SECRET, "file-secret");
    assert.equal(parsed.CWS_REFRESH_TOKEN, "file-refresh");

    const envFile = path.join(tmpDir, ".env.cws");
    fs.writeFileSync(
      envFile,
      [
        "CWS_PUBLISHER_ID=11111111-2222-3333-4444-555555555555",
        "CWS_EXTENSION_ID=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "CWS_CLIENT_ID=from-file",
        "CWS_CLIENT_SECRET=secret-from-file",
        "CWS_REFRESH_TOKEN=token-from-file",
      ].join("\n"),
      "utf8"
    );

    const loaded = loadCwsEnv({ CWS_CLIENT_ID: "from-env" }, envFile);
    assert.equal(loaded.missing.length, 0);
    assert.equal(loaded.env.CWS_CLIENT_ID, "from-env");
    assert.equal(loaded.env.CWS_EXTENSION_ID, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");

    const fakeZip = path.join(tmpDir, "fake.zip");
    fs.writeFileSync(fakeZip, Buffer.from("not a real zip archive at all"));
    assert.throws(() => verifyZipPackage({ zipPath: fakeZip }), /valid ZIP header/);
    assert.throws(
      () => verifyZipPackage({ zipPath: path.join(tmpDir, "does-not-exist.zip") }),
      /Release zip not found/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("publishToCws exercises CWS API v2 OAuth + upload + publish flow and surfaces HTTP/item errors with mocked fetch", async () => {
  const { tmpDir, zipPath } = buildTempZipCopy();
  const missingEnvFile = path.join(tmpDir, "nonexistent.env.cws");
  const baseEnv = {
    CWS_PUBLISHER_ID: "11111111-2222-3333-4444-555555555555",
    CWS_EXTENSION_ID: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    CWS_CLIENT_ID: "my-client-id",
    CWS_CLIENT_SECRET: "super-secret-value-do-not-leak",
    CWS_REFRESH_TOKEN: "super-refresh-token-do-not-leak",
  };
  const silentLog = { log() {} };

  try {
    // 1. Happy path via CWS API v2 with IN_PROGRESS polling + DEFAULT_PUBLISH
    const calls = [];
    const okFetch = async (url, init = {}) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body });
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "tok_123" }), { status: 200 });
      }
      if (url.endsWith("/upload/v2/publishers/11111111-2222-3333-4444-555555555555/items/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:upload")) {
        assert.equal(init.method, "POST");
        assert.equal(init.headers.Authorization, "Bearer tok_123");
        return new Response(JSON.stringify({ uploadState: "IN_PROGRESS", crxVersion: EXT_MANIFEST.version }), { status: 200 });
      }
      if (url.endsWith("/v2/publishers/11111111-2222-3333-4444-555555555555/items/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:fetchStatus")) {
        assert.equal(init.method, "GET");
        return new Response(JSON.stringify({ lastAsyncUploadState: "SUCCEEDED" }), { status: 200 });
      }
      if (url.endsWith("/v2/publishers/11111111-2222-3333-4444-555555555555/items/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:publish")) {
        assert.equal(init.method, "POST");
        assert.deepEqual(JSON.parse(init.body), { publishType: "DEFAULT_PUBLISH" });
        return new Response(JSON.stringify({ state: "PENDING_REVIEW" }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await publishToCws({
      opts: parseArgs(["--publish-target", "default", "--zip", zipPath, "--cws-env", missingEnvFile]),
      baseEnv,
      fetchImpl: okFetch,
      sleepImpl: async () => {},
      logger: silentLog,
    });
    assert.equal(res.dryRun, false);
    assert.equal(calls.length, 4);
    assert.equal(res.uploadResult.uploadState, "SUCCEEDED");
    assert.equal(res.publishResult.state, "PENDING_REVIEW");

    // A replacement may only withdraw the requested revision, never any other submission.
    const revision = (version, state = "PENDING_REVIEW") => ({
      state, distributionChannels: [{crxVersion:version}],
    });
    const replace = async (revisions, cancelStatus = 200) => {
      calls.length = 0;
      return publishToCws({
        opts: parseArgs(["--replace-pending", "0.3.3", "--zip", zipPath, "--cws-env", missingEnvFile]),
        baseEnv, logger:silentLog, sleepImpl:async()=>{},
        fetchImpl:async (url, init) => {
          if (url.endsWith(":fetchStatus") && revisions.length) {
            calls.push({url});
            return Response.json({submittedItemRevisionStatus:revisions.shift()});
          }
          if (url.endsWith(":cancelSubmission")) {
            calls.push({url});
            assert.equal(init.method, "POST");
            assert.equal(init.body, undefined);
            return new Response(null,{status:cancelStatus});
          }
          return okFetch(url,init);
        },
      });
    };
    const previous = revision("0.3.3");
    for (const other of [revision("0.3.4"),revision("0.3.3","STAGED"),
        {state:"PENDING_REVIEW"},revision(undefined),
        {...previous,distributionChannels:[{crxVersion:"0.3.3"},{crxVersion:"0.3.4"}]}]) {
      await assert.rejects(replace([other]),/No review cancelled/);
      assert.equal(calls.length,2);
    }
    await assert.rejects(replace([previous],403),/cancellation failed/);
    assert.equal(calls.length,3);
    await assert.rejects(replace(Array(7).fill(previous)),/still present/);
    assert.equal(calls.filter(c=>c.url.endsWith(":cancelSubmission")).length,1);
    assert.ok(!calls.some(c=>c.url.endsWith(":upload")));
    await replace([undefined]);
    assert.ok(!calls.some(c=>c.url.endsWith(":cancelSubmission")));
    await replace([previous,previous,undefined]);
    assert.deepEqual(calls.slice(1).map(c=>c.url.split(":").at(-1)),
      ["fetchStatus","cancelSubmission","fetchStatus","fetchStatus","upload","fetchStatus","publish"]);

    // 2. OAuth failure reports HTTP status without leaking secrets
    const badAuthFetch = async () =>
      new Response(JSON.stringify({ error: "invalid_grant", error_description: "Token expired" }), {
        status: 400,
      });
    await assert.rejects(
      () =>
        publishToCws({
          opts: parseArgs(["--zip", zipPath, "--cws-env", missingEnvFile]),
          baseEnv,
          fetchImpl: badAuthFetch,
          logger: silentLog,
        }),
      (err) => {
        assert.match(err.message, /HTTP 400/);
        assert.match(err.message, /invalid_grant: Token expired/);
        assert.doesNotMatch(err.message, /super-secret-value-do-not-leak/);
        assert.doesNotMatch(err.message, /super-refresh-token-do-not-leak/);
        return true;
      }
    );

    // 3. formatItemErrors formats v2 error objects cleanly
    assert.match(
      formatItemErrors({ error: { code: 403, message: "Permission denied" } }),
      /\[403\] Permission denied/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
