// Use plain playwright — we connect to the user's real Chrome, no stealth patches needed.
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';

const BASE_URL = 'https://chatgpt.com/backend-api';
const OUTPUT_DIR = process.env.EXPORT_DIR ?? path.join(process.cwd(), 'export');
const CONVERSATIONS_DIR = path.join(OUTPUT_DIR, 'conversations');
const CDP_URL = process.env.CDP_URL ?? 'http://localhost:9222';
const CHROME_PROFILE_DIR = path.join(process.cwd(), '.chrome-profile');
const PAGE_LIMIT = 100;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function prompt(question: string): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(question, () => { rl.close(); resolve(); }));
}

/** Random jitter between min and max ms — keeps request cadence human-looking. */
function jitter(min = 300, max = 900): Promise<void> {
  return sleep(Math.floor(Math.random() * (max - min + 1)) + min);
}

/**
 * Fetch the short-lived Bearer token from ChatGPT's Next.js session endpoint.
 * Cookies are sent automatically (same-origin fetch inside the page).
 * The token is cached and refreshed every 50 minutes.
 */
let cachedToken = '';
let tokenFetchedAt = 0;
const TOKEN_TTL_MS = 50 * 60 * 1000;

async function getAccessToken(page: Page): Promise<string> {
  if (cachedToken && Date.now() - tokenFetchedAt < TOKEN_TTL_MS) return cachedToken;

  const token = await page.evaluate(async () => {
    const res = await fetch('/api/auth/session', { credentials: 'include' });
    if (!res.ok) throw new Error(`Session endpoint returned ${res.status}`);
    const data = await res.json() as { accessToken?: string };
    if (!data.accessToken) throw new Error('No accessToken in session response — are you logged in?');
    return data.accessToken;
  });

  cachedToken = token;
  tokenFetchedAt = Date.now();
  return token;
}

/**
 * Run a fetch() *inside the browser page* with the Bearer token so the request
 * is authenticated and indistinguishable from normal ChatGPT traffic.
 */
async function browserFetch(page: Page, url: string, token: string): Promise<unknown> {
  const result = await page.evaluate(async ({ fetchUrl, authToken }: { fetchUrl: string; authToken: string }) => {
    const res = await fetch(fetchUrl, {
      credentials: 'include',
      headers: { Authorization: `Bearer ${authToken}` },
    });
    if (!res.ok) return { __error: res.status };
    return res.json();
  }, { fetchUrl: url, authToken: token });

  const r = result as { __error?: number };
  if (r.__error) throw Object.assign(new Error(`HTTP ${r.__error}`), { status: r.__error });
  return result;
}

async function fetchWithRetry(page: Page, url: string, retries = 4): Promise<unknown> {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const token = await getAccessToken(page);
      return await browserFetch(page, url, token);
    } catch (err: unknown) {
      const status = (err as { status?: number }).status;

      if (status === 401) {
        // Token expired mid-export — force a fresh fetch next attempt
        cachedToken = '';
        if (attempt === retries) throw err;
        continue;
      }

      if (status === 429) {
        const waitMs = attempt * 15_000;
        console.warn(`\nRate limited. Waiting ${waitMs / 1000}s before retry ${attempt}/${retries}...`);
        await sleep(waitMs);
        continue;
      }

      if (attempt === retries) throw err;
      await sleep(attempt * 3000);
    }
  }

  throw new Error(`Unreachable: exhausted retries for ${url}`);
}

interface ConversationItem {
  id: string;
  title: string;
}

interface ConversationsPage {
  items: ConversationItem[];
  total: number;
}

async function fetchAllConversations(page: Page): Promise<ConversationItem[]> {
  const all: ConversationItem[] = [];
  let offset = 0;

  while (true) {
    const url = `${BASE_URL}/conversations?offset=${offset}&limit=${PAGE_LIMIT}&order=updated`;
    const p = (await fetchWithRetry(page, url)) as ConversationsPage;

    all.push(...p.items);
    process.stdout.write(`\r  Fetched ${all.length} / ${p.total} conversations`);

    if (all.length >= p.total) break;

    offset += PAGE_LIMIT;
    await jitter(500, 1200);
  }

  console.log();
  return all;
}

async function main() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.mkdirSync(CONVERSATIONS_DIR, { recursive: true });
  fs.mkdirSync(CHROME_PROFILE_DIR, { recursive: true });

  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(' ChatGPT Export — CDP mode (uses YOUR real Chrome)');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
  console.log('Step 1: Quit Chrome if it is currently running.\n');
  console.log('Step 2: Re-open Chrome with remote debugging enabled:\n');
  console.log(`  /Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome \\`);
  console.log(`    --remote-debugging-port=9222 \\`);
  console.log(`    --user-data-dir=${CHROME_PROFILE_DIR}\n`);
  console.log('Step 3: Navigate to https://chatgpt.com and log in.');
  console.log('        (First run only — the profile is saved for future runs.)\n');

  await prompt('Press ENTER here once you are logged in to ChatGPT...\n');

  // Connect to the already-running Chrome — no automation fingerprint
  let browser;
  try {
    browser = await chromium.connectOverCDP(CDP_URL);
  } catch {
    console.error(`\nCould not connect to Chrome at ${CDP_URL}.`);
    console.error('Make sure Chrome was launched with --remote-debugging-port=9222 and is still running.');
    process.exit(1);
  }

  const context = browser.contexts()[0];
  if (!context) {
    console.error('No browser context found. Open a tab in Chrome and try again.');
    process.exit(1);
  }

  // Find the ChatGPT tab, or open one
  let page = context.pages().find(p => p.url().includes('chatgpt.com')) ?? null;
  if (!page) {
    console.log('No ChatGPT tab found — opening one...');
    page = await context.newPage();
    await page.goto('https://chatgpt.com', { waitUntil: 'domcontentloaded' });
    await prompt('Log in if needed, then press ENTER to continue...\n');
  } else {
    console.log(`Found ChatGPT tab: ${page.url()}`);
  }

  // Verify auth works before starting the bulk export
  process.stdout.write('\nVerifying authentication... ');
  try {
    await getAccessToken(page);
    console.log('OK\n');
  } catch (err) {
    console.error(`FAILED\n\n${err}\n`);
    console.error('Make sure you are fully logged in to ChatGPT, then re-run.');
    await browser.close();
    process.exit(1);
  }

  console.log('Starting export...\n');

  // ── Step 1: fetch all conversation summaries ─────────────────────────────
  console.log('Fetching conversation list...');
  const conversations = await fetchAllConversations(page);

  const summaryPath = path.join(OUTPUT_DIR, 'conversations.json');
  fs.writeFileSync(summaryPath, JSON.stringify({ items: conversations, total: conversations.length }, null, 2));
  console.log(`Saved summary → ${summaryPath}\n`);

  // ── Step 2: fetch full data for each conversation ────────────────────────
  console.log('Fetching full conversation data...');
  let saved = 0;
  let skipped = 0;
  let failed = 0;

  for (let i = 0; i < conversations.length; i++) {
    const conv = conversations[i];
    const filePath = path.join(CONVERSATIONS_DIR, `${conv.id}.json`);
    const label = `[${i + 1}/${conversations.length}]`;

    if (fs.existsSync(filePath)) {
      skipped++;
      process.stdout.write(`\r${label} Saved: ${saved} | Skipped: ${skipped} | Failed: ${failed}  `);
      continue;
    }

    try {
      const data = await fetchWithRetry(page, `${BASE_URL}/conversation/${conv.id}`);
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
      saved++;
    } catch (err) {
      failed++;
      console.error(`\n${label} Failed "${conv.title}" (${conv.id}): ${err}`);
    }

    process.stdout.write(`\r${label} Saved: ${saved} | Skipped: ${skipped} | Failed: ${failed}  `);
    await jitter();
  }

  console.log(`\n\nExport complete!`);
  console.log(`  Saved:   ${saved}`);
  console.log(`  Skipped: ${skipped} (already existed)`);
  console.log(`  Failed:  ${failed}`);
  console.log(`\nOutput directory: ${OUTPUT_DIR}`);

  // Disconnect without closing the user's browser
  await browser.close();
}

main().catch(err => {
  console.error('\nFatal error:', err);
  process.exit(1);
});
