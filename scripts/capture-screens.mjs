#!/usr/bin/env node
// Captures console screenshots and exercises live UI flows across light/dark
// themes, multiple viewports, and both English and Simplified Chinese locales.
// Requires a running demo service (`npm run demo -- --fresh`) and Playwright
// with the system Chrome channel.
//
//   node scripts/capture-screens.mjs [--data-dir .data/demo] [--core-port 8766] [--out test-output/screens] [--docs] [--only a,b] [--not a,b]
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const option = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const dataDir = resolve(option('--data-dir', join(repoRoot, '.data', 'demo')));
const base = `http://127.0.0.1:${option('--core-port', '8766')}`;
const outDir = resolve(option('--out', join(repoRoot, 'test-output', 'screens')));
const docsDir = join(repoRoot, 'docs', 'images');
const updateDocs = argv.includes('--docs');
// Parts of names, separated by commas: groups that do not depend on each other can run at the same time.
const only = option('--only', undefined)?.split(',');
const not = option('--not', undefined)?.split(',') ?? [];
mkdirSync(outDir, { recursive: true });
const token = readFileSync(join(dataDir, 'admin-token.txt'), 'utf8').trim();

function loadPlaywright() {
  for (const from of [join(repoRoot, 'package.json'), join(process.env.APPDATA ?? '', 'npm', 'node_modules', 'playwright', 'package.json')]) {
    try {
      return createRequire(from)('playwright');
    } catch {
      // Try next installation path.
    }
  }
  throw new Error('playwright is not installed; run: npm install -g playwright');
}
const { chromium } = loadPlaywright();
const browser = await chromium.launch({ channel: 'chrome' });

function sanitizeBootstrap(payload) {
  if (!payload || typeof payload !== 'object' || !payload.result) {
    return payload;
  }
  const result = payload.result;
  if (result.service) {
    result.service.node_path = 'C:\\Program Files\\nodejs\\node.exe';
    result.service.stdio_entry = 'C:\\Tools\\AgentConversationMCP\\src\\mcp\\stdio.mjs';
    result.service.stdio_args = [
      'C:\\Tools\\AgentConversationMCP\\src\\mcp\\stdio.mjs',
      '--client',
      'codex',
    ];
  }
  if (Array.isArray(result.projects)) {
    for (const project of result.projects) {
      if (project.root_path) {
        project.root_path = 'C:\\Projects\\sensor-cleaning';
      }
    }
  }
  if (Array.isArray(result.sessions)) {
    for (const session of result.sessions) {
      if (session.claimed_cwd && session.claimed_cwd.includes('demo-project')) {
        session.claimed_cwd = 'C:\\Projects\\sensor-cleaning';
      }
    }
  }
  return payload;
}

async function open(theme, viewport, deviceScaleFactor = 1, lang = 'en') {
  const context = await browser.newContext({ viewport, deviceScaleFactor, locale: lang === 'zh-CN' ? 'zh-CN' : 'en-US' });
  await context.addInitScript(([tVal, lVal]) => {
    window.localStorage.setItem('acm.theme', tVal);
    window.localStorage.setItem('acm.lang', lVal);
  }, [theme, lang]);
  const page = await context.newPage();
  if (updateDocs) {
    // Replace local developer directory paths with generic example paths in docs screenshots.
    await page.route('**/api/v1/bootstrap', async (route) => {
      try {
        const response = await route.fetch();
        const json = sanitizeBootstrap(await response.json());
        await route.fulfill({ response, json });
      } catch (error) {
        if (!page.isClosed()) {
          throw error;
        }
      }
    });
  }
  const problems = [];
  page.on('console', (message) => message.type() === 'error' && problems.push(message.text()));
  page.on('pageerror', (error) => problems.push(String(error)));
  await page.goto(`${base}/#token=${token}`);
  await page.waitForSelector('.thread, .blank');
  await page.waitForTimeout(600);
  return { context, page, problems };
}

const report = [];
async function shot(name, theme, viewport, steps = async () => undefined, scale = 1, expected = undefined, lang = 'en') {
  if ((only !== undefined && !only.some((part) => name.includes(part))) || not.some((part) => name.includes(part))) {
    return;
  }
  const { context, page, problems } = await open(theme, viewport, scale, lang);
  try { await steps(page); } catch (error) {
    // What the page looked like says more than the line that waited.
    await page.screenshot({ path: join(outDir, `${name}.failed.png`) }).catch(() => undefined);
    throw error;
  }
  await page.waitForTimeout(350);
  const file = join(outDir, `${name}.png`);
  await page.screenshot({ path: file });
  const overflow = await page.evaluate(() => {
    const sheet = document.querySelector('.thread');
    const clipped = sheet === null ? 0 : Math.max(0, ...[...sheet.querySelectorAll('.thread-head, .composer')].map((part) => part.scrollWidth - part.clientWidth));
    return Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, clipped);
  });
  const unexpected = expected === undefined ? problems : problems.filter((text) => !expected.test(text));
  report.push({ name, theme, lang, viewport: `${viewport.width}x${viewport.height}@${scale}`, horizontalOverflowPx: overflow, consoleErrors: unexpected });
  console.log(`[OK] ${name}.png overflow=${overflow}px errors=${unexpected.length}`);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await context.close();
}

const desktop = { width: 1440, height: 900 };
const toAgents = (page) => page.getByRole('button', { name: /^Agents/ }).click();
const toEvents = (page) => page.getByRole('button', { name: 'Events', exact: true }).click();
/** The settings are in groups: `tab` is the one a test looks at, the first when it says none. */
const toSettings = async (page, tab) => {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  if (tab !== undefined) await page.getByRole('tab', { name: tab, exact: true }).click();
};
const toBoard = (page) => page.getByRole('tab', { name: /^Task Board/ }).click();
const openConversation = (page, name) => page.locator('.conv', { hasText: name }).first().click();

// ---- static layout captures ------------------------------------------------
await shot('workspace-light-1440', 'light', desktop);
await shot('workspace-dark-1440', 'dark', desktop);
await shot('workspace-light-1280', 'light', { width: 1280, height: 720 });
await shot('workspace-light-scale125', 'light', { width: 1536, height: 864 }, undefined, 1.25);
await shot('workspace-narrow-light', 'light', { width: 420, height: 860 });
await shot('workspace-narrow-dark', 'dark', { width: 420, height: 860 });
await shot('workspace-zh-1440', 'light', desktop, async (page) => {
  await page.getByRole('button', { name: '代理与配对' }).waitFor({ timeout: 3000 });
}, 1, undefined, 'zh-CN');
const toPlaces = (page) => page.getByRole('button', { name: 'Folders', exact: true }).click();
const inPlaces = async (page) => { await toPlaces(page); await page.locator('.place-row').first().waitFor({ timeout: 40_000 }); };
await shot('places-light', 'light', desktop, inPlaces);
await shot('places-dark', 'dark', desktop, inPlaces);
await shot('places-narrow-light', 'light', { width: 420, height: 860 }, inPlaces);
await shot('places-zh-light', 'light', { width: 1280, height: 720 }, async (page) => { await page.getByRole('button', { name: '目录与清理', exact: true }).click(); await page.locator('.place-row').first().waitFor({ timeout: 40_000 }); }, 1, undefined, 'zh-CN');
// Choosing one and keeping it takes it off the list; a rule and the switch answer at once.
await shot('places-decide-light', 'light', desktop, async (page) => {
  await inPlaces(page);
  // The project's own row: the groups of what waits carry the same names.
  await page.locator('.place-project').filter({ hasText: 'sensors' }).click();
  await page.locator('.place-projects .place-row').first().waitFor();
  await page.locator('.place-projects .place-row').first().getByRole('button').click();
  await page.locator('.place-log li').first().waitFor();
  await page.getByRole('checkbox', { name: /Choose D:/ }).first().check();
  // What can be done stands in the bar only once something is chosen, with how much it is.
  await page.getByRole('toolbar', { name: 'Waiting for you' }).getByRole('button', { name: /^Remove 1 · / }).click();
  await page.getByRole('heading', { name: 'Remove this folder?' }).waitFor();
  await page.getByRole('slider', { name: 'Slide to remove' }).waitFor();
});
await shot('places-rules-light', 'light', desktop, async (page) => {
  await inPlaces(page);
  await page.getByRole('button', { name: /^Rules/ }).click();
  await page.getByRole('combobox', { name: 'Clutter in a project root' }).selectOption('warn');
  await page.getByText('Saved').first().waitFor();
  await page.getByRole('switch', { name: 'Rules in force' }).click();
  await page.locator('.place-off').waitFor();
  await page.getByRole('switch', { name: 'Rules in force' }).click();
  await page.locator('.place-off').waitFor({ state: 'detached' });
});
// Who writes where: its four views, and the settings of the page.
await shot('places-who-light', 'light', desktop, async (page) => {
  await inPlaces(page);
  // The lines of the other lists look alike, and may be there first.
  await page.locator('.who-line:not(.old-line, .todo-line) .more-btn').first().click();
  await page.locator('.who-folders li').first().waitFor();
  for (const name of [/^Running now/, /^Jobs/, /^Scheduled/, /^Who/]) { const tab = page.locator('.who-tabs').getByRole('tab', { name }); if (await tab.count() > 0) { await tab.first().click(); await page.waitForTimeout(250); } }
});
await shot('places-settings-light', 'light', { width: 1440, height: 1800 }, async (page) => {
  await inPlaces(page);
  await page.getByRole('button', { name: /^Settings/ }).last().click();
  await page.locator('.set-figures').first().waitFor();
});
// The keep list that was imported: long, so it is looked through; an entry goes at a click and comes back from the record.
await shot('places-settings-kept-light', 'light', { width: 1440, height: 1100 }, async (page) => {
  await inPlaces(page);
  await page.getByRole('button', { name: /^Settings/ }).last().click();
  await page.getByRole('tab', { name: 'Protection' }).click();
  await page.getByText('Keep list: 64 paths').click();
  await page.getByText(/^50 of 64 shown/).waitFor();
  await page.getByRole('searchbox', { name: 'Find a path' }).fill('moved_away');
  await page.waitForFunction(() => document.querySelectorAll('.set-kept li').length === 2);
  await page.screenshot({ path: join(outDir, 'places-settings-kept-found.png') });
  await page.getByRole('button', { name: /^Lift .*part_01$/ }).click();
  await page.getByText('Keep list: 63 paths').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.set-kept li').length === 1);
  await page.locator('.set-tabs').getByRole('tab').last().click();
  const entry = page.locator('.set-log li').first();
  await entry.getByText(/Keep list.*part_01/).waitFor();
  await entry.getByRole('button').click();
  await page.getByRole('tab', { name: 'Protection' }).click();
  await page.getByText('Keep list: 64 paths').waitFor();
});
// Old conversations: another age answers at once, one that is kept is left out, and an order runs to its end.
const toOld = async (page) => { await inPlaces(page); const card = page.getByRole('region', { name: 'Old conversations and caches' }); await card.locator('.old-section').first().waitFor({ timeout: 8000 }); await card.scrollIntoViewIfNeeded(); return card; };
await shot('places-old-light', 'light', { width: 1440, height: 1500 }, async (page) => {
  const card = await toOld(page);
  await card.getByRole('button', { name: /^More about .*/ }).nth(1).click();
  // One track for "old after": it says at once what a stop would give, and saves when it is let go.
  const after = card.getByRole('slider', { name: 'Old after' });
  await after.focus();
  await page.keyboard.press('ArrowRight');
  await card.locator('.old-slide-head strong', { hasText: '60 days' }).waitFor();
  await card.getByText('unused for 60 days').first().waitFor();
  await card.locator('.old-item').first().getByRole('button', { name: 'Keep' }).click();
  await card.locator('.old-item.is-kept').first().waitFor();
});
await shot('places-old-narrow-dark', 'dark', { width: 420, height: 1500 }, async (page) => { const card = await toOld(page); await card.getByRole('button', { name: /^More about .*/ }).nth(1).click(); await card.locator('.old-item').first().waitFor(); });
await shot('places-old-clear-light', 'light', desktop, async (page) => {
  const card = await toOld(page);
  await card.locator('.place-row').filter({ hasText: 'Program caches' }).getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('heading', { name: /^Clear 2 items/ }).waitFor();
  // Drawn across with the mouse: let go half way it springs back and nothing goes.
  const thumb = page.getByRole('dialog').getByRole('slider', { name: 'Slide to remove' });
  const from = await thumb.boundingBox();
  const track = await page.getByRole('dialog').locator('.slide').boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width / 2, from.y + from.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(500);
  if (Number(await thumb.getAttribute('aria-valuenow')) !== 0) throw new Error('the thumb let go half way did not go back');
  await page.getByRole('heading', { name: /^Clear 2 items/ }).waitFor();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width + 20, from.y + from.height / 2, { steps: 10 });
  await page.mouse.up();
  await page.getByText(/^2 cleared/).first().waitFor({ timeout: 15_000 });
});
// ---- folders page: what is looked at, requests, work in the background, following --------------
const zh = [1, undefined, 'zh-CN'];
const inPlacesZh = async (page) => { await page.getByRole('button', { name: '目录与清理', exact: true }).click(); await page.locator('.place-row').first().waitFor({ timeout: 40_000 }); };
const cardOf = async (page, name) => { const card = page.getByRole('region', { name, exact: true }); await card.waitFor({ timeout: 40_000 }); await card.evaluate((node) => node.scrollIntoView({ block: 'start' })); await page.waitForTimeout(150); return card; };
/** Every row of a list as tall as the others, and what stands in a column at one place. */
const aligned = async (rows, what, part) => {
  const boxes = await rows.evaluateAll((list, inner) => list.map((row) => { const of = inner === null ? row : row.querySelector(inner); const box = of?.getBoundingClientRect(); return box === undefined ? null : { h: Math.round(row.getBoundingClientRect().height), r: Math.round(box.right) }; }).filter(Boolean), part ?? null);
  if (boxes.length > 1 && (new Set(boxes.map((one) => one.r)).size > 1 || (part === undefined && new Set(boxes.map((one) => one.h)).size > 1))) throw new Error(`${what} do not line up: ${JSON.stringify(boxes)}`);
};
// What is looked at: the drives as slim bars, the folders taken in with how they may be used; a row opens to its largest parts.
const scope = async (page) => {
  const card = await cardOf(page, '范围');
  await card.locator('.scope-drives li').first().waitFor();
  await card.getByText('只清点这里列出的文件夹').waitFor();
  const row = card.locator('.place-row', { hasText: 'D:\\work' }).first();
  await row.locator('.more-btn').click();
  await row.locator('.place-parts li').first().waitFor();
  await aligned(card.locator('.scope-rows > .place-row > .scope-line'), 'the folders that are looked at');
  await aligned(card.locator('.scope-rows > .place-row > .scope-line'), 'the sizes of the folders', '.place-size');
  return card;
};
await shot('places-scope-light', 'light', { width: 1440, height: 1000 }, async (page) => {
  await inPlacesZh(page);
  const card = await scope(page);
  // A folder of one's own changes between "read and write" and "read only" at a press; a work area does not.
  const own = card.locator('.place-row', { hasText: 'F:\\archive' });
  await own.getByRole('tab', { name: '可读写' }).click();
  await page.getByText('已保存').first().waitFor();
  await own.getByRole('tab', { name: '可读写', selected: true }).waitFor();
  await own.getByRole('tab', { name: '只读' }).click();
  await own.getByRole('tab', { name: '只读', selected: true }).waitFor();
  if (await card.locator('.place-row', { hasText: 'D:\\work' }).first().getByRole('tab').count() !== 0) throw new Error('a work area offers to be changed here');
  await page.locator('.toast').first().waitFor({ state: 'detached', timeout: 8000 }).catch(() => undefined);
}, ...zh);
await shot('places-scope-dark', 'dark', { width: 1440, height: 1000 }, async (page) => { await inPlacesZh(page); await scope(page); }, ...zh);
await shot('places-scope-narrow', 'light', { width: 420, height: 1000 }, async (page) => { await inPlacesZh(page); await scope(page); }, ...zh);
// Walking to a folder: from the folder that is taken in down to one in it, which is then taken in as read only, and taken out again.
await shot('places-browse-light', 'light', desktop, async (page) => {
  await inPlacesZh(page);
  const card = await cardOf(page, '范围');
  const row = card.locator('.place-row', { hasText: 'demo-project' }).first();
  await row.locator('.more-btn').click();
  await row.getByRole('button', { name: '查看子文件夹' }).click();
  const panel = page.getByRole('dialog', { name: '选择文件夹' });
  await panel.locator('.browse-row').first().waitFor();
  await panel.getByText(/^已在范围内/).waitFor();
  await panel.locator('.browse-row').first().click();
  await panel.getByRole('tab', { name: '只读' }).click();
  await panel.getByRole('button', { name: '加入范围' }).waitFor();
  if (await panel.locator('.browse-way button').count() < 4) throw new Error('the way to the folder is not shown step by step');
  await panel.locator('.browse-here small', { hasText: /盘点|B$/ }).waitFor({ timeout: 20_000 });
  await page.waitForTimeout(450);
  await page.screenshot({ path: join(outDir, 'places-browse-folder.png') });
  await panel.getByRole('button', { name: '加入范围' }).click();
  await panel.waitFor({ state: 'detached' });
  const added = card.locator('.scope-rows > .place-row').filter({ has: page.getByRole('tab', { name: '只读', selected: true }) }).filter({ hasText: 'demo-project\\' });
  await added.waitFor();
  await added.locator('.more-btn').click();
  await added.getByRole('button', { name: '移出范围' }).click();
  await added.waitFor({ state: 'detached' });
  // From the computer down: the drives first.
  await card.getByRole('button', { name: '添加文件夹' }).click();
  await panel.locator('.browse-row').first().waitFor();
  await panel.getByText('此电脑').waitFor();
}, ...zh);
// Requests to change settings: who, what in plain words, why; a no with a reason, a yes, and the record with a way back.
const requests = async (page) => {
  const card = await cardOf(page, '设置申请');
  await card.locator('.req').nth(1).waitFor();
  await card.getByText('工作目录的期限').waitFor();
  await card.getByText('调度也可以决定').waitFor();
  await card.getByText('只有你能决定').waitFor();
  return card;
};
await shot('places-requests-light', 'light', desktop, async (page) => { await inPlacesZh(page); await requests(page); }, ...zh);
await shot('places-requests-dark', 'dark', desktop, async (page) => { await inPlacesZh(page); await requests(page); }, ...zh);
await shot('places-requests-narrow', 'light', { width: 420, height: 860 }, async (page) => { await inPlacesZh(page); await requests(page); }, ...zh);
// Waiting for you: in groups that fold and are found folded again, chosen a group at a time, with a bar only once something is chosen.
const asking = async (page) => {
  const card = await cardOf(page, '等你决定');
  await card.locator('.ask-group').nth(1).waitFor();
  if (await card.getByRole('toolbar').getByRole('button').count() !== 0) throw new Error('the bar offers something before anything is chosen');
  await card.getByRole('checkbox', { name: '全选 report' }).check();
  await card.getByRole('toolbar').getByRole('button', { name: /^清除 2 个 · 12\.0 GB$/ }).waitFor();
  await card.getByRole('toolbar').getByRole('button', { name: '保留', exact: true }).waitFor();
  if (!(await card.getByRole('checkbox', { name: /^全选 \d+ 个$/ }).evaluate((box) => box.indeterminate))) throw new Error('some chosen is not shown as some');
  await aligned(card.locator('.ask-group .place-line'), 'the sizes of what waits', '.place-size');
  return card;
};
await shot('places-asking-light', 'light', { width: 1440, height: 1000 }, async (page) => {
  await inPlacesZh(page);
  const card = await asking(page);
  await card.getByRole('button', { name: '收起sensors' }).click();
  await card.locator('.ask-group.is-folded').waitFor();
  await page.reload();
  await inPlacesZh(page);
  const again = await cardOf(page, '等你决定');
  await again.locator('.ask-group.is-folded').waitFor();
  await again.getByRole('button', { name: '展开sensors' }).click();
  await again.locator('.ask-group.is-folded').waitFor({ state: 'detached' });
  await again.getByRole('checkbox', { name: '全选 report' }).check();
  // The whole card folds to its head line as well.
  await again.getByRole('button', { name: '收起等你决定' }).click();
  await again.locator('.place-bar').waitFor({ state: 'detached' });
  await again.getByRole('button', { name: '展开等你决定' }).click();
  await again.locator('.place-bar').waitFor();
}, ...zh);
await shot('places-asking-dark', 'dark', { width: 1440, height: 1000 }, async (page) => { await inPlacesZh(page); await asking(page); }, ...zh);
await shot('places-asking-narrow', 'light', { width: 420, height: 1000 }, async (page) => { await inPlacesZh(page); await asking(page); }, ...zh);
// A long list keeps its height and moves under a slider; "all" is all of them, seen or not.
const longList = async (page, down) => {
  await page.route('**/connectors/places', async (route) => {
    const response = await route.fetch(); const json = await response.json(); const [first] = json.result.asking;
    json.result.asking = Array.from({ length: 13 }, (_, i) => ({ ...first, place: `plc_long${i}`, project: '', path: `b2:labdata/dryrun_a_${String(i + 1).padStart(2, '0')}`, gb: 0.01 * (i + 1) }));
    await route.fulfill({ response, json });
  });
  await inPlacesZh(page);
  const card = await cardOf(page, '等你决定');
  const area = card.locator('.scroll-area');
  await page.waitForTimeout(500);
  const size = () => area.evaluate((box) => ({ high: box.clientHeight, all: box.scrollHeight, slider: box.offsetWidth - box.clientWidth, edge: box.className }));
  const at = await size();
  if (at.all < at.high * 2 || at.high > page.viewportSize().height * 0.6) throw new Error(`the list is ${at.high} px high for ${at.all} px of rows`);
  if (at.slider < 8 || !at.edge.includes('has-below')) throw new Error(`nothing shows that the list goes on: ${JSON.stringify(at)}`);
  await card.getByRole('checkbox', { name: '全选 13 个' }).check();
  await card.getByRole('toolbar').getByRole('button', { name: /^清除 13 个 · / }).waitFor();
  const edge = (one, side) => one.evaluate((box, which) => Math.round(box.getBoundingClientRect()[which]), side);
  const [bar, row] = [await edge(card.locator('.place-bar .place-check'), 'left'), await edge(card.locator('.place-row .place-check').first(), 'left')];
  if (Math.abs(bar - row) > 1) throw new Error(`the boxes of the rows stand ${row - bar} px beside the one for all`);
  if (!down) return;
  const box = await area.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 80);
  for (let i = 0; i < 12; i += 1) { await page.mouse.wheel(0, 200); await page.waitForTimeout(30); }
  await page.waitForTimeout(300);
  const end = await size();
  if (end.edge.includes('has-below') || !end.edge.includes('has-above')) throw new Error('the slider does not reach the end of the list');
  const last = card.locator('.place-row').nth(12);
  const [low, floor] = [await edge(last, 'bottom'), await edge(area, 'bottom')];
  if (low > floor + 1 || !(await last.getByRole('checkbox').isChecked())) throw new Error('the last row is cut off or not chosen with the rest');
};
await shot('places-long-light', 'light', { width: 1440, height: 1000 }, (page) => longList(page, false), ...zh);
await shot('places-long-down-dark', 'dark', { width: 1440, height: 1000 }, (page) => longList(page, true), ...zh);
await shot('places-long-narrow', 'light', { width: 420, height: 1000 }, (page) => longList(page, false), ...zh);
// How a removal under way looks: drawn from an answer made up here, since a real one is over in a moment.
const underWay = async (page) => {
  const made = (state) => { const [first, second, third] = state.asking; return { act: 'clean', total: 3, done: 1, current: second.path, waiting: [third.place], results: [{ place: first.place, path: first.path, state: 'removed' }], over: false, at: new Date().toISOString() }; };
  let kept = null;
  await page.route('**/connectors/places', async (route) => { const response = await route.fetch(); const json = await response.json(); kept = made(json.result); json.result.clearing = kept; await route.fulfill({ response, json }); });
  await page.route('**/connectors/places/clearing', (route) => route.fulfill({ json: { ok: true, result: { clearing: kept } } }));
  await page.reload();
  await inPlacesZh(page);
  const card = await cardOf(page, '等你决定');
  await card.getByText('正在清除 1 / 3').waitFor();
  await card.locator('.place-doing.is-current').waitFor();
  await card.locator('.place-doing.is-removed').waitFor();
  await card.locator('.place-doing.is-waiting').waitFor();
  // The rest stays free to be chosen while it runs.
  if (await card.locator('.place-row:not(.is-doing)').getByRole('checkbox').first().isDisabled()) throw new Error('nothing can be chosen while a removal runs');
};
await shot('places-clearing-look-light', 'light', { width: 1440, height: 1000 }, async (page) => { await underWay(page); }, ...zh);
await shot('places-clearing-look-narrow-dark', 'dark', { width: 420, height: 1000 }, async (page) => { await underWay(page); }, ...zh);
// Who writes where: a folder opens to a closer look, and can be followed; what is followed stands in a strip of its own.
await shot('places-follow-light', 'light', { width: 1440, height: 1000 }, async (page) => {
  await inPlacesZh(page);
  const card = await cardOf(page, '谁在写哪里');
  const who = card.locator('.place-row', { has: page.locator('.who-line') }).filter({ hasText: /\d+ 个目录/ }).first();
  await who.locator('.who-line .more-btn').click();
  const folder = who.locator('.who-folder-row').first();
  await folder.waitFor();
  if (await card.locator('.look').count() !== 0) throw new Error('a closer look is open before it was asked for');
  await folder.locator('.more-btn').click();
  await folder.locator('.look').waitFor({ timeout: 15_000 });
  await folder.getByRole('switch', { name: '持续跟踪' }).click();
  await page.getByText('已开始跟踪').first().waitFor();
  await card.getByRole('button', { name: /^正在跟踪 1 个文件夹/ }).click();
  await card.locator('.following-rows li').first().waitFor();
  await folder.getByRole('switch', { name: '持续跟踪', checked: true }).waitFor();
}, ...zh);
await shot('places-follow-narrow-dark', 'dark', { width: 420, height: 1000 }, async (page) => {
  await inPlacesZh(page);
  const card = await cardOf(page, '谁在写哪里');
  await card.getByRole('button', { name: /^正在跟踪 1 个文件夹/ }).click();
  await card.locator('.following-rows li').first().waitFor();
  await card.locator('.following-rows li').first().getByRole('button', { name: '停止' }).click();
  await card.locator('.following').waitFor({ state: 'detached' });
  const who = card.locator('.place-row', { has: page.locator('.who-line') }).filter({ hasText: /\d+ 个目录/ }).first();
  await who.locator('.who-line .more-btn').click();
  await who.locator('.who-folder-row').first().locator('.more-btn').click();
  await who.locator('.look').first().waitFor({ timeout: 15_000 });
}, ...zh);
await shot('places-settings-kept-zh-dark', 'dark', { width: 420, height: 1000 }, async (page) => {
  await inPlacesZh(page);
  await page.getByRole('button', { name: /^设置/ }).last().click();
  await page.getByRole('tab', { name: '保护' }).click();
  await page.getByText('保留清单 64 条').click();
  await page.locator('.set-kept li').nth(3).waitFor();
}, ...zh);
// The settings with sliders: a slider and its number say the same; a list of cloud folders that cannot be read is said beside its field.
await shot('places-settings-sliders-light', 'light', { width: 1440, height: 1500 }, async (page) => {
  await inPlacesZh(page);
  await page.getByRole('button', { name: /^设置/ }).last().click();
  const part = page.locator('.place-settings');
  const slider = part.getByRole('slider', { name: '试跑' });
  await slider.focus();
  const before = await part.getByRole('textbox', { name: '试跑' }).inputValue();
  await page.keyboard.press('ArrowRight');
  const after = await part.getByRole('textbox', { name: '试跑' }).inputValue();
  if (Number(after) <= Number(before)) throw new Error(`the slider did not move its number: ${before} -> ${after}`);
  await page.keyboard.press('ArrowLeft');
  await part.getByRole('tab', { name: '位置' }).click();
  await part.getByRole('textbox', { name: '云端目录清单' }).fill('D:\\nowhere\\cloud-folders.csv');
  await part.getByRole('button', { name: '保存' }).click();
  await part.getByRole('alert').waitFor();
  await page.screenshot({ path: join(outDir, 'places-settings-cloud-list.png') });
  await part.getByRole('button', { name: '取消' }).click();
  if (await part.getByRole('textbox', { name: '云端目录清单' }).inputValue() !== '') throw new Error('what was not saved stays in the field');
  await part.getByRole('tab', { name: '界限' }).click();
  await part.getByRole('slider').first().waitFor();
  await part.evaluate((node) => node.scrollIntoView({ block: 'center' }));
  // The list that cannot be read is refused by the service, which the browser notes.
}, 1, /status of 400/, 'zh-CN');
await shot('places-settings-sliders-narrow', 'light', { width: 420, height: 1000 }, async (page) => {
  await inPlacesZh(page);
  await page.getByRole('button', { name: /^设置/ }).last().click();
  await page.locator('.place-settings').getByRole('slider').first().waitFor();
  await page.locator('.place-settings').evaluate((node) => node.scrollIntoView({ block: 'start' }));
}, ...zh);
// A no with its reason, a yes, and the change taken back from the record.
await shot('places-requests-decide-light', 'light', { width: 1440, height: 1200 }, async (page) => {
  await inPlacesZh(page);
  const card = await requests(page);
  const first = card.locator('.req', { hasText: '只有你能决定' });
  await first.getByRole('button', { name: '拒绝' }).click();
  await first.getByRole('textbox', { name: '拒绝的理由（可不填）' }).fill('根目录保持干净');
  await first.getByRole('button', { name: '拒绝' }).click();
  await page.getByText('已拒绝').first().waitFor();
  await card.locator('.req').nth(1).waitFor({ state: 'detached' });
  await card.locator('.req').getByRole('button', { name: '同意' }).click();
  await page.getByText('已同意，设置已修改').first().waitFor();
  await card.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: /^设置/ }).last().click();
  const part = page.locator('.place-settings');
  await part.getByRole('textbox', { name: '工作目录' }).waitFor();
  if (await part.getByRole('textbox', { name: '工作目录' }).inputValue() !== '30') throw new Error('what was agreed to is not in the settings');
  await part.getByRole('tab', { name: '改动' }).click();
  await part.locator('.set-log li').first().waitFor();
  await part.getByText('可以直接改设置的窗口').waitFor();
  await part.locator('.set-log li').getByRole('button', { name: '撤回' }).first().click();
  await page.getByText('已撤回').first().waitFor();
  await part.getByRole('tab', { name: '期限' }).click();
  if (await part.getByRole('textbox', { name: '工作目录' }).inputValue() !== '14') throw new Error('what was taken back still stands');
  await part.getByRole('tab', { name: '改动' }).click();
  await part.locator('.set-log li').first().waitFor();
  await part.evaluate((node) => node.scrollIntoView({ block: 'center' }));
}, ...zh);
// A removal in the background: the question closes at once, the page stays free, and what came of it is said.
await shot('places-clearing-light', 'light', { width: 1440, height: 1000 }, async (page) => {
  await inPlacesZh(page);
  const card = await cardOf(page, '等你决定');
  const before = await card.locator('.place-row').count();
  await card.getByRole('checkbox', { name: '全选 report' }).check();
  await card.getByRole('toolbar').getByRole('button', { name: /^清除 2 个/ }).click();
  const ask = page.getByRole('dialog', { name: '清除这 2 个目录？' });
  const thumb = ask.getByRole('slider', { name: '滑动以清除' });
  await thumb.focus();
  // By keyboard: the arrows move it, Enter confirms.
  await page.keyboard.press('ArrowRight');
  if (Number(await thumb.getAttribute('aria-valuenow')) !== 25) throw new Error('the arrow key does not move the thumb');
  const at = Date.now();
  await page.keyboard.press('Enter');
  await ask.waitFor({ state: 'detached', timeout: 4000 });
  const took = Date.now() - at;
  // Another card answers while it runs.
  await page.getByRole('region', { name: '范围', exact: true }).getByRole('button', { name: '收起范围' }).click();
  await page.getByRole('region', { name: '范围', exact: true }).getByRole('button', { name: '展开范围' }).click();
  await page.getByText(/已清除 \d 个|个没有清除/).first().waitFor({ timeout: 60_000 });
  await page.waitForTimeout(2500);
  const left = await page.getByRole('region', { name: '等你决定', exact: true }).locator('.place-row').count();
  const stayed = await page.locator('.place-stayed').count();
  if (left + 0 > before || (left === before && stayed === 0)) throw new Error(`nothing came of the removal: ${before} -> ${left}, ${stayed} said why`);
  console.log(`  the question closed after ${took} ms; ${before} -> ${left} rows, ${stayed} stayed with a reason`);
  await cardOf(page, '等你决定').catch(() => undefined);
}, ...zh);
// Old conversations: a group that is cleared by itself is known without opening it; the logs stand beside the caches.
const oldAuto = async (page) => {
  await inPlacesZh(page);
  const card = await cardOf(page, '旧对话与缓存');
  const row = card.locator('.place-row', { hasText: 'Grok Build' }).first();
  await row.waitFor({ timeout: 40_000 });
  const small = await row.locator('.place-name small').innerText();
  if (!/^自动 · 上次 \d\d:\d\d · /.test(small)) throw new Error(`a group on automatic reads: ${small}`);
  await card.getByRole('heading', { name: '日志与缓存' }).waitFor();
  await card.locator('.place-row', { hasText: '程序日志' }).waitFor();
  await row.locator('.more-btn').click();
  await row.getByRole('tab', { name: '自动', selected: true }).waitFor();
  await row.getByText('每天自动清一次，删了找不回来。').waitFor();
  await row.locator('.old-item').first().waitFor();
  await row.evaluate((node) => node.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(400);
  return card;
};
await shot('places-old-auto-light', 'light', { width: 1440, height: 1300 }, async (page) => {
  const card = await oldAuto(page);
  // The operator's own conversations: automatic is asked about once, and nothing changes when it is not meant.
  const talks = card.locator('.old-section', { hasText: '你自己的对话' }).locator('.place-row').first();
  await talks.locator('.more-btn').click();
  await talks.getByRole('tab', { name: '自动' }).click();
  const ask = page.getByRole('dialog', { name: '自动清除你自己的对话？' });
  await ask.waitFor();
  await page.screenshot({ path: join(outDir, 'places-old-auto-ask.png') });
  await ask.getByRole('button', { name: '取消' }).click();
  await ask.waitFor({ state: 'detached' });
  await talks.getByRole('tab', { name: '我', selected: true }).waitFor();
  // The logs: what is in them, said once, and day by day below.
  const logs = card.locator('.place-row', { hasText: '程序日志' });
  await logs.locator('.more-btn').click();
  await logs.getByText('Claude、Codex、Grok、Antigravity、Cockpit、npm 的日志和崩溃转储，按天归并。').waitFor();
  await logs.locator('.old-item').first().waitFor();
  await logs.evaluate((node) => node.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(700);
  await page.screenshot({ path: join(outDir, 'places-old-logs.png') });
  await card.locator('.place-row', { hasText: 'Grok Build' }).first().locator('.more-btn').click();
  await card.locator('.place-row', { hasText: 'Grok Build' }).first().evaluate((node) => node.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(500);
}, ...zh);
await shot('places-old-auto-dark', 'dark', { width: 1440, height: 1300 }, async (page) => { await oldAuto(page); }, ...zh);
await shot('places-old-auto-narrow', 'light', { width: 420, height: 1300 }, async (page) => { await oldAuto(page); }, ...zh);
// Removing from the bucket: what Drive does not hold the same is said in one line, and ticked before the red button works.
// The demo has no bucket, so the answers of the gateway are stood in for here.
await shot('b2-remove-only-copy-light', 'light', { width: 1440, height: 900 }, async (page) => {
  const GB = 1024 ** 3;
  const at = new Date().toISOString();
  let sent = null;
  await page.route('**/connectors/b2', (route) => route.fulfill({ json: { ok: true, result: { state: 'ok', rule: '', bucket: 'demo-bucket', key_id: '0051…9a', saved_at: at, checked: { state: 'ok', at }, usage: { at, total: { count: 5120, bytes: 61 * GB }, folders: [{ name: '50_RUNS', count: 5120, bytes: 61 * GB }] }, lent_keys: [], uploads: [], uploaded: { count: 0, bytes: 0 }, removed: [] } } }));
  await page.route('**/connectors/b2/list', (route) => route.fulfill({ json: { ok: true, result: { path: '50_RUNS/sensors/fit-trial', count: 3, items: [{ path: '50_RUNS/sensors/fit-trial/logs', dir: true }, { path: '50_RUNS/sensors/fit-trial/model.bin', dir: false, size: 3 * GB, at }, { path: '50_RUNS/sensors/fit-trial/summary.json', dir: false, size: 20480, at }] } } }));
  await page.route('**/connectors/b2/waste', (route) => {
    const body = route.request().postDataJSON();
    if (body.yes !== true) return route.fulfill({ json: { ok: true, result: { preview: { files: 412, bytes: Math.round(3.2 * GB), only_copy: 37 } } } });
    sent = body;
    return route.fulfill({ json: { ok: true, result: { removed: { files: 412, bytes: Math.round(3.2 * GB) } } } });
  });
  await page.getByRole('button', { name: '云存储', exact: true }).click();
  await page.getByRole('button', { name: /浏览/ }).first().click();
  await page.getByRole('button', { name: '清理', exact: true }).click();
  const ask = page.getByRole('dialog', { name: '从存储桶清理这个文件夹' });
  await ask.getByText('其中 37 个文件 Drive 里没有相同的副本，这里是唯一一份。').waitFor();
  const red = ask.locator('.form-actions .btn-destructive');
  if (!(await red.isDisabled())) throw new Error('the red button works before the box is ticked');
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(outDir, 'b2-remove-only-copy-before.png') });
  await ask.getByRole('checkbox', { name: '仍然清理' }).check();
  if (await red.isDisabled()) throw new Error('the red button stays off after the box is ticked');
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(outDir, 'b2-remove-only-copy-ticked.png') });
  await red.click();
  await ask.waitFor({ state: 'detached' });
  if (sent?.only_copy !== 37 || sent?.files !== 412) throw new Error(`the removal was sent as ${JSON.stringify(sent)}`);
  await page.getByText(/已清理 412 个文件/).first().waitFor();
}, ...zh);
// ---- programs in the background -----------------------------------------------------------------
const inPrograms = async (page) => {
  await page.getByRole('button', { name: '运行态势', exact: true }).click();
  const card = page.getByRole('region', { name: '后台程序', exact: true });
  await card.waitFor({ timeout: 15_000 });
  await card.evaluate((node) => node.scrollIntoView({ block: 'start' }));
  await card.locator('.prog-gauge').nth(2).waitFor({ timeout: 20_000 });
  await card.locator('.prog-line.has-check').first().waitFor();
  return card;
};
const programs = async (page) => {
  const card = await inPrograms(page);
  // Only what needs a look stands open: nothing that works or helps.
  const shown = await card.locator('.place-rows:not(.prog-fine) .prog-state').allInnerTexts();
  if (shown.length === 0 || shown.some((text) => !/占用过高|滞留|长时间没动/.test(text))) throw new Error(`the list shows more than what needs a look: ${shown.join(' | ')}`);
  if (await card.locator('.prog-fine').count() !== 0) throw new Error('the rest is open before it was asked for');
  await aligned(card.locator('.place-rows:not(.prog-fine) .prog-line'), 'the programs');
  await aligned(card.locator('.place-rows:not(.prog-fine) .prog-line'), 'what the programs take', '.place-size');
  await card.getByRole('checkbox', { name: /^全选 \d+ 个$/ }).check();
  await card.getByRole('toolbar').getByRole('button', { name: /^关闭 \d+ 个$/ }).waitFor();
  await card.getByRole('toolbar').getByRole('button', { name: '降低优先级' }).waitFor();
  await card.getByRole('toolbar').getByRole('button', { name: '保留不管' }).waitFor();
  await card.locator('.prog-line.has-check').first().locator('.more-btn').click();
  await card.getByText('这类任务更适合放到云端跑，本机可以腾出来。').waitFor();
  return card;
};
await shot('running-programs-light', 'light', { width: 1440, height: 1000 }, async (page) => { await programs(page); }, ...zh);
await shot('running-programs-dark', 'dark', { width: 1440, height: 1000 }, async (page) => {
  const card = await programs(page);
  await card.getByRole('button', { name: /^其余 \d+ 个$/ }).click();
  await card.locator('.prog-fine .prog-line').first().waitFor();
  await card.getByRole('button', { name: '请它关闭' }).first().waitFor();
}, ...zh);
await shot('running-programs-narrow', 'light', { width: 420, height: 1000 }, async (page) => { await programs(page); }, ...zh);
// The panel open: from when the computer counts as full, and in one quiet line what AGORA takes itself.
const panel = async (page) => {
  const card = await inPrograms(page);
  const own = card.locator('.prog-own').first();
  await own.waitFor();
  if (!/^AGORA 自身 \d+\.\d% · [\d.]+ (MB|GB)/.test(await own.innerText())) throw new Error(`what AGORA takes itself reads: ${await own.innerText()}`);
  if (await card.locator('.prog-own').count() !== 1) throw new Error('more than one line about AGORA itself');
  await card.getByRole('button', { name: '界限与自动处理' }).click();
  await card.getByRole('slider', { name: '电脑算满：处理器超过' }).waitFor();
  await card.getByRole('slider', { name: '电脑算满：空闲内存低于' }).waitFor();
  for (const side of ['odd', 'even']) await aligned(card.locator(`.prog-limits .set-figure:nth-child(${side})`), `the limits (${side})`, 'output');
  return card;
};
await shot('running-programs-panel-light', 'light', { width: 1440, height: 1000 }, async (page) => {
  const card = await panel(page);
  // Saved when the thumb is let go, and put back.
  const full = card.getByRole('slider', { name: '电脑算满：处理器超过' });
  await full.focus();
  await page.keyboard.press('ArrowRight');
  await page.getByText('已保存').first().waitFor();
  await card.locator('.prog-limits output', { hasText: '90%' }).waitFor();
  await page.keyboard.press('ArrowLeft');
  await card.locator('.prog-limits .set-figure', { hasText: '处理器超过' }).filter({ hasText: '85%' }).waitFor();
  // What the sessions' programs may take together on a busy computer, kept as it is set.
  const share = card.getByRole('slider', { name: '电脑忙时会话最多用' });
  const figure = card.locator('.prog-limits .set-figure', { hasText: '电脑忙时会话最多用' });
  await share.focus();
  await page.keyboard.press('ArrowLeft');
  await figure.filter({ hasText: '80%' }).waitFor();
  await page.keyboard.press('ArrowRight');
  await figure.filter({ hasText: '85%' }).waitFor();
  // Two moves right after each other: the second is the one that holds, here and after the page was read again.
  await page.waitForTimeout(2600);
  if (!/85%/.test(await figure.innerText())) throw new Error(`the second move was lost: ${await figure.innerText()}`);
  await page.waitForTimeout(2600);
}, ...zh);
await shot('running-programs-panel-dark', 'dark', { width: 1440, height: 1000 }, async (page) => { await panel(page); }, ...zh);
await shot('running-programs-panel-narrow', 'light', { width: 420, height: 1000 }, async (page) => { await panel(page); }, ...zh);
// The limits behind "...": saved when a slider is let go; one program given a lower priority, one left alone, one closed after one question.
await shot('running-programs-act-light', 'light', { width: 1440, height: 1100 }, async (page) => {
  const card = await inPrograms(page);
  await card.getByRole('button', { name: '界限与自动处理' }).click();
  const slider = card.getByRole('slider', { name: '处理器超过', exact: true });
  await slider.focus();
  await page.keyboard.press('ArrowRight');
  await page.getByText('已保存').first().waitFor();
  await card.locator('.prog-limits output', { hasText: '45%' }).waitFor();
  await page.keyboard.press('ArrowLeft');
  await card.locator('.prog-limits output', { hasText: '40%' }).first().waitFor();
  await card.getByText('只会自动关闭对话已结束、没有人在用、而且几小时没动的程序。').waitFor();
  await page.screenshot({ path: join(outDir, 'running-programs-limits.png') });
  await card.getByRole('button', { name: '界限与自动处理' }).click();
  const rows = card.locator('.place-rows:not(.prog-fine) > .place-row');
  const before = await rows.count();
  const name = await rows.first().locator('.place-name b').innerText();
  // Left alone: it goes to the rest and is not spoken of again.
  await rows.first().getByRole('checkbox').check();
  await card.getByRole('toolbar').getByRole('button', { name: '保留不管' }).click();
  await page.getByText('1 个以后不再提醒').first().waitFor();
  await rows.filter({ hasText: name }).waitFor({ state: 'detached', timeout: 20_000 });
  if (before > 1) {
    // A lower priority, then closed after one question: both go on in the background and say what came of it.
    await rows.first().getByRole('checkbox').check();
    await card.getByRole('toolbar').getByRole('button', { name: '降低优先级' }).click();
    await page.getByText(/已降低优先级|还在|没有变化/).first().waitFor({ timeout: 30_000 });
    await page.waitForTimeout(1500);
    await rows.first().getByRole('checkbox').check();
    await card.getByRole('toolbar').getByRole('button', { name: '关闭 1 个' }).click();
    await page.getByRole('dialog', { name: '关闭这个程序？' }).locator('.form-actions').getByRole('button', { name: '关闭', exact: true }).click();
    await page.getByRole('dialog', { name: '关闭这个程序？' }).waitFor({ state: 'detached' });
    await page.getByText(/已关闭 1 个|个还在/).first().waitFor({ timeout: 40_000 });
  }
  await card.getByRole('button', { name: /^其余 \d+ 个$/ }).click();
  await card.getByRole('button', { name: '重新关注' }).first().click();
  await page.getByText('已重新关注').first().waitFor();
}, ...zh);
await shot('workspace-top-light', 'light', desktop, async (page) => page.evaluate(() => { document.querySelector('.timeline').scrollTop = 0; }));
await shot('workspace-details-light', 'light', desktop, async (page) => {
  await page.evaluate(() => { document.querySelector('.timeline').scrollTop = 0; });
  await page.getByRole('button', { name: 'Receipts & details' }).nth(1).click();
});
await shot('workspace-members-light', 'light', desktop, async (page) => {
  await page.getByRole('button', { name: /member/ }).click();
  await page.locator('.member').first().getByRole('button', { name: /^Permissions for/ }).click();
});
await shot('board-light-1440', 'light', desktop, toBoard);
await shot('board-dark-1440', 'dark', desktop, async (page) => {
  await toBoard(page);
  await page.getByRole('button', { name: /Details for task #4/ }).click();
});
await shot('board-narrow-light', 'light', { width: 420, height: 860 }, toBoard);
await shot('agents-light-1440', 'light', desktop, toAgents);
await shot('agents-dark-1440', 'dark', desktop, toAgents);
await shot('agents-narrow-light', 'light', { width: 420, height: 860 }, toAgents);
await shot('flow-session-details-fit', 'light', { width: 1100, height: 900 }, async (page) => {
  // The details of a session stay within the table whatever they hold: a long working
  // directory wraps, a long folder of a window is cut, and neither pushes the switch and
  // the button at the end of the row out of sight.
  await toAgents(page);
  const row = page.locator('.table tbody tr', { has: page.locator('.more-btn') }).first();
  await row.locator('.more-btn').click();
  await page.locator('.row-detail .detail-body').waitFor();
  const fit = await page.evaluate(() => {
    const long = `C:\\Users\\someone\\AppData\\Local\\Temp\\${'a-rather-long-folder-name\\'.repeat(12)}project`;
    const body = document.querySelector('.row-detail .detail-body');
    for (const entry of body.querySelectorAll('dd.mono')) {
      entry.textContent = long;
    }
    let list = body.querySelector('.windows ul');
    if (list === null) {
      const windows = document.createElement('div');
      windows.className = 'windows';
      list = document.createElement('ul');
      windows.append(list);
      body.append(windows);
    }
    const line = document.createElement('li');
    line.className = 'window-line';
    line.innerHTML = '<span class="window-name mono">window-0000</span><span class="muted small mono window-cwd"></span>';
    line.querySelector('.window-cwd').textContent = long;
    list.append(line);
    const table = body.closest('table');
    const frame = table.parentElement;
    const last = table.querySelector('tbody tr .more-btn').getBoundingClientRect();
    return { table: Math.round(table.getBoundingClientRect().width), frame: frame.clientWidth, end: Math.round(last.right), edge: Math.round(frame.getBoundingClientRect().right) };
  });
  if (fit.table > fit.frame + 1 || fit.end > fit.edge) {
    throw new Error(`the details of a session widen the table: ${JSON.stringify(fit)}`);
  }
});
await shot('pairing-form-light', 'light', desktop, async (page) => {
  await toAgents(page);
  await page.getByRole('button', { name: 'Issue pairing' }).click();
});
await shot('events-light-1440', 'light', desktop, toEvents);
await shot('events-dark-1440', 'dark', desktop, toEvents);
// What the sign-in page is headed: the offer to make the account on a fresh demo store, or
// the sign-in itself when an earlier run of this script made the account already.
const signInHeading = /^(Create your account|Sign in to AGORA)$/;
await shot('signin-light', 'light', desktop, async (page) => {
  // No account yet, on this machine: the sign-in page offers to make one.
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('heading', { name: signInHeading }).waitFor({ timeout: 3000 });
});

// ---- language switcher verification (topbar + Settings + Sign-in) ----------
await shot('flow-language-switch', 'light', desktop, async (page) => {
  await toSettings(page);
  // Switch to Simplified Chinese via the Settings segmented control.
  await page.getByRole('tab', { name: '简体中文' }).click();
  await page.getByRole('heading', { name: '设置' }).waitFor({ timeout: 3000 });
  if ((await page.evaluate(() => document.documentElement.lang)) !== 'zh-CN') {
    throw new Error('document.documentElement.lang did not switch to zh-CN');
  }
  // Switch back to English via the topbar quick toggle.
  await page.getByRole('button', { name: /切换界面语言/ }).click();
  await page.getByRole('heading', { name: 'Settings' }).waitFor({ timeout: 3000 });
  if ((await page.evaluate(() => document.documentElement.lang)) !== 'en') {
    throw new Error('document.documentElement.lang did not switch back to en');
  }
  // Verify sign-in page also supports language switching.
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('heading', { name: signInHeading }).waitFor({ timeout: 3000 });
  await page.getByRole('button', { name: /Switch language/ }).click();
  await page.getByRole('heading', { name: /^(创建账号|登录 AGORA)$/ }).waitFor({ timeout: 3000 });
  await page.getByRole('button', { name: /切换界面语言/ }).click();
  await page.getByRole('heading', { name: signInHeading }).waitFor({ timeout: 3000 });
});

// ---- signing in with an account -----------------------------------------------
// For the demo store only (scripts/demo.mjs --fresh): never an account of a real installation.
const demoAccount = { name: 'operator', password: 'screens-demo-only-pw' };
await shot('flow-account-setup', 'light', desktop, async (page) => {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('heading', { name: signInHeading }).waitFor({ timeout: 3000 });
  const create = page.getByRole('button', { name: 'Create and sign in' });
  if ((await create.count()) === 0) {
    // An earlier run on this store made the account: nothing to set up.
    return;
  }
  await page.getByLabel('Account').fill(demoAccount.name);
  await page.locator('.signin-card input[type="password"]').first().fill(demoAccount.password);
  // The second entry has to be the same before anything is sent.
  await page.locator('.signin-card input[type="password"]').nth(1).fill('something else');
  await page.getByRole('alert').filter({ hasText: 'do not match' }).waitFor({ timeout: 3000 });
  if (!(await create.isDisabled())) {
    throw new Error('two different passwords must not be accepted');
  }
  await page.locator('.signin-card input[type="password"]').nth(1).fill(demoAccount.password);
  await create.click();
  // Signed in at once, and the settings name the account.
  await page.waitForSelector('.thread, .blank');
  await toSettings(page);
  await page.getByText(`Signed in as ${demoAccount.name}.`).waitFor({ timeout: 3000 });
});
await shot('flow-account-signin', 'light', desktop, async (page) => {
  // The account exists now: the page asks for it, and nothing else.
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('heading', { name: 'Sign in to AGORA' }).waitFor({ timeout: 3000 });
  if ((await page.getByPlaceholder('acmadmin_…').count()) !== 0) {
    throw new Error('the credential field should be out of the way');
  }
  await page.getByLabel('Account').fill(demoAccount.name);
  await page.locator('.signin-card input[type="password"]').first().fill('not the password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: 'Incorrect' }).waitFor({ timeout: 5000 });
  await page.locator('.signin-card input[type="password"]').first().fill(demoAccount.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForSelector('.thread, .blank');
  // Still signed in after the page is loaded again, without a credential in the address.
  await page.reload();
  await page.waitForSelector('.thread, .blank');
  // The credential file is one click away for whoever needs it.
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('button', { name: 'Sign in with credential file' }).click();
  await page.getByPlaceholder('acmadmin_…').waitFor({ timeout: 3000 });
  await page.getByRole('button', { name: 'Sign in with account and password' }).click();
  await page.getByLabel('Account').waitFor({ timeout: 3000 });
}, 1, /401/);
await shot('signin-account-zh-dark', 'dark', { width: 420, height: 860 }, async (page) => {
  await page.getByRole('button', { name: '退出登录' }).or(page.getByRole('button', { name: /退出/ })).first().click();
  // Where no account was made yet, one is made there.
  await page.getByRole('heading', { name: /^(登录 AGORA|创建账号)$/ }).waitFor({ timeout: 3000 });
}, 1, undefined, 'zh-CN');

// ---- live interactive flows ------------------------------------------------
await shot('pairing-guide-light', 'light', desktop, async (page) => {
  await toAgents(page);
  await page.getByRole('button', { name: 'Issue pairing' }).click();
  await page.getByPlaceholder(/Review Window/).fill('Codex Desktop · Demo Check');
  await page.getByRole('button', { name: 'Issue token' }).click();
  await page.waitForSelector('.token');
  await page.getByRole('tab', { name: 'Codex Desktop' }).click();
});
await shot('flow-send-message', 'light', desktop, async (page) => {
  const text = `UI check ${Date.now()}: message posted from operator console.`;
  await page.getByLabel('Message body').fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText(text).waitFor({ timeout: 5000 });
});
await shot('flow-approve-pairing', 'light', desktop, async (page) => {
  await toAgents(page);
  await page.getByRole('button', { name: 'Approve instance' }).first().click();
  await page.getByText(/Approved/).waitFor({ timeout: 5000 });
});
await shot('flow-task-board', 'light', desktop, async (page) => {
  await toBoard(page);
  const title = `UI check task ${Date.now()}`;
  await page.getByRole('button', { name: 'New task' }).click();
  await page.getByPlaceholder(/Verify row count/).fill(title);
  await page.getByRole('button', { name: 'Add task' }).click();
  const row = page.locator('.task', { hasText: title });
  await row.waitFor({ timeout: 5000 });
  await row.getByRole('button', { name: /Details for task/ }).click();
  await row.getByLabel('Status').selectOption('doing');
  await row.getByText('In progress').first().waitFor({ timeout: 5000 });
});
await shot('flow-goal', 'light', desktop, async (page) => {
  const goal = `UI check goal ${Date.now()}`;
  await page.locator('.goal').click();
  await page.getByRole('dialog').getByRole('textbox').fill(goal);
  await page.getByRole('button', { name: 'Save goal' }).click();
  await page.locator('.goal-text', { hasText: goal }).waitFor({ timeout: 5000 });
});
await shot('flow-approve-proposal', 'light', desktop, async (page) => {
  await toAgents(page);
  await page.getByRole('button', { name: 'Approve & create' }).click();
  await page.getByText(/Created conversation DATA-016/).waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: 'Workspace', exact: true }).click();
  await page.getByRole('button', { name: /Remaining July Sensor Cleaning/ }).waitFor({ timeout: 5000 });
});
await shot('flow-member-permission', 'dark', desktop, async (page) => {
  await page.getByRole('button', { name: /member/ }).click();
  const member = page.locator('.member', { hasText: 'Observer Window' });
  await member.getByRole('button', { name: /^Permissions for/ }).click();
  await member.getByRole('switch', { name: 'Write' }).click();
  await page.getByText('Permissions updated').waitFor({ timeout: 5000 });
});

await shot('lobby-light-1440', 'light', desktop, async (page) => openConversation(page, 'Lobby'));
await shot('lobby-dark-1440', 'dark', desktop, async (page) => openConversation(page, 'Lobby'));
await shot('direct-light-1440', 'light', desktop, async (page) => {
  await page.locator('.sidebar-fold > summary', { hasText: 'Direct' }).first().click();
  await openConversation(page, '↔');
  await page.getByRole('button', { name: /member/ }).click();
});
await shot('composer-options-light', 'light', desktop, async (page) => {
  await page.getByRole('button', { name: 'Message type and recipients' }).click();
  await page.locator('.composer-options').getByRole('tab', { name: 'Handoff' }).click();
  await page.locator('.pick').first().click();
});
await shot('flow-urgent-message', 'light', desktop, async (page) => {
  await openConversation(page, 'Lobby');
  // The timeline is filled a moment after the conversation opens: wait for the tag, do not count at once.
  const tagged = await page.locator('.tag-urgent').first().waitFor({ timeout: 10000 }).then(() => true, () => false);
  if (!tagged) {
    throw new Error('seeded urgent message carries no tag');
  }
  const before = await page.locator('.tag-urgent').count();
  await page.getByRole('button', { name: 'Message type and recipients' }).click();
  const toggle = page.getByRole('switch', { name: 'Mark as urgent' });
  await toggle.click();
  await page.locator('.composer-choice', { hasText: 'Urgent' }).waitFor({ timeout: 3000 });
  const text = `UI check ${Date.now()}: urgent alert.`;
  await page.getByLabel('Message body').fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.locator('.msg', { hasText: text }).locator('.tag-urgent').waitFor({ timeout: 5000 });
  if ((await toggle.getAttribute('aria-checked')) !== 'false') {
    throw new Error('urgent switch stayed on after sending');
  }
});
await shot('flow-urgent-switch', 'light', desktop, async (page) => {
  await toAgents(page);
  await page.getByRole('button', { name: 'Details for Cleaning Window' }).click();
  const toggle = page.getByRole('switch', { name: 'Allow urgent interrupts for Cleaning Window' });
  await toggle.click();
  await page.locator('.toast', { hasText: 'Urgent interrupts disabled' }).waitFor({ timeout: 5000 });
  if ((await toggle.getAttribute('aria-checked')) !== 'false') {
    throw new Error('urgent switch did not settle on off');
  }
  await toggle.click();
  await page.locator('.toast', { hasText: 'Urgent interrupts enabled' }).waitFor({ timeout: 5000 });
});
await shot('flow-filter-switch', 'light', desktop, async (page) => {
  await page.getByRole('tab', { name: 'Progress' }).click();
  await page.locator('.segmented-sm .segmented-thumb').waitFor({ timeout: 3000 });
  const track = await page.locator('.segmented-sm').evaluate((element) => getComputedStyle(element).display);
  if (track !== 'inline-grid' && track !== 'grid') {
    throw new Error(`segmented control is unstyled (display: ${track})`);
  }
  await page.locator('.msg .inset').first().waitFor({ timeout: 3000 });
});
await shot('flow-link-switch', 'light', desktop, async (page) => {
  await toAgents(page);
  const row = page.locator('tr', { hasText: 'Review Window' });
  const toggle = row.getByRole('switch');
  await toggle.click();
  await page.getByText(/left interconnection/).waitFor({ timeout: 5000 });
  if ((await toggle.getAttribute('aria-checked')) !== 'false') {
    throw new Error('link switch did not settle on off');
  }
  await toggle.click();
  await page.getByText(/joined interconnection/).waitFor({ timeout: 5000 });
});
await shot('flow-open-mode-off', 'light', desktop, async (page) => {
  await toAgents(page);
  const toggle = page.getByRole('switch', { name: 'Default Interconnection', exact: true });
  await toggle.click();
  await page.locator('.toast', { hasText: 'Default interconnection disabled' }).waitFor({ timeout: 5000 });
});
await shot('flow-open-mode-on', 'dark', desktop, async (page) => {
  await toAgents(page);
  const toggle = page.getByRole('switch', { name: 'Default Interconnection', exact: true });
  await toggle.click();
  await page.locator('.toast', { hasText: 'Default interconnection enabled' }).waitFor({ timeout: 5000 });
});
await shot('flow-revoke-confirm', 'light', desktop, async (page) => {
  await toAgents(page);
  const row = page.locator('tr', { hasText: 'Cleaning Window' });
  await row.getByRole('button', { name: /^Details for/ }).click();
  await page.getByRole('button', { name: 'Revoke token' }).click();
  await page.getByRole('dialog', { name: 'Revoke Token' }).waitFor({ timeout: 3000 });
});
await shot('bot-requests-light', 'light', desktop, async (page) => {
  await toAgents(page);
  await page.locator('details.closed > summary', { hasText: 'Bot request history' }).click();
  await page.getByRole('button', { name: 'Instruction and response' }).first().click();
});
await shot('flow-release-bot-request', 'dark', desktop, async (page) => {
  await toAgents(page);
  await page.getByRole('button', { name: 'Release', exact: true }).click();
  await page.locator('.toast', { hasText: 'Released for execution' }).waitFor({ timeout: 5000 });
});
await shot('settings-light', 'light', desktop, (page) => toSettings(page));
await shot('flow-running', 'light', desktop, async (page) => {
  // What runs on this computer, whatever that is at the moment: the summary, a card for every
  // connected application, and the command lines with a filter by kind and details on request.
  await page.getByRole('button', { name: 'Running', exact: true }).click();
  await page.locator('.run .viz-tile').nth(3).waitFor({ timeout: 15000 });
  const cards = await page.locator('.run-app').count();
  if (cards < 3) {
    throw new Error(`expected a card for every connected application, found ${cards}`);
  }
  // Each card says how the application stands, in one of the known words.
  const standings = await page.locator('.run-app .status').allTextContents();
  const known = /^(Out of quota|\d+ account\(s\) out of quota|Task possibly stalled|Wake failed|Working|Connected|Idle|Inactive|Running locally)$/;
  if (!standings.every((text) => known.test(text.trim()))) {
    throw new Error(`an application has no known standing: ${standings.join(' | ')}`);
  }
  const all = Number((/All (\d+)/.exec(await page.getByRole('tab', { name: /^All \d+$/ }).textContent()) ?? [])[1]);
  if ((await page.locator('.run-row').count()) !== all) {
    throw new Error(`the list should hold the ${all} command lines the filter counts`);
  }
  const tasks = Number((/Task (\d+)/.exec(await page.getByRole('tab', { name: /^Task \d+$/ }).textContent()) ?? [])[1]);
  await page.getByRole('tab', { name: /^Task \d+$/ }).click();
  await page.waitForTimeout(300);
  if ((await page.locator('.run-row').count()) !== tasks) {
    throw new Error(`the filter should leave the ${tasks} tasks`);
  }
  await page.getByRole('tab', { name: /^All \d+$/ }).click();
  // The parallel limits are said in a line and changed behind "..."; the tile follows.
  const limits = page.locator('.run-limits');
  await limits.getByText('Parallel limit: 12 total · 6 per account').waitFor();
  await limits.getByRole('button', { name: 'Edit parallel limits' }).click();
  await limits.getByLabel('Total tasks').fill('30');
  await limits.getByLabel('Tasks per account').fill('10');
  await limits.getByRole('button', { name: 'Save' }).click();
  await limits.getByText('Parallel limit: 30 total · 10 per account').waitFor({ timeout: 10000 });
  await page.locator('.run .viz-tile').first().getByText('/ 30').waitFor({ timeout: 10000 });
  await limits.getByRole('button', { name: 'Edit parallel limits' }).click();
  await limits.getByLabel('Total tasks').fill('12');
  await limits.getByLabel('Tasks per account').fill('6');
  await limits.getByRole('button', { name: 'Save' }).click();
  await limits.getByText('Parallel limit: 12 total · 6 per account').waitFor({ timeout: 10000 });
  // An account is put on record by hand with how it is started, gets a limit of its own, has it
  // taken away again with every other, and is forgotten. Sessions may adjust unless switched off.
  const accounts = page.locator('.run-section', { has: page.locator('h2', { hasText: /^Accounts/ }) });
  await accounts.getByRole('button', { name: 'Add account' }).click();
  const fresh = accounts.locator('.run-account-new');
  await fresh.getByLabel('Application').selectOption('grok-build');
  await fresh.getByLabel('Account ID').fill('spare');
  await fresh.getByLabel('Label').fill('Reserve');
  await fresh.getByLabel('Working directory').fill('F:\\work\\demo');
  await fresh.getByLabel('Launch method').fill('grok --always-approve');
  await fresh.getByRole('button', { name: 'Save' }).click();
  const row = accounts.locator('.run-account', { has: page.locator('strong', { hasText: /^Reserve$/ }) });
  await row.getByText('F:\\work\\demo').waitFor({ timeout: 10000 });
  await row.getByText('0 / 6 task(s)').waitFor();
  await row.getByRole('button', { name: 'Edit account Reserve' }).click();
  if ((await row.getByLabel('Launch method').inputValue()) !== 'grok --always-approve') {
    throw new Error('what was written down about the account should be shown again');
  }
  await row.getByLabel('Parallel limit').fill('2');
  await row.getByRole('button', { name: 'Save' }).click();
  await row.getByText('0 / 2 task(s)').waitFor({ timeout: 10000 });
  await row.getByText('Custom limit').waitFor();
  await accounts.getByRole('button', { name: 'Restore default limits' }).click();
  // It asks first: every own limit goes at once.
  await page.getByRole('dialog').getByRole('button', { name: 'Restore default limits' }).click();
  await row.getByText('0 / 6 task(s)').waitFor({ timeout: 10000 });
  if ((await row.getByText('Custom limit').count()) !== 0 || (await accounts.getByRole('button', { name: 'Restore default limits' }).count()) !== 0) {
    throw new Error('restoring should take every own limit away, and the button with it');
  }
  const adjust = accounts.getByRole('switch', { name: 'Sessions may adjust' });
  await adjust.click();
  await page.getByText('Only the operator can adjust accounts').waitFor({ timeout: 10000 });
  await accounts.locator('.switch:not(.is-on)').waitFor({ timeout: 10000 });
  await adjust.click();
  await accounts.locator('.switch.is-on').waitFor({ timeout: 10000 });
  await row.getByRole('button', { name: 'Edit account Reserve' }).click();
  await row.getByRole('button', { name: 'Remove account' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove account' }).click();
  await row.waitFor({ state: 'detached', timeout: 10000 });
  if (all > 0) {
    await page.locator('.run-row .more-btn').first().click();
    await page.locator('.run-facts').getByText('Process ID').waitFor();
  } else {
    await page.getByText('No CLI processes for supported applications are currently running.').waitFor();
  }
});
await shot('flow-colab-playground', 'light', desktop, async (page) => {
  // The card says how Colab Playground stands on this machine, whatever that is, and checks
  // again on request. It is not opened here: that would start a real program.
  await toSettings(page, 'Cloud compute');
  const card = page.locator('.setting-line', { has: page.locator('strong', { hasText: /^Colab Playground$/ }) });
  const settled = card.locator('.status', { hasText: /Not installed|Installed, not running|Running ·|Could not be checked/ });
  await settled.waitFor({ timeout: 20000 });
  await card.getByRole('button', { name: 'Colab Playground details' }).click();
  await card.getByText('A desktop app for Google Colab runtimes').waitFor();
  await card.getByRole('button', { name: 'Check again' }).click();
  await settled.waitFor({ timeout: 20000 });
  const stands = (await settled.textContent()).trim();
  const action = stands === 'Not installed' ? card.getByRole('link', { name: 'Download' }) : card.getByRole('button', { name: 'Open' });
  if ((await action.count()) !== 1) {
    throw new Error(`"${stands}" should come with ${stands === 'Not installed' ? 'a download link' : 'an Open button'}`);
  }
});
await shot('flow-reference-roles', 'light', desktop, async (page) => {
  // Each agent has a role to start with; the operator changes one, takes a stand-in away,
  // and puts the defaults back with one click.
  await toSettings(page, 'Sessions');
  const section = page.locator('.setting', { hasText: 'Reference Roles' });
  await section.getByText('Default roles in use').waitFor();
  await section.getByRole('button', { name: 'Edit reference roles' }).click();
  const rows = section.locator('.role-row');
  await rows.first().waitFor();
  if ((await rows.count()) < 4) {
    throw new Error(`expected a role row for every agent, found ${await rows.count()}`);
  }
  const codex = section.locator('.role-row', { has: page.locator('.role-head strong', { hasText: /^Codex$/ }) });
  const before = await codex.locator('textarea').inputValue();
  if (!before.startsWith('Executor')) {
    throw new Error(`Codex should start as the executor, not: ${before}`);
  }
  await codex.locator('textarea').fill('Reviewer: reads every change before it lands.');
  await codex.locator('.role-chip').first().click();
  await codex.getByRole('button', { name: 'Save' }).click();
  await codex.getByText('Customized').waitFor({ timeout: 8000 });
  await section.getByText('1 role(s) customized').waitFor({ timeout: 8000 });
  const kept = (await (await fetch(`${base}/api/v1/roles`, { headers: { 'x-acm-admin-token': token } })).json()).result;
  const stored = kept.agents.find((agent) => agent.agent_id === 'agt_codex');
  if (stored.role !== 'Reviewer: reads every change before it lands.' || stored.substitutes.length !== stored.default_substitutes.length - 1) {
    throw new Error(`the change did not reach the service: ${JSON.stringify(stored)}`);
  }
  await section.getByRole('button', { name: 'Restore defaults' }).click();
  // It asks first: every changed role goes back at once.
  await page.getByRole('dialog').getByRole('button', { name: 'Restore defaults' }).click();
  await section.getByText('Default roles in use').waitFor({ timeout: 8000 });
  if ((await codex.locator('textarea').inputValue()) !== before) {
    throw new Error('restoring the defaults did not bring the role back');
  }
  if ((await section.getByRole('button', { name: 'Restore defaults' }).count()) !== 0) {
    throw new Error('with the defaults in use there is nothing to restore');
  }
});
// Overview charts and the manage page, with something selected.
const toOverview = async (page) => {
  await page.getByRole('button', { name: 'Overview', exact: true }).click();
  await page.locator('.viz-plot svg').waitFor();
  await page.waitForTimeout(700);
};
await shot('overview-light-1440', 'light', desktop, toOverview);
await shot('overview-dark-1440', 'dark', desktop, toOverview);
await shot('overview-narrow-light', 'light', { width: 420, height: 860 }, toOverview);
await shot('manage-light-1440', 'light', desktop, async (page) => {
  await page.getByRole('button', { name: 'Batch', exact: true }).click();
  await page.locator('.bulk-table tbody tr').nth(1).click();
  await page.locator('.bulk-table tbody tr').nth(2).click();
  await page.locator('.bulk-bar').waitFor();
});
await shot('manage-tasks-light', 'light', desktop, async (page) => {
  await page.getByRole('button', { name: 'Batch', exact: true }).click();
  await page.getByRole('tab', { name: 'Tasks' }).click();
  await page.locator('.bulk-table tbody tr').first().click();
  await page.locator('.bulk-bar').waitFor();
});
await shot('settings-remote-light', 'light', desktop, async (page) => {
  await toSettings(page);
  await page.getByRole('button', { name: 'ngrok settings' }).click();
  await page.getByPlaceholder(/Your Authtoken/).waitFor({ timeout: 3000 });
});
await shot('flow-remote-token-check', 'light', desktop, async (page) => {
  // The id that the ngrok dashboard's list of authtokens copies is told apart from a token as it is typed.
  await toSettings(page);
  await page.getByRole('button', { name: 'ngrok settings' }).click();
  const field = page.getByPlaceholder(/Your Authtoken/);
  await field.fill('cr_A1b2C3d4E5f6G7h8I9j0K1l2M3n');
  await page.getByRole('alert').filter({ hasText: 'credential ID' }).waitFor({ timeout: 3000 });
  const save = page.locator('.hook-form').filter({ has: field }).getByRole('button', { name: 'Save' });
  if (!(await save.isDisabled())) {
    throw new Error('an id must not be saved as a token');
  }
  await field.fill('ngrok config add-authtoken abc');
  await page.getByRole('alert').filter({ hasText: 'letters, digits' }).waitFor({ timeout: 3000 });
  // A token: nothing to complain about, and it can be saved.
  await field.fill('A1b2C3d4E5f6G7h8I9j0K1l2M3n_4o5P6q7R8s9T0u1V2w3X4');
  await page.getByText(/hidden after save/).waitFor({ timeout: 3000 });
  if (await save.isDisabled()) {
    throw new Error('a token must be accepted');
  }
  await field.fill('cr_A1b2C3d4E5f6G7h8I9j0K1l2M3n');
  await page.getByRole('alert').waitFor({ timeout: 3000 });
});
await shot('settings-narrow-dark', 'dark', { width: 420, height: 860 }, async (page) => {
  await toSettings(page);
  await page.getByRole('button', { name: 'ngrok settings' }).click();
});
await shot('flow-delivery-routes', 'light', desktop, async (page) => {
  await toSettings(page, 'Sessions');
  const rows = page.locator('.route', { hasText: 'Hooks' });
  await rows.first().waitFor({ timeout: 5000 });
  if ((await page.locator('.route').count()) !== 4) {
    throw new Error(`expected 4 routes needing attention, found ${await page.locator('.route').count()}`);
  }
  if ((await page.locator('.route', { hasText: 'Auto-Wake' }).count()) !== 2) {
    throw new Error('bot hosts without wake hooks should appear in route status');
  }
  await page.getByRole('button', { name: 'Show all routes' }).click();
  if ((await rows.count()) !== 4) {
    throw new Error(`expected 4 hook delivery routes, found ${await rows.count()}`);
  }
  await page.locator('.route', { hasText: 'Review hooks' }).first().waitFor({ timeout: 3000 });
  await page.locator('.route', { hasText: 'Last injected 1 message' }).waitFor({ timeout: 3000 });
  await page.locator('.routes').scrollIntoViewIfNeeded();
});
await shot('flow-digest-panel', 'light', desktop, async (page) => {
  // Open the conversation digest and compaction drawer beside the timeline.
  await page.getByRole('button', { name: /^Digest/ }).click();
  await page.getByRole('heading', { name: 'Digest & Compaction' }).waitFor({ timeout: 3000 });
  await page.getByText(/No digest yet/).waitFor({ timeout: 3000 });
  await page.getByRole('button', { name: 'Write digest' }).click();
  await page.getByPlaceholder(/Summarize decisions/).waitFor({ timeout: 3000 });
});
await shot('flow-open-at-newest', 'light', desktop, async (page) => {
  // A timeline is at its newest message whenever it comes onto the page: a conversation
  // opened, the board left, another tab left.
  const atEnd = async (what) => {
    await page.locator('.timeline .msg').first().waitFor({ timeout: 5000 });
    await page.waitForTimeout(250);
    const gap = await page.evaluate(() => {
      const timeline = document.querySelector('.timeline');
      return timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop;
    });
    if (gap > 4) {
      throw new Error(`${what}: the timeline is ${gap}px above its newest message`);
    }
  };
  await atEnd('first conversation');
  const tall = await page.evaluate(() => {
    const timeline = document.querySelector('.timeline');
    return timeline.scrollHeight > timeline.clientHeight + 40;
  });
  if (!tall) {
    throw new Error('the demo timeline should be taller than the page for this check to mean anything');
  }
  // Read something older, then go away and come back.
  await page.evaluate(() => { document.querySelector('.timeline').scrollTop = 0; });
  await openConversation(page, 'Lobby');
  await atEnd('lobby');
  await page.evaluate(() => { document.querySelector('.timeline').scrollTop = 0; });
  await toBoard(page);
  await page.getByRole('tab', { name: /^Messages/ }).click();
  await atEnd('back from the board');
  await page.evaluate(() => { document.querySelector('.timeline').scrollTop = 0; });
  await toAgents(page);
  await page.getByRole('button', { name: 'Workspace', exact: true }).click();
  await atEnd('back from another tab');
});
await shot('flow-sender-history', 'light', desktop, async (page) => {
  // Each message names the model that wrote it; clicking the sender avatar opens sender history.
  await page.locator('.msg .msg-model', { hasText: 'claude-sonnet-4-6' }).first().waitFor({ timeout: 5000 });
  await page.locator('.msg', { has: page.locator('.msg-model', { hasText: 'claude-sonnet-4-6' }) }).first().locator('.msg-face').click();
  await page.getByRole('heading', { name: /: messages$/ }).waitFor({ timeout: 3000 });
  await page.locator('.history-item').first().waitFor({ timeout: 3000 });
  const listed = await page.locator('.history-item').count();
  const total = Number((await page.locator('.panel .muted.small').first().textContent()).match(/\d+/)[0]);
  if (listed === 0 || total < listed) {
    throw new Error(`history: ${listed} listed of ${total}`);
  }
  if ((await page.locator('.history-item .msg-model', { hasText: 'claude-sonnet-4-6' }).count()) === 0) {
    throw new Error('the history should name the model of each message');
  }
  // Opening one in full, and going to where it was said.
  await page.locator('.history-body').first().click();
  await page.locator('.history-item.is-open .history-full').first().waitFor({ timeout: 3000 });
  await page.getByRole('button', { name: 'Show less' }).click();
  await page.locator('.history-body').first().click();
  await page.locator('.history-place:not(:disabled)').first().click();
  await page.locator('.timeline .msg').first().waitFor({ timeout: 3000 });
  // The other panels take its place.
  await page.getByRole('button', { name: /^Digest/ }).click();
  await page.getByRole('heading', { name: 'Digest & Compaction' }).waitFor({ timeout: 3000 });
  if ((await page.locator('.history-item').count()) !== 0) {
    throw new Error('the digest panel should take the place of the history');
  }
  await page.locator('.msg .msg-face').first().click();
  await page.getByRole('heading', { name: /: messages$/ }).waitFor({ timeout: 3000 });
});
await shot('flow-sender-history-zh-dark', 'dark', { width: 420, height: 860 }, async (page) => {
  await page.locator('.msg .msg-face').first().click();
  await page.getByRole('heading', { name: /的历史发言$/ }).waitFor({ timeout: 3000 });
  await page.locator('.history-item').first().waitFor({ timeout: 3000 });
}, 1, undefined, 'zh-CN');
await shot('flow-identities', 'light', desktop, async (page) => {
  // Avatars and names: verify default avatars, toggle off to monograms, and restore.
  await toSettings(page, 'Sessions');
  await page.getByRole('button', { name: 'Edit avatars and names' }).click();
  await page.getByRole('button', { name: 'Change image' }).first().waitFor({ timeout: 3000 });
  if ((await page.locator('.identity-row .mark-avatar').count()) < 4) {
    throw new Error('each application and the operator should show an avatar');
  }
  await page.getByRole('switch', { name: 'Show avatars' }).click();
  await page.locator('.identity-row .mark:not(.mark-avatar)').first().waitFor({ timeout: 3000 });
  if ((await page.locator('.mark-avatar').count()) !== 0) {
    throw new Error('switched off, no avatar should remain on the page');
  }
  await page.getByRole('switch', { name: 'Show avatars' }).click();
  await page.locator('.identity-row .mark-avatar').first().waitFor({ timeout: 3000 });
});
await shot('flow-flood-limits', 'light', desktop, async (page) => {
  await toSettings(page, 'Sessions');
  await page.getByRole('button', { name: 'Adjust limits' }).click();
  await page.getByLabel('Messages / minute').fill('8');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.locator('.toast', { hasText: 'Limits updated' }).waitFor({ timeout: 5000 });
  await page.locator('.setting', { hasText: '8 /min' }).waitFor({ timeout: 5000 });
});
await shot('flow-grok-prefill', 'light', desktop, async (page) => {
  await page.evaluate(() => { document.querySelector('.timeline').scrollTop = 0; });
  await page.getByRole('button', { name: 'Receipts & details' }).nth(1).click();
  const link = page.getByRole('link', { name: 'Prefill in Grok' }).first();
  await link.waitFor({ timeout: 3000 });
  const href = await link.getAttribute('href');
  if (!href.startsWith('grokbot://app/v1/prompt?text=')) {
    throw new Error(`unexpected prefill link: ${href.slice(0, 60)}`);
  }
  const text = decodeURIComponent(href.slice(href.indexOf('text=') + 5));
  if (Array.from(text).length > 1000 || !text.startsWith('From ACM')) {
    throw new Error(`prefill text is ${Array.from(text).length} chars and starts with: ${text.slice(0, 20)}`);
  }
});
await shot('flow-grok-bot-id', 'light', desktop, async (page) => {
  await toSettings(page, 'Sessions');
  await page.getByRole('button', { name: 'Grok Bot settings' }).click();
  await page.getByPlaceholder(/main bot/).fill('demo-bot_42');
  await page.locator('.setting', { hasText: 'Target Bot ID' }).getByRole('button', { name: 'Save', exact: true }).click();
  await page.locator('.toast', { hasText: 'Grok Bot settings saved' }).waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: 'Workspace', exact: true }).click();
  await page.evaluate(() => { document.querySelector('.timeline').scrollTop = 0; });
  await page.getByRole('button', { name: 'Receipts & details' }).nth(1).click();
  const href = await page.getByRole('link', { name: 'Prefill in Grok' }).first().getAttribute('href');
  if (!href.startsWith('grokbot://app/v1/prompt?id=demo-bot_42&text=')) {
    throw new Error(`stored bot id missing from link: ${href.slice(0, 70)}`);
  }
});
await shot('flow-list-search', 'light', desktop, async (page) => {
  await page.getByLabel('Search conversations').fill('tmp');
  await page.locator('.sidebar-note', { hasText: '2 matches' }).waitFor({ timeout: 3000 });
  await page.locator('.conv-row.is-archived', { hasText: 'Schema Field Alignment' }).waitFor({ timeout: 3000 });
  if ((await page.locator('.conv').count()) !== 2) {
    throw new Error(`search should leave 2 conversations, found ${await page.locator('.conv').count()}`);
  }
  await page.getByRole('button', { name: 'Clear filter' }).click();
  await page.locator('.conv', { hasText: 'Lobby' }).waitFor({ timeout: 3000 });
  await page.getByLabel('Filter conversations').click();
  await page.getByRole('menuitemcheckbox', { name: 'Direct conversations' }).click();
  await page.locator('.conv', { hasText: 'Lobby' }).waitFor({ state: 'detached', timeout: 3000 });
  const left = await page.locator('.conv').count();
  const inFold = await page.locator('.sidebar-fold', { hasText: 'Direct' }).locator('.conv').count();
  if (left < 1 || left !== inFold) {
    throw new Error(`kind filter left ${left} conversations, ${inFold} direct`);
  }
});
await shot('flow-list-filter-dark', 'dark', desktop, async (page) => {
  await page.getByLabel('Filter conversations').click();
  await page.getByRole('menuitemcheckbox', { name: 'Task conversations' }).waitFor({ timeout: 3000 });
});
await shot('flow-edit-conversation', 'light', desktop, async (page) => {
  await openConversation(page, 'Quick Naming Check');
  await page.getByLabel('Conversation actions').click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit Conversation' });
  await dialog.getByLabel('Title').fill('Quick Naming Check: Device IDs');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await page.locator('.toast', { hasText: 'Conversation updated' }).waitFor({ timeout: 5000 });
  await page.locator('.conv.is-active', { hasText: 'Quick Naming Check: Device IDs' }).waitFor({ timeout: 5000 });
  await page.getByLabel('Conversation actions').click();
});
await shot('flow-archive-restore', 'light', desktop, async (page) => {
  await openConversation(page, 'Quick Naming Check');
  await page.getByLabel('Conversation actions').click();
  await page.getByRole('menuitem', { name: 'Archive' }).click();
  await page.locator('.toast', { hasText: 'Archived' }).waitFor({ timeout: 5000 });
  await page.locator('.archived-bar').waitFor({ timeout: 5000 });
  if ((await page.getByLabel('Message body').count()) !== 0) {
    throw new Error('archived conversation still renders composer');
  }
  await page.locator('.sidebar-fold', { hasText: 'Archived' }).locator('.conv.is-active').waitFor({ timeout: 3000 });
});
await shot('flow-clear-messages', 'light', desktop, async (page) => {
  await page.locator('.sidebar-fold > summary', { hasText: 'Archived' }).click();
  await openConversation(page, 'Quick Naming Check');
  await page.locator('.archived-bar').getByRole('button', { name: 'Restore' }).click();
  await page.getByLabel('Message body').waitFor({ timeout: 5000 });
  await page.getByLabel('Conversation actions').click();
  await page.getByRole('menuitem', { name: 'Clear messages' }).click();
  const dialog = page.getByRole('dialog', { name: 'Clear Messages' });
  await dialog.getByText('contains 3 message(s)').waitFor({ timeout: 3000 });
  await dialog.getByRole('tab', { name: 'Older than 7d' }).click();
  await dialog.getByRole('button', { name: 'Clear', exact: true }).click();
  await page.locator('.toast', { hasText: 'No messages matched' }).waitFor({ timeout: 5000 });
  await page.getByLabel('Conversation actions').click();
  await page.getByRole('menuitem', { name: 'Clear messages' }).click();
  await page.getByRole('dialog', { name: 'Clear Messages' }).getByRole('button', { name: 'Clear', exact: true }).click();
  await page.locator('.toast', { hasText: 'Deleted 3 message(s)' }).waitFor({ timeout: 5000 });
  await page.getByText('No messages yet').waitFor({ timeout: 5000 });
});
await shot('flow-tidy-select', 'light', desktop, async (page) => {
  await page.getByRole('button', { name: 'Manage' }).click();
  await page.getByLabel('Search conversations').fill('tmp');
  await page.getByRole('button', { name: /^Select all \(2\)$/ }).click();
  await page.locator('.tidy-count', { hasText: '2 selected' }).waitFor({ timeout: 3000 });
  await page.getByRole('button', { name: 'Clear filter' }).click();
  if (!(await page.getByLabel('Select Lobby').isDisabled())) {
    throw new Error('lobby checkbox must be disabled in bulk manage mode');
  }
});
await shot('flow-tidy-delete', 'dark', desktop, async (page) => {
  await page.getByRole('button', { name: 'Manage' }).click();
  await page.getByLabel('Search conversations').fill('tmp');
  await page.getByRole('button', { name: /^Select all \(2\)$/ }).click();
  await page.locator('.tidy-bar').getByRole('button', { name: 'Delete' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete Conversation' });
  await dialog.getByText(/2 selected conversations will be permanently deleted/).waitFor({ timeout: 3000 });
  await dialog.getByRole('button', { name: 'Delete 2 permanently' }).click();
  await page.locator('.toast', { hasText: 'Deleted 2 conversation(s)' }).waitFor({ timeout: 8000 });
  await page.locator('.sidebar-note', { hasText: '0 matches' }).waitFor({ timeout: 5000 });
  await page.getByText('No matching conversations.').waitFor({ timeout: 3000 });
});
await shot('wake-hook-light', 'light', desktop, async (page) => {
  await toAgents(page);
  const row = page.locator('tr', { hasText: 'Main Bot' });
  await row.getByRole('button', { name: /^Details for/ }).click();
  await page.locator('details.closed > summary', { hasText: 'Webhook' }).click();
  await page.getByPlaceholder('https://…').fill('https://example.invalid/routines/demo');
});
await shot('flow-long-timeline', 'light', desktop, async (page) => {
  // A long conversation is opened at its end and holds only that end; what came before is
  // added a step at a time, on request, without moving the reader.
  const call = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', 'x-acm-admin-token': token }, body: body === undefined ? undefined : JSON.stringify(body) });
    const envelope = await response.json();
    if (!envelope.ok) {
      throw new Error(`${method} ${path}: ${envelope.error.code}`);
    }
    return envelope.result;
  };
  // Named apart from any earlier run on the same store.
  const code = `LONG-${Date.now() % 100000}`;
  const made = await call('POST', '/api/v1/conversations', { project_id: 'prj_sensors', task_code: code, title: `Long Timeline ${code}`, purpose: 'A long history' });
  for (let index = 1; index <= 190; index += 1) {
    await call('POST', `/api/v1/conversations/${made.conversation_id}/messages`, { body: `Entry ${index}. ${'Some text for this entry. '.repeat(index % 7)}` });
  }
  await openConversation(page, `Long Timeline ${code}`);
  await page.locator('.timeline .msg', { hasText: 'Entry 190.' }).waitFor({ timeout: 10000 });
  await page.waitForTimeout(400);
  const count = () => page.locator('.timeline .msg').count();
  const first = await count();
  if (first > 70) {
    throw new Error(`a long timeline should open with its newest part only, not with ${first} messages`);
  }
  const gap = await page.evaluate(() => {
    const timeline = document.querySelector('.timeline');
    return timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop;
  });
  if (gap > 4) {
    throw new Error(`the long timeline is ${gap}px above its newest message`);
  }
  // One step back: more messages above, and the one that was on top is still in view.
  await page.evaluate(() => { document.querySelector('.timeline').scrollTop = 0; });
  const onTop = await page.evaluate(() => document.querySelector('.timeline .msg').id);
  await page.getByRole('button', { name: 'Load earlier messages' }).click();
  await page.waitForFunction((before) => document.querySelectorAll('.timeline .msg').length > before, first, { timeout: 10000 });
  await page.waitForTimeout(500);
  const second = await count();
  if (second - first < 40 || second - first > 100) {
    throw new Error(`one step back should add a batch of earlier messages, not ${second - first}`);
  }
  const kept = await page.evaluate((id) => {
    const box = document.getElementById(id).getBoundingClientRect();
    const frame = document.querySelector('.timeline').getBoundingClientRect();
    return box.bottom > frame.top && box.top < frame.bottom;
  }, onTop);
  if (!kept) {
    throw new Error('loading earlier messages moved the reader away from where they were');
  }
  // A new message arrives while the reader is up there: it is added, nothing else is fetched again.
  let fetched = 0;
  page.on('response', (response) => {
    if (response.url().includes('/messages?')) {
      fetched += Number(response.headers()['content-length'] ?? 0);
    }
  });
  await call('POST', `/api/v1/conversations/${made.conversation_id}/messages`, { body: 'Entry 191, written while reading.' });
  await page.locator('.timeline .msg', { hasText: 'Entry 191,' }).waitFor({ state: 'attached', timeout: 10000 });
  if ((await count()) !== second + 1) {
    throw new Error('a new message should add one entry to the timeline');
  }
  if (fetched > 40000) {
    throw new Error(`one new message made the page fetch ${fetched} bytes of messages again`);
  }
});
await shot('flow-restart', 'light', desktop, async (page) => {
  await page.getByRole('button', { name: 'Restart', exact: true }).click();
  await page.getByRole('dialog', { name: 'Restart ACM' }).getByRole('button', { name: 'Restart', exact: true }).click();
  await page.locator('.toast', { hasText: 'ACM restarted' }).waitFor({ timeout: 30000 });
  await page.locator('.status-ok', { hasText: 'Connected' }).waitFor({ timeout: 5000 });
}, 1, /ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_EMPTY_RESPONSE|Failed to fetch|network error/i);

await browser.close();

if (updateDocs) {
  mkdirSync(docsDir, { recursive: true });
  const docsMap = [
    ['workspace-light-1440.png', 'workspace.png'],
    ['workspace-dark-1440.png', 'workspace-dark.png'],
    ['workspace-narrow-light.png', 'workspace-narrow.png'],
    ['workspace-details-light.png', 'workspace-details.png'],
    ['workspace-members-light.png', 'workspace-members.png'],
    ['board-light-1440.png', 'board.png'],
    ['agents-light-1440.png', 'agents.png'],
    ['pairing-guide-light.png', 'pairing-guide.png'],
    ['events-light-1440.png', 'events.png'],
    ['lobby-light-1440.png', 'lobby.png'],
    ['direct-light-1440.png', 'direct.png'],
    ['composer-options-light.png', 'composer-options.png'],
    ['flow-urgent-message.png', 'urgent-message.png'],
    ['bot-requests-light.png', 'bot-requests.png'],
    ['settings-remote-light.png', 'settings.png'],
    ['settings-light.png', 'settings-routes.png'],
    ['flow-delivery-routes.png', 'delivery-routes.png'],
    ['flow-edit-conversation.png', 'conversation-menu.png'],
    ['flow-tidy-select.png', 'tidy.png'],
    ['wake-hook-light.png', 'wake-hook.png'],
    ['overview-light-1440.png', 'overview.png'],
    ['manage-light-1440.png', 'batch.png'],
  ];
  for (const [src, dst] of docsMap) {
    copyFileSync(join(outDir, src), join(docsDir, dst));
  }
  console.log(`[OK] updated ${docsMap.length} English screenshots in docs/images/`);
}

const failing = report.filter((entry) => entry.horizontalOverflowPx > 0 || entry.consoleErrors.length > 0);
console.log(JSON.stringify({ captured: report.length, withProblems: failing }, null, 2));
process.exit(failing.length === 0 ? 0 : 1);
