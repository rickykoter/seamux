#!/usr/bin/env node
// chartroom — the README screenshots of chartroom's studio, from a throwaway world.
//
//   node chartroom.mjs               writes docs/demo/media/chart-*.png
//   node chartroom.mjs --keep        leave the world folder for a look
//
// What runs: a temp dir holds a git repo and a HOME (CHARTROOM_HOME inside
// it, SEAMUX_HOST=terminal, no seamux or cmux vars), so nothing reaches your
// own charts or studio. Claude's side is the real CLI, the way SKILL.md runs
// it: `new`, `template`, `add` twice (v1, then a v2 after the comment),
// `reply`. The person's side is the studio's own POST /api/op, the way
// page/studio.js sends a pinned comment. Playwright shoots the studio.

import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..', '..')
const CLI = join(REPO, 'chartroom', 'chartroom.mjs')
const SHOTS = join(REPO, 'docs', 'demo', 'media')
const KEEP = process.argv.includes('--keep')

// The world: a repo called shop and a HOME beside it.
const W = mkdtempSync(join(tmpdir(), 'chartroom-reel-'))
const shop = join(W, 'shop'), home = join(W, 'home')
mkdirSync(shop); mkdirSync(home)
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SEAMUX_|CMUX_|CLAUDE_)/.test(k)))
Object.assign(env, { HOME: home, CHARTROOM_HOME: join(home, '.claude', 'chartroom'), SEAMUX_HOST: 'terminal' })
execFileSync('git', ['init', '-q'], { cwd: shop, env })
const chartroom = (...a) => execFileSync(process.execPath, [CLI, ...a], { cwd: shop, env, encoding: 'utf8' })

// One option of the checkout chart: the starter's tokens and ids, real words.
// `two` puts the summary beside the form; `payNearTotal` is v2's answer to
// the comment (the total repeated just above Pay, the button's text kept so
// the person's pin on it follows into v2).
let starter
function pane({ two, payNearTotal }) {
  const tpl = join(W, 'starter.html')
  if (!starter) { chartroom('template', 'ux', tpl); starter = readFileSync(tpl, 'utf8') }
  const head = starter.split('<body>')[0].replace(/<!--[\s\S]*?-->\s*/g, '')
    .replace('<title>Option: name it</title>', `<title>${two ? 'Two columns' : 'Single column'}</title>`)
  const css = two ? '<style>main{max-width:980px;grid-template-columns:1.3fr 1fr;align-items:start}h1{grid-column:1/-1}#summary{grid-column:2;grid-row:2}#form{grid-column:1;grid-row:2}</style>' : ''
  const due = payNearTotal ? '<div class="row" id="due" style="font-weight:700"><span>Due today</span><span>$63.18</span></div>' : ''
  return head.replace('</head>', css + '</head>') + `<body>
  <header class="bar">
    <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true"><path d="M3 6h16l-2 9H5z" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="7" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/></svg>
    <b>Harbor Coffee</b>
  </header>
  <main>
    <h1 id="headline">Checkout</h1>
    <section class="card" id="summary">
      <h2>Your order</h2>
      <div class="row"><span>Ethiopia Guji, 340 g, whole bean</span><span>$21.00</span></div>
      <div class="row"><span>House Espresso, 1 kg</span><span>$34.50</span></div>
      <div class="row"><span>Shipping (2 to 3 days)</span><span>$4.95</span></div>
      <div class="row"><span>Tax</span><span>$2.73</span></div>
      <div class="row" id="total"><span>Total</span><span>$63.18</span></div>
    </section>
    <section class="card" id="form">
      <h2>Payment</h2>
      <label>Name on card<input id="name" value="Dana Whitfield"></label>
      <label>Card number<input id="card" value="4242 4242 4242 424" aria-invalid="true"><span class="error">The card number is one digit short.</span></label>
      <label>Expiry<input id="expiry" value="09 / 28"></label>
      <p class="hint">We charge the card when the order ships.</p>
      ${due}<button class="primary" id="pay">Pay now</button>
    </section>
  </main>
</body>
</html>
`
}

let browser
try {
  // Claude: new chart, v1 with two options, then the studio.
  const id = JSON.parse(chartroom('new', 'ux', 'Checkout layout', '--purpose', 'Pick the payment page layout', '--json')).chart.id
  const v = (n, opts) => { writeFileSync(join(W, `${n}.html`), pane(opts)); return join(W, `${n}.html`) }
  chartroom('add', id, `a:Single column=${v('a1', {})}`, `b:Two columns=${v('b1', { two: true })}`,
    '--note', 'Single column reads top to bottom on any width; two columns keeps the total in view but needs 900px.')
  const o = JSON.parse(chartroom('open', id, '--no-open', '--json'))
  const rec = JSON.parse(readFileSync(join(env.CHARTROOM_HOME, 'serve.json'), 'utf8'))
  const origin = `http://127.0.0.1:${rec.port}`

  // The person: a comment pinned on option b's Pay button, as studio.js posts it.
  const r = await fetch(`${origin}/room/${o.room}/api/op`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ t: rec.token, op: 'comment', chart: id, version: 1, pane: 'b',
      pin: { path: '#pay', dx: 120, dy: 20, text: 'Pay now' },
      text: 'Pay is a long way from the total here. Can the amount sit right by the button?' }),
  })
  if (!r.ok) throw new Error(`comment: ${r.status} ${await r.text()}`)
  const t = (await r.json()).item

  // Claude: answers in the thread and adds v2, every option, ids kept.
  chartroom('reply', id, t, '--', 'Done in v2: both options show "Due today $63.18" right above Pay. Hold Space to compare with v1.')
  chartroom('add', id, `a:Single column=${v('a2', { payNearTotal: true })}`, `b:Two columns=${v('b2', { two: true, payNearTotal: true })}`,
    '--note', 'Both options repeat the total right above Pay.')

  // Shoot: the studio on v2's option b, the thread focused, then Space held.
  browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' })
  await page.goto(`${o.url.split('#')[0]}#${id}/v2/b`)
  await page.waitForSelector('#chart:not([hidden])')
  await page.waitForTimeout(1500) // the frames load and the pins land
  await page.screenshot({ path: join(SHOTS, 'chart-studio.png') })

  await page.keyboard.down(' ') // Compare: v1 shows, with what changed outlined
  await page.waitForTimeout(700)
  await page.screenshot({ path: join(SHOTS, 'chart-compare.png') })
  await page.keyboard.up(' ')
  console.log('wrote chart-studio.png and chart-compare.png to', SHOTS)
} finally {
  await browser?.close()
  try { chartroom('serve', '--stop') } catch {}
  if (KEEP) console.log('world kept at', W)
  else rmSync(W, { recursive: true, force: true })
}
