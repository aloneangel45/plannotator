/**
 * Throwaway measurement (not for a PR): how long after a code review opens do
 * its semantic results appear. Three fixture repos (small, medium, large) of
 * TypeScript and Python with moved, moved-and-edited, renamed and edited
 * functions; each run starts a fresh `plannotator review` and a fresh browser
 * context and records, from navigation start: first diff painted, first sem
 * chip with a count, each file's own result, and the review-wide list landing
 * (the Semantic diff row's count). Raw rows go to SEM_TIMING_OUT.
 */

import { chromium, expect, test, webkit, type Browser } from '@playwright/test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { inboxScratch, removeInboxScratch } from './inbox-scratch';
import { NO_BROWSER } from '../helpers/no-browser';

const repo = resolve(__dirname, '../..');
const binary = resolve(process.env.PLANNOTATOR_E2E_BINARY ?? join(repo, '.local/plannotator'));
const out = resolve(process.env.SEM_TIMING_OUT ?? join(repo, '.local/sem-timing/results.jsonl'));
const RUNS = Number(process.env.SEM_TIMING_RUNS ?? 5);
const BROWSERS = (process.env.SEM_TIMING_BROWSERS ?? 'chromium,webkit').split(',');
const SIZES = (process.env.SEM_TIMING_SIZES ?? 'small,medium,large').split(',');

type Size = { name: string; files: number; fns: number; moves: number; pyEvery: number };
const SIZE: Record<string, Size> = {
  small: { name: 'small', files: 3, fns: 12, moves: 1, pyEvery: 3 },
  medium: { name: 'medium', files: 30, fns: 24, moves: 3, pyEvery: 5 },
  large: { name: 'large', files: 200, fns: 24, moves: 3, pyEvery: 5 },
};

let seed = 1;
const rand = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
const pick = <T,>(list: readonly T[]) => list[Math.floor(rand() * list.length)]!;
const VERBS = ['load', 'save', 'build', 'parse', 'render', 'merge', 'resolve', 'collect', 'normalize', 'validate', 'format', 'compute', 'apply', 'fetch', 'sync'];
const NOUNS = ['User', 'Order', 'Invoice', 'Session', 'Token', 'Report', 'Account', 'Payment', 'Profile', 'Cart', 'Draft', 'Schedule', 'Rule', 'Ledger', 'Ticket'];
const FIELDS = ['id', 'name', 'total', 'status', 'createdAt', 'owner', 'items', 'region', 'limit', 'score'];

type Fn = { name: string; lines: string[]; local: string };

function tsFn(name: string): Fn {
  const local = pick(['rows', 'entries', 'values', 'parts', 'records']);
  const f1 = pick(FIELDS), f2 = pick(FIELDS), f3 = pick(FIELDS);
  const n = Math.floor(rand() * 90) + 3;
  return {
    name,
    local,
    lines: [
      `export function ${name}(input: Record<string, unknown>[], options: { limit?: number } = {}) {`,
      `  const ${local} = input.filter((row) => row.${f1} != null);`,
      `  const limit = options.limit ?? ${n};`,
      `  const result: Record<string, unknown>[] = [];`,
      `  for (const row of ${local}.slice(0, limit)) {`,
      `    if (row.${f2} === undefined) continue;`,
      `    result.push({ ${f1}: row.${f1}, ${f2}: row.${f2}, ${f3}: String(row.${f3} ?? '') });`,
      `  }`,
      `  return result.sort((a, b) => String(a.${f1}).localeCompare(String(b.${f1})));`,
      `}`,
    ],
  };
}

function pyFn(name: string): Fn {
  const local = pick(['rows', 'entries', 'values', 'parts', 'records']);
  const f1 = pick(FIELDS), f2 = pick(FIELDS), f3 = pick(FIELDS);
  const n = Math.floor(rand() * 90) + 3;
  const snake = name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  return {
    name: snake,
    local,
    lines: [
      `def ${snake}(items, limit=${n}):`,
      `    ${local} = [row for row in items if row.get("${f1}") is not None]`,
      `    result = []`,
      `    for row in ${local}[:limit]:`,
      `        if row.get("${f2}") is None:`,
      `            continue`,
      `        result.append({"${f1}": row["${f1}"], "${f2}": row["${f2}"], "${f3}": str(row.get("${f3}", ""))})`,
      `    result.sort(key=lambda r: str(r["${f1}"]))`,
      `    return result`,
    ],
  };
}

function render(fns: Fn[], py: boolean): string {
  const head = py ? 'import json\n\n\n' : "import { log } from './log';\n\n";
  return head + fns.map((fn) => fn.lines.join('\n')).join(py ? '\n\n\n' : '\n\n') + '\n';
}

function fileContents(size: Size, index: number): { path: string; before: string; after: string } {
  const py = (index + 1) % size.pyEvery === 0;
  const make = py ? pyFn : tsFn;
  const used = new Set<string>();
  const fns: Fn[] = [];
  while (fns.length < size.fns) {
    const name = `${pick(VERBS)}${pick(NOUNS)}${pick(NOUNS)}`;
    if (used.has(name)) continue;
    used.add(name);
    fns.push(make(name));
  }
  const after = fns.map((fn) => ({ ...fn, lines: [...fn.lines] }));
  for (let m = 0; m < size.moves; m++) {
    const from = Math.floor(rand() * after.length);
    const [moved] = after.splice(from, 1);
    if (m === 0) moved!.lines[2] = moved!.lines[2]!.replace(/\d+/, (d) => String(Number(d) + 7));
    let to = Math.floor(rand() * after.length);
    if (Math.abs(to - from) < 3) to = (from + Math.floor(after.length / 2)) % after.length;
    after.splice(to, 0, moved!);
  }
  const renamed = after[Math.floor(rand() * after.length)]!;
  renamed.lines = renamed.lines.map((line) => line.replace(new RegExp(`\\b${renamed.local}\\b`, 'g'), `${renamed.local}List`));
  const edited = after[Math.floor(rand() * after.length)]!;
  edited.lines.splice(edited.lines.length - 1, 0, py ? '    # keeps order stable' : '  // keeps order stable');
  after.splice(Math.floor(rand() * after.length), 1);
  after.push(make(`extra${pick(NOUNS)}${index}`));
  const dir = `src/${pick(['core', 'billing', 'accounts', 'reports', 'sync'])}`;
  const path = `${dir}/${py ? fns[0]!.name : fns[0]!.name}_${index}.${py ? 'py' : 'ts'}`;
  return { path, before: render(fns, py), after: render(after, py) };
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

function makeRepo(root: string, size: Size): { dir: string; files: number; added: number; deleted: number } {
  seed = size.files * 7919 + 13;
  const dir = join(root, `repo-${size.name}`);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'e2e@example.com');
  git(dir, 'config', 'user.name', 'e2e');
  const files = Array.from({ length: size.files }, (_, i) => fileContents(size, i));
  for (const file of files) {
    mkdirSync(dirname(join(dir, file.path)), { recursive: true });
    writeFileSync(join(dir, file.path), file.before);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  for (const file of files) writeFileSync(join(dir, file.path), file.after);
  let added = 0, deleted = 0;
  for (const line of git(dir, 'diff', '--numstat').trim().split('\n')) {
    const [a, d] = line.split('\t');
    added += Number(a);
    deleted += Number(d);
  }
  return { dir, files: files.length, added, deleted };
}

async function startReview(root: string, cwd: string, run: string) {
  const home = join(root, `home-${run}`);
  const dataDir = join(home, 'data');
  mkdirSync(dataDir, { recursive: true });
  const readyFile = join(home, 'ready.jsonl');
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    PLANNOTATOR_RELAY_URL: 'http://127.0.0.1:9',
    PLANNOTATOR_DATA_DIR: dataDir,
    PLANNOTATOR_READY_FILE: readyFile,
    PLANNOTATOR_BROWSER: NO_BROWSER,
    NO_BROWSER,
    PLANNOTATOR_SKIP_BROWSER_OPEN: '1',
    PLANNOTATOR_REMOTE: '0',
    PLANNOTATOR_INBOX_CONNECT: '0',
    PLANNOTATOR_AI: 'disabled',
    PLANNOTATOR_UPDATE_CHECK: '0',
    PLANNOTATOR_GIT_REMOTE_CHECK: '0',
    PLANNOTATOR_FEEDBACK_URL: 'http://127.0.0.1:9/feedback',
    NO_ANON_PING: '1',
  };
  const started = Date.now();
  const child: ChildProcess = spawn(binary, ['review'], { env, cwd, stdio: 'ignore' });
  await expect.poll(() => (existsSync(readyFile) ? readFileSync(readyFile, 'utf8') : ''), { timeout: 60_000, intervals: [50] }).toContain('"url"');
  const serverReadyMs = Date.now() - started;
  const url = (JSON.parse(readFileSync(readyFile, 'utf8').trim().split('\n')[0]!) as { url: string }).url;
  const close = async () => {
    await fetch(new URL('/api/exit', url), { method: 'POST' }).catch(() => {});
    if (child.exitCode === null) {
      await new Promise((done) => {
        const timer = setTimeout(done, 5_000);
        child.once('exit', () => {
          clearTimeout(timer);
          done(undefined);
        });
      });
      // inbox-guard: own child (the review CLI this test spawned, never an Inbox)
      if (child.exitCode === null) child.kill('SIGTERM');
    }
  };
  return { url, close, serverReadyMs };
}

const PROBE = () => {
  const w = window as unknown as { __semTiming: Record<string, unknown> };
  const t: { diff?: number; chip?: number; list?: number; listCount?: number; perFile: Record<string, number>; pendingGone?: number } = { perFile: {} };
  w.__semTiming = t as unknown as Record<string, unknown>;
  const tick = () => {
    const now = performance.now();
    if (t.diff == null) {
      for (const host of document.querySelectorAll('diffs-container')) {
        if ((host as HTMLElement).shadowRoot?.querySelector('[data-line]')) {
          t.diff = now;
          break;
        }
      }
    }
    for (const el of document.querySelectorAll('[data-semantic-file-badge]')) {
      const v = el.getAttribute('data-semantic-file-badge');
      const header = el.closest('[data-file-header]');
      const key = header?.textContent?.match(/[\w/.-]+\.(ts|py)/)?.[0] ?? '?';
      if (v && v !== 'pending' && v !== '0' && t.chip == null) t.chip = now;
      const note = el.getAttribute('data-semantic-note');
      if ((note === 'semantic' || note === 'off') && t.perFile[key] == null) t.perFile[key] = now;
    }
    if (t.list == null) {
      const count = document.querySelector('[data-semantic-diff-count]');
      if (count) {
        t.list = now;
        t.listCount = Number(count.textContent?.match(/\d+/)?.[0] ?? -1);
      }
    }
    if (t.diff != null && t.pendingGone == null && document.querySelectorAll('[data-semantic-file-badge]').length > 0 && document.querySelectorAll('[data-semantic-file-badge="pending"]').length === 0) t.pendingGone = now;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};

const LAUNCH = { chromium, webkit };
const browsers: Partial<Record<string, Browser>> = {};
test.afterAll(async () => {
  for (const b of Object.values(browsers)) await b?.close();
});

for (const browserName of BROWSERS) {
  for (const sizeName of SIZES) {
    test(`${browserName} ${sizeName}`, async () => {
      test.setTimeout(30 * 60_000);
      const size = SIZE[sizeName]!;
      const root = inboxScratch(`sem-timing-${sizeName}`);
      try {
        const fixture = makeRepo(root, size);
        console.log(`[sem-timing] ${browserName} ${sizeName}: ${fixture.files} files, +${fixture.added} -${fixture.deleted}`);
        const browser = (browsers[browserName] ??= await LAUNCH[browserName as 'chromium' | 'webkit'].launch({ headless: true, args: [] }));
        for (let run = 0; run < RUNS + 1; run++) {
          const session = await startReview(root, fixture.dir, `${browserName}-${run}`);
          try {
            const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
            const seen = ['plannotator-plan-look-choice-resolved=true', 'plannotator-edit-mode-announcement-seen=3', 'plannotator-announce-tui-herdr-seen=1', 'plannotator-announce-inbox-seen=1', 'plannotator-announce-ask-session-seen=1', 'plannotator-announce-agent-tool-seen=1', 'plannotator-guide-intro-seen=2', 'plannotator-guide-hint-acked=true', 'plannotator-review-dest-spotlight-seen=1', 'plannotator-auto-viewed-notice-seen=1'];
            await context.addCookies(seen.map((pair) => ({ name: pair.split('=')[0]!, value: pair.split('=')[1]!, url: session.url })));
            await context.addInitScript(PROBE);
            const page = await context.newPage();
            await page.goto(session.url);
            await page.waitForFunction(() => (window as unknown as { __semTiming?: { list?: number } }).__semTiming?.list != null, null, { timeout: 180_000, polling: 100 });
            await page.waitForTimeout(1500);
            const t = (await page.evaluate(() => (window as unknown as { __semTiming: unknown }).__semTiming)) as { diff?: number; chip?: number; list?: number; listCount?: number; pendingGone?: number; perFile: Record<string, number> };
            const per = Object.values(t.perFile).sort((a, b) => a - b);
            const row = {
              browser: browserName,
              size: sizeName,
              run,
              warmup: run === 0,
              files: fixture.files,
              added: fixture.added,
              deleted: fixture.deleted,
              serverReadyMs: session.serverReadyMs,
              diffMs: t.diff != null ? Math.round(t.diff) : null,
              firstChipMs: t.chip != null ? Math.round(t.chip) : null,
              listMs: t.list != null ? Math.round(t.list) : null,
              listCount: t.listCount ?? null,
              pendingGoneMs: t.pendingGone != null ? Math.round(t.pendingGone) : null,
              perFileCount: per.length,
              perFileFirstMs: per.length ? Math.round(per[0]!) : null,
              perFileLastMs: per.length ? Math.round(per[per.length - 1]!) : null,
              perFile: Object.fromEntries(Object.entries(t.perFile).map(([k, v]) => [k, Math.round(v)])),
              cores: (await import('node:os')).cpus().length,
            };
            console.log(`[sem-timing] ${JSON.stringify({ ...row, perFile: undefined })}`);
            mkdirSync(dirname(out), { recursive: true });
            appendFileSync(out, JSON.stringify(row) + '\n');
            await context.close();
          } finally {
            await session.close();
          }
        }
      } finally {
        await removeInboxScratch(root);
      }
    });
  }
}
