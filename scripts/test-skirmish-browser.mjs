// End-to-end test of the browser client: two separate headless Chrome instances open the `web/`
// page, join the same match via quick match, then hunt and shoot each other
// (`?drive=quick&autoplay=hunt`). At the end both pages must show the same score, both must have
// fired, there must be no desync and no console errors.
//
//   npm install puppeteer-core     (only for this test; not part of the repository. Run the script
//                                   from the folder where the package is installed, or copy it there.)
//   node scripts/test-skirmish-browser.mjs <page URL> [seconds] [screenshot prefix]
//   e.g. node scripts/test-skirmish-browser.mjs http://127.0.0.1:8080/
//
// The page URL can also name the gateway: http://127.0.0.1:8080/?gateway=ws://127.0.0.1:8080/ws
// `CHROME` overrides the browser executable.
import puppeteer from 'puppeteer-core';

const [base, secondsArg, shots] = process.argv.slice(2);
const seconds = Number(secondsArg ?? 30);
const chrome = process.env.CHROME
  ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
const run = Date.now();
let errors = 0;

async function open(name) {
  // Background tabs don't render frames; each client runs in its own browser.
  const browser = await puppeteer.launch({
    executablePath: chrome,
    headless: 'new',
    args: [...(process.platform === 'darwin' ? ['--use-angle=metal'] : []), '--enable-gpu', '--ignore-gpu-blocklist', '--mute-audio', '--window-size=1280,720'],
    defaultViewport: { width: 1280, height: 720 },
  });
  const page = await browser.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') { errors += 1; console.log(`[${name}] error: ${m.text()}`); }
    else if (/SOCIAL|MATCH/.test(m.text())) console.log(`[${name}] ${m.text()}`);
  });
  page.on('pageerror', (e) => { errors += 1; console.log(`[${name}] PAGEERROR: ${e.message}`); });
  const url = new URL(base);
  url.searchParams.set('drive', 'quick');
  url.searchParams.set('autoplay', 'hunt');
  url.searchParams.set('profile', `test-${name}-${run}`);
  await page.goto(url.href, { waitUntil: 'load' });
  return { name, browser, page };
}

const clients = [await open('a'), await open('b')];
await new Promise((r) => setTimeout(r, seconds * 1000));
const lines = [];
for (const c of clients) {
  const line = await c.page.evaluate(() => window.skirmish?.status() ?? 'page did not start');
  console.log(`[${c.name}] ${line}`);
  lines.push(line);
  if (shots) await c.page.screenshot({ path: `${shots}${c.name}.png` });
  await c.browser.close();
}
const field = (line, name) => Number((line.match(new RegExp(` ${name}=(-?[0-9.]+)`)) ?? [])[1] ?? NaN);
// The two pages are read at different moments: only kills and deaths are compared.
const score = (line) => (line.match(/k=\d+ d=\d+/g) ?? []).join(' ');
let ok = errors === 0;
for (const line of lines) {
  if (field(line, 'state') !== 4 || field(line, 'desync') !== 0 || !(field(line, 'checksums') > 5)) ok = false;
}
if (score(lines[0]) !== score(lines[1])) { console.log('scores differ between the two pages'); ok = false; }
// Whether a kill happens depends on spawn points (bots may end up behind walls): only check
// that both sides fired.
if ((lines[0].match(/shots=[1-9]/g) ?? []).length < 2) { console.log('not both players fired'); ok = false; }
if (!/ k=[1-9]/.test(lines[0])) console.log('note: no kills in this match (bots may not have seen each other)');
console.log(ok ? 'SKIRMISH BROWSER TEST OK' : 'SKIRMISH BROWSER TEST FAIL');
process.exit(ok ? 0 : 1);
