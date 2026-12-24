/**
 * x/y that a model reads off a picture must reach what it saw there, also when
 * the page has moved, got another size or was zoomed in the meantime. Where that
 * cannot be known, nothing may be pressed. On real Chromium, through the tool.
 * Run: bun run src/tools/BrowserTool/BrowserTool.looks.live.test.ts
 *
 * Uses only small local pages, a hidden browser and a profile of its own.
 */
import assert from 'node:assert/strict'

import { act, browser, check, inPicture, live, page, refOf, type Result, seenAt, serving, value } from './liveBrowser.js'

/** Notes what every press goes down on, and where on it. */
const LOG = "if(top===window)window.got=[];addEventListener('pointerdown',e=>{const t=e.composedPath()[0],r=t.getBoundingClientRect();top.got.push([t.id,Math.round(e.clientX-r.left),Math.round(e.clientY-r.top)])},true);"
const rows = (name: string, count: number) => Array.from({ length: count }, (_, i) => `<div class="r" id="${name}${i}">${name} ${i}</div>`).join('')
const SHEET = '<canvas id="c" width="600" height="250" style="display:block;background:#eee"></canvas>'
const DRAWS = "window.strokes=[];let on=false;c.onpointerdown=e=>{on=true;strokes.push([[e.offsetX,e.offsetY]])};c.onpointermove=e=>{if(on)strokes.at(-1).push([e.offsetX,e.offsetY])};addEventListener('pointerup',()=>{if(on){on=false;after(strokes.length)}});"
const PAGES: Record<string, string> = {
  // Rows in a panel and on the page, a message over them, a closed dialog that cannot be seen, a button at the page's end that stays in the window.
  '/feed': page('Feed', `<style>.r{height:44px;border-bottom:1px solid #ccc}#panel{height:220px;overflow:auto}#say{position:fixed;left:420px;top:330px;width:420px;height:110px;background:#222;color:#fff}#undo{position:absolute;right:8px;bottom:8px}#shut{position:fixed;inset:0;opacity:0;pointer-events:none}#up{position:fixed;right:20px;bottom:20px;width:46px;height:46px}</style><div id="above"></div><div id="panel">${rows('m', 40)}</div>${rows('r', 60)}<div id="say">Sent<button id="undo">Undo</button></div><div id="shut"><button style="width:900px;height:600px">Buy</button></div><footer style="height:200px"><button id="del" onclick="gone=1">Delete account</button><button id="up">Up</button></footer>`, LOG + 'window.gone=0'),
  // Cards that are moved by themselves, and a list that keeps its lines and changes what stands in them.
  '/board': page('Board', `<style>.k{position:absolute;top:20px;width:80px;height:110px;border:1px solid}li{height:44px;list-style:none}</style><div id="above"></div><div id="green" style="position:relative;height:200px;background:#9c9">${[0, 1, 2, 3].map(i => `<div class="k" id="k${i}" style="left:${40 + i * 120}px">${i}</div>`).join('')}</div><ul id="mail" style="margin:0;padding:0">${'<li></li>'.repeat(8)}</ul><div style="height:2000px"></div>`,
    `${LOG}window.mails=['Ann','Bob','Cid','Dan','Eve','Fay','Gus'];window.write=()=>[...mail.children].forEach((line,i)=>{line.textContent=mails[i]||'';line.id=mails[i]||''});write()`),
  '/frame': page('Frame', `<div id="above"></div><iframe id="f" src="/inside" style="width:700px;height:300px;border:4px solid;margin:30px"></iframe><div style="height:1500px"></div>`, LOG),
  '/inside': page('Inside', `<div style="height:120px"></div><div id="in" style="width:400px;height:120px;background:#eee"></div><div style="height:900px"></div>`, LOG),
  '/middle': page('Middle', '<div id="red" style="width:300px;height:80px;margin:40px auto;background:#e00000"></div><div id="blue" style="width:90px;height:40px;margin-left:auto;background:#0000e0"></div><div style="height:1800px"></div>', LOG),
  '/other': page('Other', '<button id="other" style="position:absolute;inset:0;margin:0">Other</button>', LOG),
  '/sheet': page('Sheet', `<div id="above"></div>${SHEET}<div style="height:1500px"></div>`, DRAWS + 'window.after=()=>0'),
  '/slides': page('Slides', `<div id="above" style="transition:height .25s;height:0"></div>${SHEET}<div style="height:1500px"></div>`, DRAWS + "window.after=n=>{if(n===1)above.style.height='90px'}"),
  '/taken': page('Taken', SHEET, DRAWS + 'window.after=()=>c.remove()'),
  // Two things to move onto the first place: one in the lower part of the window, one far below it.
  '/drop': page('Drop', `<style>button{position:absolute;left:400px;cursor:grab}</style><button id="goal" style="top:20px;width:300px;height:90px">First place</button><button style="top:640px">Near</button><button style="top:1900px">Far</button><div style="height:2600px"></div>`, `window.left=[];addEventListener('pointerup',e=>left.push(document.elementFromPoint(e.clientX,e.clientY).id))`),
  // A form of another site that is larger than the window, under a bar that always stays.
  '/embed': page('Embed', '<div style="position:fixed;inset:0 0 auto;height:160px;background:#cfc">Bar</div><div style="height:240px"></div><iframe id="f" title="Form" style="width:600px;height:2500px"></iframe>', "f.src=location.origin.replace('127.0.0.1','localhost')+'/form'"),
  // The same in a frame in a frame, each of another site than the one around it.
  '/deep': page('Deep', '<div style="height:60px"></div><iframe id="f" title="Outer" style="width:640px;height:2100px"></iframe><div style="height:600px"></div>', "f.src=location.origin.replace('127.0.0.1','localhost')+'/between'"),
  '/between': page('Between', '<iframe id="f" title="Form" style="width:600px;height:1720px"></iframe>', "f.src=location.origin.replace('localhost','127.0.0.1')+'/form'"),
  '/form': page('Form', `<style>button{display:block;width:240px;height:40px;cursor:grab}.on{background:#efe}</style>${Array.from({ length: 46 }, (_, i) => `<button>Button ${i}</button>`).join('')}`, "window.got=[];for(const e of ['pointerdown','pointerup'])addEventListener(e,({clientX:x,clientY:y,isTrusted})=>got.push((isTrusted?'':'by script: ')+document.elementFromPoint(x,y).textContent));onclick=()=>document.body.classList.toggle('on')"),
  // The controls of a film hide until the mouse moves.
  '/film': page('Film', `<style>#bar{position:absolute;bottom:0;height:50px;width:100%;background:#000a}.off #bar{opacity:0;pointer-events:none}</style><div id="film" style="position:relative;width:800px;height:420px;background:#223"><div id="bar"><button id="play">Play</button></div></div>`,
    LOG + "let late;film.onmousemove=()=>{film.className='';clearTimeout(late);late=setTimeout(()=>{film.className='off'},900)}"),
}

const send = async (method: string, params: object = {}) => browser().requireClient().send(method, params, await browser().getActiveSession())
/** Where these spots of elements are in a picture that is taken now. */
async function seen(spots: [id: string, x?: number, y?: number][]): Promise<{ x: number; y: number }[]> {
  return inPicture(await value(`(${JSON.stringify(spots)}).map(([id,x,y])=>{const f=document.querySelector('iframe'),inner=document.getElementById(id)?null:f.getBoundingClientRect(),r=(document.getElementById(id)||f.contentDocument.getElementById(id)).getBoundingClientRect();return [r.left+(x??r.width/2)+(inner?inner.left+f.clientLeft:0),r.top+(y??r.height/2)+(inner?inner.top+f.clientTop:0)]})`) as [number, number][])
}
type Change = string | (() => Promise<unknown>)
/** Looks, lets something happen, and presses where that spot was in the picture. */
async function press(path: string, spot: [string, number?, number?], change: Change, open: (path: string) => Promise<Result>): Promise<{ on: unknown[] | undefined; text: string }> {
  await open(path)
  const [at] = await seen([spot])
  if (typeof change === 'string') await value(`(()=>{${change};got.length=0;return 0})()`)
  else await change()
  const { text } = await act({ action: 'click', ...at })
  return { on: (await value('got') as unknown[][])[0], text }
}
const near = (on: unknown[] | undefined, [id, x, y]: [string, number?, number?]) =>
  !!on && on[0] === id && (x === undefined || (Math.abs(Number(on[1]) - x) <= 2 && Math.abs(Number(on[2]) - y!) <= 2))
const MOVED = /The page has moved since you looked; x\/y followed it\./
const scrolled = (down: number) => `scrollBy({top:${down},behavior:'instant'})`

live('x/y of the browser tool after the page has changed', serving(PAGES), async ({ open, base }) => {
  const follows = async (path: string, spot: [string, number?, number?], changes: Record<string, Change>, told: RegExp | false = MOVED) => {
    for (const [name, change] of Object.entries(changes)) {
      const { on, text } = await press(path, spot, change, open)
      assert.ok(near(on, spot), `${name}: pressed ${JSON.stringify(on)} for ${JSON.stringify(spot)}\n${text.slice(0, 400)}`)
      assert.equal(MOVED.test(text), !!told, `${name}: ${text.slice(0, 400)}`)
    }
  }

  await check('nothing more is told while nothing has moved', () =>
    follows('/feed', ['r5', 60, 20], { 'nothing': '0', 'another look': () => act({ action: 'observe' }) }, false))
  await check('what was seen is pressed where it is now', async () => {
    await follows('/feed', ['r5', 60, 20], { 'scrolled': scrolled(90), 'a message above': "above.style.height='70px'", 'far out of the window': scrolled(1700) })
    await follows('/feed', ['m3', 60, 20], { 'its panel scrolled': 'panel.scrollTop=60', 'panel and page': `panel.scrollTop=30;${scrolled(50)}` })
    await follows('/frame', ['in', 100, 50], { 'its frame scrolled': 'f.contentWindow.scrollTo(0,70)', 'the page went down': "above.style.height='70px'" })
    await follows('/board', ['Cid', 60, 20], { 'a new mail in lines that stay': "mails.unshift('Zoe');write()", 'the list built anew, lower': "above.style.height='50px';mail.innerHTML=mail.innerHTML" })
  })
  await check('what lay on top is meant, and not what comes to light when it has gone', async () => {
    await follows('/feed', ['undo'], { 'the page scrolled under the message': scrolled(90) }, false)
    await follows('/feed', ['say', 60, 60], { 'the same, beside the button': scrolled(130) }, false)
    await follows('/feed', ['up'], { 'a button of the footer that stays in the window': scrolled(130) }, false)
    await follows('/film', ['play'], { 'controls that sleep until the mouse comes': "film.className='off'" }, false)
    for (const change of ['say.remove()', "say.style.display='none'", "say.style.visibility='hidden'", `say.remove();${scrolled(60)}`]) {
      const { on, text } = await press('/feed', ['undo'], change, open)
      assert.equal(on, undefined, `${change}: ${JSON.stringify(on)}`)
      assert.match(text, /has gone or closed\. Nothing was pressed/)
    }
  })
  await check('what the page moves is followed, what an own press moves leaves its place, and own scrolling means the new view', async () => {
    await follows('/board', ['k1', 40, 60], { 'a card that the page moved': "k1.style.left='700px'" })
    await open('/board')
    const [card] = await seen([['k1', 40, 60]])
    await value("(()=>{k1.onclick=()=>{k1.style.left='700px'};got.length=0;return 0})()")
    for (let i = 0; i < 2; i++) await act({ action: 'click', ...card })
    const [first, second] = await value('got') as unknown[][]
    assert.ok(near(first, ['k1', 40, 60]) && near(second, ['green', 200, 80]), JSON.stringify([first, second]))
    const { on } = await press('/feed', ['r5', 60, 20], () => act({ action: 'scroll', direction: 'down', amount: 440 }), open)
    assert.ok(near(on, ['r15', 60, 20]), JSON.stringify(on))
  })
  await check('in a window of another size the spot is found, or nothing is pressed', async () => {
    const narrow = () => send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 640, deviceScaleFactor: 0, mobile: false })
    await follows('/middle', ['red'], { 'a narrower window': narrow })
    await send('Emulation.clearDeviceMetricsOverride')
    // The same row, but its words may wrap elsewhere: the same share of the row is pressed.
    const { on } = await press('/feed', ['r5', 60, 20], narrow, open)
    assert.ok(on?.[0] === 'r5' && Number(on[1]) <= 60 && Math.abs(Number(on[2]) - 20) <= 2, JSON.stringify(on))
    // What a page of another site shows in a narrower frame, nobody can tell from here.
    await open('/embed')
    const [inside] = await seen([['f', 100, 200]])
    await value("(()=>{f.style.width='400px';return 0})()")
    const { text } = await act({ action: 'click', ...inside })
    assert.match(text, /has another size than when you looked.* Nothing was pressed\. Take a new screenshot/)
    await send('Emulation.clearDeviceMetricsOverride')
  })
  await check('a page that is zoomed with two fingers is pressed where it is seen', async () => {
    await open('/feed')
    await send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.6 })
    await send('Input.synthesizeScrollGesture', { x: 400, y: 300, xDistance: -300, yDistance: -90, speed: 4000 })
    assert.ok((await value('visualViewport.offsetLeft') as number) > 50, 'the page was not zoomed')
    await value('got.length=0,0')
    await act({ action: 'click', ref: refOf(await act({ action: 'observe' }), '"Undo"') })
    assert.equal((await value('got') as unknown[][])[0]?.[0], 'undo')
    await send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 })
  })
  await check('a picture of the whole page shows everything where it stands', async () => {
    await open('/middle')
    const room = await value('document.documentElement.clientWidth')
    for (const spot of [['red', 150, 40], ['blue', 45, 20]] as const) {
      const at = await seenAt(spot[0], { full: true })
      await value(`(()=>{${scrolled(30)};got.length=0;return 0})()`)
      const { text } = await act({ action: 'click', ...at }), [on] = await value('got') as unknown[][]
      assert.ok(near(on, [...spot]), `${JSON.stringify(on)} for ${JSON.stringify(spot)}\n${text.slice(0, 300)}`)
    }
    assert.equal(await value('document.documentElement.clientWidth'), room, 'the scrollbar is back')
  })
  await check('another page is told, and a button that needs a yes is not pressed because the page has moved', async () => {
    const { on, text } = await press('/feed', ['r5', 60, 20], () => act({ action: 'navigate', url: `${base}/other` }), open)
    assert.equal(on?.[0], 'other')
    assert.match(text, /shows another page than this one, so x\/y may be wrong/)
    await open('/feed')
    await value(`(()=>{${scrolled(9999)};return 0})()`)
    const [at] = await seen([['del']])
    await value(`(()=>{${scrolled(-60)};return 0})()`)
    const asked = await act({ action: 'click', ...at })
    assert.equal(await value('gone'), 0, asked.text.slice(0, 300))
  })
  await check('a drawing follows its sheet from stroke to stroke, and ends with it', async () => {
    const drawn = async (path: string) => {
      await open(path)
      const [a, b, d, e] = await seen([['c', 50, 50], ['c', 250, 60], ['c', 50, 120], ['c', 500, 200]])
      return act({ action: 'drag', path: `M${a!.x} ${a!.y} L${b!.x} ${b!.y} M${d!.x} ${d!.y} L${e!.x} ${e!.y}` })
    }
    const ends = async () => (await value('strokes.map(s=>[s[0],s.at(-1)])') as number[][][]).map(pair => pair.map(([x, y]) => [Math.round(x! / 5) * 5, Math.round(y! / 5) * 5]))
    const both = [[[50, 50], [250, 60]], [[50, 120], [500, 200]]]
    const once = await drawn('/sheet')
    assert.deepEqual(await ends(), both, once.text.slice(0, 300))
    assert.match(once.text, /the drawing could not be compared, a screenshot shows/)
    const slid = await drawn('/slides')
    assert.deepEqual(await ends(), both, slid.text.slice(0, 300))
    const cut = await drawn('/taken')
    assert.equal((await ends()).length, 1)
    assert.match(cut.text, /Stroke 2 of 2 was not drawn\. What was at that spot when you looked has gone or closed/)
  })
  await check('a drag arrives where it should, also when the page has to bring that place first', async () => {
    const top = refOf(await open('/drop'), '"First place"')
    const near = refOf(await act({ action: 'observe' }), '"Near"')
    const [spot] = await seen([['goal']])
    await act({ action: 'scroll', direction: 'down', amount: 1500 })
    const far = refOf(await act({ action: 'observe' }), '"Far"')
    for (const [name, input] of Object.entries({ 'both on screen': { ref: near, toRef: top }, 'to a spot': { ref: near, toX: spot!.x, toY: spot!.y }, 'too far apart for one window': { ref: far, toRef: top } })) {
      await value("(()=>{scrollTo({top:0,behavior:'instant'});left.length=0;return 0})()")
      const { text } = await act({ action: 'drag', ...input })
      assert.deepEqual(await value('left'), ['goal'], `${name}: ${text.slice(0, 300)}`)
    }
  })
  await check('everything in a frame that is larger than the window can be reached', async () => {
    await act({ action: 'frame', ref: refOf(await open('/embed'), '"Form"') })
    const form = await act({ action: 'observe' }), ref = (n: number) => refOf(form, `"Button ${n}"`)
    for (const n of [1, 45, 20]) {
      const { text } = await act({ action: 'click', ref: ref(n) })
      assert.deepEqual(await value('got.splice(0)'), [`Button ${n}`, `Button ${n}`], text.slice(0, 300))
    }
    const { text } = await act({ action: 'drag', ref: ref(44), toRef: ref(2) })
    assert.deepEqual(await value('got.splice(0)'), ['Button 44', 'Button 2'], text.slice(0, 300))
    assert.match((await act({ action: 'scroll', direction: 'down', amount: 300 })).text, /The page around this frame moved/)
  })
  await check('a press in a frame in a frame is a real one, also right after the window had to scroll', async () => {
    await act({ action: 'frame', ref: refOf(await open('/deep'), '"Outer"') })
    const form = await act({ action: 'frame', ref: refOf(await act({ action: 'observe' }), '"Form"') })
    for (const n of Array(4).fill([2, 26, 14, 38]).flat()) {
      const { text } = await act({ action: 'click', ref: refOf(form, `"Button ${n}"`) })
      assert.deepEqual(await value('got.splice(0)'), [`Button ${n}`, `Button ${n}`], text.slice(0, 300))
    }
  })
})
