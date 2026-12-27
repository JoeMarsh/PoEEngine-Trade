# Automated Chrome Web Store Publishing Setup

This 5-minute guide covers setting up automated Chrome Web Store uploads and publishing for **PoE Engine Trade Copilot** via `scripts/publish-cws.mjs` and `.github/workflows/publish-cws.yml`.

> **Prerequisite:** Upload the first release zip manually once in the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole) so Google assigns a permanent 32-character Extension ID.

## 1. Find `CWS_EXTENSION_ID`

1. Open the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole) and select **PoE Engine Trade Copilot**.
2. Copy the 32-character extension ID shown under the extension title (or from the dashboard URL `.../devconsole/<publisher>/<CWS_EXTENSION_ID>/edit`).

## 2. Create `CWS_CLIENT_ID` and `CWS_CLIENT_SECRET`

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create or select a project.
2. Go to **APIs & Services -> Library**, search for **Chrome Web Store API**, and click **Enable**.
3. Go to **APIs & Services -> OAuth consent screen**:
   - Choose **External** (or **Internal** if using Google Workspace), enter an app name and support email, and save.
   - Add your developer Google account under **Test users**.
   - **Important:** While an External OAuth app is in **Testing** status, Google expires refresh tokens after 7 days. Publish the OAuth consent screen to **In production** once verified so `CWS_REFRESH_TOKEN` stays valid long-term.
4. Go to **APIs & Services -> Credentials -> Create Credentials -> OAuth client ID**:
   - Select **Web application** (or **Desktop app**).
   - If using OAuth 2.0 Playground in Step 3, add `https://developers.google.com/oauthplayground` under **Authorized redirect URIs**.
   - Click **Create** and copy the **Client ID** (`CWS_CLIENT_ID`) and **Client secret** (`CWS_CLIENT_SECRET`).

## 3. Generate `CWS_REFRESH_TOKEN` and Save All 4 Secrets (Fastest: 1-Command Helper)

If you created a **Desktop app** OAuth client in Step 2 (no redirect URI setup needed) and are signed into `gh`:

```bash
npm run setup:cws
```

This prompts for `CWS_EXTENSION_ID`, `CWS_CLIENT_ID`, and `CWS_CLIENT_SECRET`, opens Google's OAuth consent screen, catches the local `http://127.0.0.1:48123/callback` redirect automatically, exchanges the code for `CWS_REFRESH_TOKEN`, saves all 4 secrets to GitHub Actions via `gh secret set`, and triggers a dry-run workflow verification.

### Manual Option A: Google OAuth 2.0 Playground

1. Open [Google OAuth 2.0 Playground](https://developers.google.com/oauthplayground/).
2. Click the gear icon (**OAuth 2.0 configuration**) in the top right:
   - Check **Use your own OAuth credentials**.
   - Paste your `CWS_CLIENT_ID` and `CWS_CLIENT_SECRET`.
3. In **Step 1 (Select & authorize APIs)**, enter the scope manually:
   ```text
   https://www.googleapis.com/auth/chromewebstore
   ```
   Click **Authorize APIs** and sign in with the Google account that owns the Chrome Web Store item.
4. In **Step 2 (Exchange authorization code for tokens)**, click **Exchange authorization code for tokens** and copy the `refresh_token` value (`CWS_REFRESH_TOKEN`).

### Option B: Direct Browser URL + `curl`

1. Open this URL in your browser (replace `<CLIENT_ID>`):
   ```text
   https://accounts.google.com/o/oauth2/auth?response_type=code&scope=https://www.googleapis.com/auth/chromewebstore&client_id=<CLIENT_ID>&redirect_uri=urn:ietf:wg:oauth:2.0:oob&access_type=offline&prompt=consent
   ```
   *(If using a Web application client with a custom redirect URI such as `http://localhost`, use that redirect URI and copy the `code=` query parameter from the redirect URL.)*
2. Exchange the returned authorization code for a refresh token:
   ```bash
   curl -X POST https://oauth2.googleapis.com/token \
     -d "client_id=<CWS_CLIENT_ID>" \
     -d "client_secret=<CWS_CLIENT_SECRET>" \
     -d "code=<AUTH_CODE>" \
     -d "grant_type=authorization_code" \
     -d "redirect_uri=<REDIRECT_URI>"
   ```
3. Copy `refresh_token` from the JSON response as `CWS_REFRESH_TOKEN`.

## 4. Add the 4 GitHub Actions Repository Secrets

In GitHub, open **Settings -> Secrets and variables -> Actions -> New repository secret** and add:

| Secret Name | Value |
| --- | --- |
| `CWS_PUBLISHER_ID` | Publisher UUID from the Developer Dashboard URL (`.../devconsole/<CWS_PUBLISHER_ID>/<CWS_EXTENSION_ID>/...`) |
| `CWS_EXTENSION_ID` | 32-character Chrome Web Store Extension ID |
| `CWS_CLIENT_ID` | Google Cloud OAuth 2.0 Client ID |
| `CWS_CLIENT_SECRET` | Google Cloud OAuth 2.0 Client Secret |
| `CWS_REFRESH_TOKEN` | Long-lived OAuth 2.0 Refresh Token for `chromewebstore` scope |

## 5. Verify and Release

### Local dry-run (no network calls, no secrets required)

```bash
npm run package
npm run publish:cws -- --dry-run
```

For optional local publishing, put the 4 values in a local `.env.cws` file (gitignored via `.env*` - never commit it) and run:

```bash
npm run publish:cws -- --publish-target trustedTesters
# or public store:
npm run publish:cws -- --publish-target default
```

### Automated GitHub Actions release

1. **Dry-run test:** Open **Actions -> Publish to Chrome Web Store -> Run workflow** with `dry_run: true`.
2. **Tag-triggered release:** Ensure `extension/manifest.json` and `package.json` have the new version (for example `0.3.0`), then push a matching tag:
   ```bash
   git tag v0.3.0
   git push origin v0.3.0
   ```
   The workflow verifies WASM integrity, runs all tests, checks that the tag matches `extension/manifest.json` and `package.json`, builds and archives the zip artifact, and uploads/publishes to the Chrome Web Store.

> **API note:** `scripts/publish-cws.mjs` uses Google's Chrome Web Store Publish API v1.1 (`chromewebstore.googleapis.com/upload/chromewebstore/v1.1/items/{id}`). Google has announced v1.1 sunset for June 30, 2027, so I plan to migrate this script to API v2 before then.
