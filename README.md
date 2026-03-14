# chatgpt-export

> **Note:** ChatGPT has a built-in export feature under **Settings → Data Controls → Export data**. Use that first. This tool is intended as a fallback for cases where the official export is unavailable, incomplete, or inaccessible (e.g. account restrictions, workspace/enterprise plans, or export emails that never arrive).

Exports all of your ChatGPT conversations to JSON files using Playwright and your real Chrome browser. Bypasses Cloudflare by connecting to an already-running Chrome instance over CDP rather than launching an automation-controlled browser.

## How it works

1. You launch Chrome manually with remote debugging enabled
2. You log in to ChatGPT normally (no bot detection issues)
3. The script connects to that Chrome session, fetches a Bearer token from `/api/auth/session`, and uses it to paginate through all conversations via the private API
4. Each conversation is saved as a JSON file in `export/conversations/<id>.json`

Existing files are skipped on re-runs, so it's safe to interrupt and resume.

## Requirements

- Node.js 18+
- Google Chrome installed at `/Applications/Google Chrome.app` (macOS default)

## Setup

```bash
npm install
```

## Usage

### Step 1 — Quit Chrome

Close all Chrome windows completely.

### Step 2 — Launch Chrome with remote debugging

```bash
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome \
  --remote-debugging-port=9222 \
  --user-data-dir="$(pwd)/.chrome-profile"
```

The `.chrome-profile` directory is a dedicated Chrome profile stored in this project folder. On the first run you will need to log in to ChatGPT. Subsequent runs reuse the saved session.

### Step 3 — Run the export

In a separate terminal:

```bash
npm run export
```

Press **Enter** when prompted (once you are logged in to ChatGPT in the Chrome window). The script will:

- Fetch the full list of conversations
- Save a summary to `export/conversations.json`
- Download each conversation to `export/conversations/<id>.json`

Progress is printed as it runs:

```
Fetching conversation list...
  Fetched 350 / 350 conversations

Fetching full conversation data...
[350/350] Saved: 312 | Skipped: 38 | Failed: 0

Export complete!
  Saved:   312
  Skipped: 38 (already existed)
  Failed:  0

Output directory: /path/to/chatgpt-export/export
```

## Output structure

```
export/
  conversations.json          # list of all conversations (id + title)
  conversations/
    <conversation-id>.json    # full message tree for each conversation
```

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `EXPORT_DIR` | `./export` | Where to write output files |
| `CDP_URL` | `http://localhost:9222` | Chrome DevTools Protocol endpoint |

Example:

```bash
EXPORT_DIR=~/Desktop/my-chatgpt-backup npm run export
```

## Notes

- The Bearer token auto-refreshes every 50 minutes, so long exports won't fail mid-way
- Requests use randomized delays (300–900ms) to avoid rate limiting
- If you hit a 429, the script backs off and retries automatically
