#!/usr/bin/env node
/**
 * One-time interactive Chrome Web Store OAuth setup helper for PoE Engine Trade Copilot.
 *
 * Captures the Google OAuth 2.0 refresh token via a local loopback callback
 * (http://127.0.0.1:<port>/callback — supported natively by Google Cloud "Desktop app"
 * OAuth clients with zero redirect URI setup), exchanges the code for a long-lived
 * refresh token, and pushes all 4 GitHub Actions repository secrets via `gh secret set`.
 *
 * Never writes secrets to tracked files.
 *
 * Usage:
 *   npm run setup:cws
 *   node scripts/setup-cws-secrets.mjs --repo JoeMarsh/PoEEngine-Trade --write-env
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const CWS_SCOPE = "https://www.googleapis.com/auth/chromewebstore";
const DEFAULT_REPO = "JoeMarsh/PoEEngine-Trade";
const DEFAULT_PORT = 48123;

function parseArgs(argv) {
  const opts = {
    repo: DEFAULT_REPO,
    port: DEFAULT_PORT,
    publisherId: "",
    extensionId: "",
    clientId: "",
    clientSecret: "",
    writeEnv: false,
    skipGh: false,
    triggerDryRun: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && argv[i + 1]) opts.repo = argv[++i];
    else if (a === "--port" && argv[i + 1]) opts.port = Number(argv[++i]) || DEFAULT_PORT;
    else if (a === "--publisher-id" && argv[i + 1]) opts.publisherId = argv[++i].trim();
    else if (a === "--extension-id" && argv[i + 1]) opts.extensionId = argv[++i].trim();
    else if (a === "--client-id" && argv[i + 1]) opts.clientId = argv[++i].trim();
    else if (a === "--client-secret" && argv[i + 1]) opts.clientSecret = argv[++i].trim();
    else if (a === "--write-env") opts.writeEnv = true;
    else if (a === "--skip-gh") opts.skipGh = true;
    else if (a === "--no-dry-run") opts.triggerDryRun = false;
    else if (a === "-h" || a === "--help") {
      console.log(`Usage: node scripts/setup-cws-secrets.mjs [options]
  --repo <owner/name>     GitHub repo for secrets (default: ${DEFAULT_REPO})
  --extension-id <id>     32-char Chrome Web Store Extension ID
  --client-id <id>        Google Cloud OAuth 2.0 Client ID (Desktop app recommended)
  --client-secret <sec>   Google Cloud OAuth 2.0 Client Secret
  --port <num>            Local loopback callback port (default: ${DEFAULT_PORT})
  --write-env             Also write local gitignored .env.cws for local CLI publishing
  --skip-gh               Do not call gh secret set
  --no-dry-run            Skip triggering the GitHub Actions dry-run check after setting secrets`);
      process.exit(0);
    }
  }
  return opts;
}

function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

function waitForOAuthCode(port, timeoutMs = 5 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const u = new URL(req.url || "/", `http://127.0.0.1:${port}`);
        if (u.pathname !== "/callback") {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const err = u.searchParams.get("error");
        const code = u.searchParams.get("code");
        if (err) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<h2>Authorization failed</h2><p>${err}</p><p>You can close this tab.</p>`);
          cleanup();
          reject(new Error(`Google OAuth returned error: ${err}`));
          return;
        }
        if (!code) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("Missing code parameter");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h2>PoE Engine Trade Copilot authorized!</h2><p>Refresh token received. You can close this tab and return to the terminal.</p>");
        cleanup();
        resolve(code);
      } catch (e) {
        cleanup();
        reject(e);
      }
    });

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for Google OAuth browser callback (5 min)."));
    }, timeoutMs);

    function cleanup() {
      clearTimeout(timer);
      try { server.close(); } catch { /* ignore */ }
    }

    server.on("error", (err) => {
      cleanup();
      reject(err);
    });
    server.listen(port, "127.0.0.1");
  });
}

async function exchangeCodeForRefreshToken({ clientId, clientSecret, code, redirectUri }) {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    grant_type: "authorization_code",
    redirect_uri: redirectUri,
  });
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = null; }
  if (!res.ok || !json?.refresh_token) {
    throw new Error(
      `OAuth token exchange failed (HTTP ${res.status}): ${json?.error_description || json?.error || text}`
    );
  }
  return json.refresh_token;
}

function setGitHubSecret(repo, name, value) {
  const res = spawnSync("gh", ["secret", "set", name, "--repo", repo], {
    input: value,
    encoding: "utf8",
    stdio: ["pipe", "inherit", "inherit"],
  });
  if (res.status !== 0) {
    throw new Error(`gh secret set ${name} failed with exit code ${res.status}`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rl = readline.createInterface({ input, output });
  try {
    console.log("\n=== Chrome Web Store Auto-Publish One-Time Setup ===\n");
    console.log("Before starting, make sure you have:");
    console.log("  1. Your 32-char Extension ID from https://chrome.google.com/webstore/devconsole");
    console.log("  2. A Google Cloud OAuth 2.0 Client ID + Secret (Desktop app recommended)");
    console.log("     with Chrome Web Store API enabled at https://console.cloud.google.com/\n");

    const publisherId = opts.publisherId || (await rl.question("CWS_PUBLISHER_ID (UUID from devconsole URL): ")).trim();
    if (!/^[0-9a-f-]{36}$/i.test(publisherId)) {
      throw new Error(`Invalid CWS_PUBLISHER_ID "${publisherId}" (expected UUID).`);
    }
    const extensionId = opts.extensionId || (await rl.question("CWS_EXTENSION_ID (32 chars): ")).trim();
    if (!/^[a-p]{32}$/.test(extensionId)) {
      throw new Error(`Invalid CWS_EXTENSION_ID "${extensionId}" (expected 32 lowercase letters a-p).`);
    }
    const clientId = opts.clientId || (await rl.question("CWS_CLIENT_ID: ")).trim();
    if (!clientId) throw new Error("CWS_CLIENT_ID is required.");
    const clientSecret = opts.clientSecret || (await rl.question("CWS_CLIENT_SECRET: ")).trim();
    if (!clientSecret) throw new Error("CWS_CLIENT_SECRET is required.");

    const redirectUri = `http://127.0.0.1:${opts.port}/callback`;
    const authUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?" +
      new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: CWS_SCOPE,
        access_type: "offline",
        prompt: "consent",
      }).toString();

    console.log(`\nStarting local OAuth callback listener on ${redirectUri}...`);
    const codePromise = waitForOAuthCode(opts.port);
    console.log("Opening Google consent screen in your browser...");
    const opened = openBrowser(authUrl);
    if (!opened) {
      console.log("\nOpen this URL manually in your browser:\n" + authUrl + "\n");
    } else {
      console.log("If the browser did not open, visit:\n" + authUrl + "\n");
    }

    const code = await codePromise;
    console.log("Authorization code received. Exchanging for long-lived refresh token...");
    const refreshToken = await exchangeCodeForRefreshToken({
      clientId,
      clientSecret,
      code,
      redirectUri,
    });
    console.log("Refresh token acquired cleanly.");

    if (opts.writeEnv) {
      const envPath = path.join(REPO_ROOT, ".env.cws");
      const content = [
        `CWS_PUBLISHER_ID=${publisherId}`,
        `CWS_EXTENSION_ID=${extensionId}`,
        `CWS_CLIENT_ID=${clientId}`,
        `CWS_CLIENT_SECRET=${clientSecret}`,
        `CWS_REFRESH_TOKEN=${refreshToken}`,
        "",
      ].join("\n");
      fs.writeFileSync(envPath, content, { mode: 0o600 });
      console.log(`Wrote local gitignored credentials to ${envPath}`);
    }

    if (!opts.skipGh) {
      console.log(`\nSaving all 5 GitHub Actions secrets to ${opts.repo}...`);
      setGitHubSecret(opts.repo, "CWS_PUBLISHER_ID", publisherId);
      setGitHubSecret(opts.repo, "CWS_EXTENSION_ID", extensionId);
      setGitHubSecret(opts.repo, "CWS_CLIENT_ID", clientId);
      setGitHubSecret(opts.repo, "CWS_CLIENT_SECRET", clientSecret);
      setGitHubSecret(opts.repo, "CWS_REFRESH_TOKEN", refreshToken);
      console.log("All 4 GitHub Actions secrets saved.");

      if (opts.triggerDryRun) {
        console.log("\nTriggering publish-cws.yml dry-run verification on GitHub Actions...");
        const wf = spawnSync(
          "gh",
          ["workflow", "run", "publish-cws.yml", "--repo", opts.repo, "-f", "dry_run=true"],
          { stdio: "inherit" }
        );
        if (wf.status === 0) {
          console.log("Dry-run workflow dispatched! Check status with: gh run list --repo " + opts.repo);
        }
      }
    }

    console.log("\nDone! Future v* tags (or ecosystem sync releases) will now upload and publish to Chrome Web Store automatically.");
    console.log("To publish v0.3.0 right now, run:\n  git tag v0.3.0 && git push origin v0.3.0\n");
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(`\n[setup-cws-secrets] ERROR: ${err.message}`);
  process.exit(1);
});
