/**
 * What goes on around a press of the Browser tool, on real Chromium: tabs, frames
 * and questions that open and close, pages that come in slowly or break, a
 * connection that drops. Every call goes through BrowserTool.call.
 * Run: bun run src/tools/BrowserTool/BrowserTool.around.live.test.ts
 *
 * Uses only small local pages, a hidden browser and a profile of its own.
 */
import assert from 'node:assert/strict'
import type { ServerResponse } from 'node:http'

import { getBrowserSession } from '../../services/browser/browserSession.js'
import { buildPickScript } from '../../services/browser/pick.js'
import { act, browser, check, live, page, refOf, serving, value } from './liveBrowser.js'

const LIST = Array.from({ length: 6 }, (_, i) => `<p>Message ${i} <button>Archive</button></p>`).join('')
const PARTS = (after: string) => `customElements.define('x-list',class extends HTMLElement{connectedCallback(){this.attachShadow({mode:'open'}).innerHTML='${LIST}'}});customElements.define('x-app',class extends HTMLElement{connectedCallback(){const app=this.attachShadow({mode:'open'}),show=()=>{app.innerHTML='<h1>Home</h1><x-list></x-list>'};app.innerHTML='<p>Loading</p>';${after}?setTimeout(show,${after}):show()}})`
const PAGES: Record<string, string> = {
  // The same list on the page itself, in parts of the page's own making, in one that comes late, and in a frame.
  '/plain': page('List', LIST),
  '/parts': page('List', '<x-app></x-app>', PARTS('0')),
  '/partslate': page('List', '<x-app></x-app>', PARTS('700')),
  '/inframe': page('List', '<iframe src="/plain" style="width:1100px;height:600px;border:0"></iframe>'),
  // The header comes first, the list with data; two files never arrive.
  '/shop': page('Shop', '<a href="/a">Home</a><a href="/b">Offers</a><a href="/c">Help</a><h1>Shop</h1><div id="list">Loading</div><img src="/never.png" alt="">',
    "fetch('/items.json').then(r=>r.json()).then(all=>{list.innerHTML=all.map(x=>'<p><button>Buy '+x+'</button></p>').join('')});fetch('/never.json')"),
  // Looks complete, but the goods are missing: a distant server takes two seconds for them.
  '/market': page('Market', '<h1>Market</h1><p>Fresh every day, brought to your door.</p>' + ['Home', 'Offers', 'Help', 'Sizes', 'Account', 'Contact'].map(name => `<p style="margin:40px 9px"><button>${name}</button> All about it</p>`).join('') + '<p id="n">Goods found: 0</p>',
    "fetch(location.search?'/never':'/goods.json').then(r=>r.json()).then(all=>{n.textContent='Goods found: '+all.length;document.body.insertAdjacentHTML('beforeend',all.map(x=>'<p><button>Take '+x+'</button></p>').join(''))})"),
  '/tab': page('Tab', '<a href="/other" target="_blank">Open the guide</a>'),
  '/other': page('Guide', '<h1 id="part">Guide</h1><a href="#part">First part</a><p>Read me</p>'),
  // Its last code runs for a while after the tab was told to close.
  '/late': page('Late', '<p>Bye</p>', "addEventListener('pagehide',()=>{const t=performance.now();while(performance.now()-t<250);})"),
  // Four ways to ask for another program; nothing on earth answers to this name.
  '/app': page('App', '<a href="x-tau-test:1">Link</a><button onclick="location.href=\'x-tau-test:2\'">Script</button><button onclick="window.open(\'x-tau-test:3\')">Window</button><button onclick="f.src=\'x-tau-test:4\'">Frame</button><iframe id="f" hidden></iframe><output id="o"></output>', "onkeydown=e=>{o.textContent+=e.key}"),
  // The same small buttons in frames that a border, padding, scaling, a zoom or a web component moves about.
  '/part': page('Part', '', "for(let i=1;i<9;i++){const b=document.createElement('button');b.textContent=location.hash.slice(1)+' '+i;b.style.cssText='margin:3px;padding:0;width:52px;height:18px;font-size:11px';b.onclick=()=>{top.o.textContent=b.textContent};document.body.append(b)}"),
  '/framed': page('Framed', `<style>iframe{width:260px;height:70px;border:0}</style><output id="o"></output><br><iframe src="/part#one" style="border:7px solid;padding:22px 0 0 31px"></iframe><div style="height:70px"><iframe src="/part#two" style="border:3px solid;transform:scale(.6);transform-origin:0 0"></iframe></div><iframe src="/part#three" style="padding:9px;zoom:1.4"></iframe><my-box></my-box>`,
    "customElements.define('my-box',class extends HTMLElement{constructor(){super();this.attachShadow({mode:'open'}).innerHTML='<iframe src=\"/part#four\" style=\"width:260px;height:70px;border:5px solid;padding:12px\"></iframe>'}})"),
  // Boxes first, words and list only with the code, which comes in slowly.
  '/slow': `<!doctype html><title>Slow</title><style>div{height:90px;margin:9px;background:#eee}</style><body><button>+</button><button>-</button><button>?</button>${'<div><img width="800" height="80" src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22800%22 height=%2280%22/%3E"></div>'.repeat(7)}<script src="/slow.js" async></script>`,
  '/closing': page('Closing', '<h1>Front page</h1><button id=menu onclick="this.textContent=1+(+this.textContent||0)">Menu</button><iframe id=f title=Payment src=/closing-outer style="position:fixed;left:60px;top:120px;width:500px;height:300px;background:#fff"></iframe>', "window.got=[];addEventListener('message',e=>{got.push(e.data);if(e.data==='close')f.remove()})"),
  '/closing-outer': page('Payment', '<h2>Payment</h2><label>Code <input oninput="if(this.value.length===6){parent.postMessage(this.value,\'*\');parent.postMessage(\'close\',\'*\')}"></label><iframe id=f title=Bank src=/closing-inner style="width:300px;height:120px"></iframe>', "addEventListener('message',()=>f.remove())"),
  '/closing-inner': page('Bank', '<button onclick="parent.postMessage(\'close\',\'*\')">Confirm</button>'),
  '/wall': page('Wall', '<h1>News</h1><a id=story href="#story">First story</a>', "window.got=[];window.hits=0;story.onclick=()=>{hits++};addEventListener('message',e=>{got.push(e.data);setTimeout(()=>wall.remove(),200)});setTimeout(()=>document.body.insertAdjacentHTML('beforeend','<iframe id=wall title=\"SP Consent Message\" src=/wall-inner style=\"position:fixed;inset:0;width:100%;height:100%;background:#fffd\"></iframe>'),700)"),
  '/wall-inner': page('Consent', '<p>Wir und unsere Partner</p><button class="sp_choice_type_11" onclick="parent.postMessage(\'accepted\',\'*\')">Alle akzeptieren</button>'),
  '/worker': page('Worker', '<h1>Map</h1><button>Zoom in</button>', "window.keep=[new Worker('/ticks.js'),new Worker(URL.createObjectURL(new Blob(['setInterval(()=>{},1000)'],{type:'text/javascript'})))]"),
  // Words and buttons are there, but a loading screen hides them until the code has come. The pointer goes through it.
  '/covered': `<!doctype html><title>Covered</title><body><h1>Team calendar</h1><button>Today</button><button>Week</button><p>Times are shown here</p><p style="margin-top:380px"><button>Export</button></p><div id="cover" style="position:fixed;inset:0;background:#fff;pointer-events:none"></div><script async src="/cover.js"></script></body>`,
  '/signup': page('Sign up', '<h1>Create your account</h1><p>Already a member? Sign in instead.</p><p>Name <input></p><p style="margin:120px 0">Mail <input></p><p>Password <input type="password"></p><button style="margin-top:120px">Create account</button><script async src="/never.js"></script>'),
  '/shade': page('Shade', '<button onclick="o.textContent+=1">Save</button><p id="o"></p><div id="veil" style="position:fixed;inset:0;background:#0006;z-index:9"></div>'),
  '/places': page('Places', '<input id="f" role="combobox" aria-label="From" aria-controls="g" aria-expanded="false"><div id="g" role="grid"></div>', "f.oninput=()=>{f.setAttribute('aria-expanded','true');g.textContent=f.value==='nowhere'?'No such place':'';if(!g.textContent)fetch('/items.json').then(r=>r.json()).then(all=>{g.innerHTML=all.map(x=>'<div role=row><div role=gridcell>Place '+x+'</div></div>').join('')})}"),
  '/wipe': page('Wipe', '<button onclick="document.open()">Wipe</button>'),
}

/** Lists come late, one script late and one piece by piece; what begins with /never does not come at all. */
function own(path: string, response: ServerResponse): boolean {
  if (path.startsWith('/never')) return true
  if (path.endsWith('.json')) {
    response.setHeader('content-type', 'application/json')
    setTimeout(() => response.end(JSON.stringify(Array.from({ length: 12 }, (_, i) => `item ${i + 1}`))), path === '/goods.json' ? 2_100 : 900)
    return true
  }
  if (!path.endsWith('.js')) return false
  response.writeHead(200, { 'content-type': 'text/javascript' })
  if (path === '/ticks.js') response.end('setInterval(()=>{},1000)')
  if (path === '/cover.js') setTimeout(() => response.end("cover.remove();document.body.insertAdjacentHTML('beforeend',Array.from({length:9},(_,i)=>'<button>Slot '+(i+1)+'</button>').join(''))"), 2_500)
  if (path === '/slow.js') {
    const pieces = setInterval(() => response.write('/* more of it */\n'), 200)
    setTimeout(() => {
      clearInterval(pieces)
      response.end("document.body.innerHTML='<h1>Songs of the week, all of them</h1>'+Array.from({length:9},(_,i)=>'<p><button>Play song '+(i+1)+'</button></p>').join('')")
    }, 3_000)
  }
  return true
}

/** Whether the browser still draws the page: a hidden one gets a picture per second or none. */
const DRAWN = 'new Promise(done=>{let n=0;const next=()=>{if(++n>5)done(true);else requestAnimationFrame(next)};next();setTimeout(()=>done(false),900)})'
live('live browser tool: tabs, frames, loading, connection', serving(PAGES, own), async ({ base, open }) => {
  await check('the first answer holds the list that comes with data, and what never comes is not waited for', async () => {
    const first = await open('/shop')
    assert.match(first.text, /Buy item 12/)
    assert.doesNotMatch(first.text, /still loading/)
  })
  await check('a page that still waits for its first data is not taken for complete', async () => {
    assert.match((await open('/market')).text, /Take item 12/)
    // A server that takes longer still: whoever looks is told, each time.
    assert.match((await open('/market?never')).text, /still loading/)
    assert.match((await act({ action: 'observe' })).text, /still waits for its server/)
  })
  await check('a tab that a press opens is followed, and a place on the same page is no new page', async () => {
    const guide = await act({ action: 'click', ref: refOf(await open('/tab'), 'Open the guide') })
    assert.match(guide.text, /switched to it/)
    assert.match(guide.text, /Now on: Guide/)
    assert.match((await act({ action: 'click', ref: refOf(guide, 'First part') })).text, /same document/)
  })
  await check('a closed tab is gone at once, and the tab used before it comes back', async () => {
    const index = async (name: string) => Number(new RegExp(`^(\\d+): .*${name}`, 'm').exec((await act({ action: 'tabs' })).text)?.[1])
    await act({ action: 'new_tab', url: base + '/shade' })
    await act({ action: 'new_tab', url: base + '/late' })
    await act({ action: 'switch_tab', tabIndex: await index('/other') })
    await act({ action: 'switch_tab', tabIndex: await index('/late') })
    const left = (await act({ action: 'close_tab' })).text
    assert.doesNotMatch(left, /\/late/)
    assert.match(left, /\* Guide/)
    await act({ action: 'click', text: 'First part' })
    assert.ok(await value(DRAWN), 'a pressed page is still drawn')
  })
  await check('a page that asks for another program stays usable, and the program is named', async () => {
    const list = await open('/app')
    for (const [i, name] of ['Link', 'Script', 'Window', 'Frame'].entries()) {
      const said = (await act({ action: 'click', ref: refOf(list, name) })).text
      assert.match(said, new RegExp(`wanted to open another program \\("x-tau-test:${i + 1}"\\)`), name)
      assert.match(said, /Now on: App/, name)
      await act({ action: 'press', key: String(i) })
    }
    assert.equal(await value('o.textContent'), '0123')
    assert.doesNotMatch((await act({ action: 'tabs' })).text, /untitled/)
  })
  await check('a button in a frame is pressed where it is seen, whatever the frame looks like', async () => {
    const seen = await open('/framed')
    for (const name of ['one 1', 'one 7', 'two 4', 'two 8', 'three 3', 'three 6', 'four 2', 'four 5']) {
      const pressed = await act({ action: 'click', ref: refOf(seen, `"${name}"`) }), got = await value('o.textContent')
      assert.ok(pressed.ok && got === name, `${name} -> ${got}: ${pressed.text.slice(0, 300)}`)
    }
    const { text } = await act({ action: 'click', text: 'three 4' })
    assert.equal(await value('o.textContent'), 'three 4', text.slice(0, 300))
  })
  await check('pointing at something in such a frame picks what lies under the pointer', async () => {
    const seen = await open('/framed'), client = browser().requireClient(), tab = await browser().getActiveSession()
    for (const name of ['one 2', 'two 4', 'three 3']) {
      const { x, y } = getBrowserSession().getCachedElement(refOf(seen, `"${name}"`))!
      const picked = client.send('Runtime.evaluate', { expression: buildPickScript('', 5_000), awaitPromise: true, returnByValue: true }, tab)
      await new Promise(resolve => setTimeout(resolve, 150))
      await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, tab)
      for (const type of ['mousePressed', 'mouseReleased']) await client.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, tab)
      assert.match(JSON.stringify(await picked), new RegExp(`"text":"${name}"`))
    }
  })
  await check('a frame that closes leaves the page or frame that held it, and nothing there is pressed by mistake', async () => {
    const outer = await act({ action: 'frame', ref: refOf(await open('/closing'), 'iframe') })
    const bank = await act({ action: 'frame', ref: refOf(outer, 'iframe') })
    const confirmed = await act({ action: 'click', ref: refOf(bank, 'Confirm') })
    assert.ok(confirmed.ok, confirmed.text)
    assert.match(confirmed.text, /The iframe closed/)
    const code = refOf(confirmed, 'input')
    await act({ action: 'click', ref: code })
    const typed = await act({ action: 'type', text: '482913' })
    assert.ok(typed.ok, typed.text)
    assert.match(typed.text, /button "Menu"/)
    assert.equal(await value("got.join()"), '482913,close')
    const again = await act({ action: 'frame', ref: refOf(await open('/closing'), 'iframe') })
    await act({ action: 'eval', js: "parent.postMessage('close','*')" })
    await new Promise(done => setTimeout(done, 200))
    const late = await act({ action: 'click', ref: refOf(again, 'input') })
    assert.match(late.text, /Nothing was done, because the iframe had closed/)
    assert.match(late.text, /button "Menu"/)
    assert.ok((await act({ action: 'click', text: 'Menu' })).ok)
    assert.equal(await value('menu.textContent'), '1')
  })
  await check('when the tab closed or the user went to another one, nothing is pressed there by mistake', async () => {
    await open('/closing')
    await act({ action: 'new_tab', url: base + '/other' })
    await browser().requireClient().send('Target.closeTarget', { targetId: browser().activeTargetId })
    await new Promise(done => setTimeout(done, 200))
    const late = await act({ action: 'click', text: 'Menu' })
    assert.match(late.text, /Nothing was done, because another tab is in front/)
    assert.match(late.text, /button "Menu"/)
    assert.equal(await value('menu.textContent'), 'Menu')
    assert.ok((await act({ action: 'click', text: 'Menu' })).ok)
    assert.equal(await value('menu.textContent'), '1')
    // Two agents share the browser, and one of them went on to a tab of its own.
    await act({ action: 'observe' }, 'first')
    await act({ action: 'new_tab', url: base + '/closing' }, 'second')
    assert.match((await act({ action: 'click', text: 'Menu' }, 'first')).text, /another tab is in front/)
    assert.equal(await value('menu.textContent'), 'Menu')
    assert.ok((await act({ action: 'click', text: 'Menu' }, 'second')).ok)
    await act({ action: 'close_tab' }, 'second')
  })
  await check('after the connection dropped, as when the computer sleeps, the work goes on where it was', async () => {
    const cut = () => browser().requireClient().ws.terminate(), dropped = async () => { cut(); await new Promise(done => setTimeout(done, 100)) }
    const list = await open('/closing')
    await value("window.mark=7;window.downs=0;addEventListener('pointerdown',()=>{downs++},true);0")
    await dropped()
    const pressed = await act({ action: 'click', ref: refOf(list, 'Menu') })
    assert.match(pressed.text, /The connection to the browser had dropped/)
    assert.equal(await value("menu.textContent+' '+mark"), '1 7', 'the same page was pressed')
    // One that was cut off while the button was down may have counted.
    const client = browser().requireClient(), send = client.send.bind(client)
    client.send = ((method: string, params: { type?: string }, page?: string) => {
      if (params?.type === 'mousePressed') setTimeout(cut, 5)
      return send(method, params, page)
    }) as typeof client.send
    await assert.rejects(act({ action: 'click', ref: refOf(list, 'Menu') }).then(({ ok, text }) => { if (!ok) throw new Error(text) }), /it may have counted/)
    assert.equal(await value('downs'), 2, 'it is not pressed again')
    const outer = await act({ action: 'frame', ref: refOf(await act({ action: 'observe' }), 'iframe') })
    const bank = await act({ action: 'frame', ref: refOf(outer, 'iframe') })
    await dropped()
    const confirmed = await act({ action: 'click', ref: refOf(bank, 'Confirm') })
    assert.ok(confirmed.ok, confirmed.text)
    assert.match(confirmed.text, /The iframe closed/)
  })
  await check('a cookie wall in a frame that comes late is accepted once, then the press goes on', async () => {
    const story = refOf(await open('/wall'), 'First story')
    await new Promise(done => setTimeout(done, 1_200))
    const pressed = await act({ action: 'click', ref: story })
    assert.ok(pressed.ok, pressed.text)
    assert.match(pressed.text, /A cookie message lay over the target/)
    assert.equal(await value("got.join()+' '+hits"), 'accepted 1')
  })
  await check('a page with background workers is not called half loaded', async () => {
    const start = Date.now(), seen = await open('/worker')
    assert.doesNotMatch(seen.text, /still loading/)
    assert.ok(Date.now() - start < 1_800, `${Date.now() - start} ms`)
  })
  await check('the empty layer of a page at work is waited for, not taken for a dialog', async () => {
    const seen = await open('/shade')
    await value('setTimeout(()=>veil.remove(),700)&&1')
    const saved = await act({ action: 'click', ref: refOf(seen, '"Save"') })
    assert.ok(saved.ok, saved.text.slice(0, 300))
    assert.equal(await value('o.textContent'), '1')
  })
  await check('suggestions built as a grid are there in the answer, and an empty one is not waited for', async () => {
    const seen = await open('/places'), start = Date.now()
    for (const [text, said] of [['Rabat', 'Place item 3'], ['nowhere', 'No such place']] as const) {
      const typed = await act({ action: 'fill', ref: refOf(seen, '"From"'), value: text })
      assert.ok(typed.ok && typed.text.includes(said), typed.text.slice(0, 400))
    }
    assert.ok(Date.now() - start < 5_000, `${Date.now() - start} ms`)
  })
  await check('an empty frame whose code is still coming in is not taken for the page', async () => {
    const first = await open('/slow')
    assert.match(first.text, /Play song 9/)
    assert.doesNotMatch(first.text, /still loading/)
  })
  await check('a page that keeps all it has in web components or in one frame opens as fast as any other', async () => {
    const took = async (path: string) => {
      const start = Date.now()
      const { text } = await open(path)
      assert.match(text, /"Archive"/, `${path}: ${text.slice(0, 400)}`)
      return Date.now() - start
    }
    const plain = Math.min(await took('/plain'), await took('/plain'))
    for (const path of ['/parts', '/inframe']) {
      const time = Math.min(await took(path), await took(path))
      assert.ok(time < plain + 1_000, `${path} took ${time} ms, a plain page ${plain} ms`)
    }
    await took('/partslate')
  })
  await check('a loading screen over the page is waited for, a small page whose tracker hangs is not', async () => {
    assert.match((await open('/covered')).text, /Slot 9/)
    const start = Date.now(), form = await open('/signup')
    assert.ok(Date.now() - start < 2_000 && !/still loading/.test(form.text), `${Date.now() - start} ms`)
  })
  await check('a page that wipes itself can still be looked at', async () => {
    const gone = await act({ action: 'click', ref: refOf(await open('/wipe'), 'Wipe') })
    assert.ok(gone.ok && /no interactive elements/.test(gone.text), gone.text.slice(0, 300))
  })
  await check('a page in a minimized window is still drawn after presses', async () => {
    const list = await open('/closing'), client = browser().requireClient()
    const { windowId } = await client.send('Browser.getWindowForTarget', { targetId: browser().activeTargetId })
    const make = (windowState: string) => client.send('Browser.setWindowBounds', { windowId, bounds: { windowState } })
    await make('minimized')
    for (let i = 0; i < 3; i++) await act({ action: 'click', ref: refOf(list, 'Menu') })
    assert.ok(await value(DRAWN))
    await make('normal')
  })
  await check('a crashed page is named, and another address opens', async () => {
    const client = browser().requireClient()
    const told = new Promise<boolean>(resolve => { client.on('Inspector.targetCrashed', () => resolve(true)); setTimeout(() => resolve(false), 3_000) })
    void client.send('Page.crash', {}, await browser().getActiveSession()).catch(() => undefined)
    // Not every system tells of it, GitHub's Linux machines never do. Then all that can be known is that nothing answers.
    const crashed = await told
    const look = await act({ action: 'observe' }).then(result => result.text, (error: Error) => error.message)
    assert.match(look, crashed ? /The page crashed/ : /has not answered for \d+ s.*reload it or open another address/)
    const opened = () => open('/other').then(result => result.text, (error: Error) => error.message)
    if (!crashed) assert.match(await opened(), /Open the address with new_tab/)
    assert.match(crashed ? await opened() : (await act({ action: 'new_tab', url: `${base}/other` })).text, /Now on: Guide/)
  })
})
