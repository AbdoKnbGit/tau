/**
 * The Browser tool as a model uses it, on real Chromium: every call goes through
 * BrowserTool.call and is judged by what the page saw and by the words returned.
 * Here the hands and the eyes on one page: keys, presses, drags, texts and lists.
 * Run: bun run src/tools/BrowserTool/BrowserTool.live.test.ts
 *
 * Uses only small local pages, a hidden browser and a profile of its own.
 */
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { getBrowserSession } from '../../services/browser/browserSession.js'
import { act, check, live, page, refOf, seenAt, serving, value } from './liveBrowser.js'

const PAGES: Record<string, string> = {
  '/keys': page('Keys', '<h1>Player</h1>', "window.seen=[];onkeydown=e=>{seen.push(e.key+' '+e.code+(e.repeat?' again':''))}"),
  '/panel': page('Panel', `<div style="height:100vh;overflow:hidden;display:flex"><nav style="width:200px">Menu</nav><div id="p" aria-label="Messages" style="flex:1;overflow:auto">${Array.from({ length: 200 }, (_, i) => `<div style="height:40px">Message ${i}</div>`).join('')}</div></div>`),
  '/canvas': page('Canvas', '<canvas id="c" width="1200" height="800"></canvas><output id="o">nothing</output>',
    "const g=c.getContext('2d');g.fillStyle='#fff';g.fillRect(0,0,1200,800);g.fillStyle='#e00000';g.fillRect(700,420,24,24);c.onclick=e=>{o.textContent=e.offsetX>=700&&e.offsetX<=724&&e.offsetY>=420&&e.offsetY<=444?'hit':'missed at '+e.offsetX+','+e.offsetY}"),
  '/rebuilt': page('Rebuilt', '<div id="box"></div><output id="o">0</output>',
    "const draw=()=>{box.innerHTML='<div><p>Report of March</p><button>Export list</button></div>';box.querySelector('button').onclick=()=>{o.textContent=+o.textContent+1}};draw()"),
  '/ask': page('Ask', '<button id="b">Archive the project</button><output id="o">still here</output>', "b.onclick=()=>{if(confirm('Archive it for everybody?'))o.textContent='archived'}"),
  '/attach': page('Attach', '<input type="file" id="f" hidden><button id="b">Add a photo</button><output id="o">no file</output>',
    "b.onclick=()=>f.click();f.onchange=()=>f.files[0].text().then(t=>{o.textContent=f.files[0].name+': '+t})"),
  '/mouse': page('Mouse', '<button id="b" style="width:200px;height:60px">Card</button><output id="o"></output>',
    "let at=0;b.onmousedown=()=>{at=performance.now()};b.onclick=e=>{o.textContent=e.shiftKey?'with shift':performance.now()-at>600?'long press':'plain'};b.oncontextmenu=()=>{o.textContent='menu'}"),
  '/state': page('State', '<button id="b" aria-label="Like"><svg width="20" height="20"><rect width="20" height="20"/></svg></button><button id="d">Broken</button>',
    "b.onclick=()=>b.setAttribute('aria-label',b.getAttribute('aria-label')==='Like'?'Unlike':'Like')"),
  // Presses that change a look and nothing else, and one that only looks pressed.
  '/look': page('Look', '<style>.dark{background:#000;color:#fff}.size{width:40px;border:1px solid}.selected{background:#aaf}</style><button onclick="document.documentElement.classList.toggle(\'dark\')">Night</button><div class="size" onclick="this.classList.toggle(\'selected\')">XL</div><button aria-label="Seat 4" onclick="r.setAttribute(\'fill\',\'orange\')"><svg width="30" height="30"><rect id="r" width="30" height="30" fill="green"/></svg></button><button onclick="big.src=\'/side.png?w=300\'">Side view</button><img id="big" src="/front.png" width="90" height="60" alt=""><button onclick="setTimeout(()=>this.classList.add(\'saved\'),350)">Keep</button><button id="dead">Dead</button>',
    "dead.onmouseenter=()=>dead.classList.add('lit');dead.onfocus=()=>dead.classList.add('cdk-focused');dead.onpointerdown=()=>{const s=document.createElement('span');s.className='ripple';dead.append(s);setTimeout(()=>s.remove(),900)}"),
  '/slider': page('Slider', '<input id="r" type="range" min="0" max="100" value="10" style="position:absolute;left:100px;top:100px;width:600px"><div id="t" style="position:absolute;left:100px;top:200px;width:80px;height:40px;background:#ccc"></div><div id="k" style="position:absolute;left:100px;top:300px;width:20px;height:20px;background:#c00"></div>',
    "t.onmouseenter=()=>{t.textContent='Hint'};k.onpointerdown=e=>{k.setPointerCapture(e.pointerId);k.onpointermove=m=>{k.style.left=m.clientX-10+'px'}};k.onpointerup=()=>{k.onpointermove=null}"),
  '/board': page('Board', `<ul id="u" style="width:300px">${['Milk', 'Bread', 'Eggs'].map(name => `<li draggable="true" role="option" tabindex="0" style="height:40px">${name}</li>`).join('')}</ul><output id="o"></output>`,
    "let from,drops=0;u.ondragstart=e=>{from=e.target;e.dataTransfer.setData('text/plain',from.textContent)};u.ondragover=e=>e.preventDefault();u.ondrop=e=>{e.preventDefault();drops++;if(e.dataTransfer.getData('text/plain')===from.textContent)e.target.closest('li').after(from);o.textContent=[...u.children].map(x=>x.textContent).join()+' after '+drops+' drop, '+(e.isTrusted?'trusted':'made up')}"),
  // Songs that only a mouse can order, and a knob without a name.
  '/mixer': page('Mixer', '<div id="s"><div draggable="true">Morning Ferry</div><div draggable="true">Blue Hour</div></div><p>Volume <b id="v">80</b></p><ul><li>Track 3</li><li><input value="Track 4"></li></ul><select title="Sound"><option>Loud</option><option>Quiet</option></select><div style="position:relative;width:400px;height:20px"><div id="k" style="position:absolute;left:320px;width:20px;height:20px;background:#c60"></div></div><button>Save</button>',
    "let from;s.ondragstart=e=>{from=e.target;e.dataTransfer.setData('text/plain','song')};s.ondragover=e=>e.preventDefault();s.ondrop=e=>{e.preventDefault();s.insertBefore(from,e.target)};k.onpointerdown=e=>{k.setPointerCapture(e.pointerId);k.onpointermove=m=>{v.textContent=Math.round(m.clientX/4);k.style.left=m.clientX-10+'px'}};k.onpointerup=()=>{k.onpointermove=null}"),
  // Real boxes without a size: only their labels can be seen.
  '/filter': page('Filter', '<style>.t input{position:absolute;opacity:0;width:0;height:0}</style><label class="t"><input type="checkbox" id="a"><i></i>Free cancellation</label><br><input type="radio" name="r" id="r9" hidden><label for="r9">9.0 or more</label><input type="radio" name="r" id="r2" hidden><label for="r2" title="2 stars">*</label><br><label>Add a photo<input type="file" id="f" hidden></label><p id="o"></p>',
    "a.onchange=()=>{o.textContent='filtered '+a.checked};f.onchange=()=>{o.textContent=f.files[0].name}"),
  '/grid': page('Grid', `<table role="grid">${'<tr><td tabindex="0"></td><td tabindex="0"></td></tr>'.repeat(3)}</table>`,
    "const cells=[...document.querySelectorAll('td')],go=(at,by)=>{const next=cells[cells.indexOf(at)+by];if(next)next.focus()};onkeydown=e=>{const at=document.activeElement;if(!cells.includes(at))return;if(e.key==='Tab'){e.preventDefault();go(at,1)}else if(e.key==='Enter')go(at,cells.indexOf(at)%2?1:2);else if(e.key.length===1)at.textContent+=e.key}"),
  '/names': page('Names', '<p>Names</p>', 'const mine=5;window.n=0'),
  // The page itself is wrong about what lies at the button: a sheet takes every press.
  '/sheet': page('Sheet', '<button id="b" style="position:absolute;left:100px;top:100px">Save it</button><div style="position:absolute;inset:0"></div><output id="o">0</output>',
    "Document.prototype.elementFromPoint=()=>b;window.sheet=0;onclick=e=>{if(e.isTrusted)sheet++};b.onclick=()=>{o.textContent=+o.textContent+1}"),
  // A toolbar without a word, as in many back offices and web mails.
  '/icons': page('Icons', '<style>i{display:inline-block;width:16px;height:16px}</style>' + ['trash-o', 'share', 'refresh', 'print', 'reply', 'chevron-left', 'chevron-right'].map(name => `<button onclick="o.textContent='${name}'"><i class="fa fa-${name}"></i></button>`).join('') + '<button data-tooltip="Copy link"><i></i></button><a href="/orders/late"><i></i></a><output id="o"></output>'),
  // Editors that keep their own copy of the text: one that takes every input event for typing (as on
  // Facebook), one behind an edit context that indents each typed line (code editors), one that is a
  // whole page in a frame (WordPress), and a dummy that opens the real field.
  '/editors': page('Editors', '<div id="own" contenteditable="true" role="textbox" aria-label="Post">old</div><div id="ide" style="position:relative;width:400px;height:90px"><pre id="lines">old</pre><div id="ctx" role="textbox" aria-label="Code" tabindex="0" style="position:absolute;width:0;height:10px"></div></div><iframe id="whole" srcdoc="<body contenteditable=true aria-label=Article>old</body>"></iframe><div id="dummy" role="textbox" tabindex="0" aria-label="Reply">Write a reply</div><textarea id="real" hidden></textarea>', `
    let post='old',src='old',all=false;const rest=()=>getSelection().toString().trim()===post.trim()?'':post;
    own.addEventListener('beforeinput',e=>{e.preventDefault();post=rest()+(e.data??'');own.innerText=post});own.addEventListener('input',e=>{post+=e.data??'';own.innerText=post});
    if(window.EditContext){ctx.editContext=new EditContext();ctx.editContext.addEventListener('textupdate',e=>{for(const c of e.text)src+=c==='\\n'?c+(src.split('\\n').pop().match(/^ */)[0]):c;lines.textContent=src})}
    ctx.addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key==='a'){all=true;e.preventDefault()}});ctx.addEventListener('paste',e=>{e.preventDefault();src=(all?'':src)+e.clipboardData.getData('text/plain');lines.textContent=src});
    dummy.addEventListener('focus',()=>{real.hidden=false;real.focus()})`),
  '/code': page('Code', Array.from({ length: 6 }, (_, i) => `<input aria-label="Digit ${i + 1}" maxlength="1" style="width:34px">`).join('') + '<input id="bio" aria-label="Bio" maxlength="10">', "const d=[...document.querySelectorAll('[maxlength=\"1\"]')];d.forEach((b,i)=>b.addEventListener('input',()=>{if(b.value&&d[i+1])d[i+1].focus()}))"),
  '/words': page('Words', '<input id="f"><p id="p"></p><iframe id="w" srcdoc="<p>.</p>"></iframe>', "setTimeout(()=>{f.value='Table for two';p.textContent='45'+String.fromCharCode(160)+'MAD';w.contentDocument.body.textContent='Paid in full'},400)"),
  '/route': page('Route', '<div id="side" style="height:200px;overflow:auto"><p style="height:90px;margin:0">36 min on foot</p><button onclick="o.textContent+=1">Details</button><p style="height:58px;margin:0">Mostly flat</p><button onclick="o.textContent+=2" style="height:40px">Steps</button><p style="height:300px">More</p></div><p id="o"></p>', 'let moves=0;side.onscroll=()=>{moves++;setTimeout(()=>{side.scrollTop=0})}'),
  // Two pieces of a link with other words in the middle of its box, two links without a box of their own, a ring, a button its panel cuts off.
  '/shapes': page('Shapes', '<p style="width:300px;margin:0"><span style="display:inline-block;width:220px">Before</span><a href="#pieces" style="display:inline;margin:0">to the<br>end</a> of a text that goes on here</p><a href="#card" style="display:inline;margin:0"><span style="position:absolute;left:320px;top:60px;width:90px;height:40px">Card</span></a><a href="#offer" style="display:contents"><span style="display:block;width:90px;height:40px">Offer</span></a><svg width="150" height="150" viewBox="-1.2 -1.2 2.4 2.4"><path role="button" aria-label="Rent" onclick="location.hash=\'ring\'" d="M1 0A1 1 0 1 1 .309-.951L.247-.761A.8.8 0 1 0 .8 0Z"/></svg><div style="height:60px;overflow:hidden"><p style="height:40px;margin:0">Top</p><button style="height:80px;margin:0" onclick="location.hash=\'cut\'">Cut</button></div>'),
  '/covered-list': page('Covered list', '<span style="position:relative;display:inline-block"><select id=s aria-label="Sort by" style="width:160px;height:30px"><option value=a>Featured</option><option value=low>Price: Low to High</option></select><span style="position:absolute;inset:0;background:#eee">Featured</span></span>'),
  '/far': page('Far', '<div style="height:4200px"></div><i style="left:300px;top:200px;background:#e00000" onclick="hits.push(\'near\')"></i><i style="left:500px;top:3900px;background:#0000e0" onclick="hits.push(\'far\')"></i><div role="button" tabindex="0" aria-label="Board" style="position:absolute;left:600px;top:300px;width:200px;height:120px;border:1px solid"><i style="left:90px;top:60px;background:#e00000" onclick="hits.push(\'inside\')"></i></div><style>i{position:absolute;width:24px;height:24px}</style>', 'window.hits=[]'),
  // Words in cells, headings and cards, each inside wrappers that hold the same words.
  '/words-in': page('Words in', `<div><div><table><tr>${[14, 15, 16].map(day => `<td width="60" height="30" data-n="${day}" aria-label="Thursday ${day} until Friday ${day + 1}">${day}</td>`).join('')}</tr></table></div><section><h3 data-n="returns">Don&rsquo;t return it</h3><h3 data-n="delivery">Delivery</h3></section><article style="position:relative;width:300px;padding:9px"><p>Riad Atlas</p><a data-n="card" href="#atlas" aria-label="Open" style="position:absolute;inset:0;margin:0"></a></article><button data-n="buy">Buy now</button></div>`,
    "window.hits=[];addEventListener('click',e=>hits.push(e.target.dataset.n||e.target.tagName),true)"),
  '/cards': page('Cards', [1, 2, 3].map(i => `<a href="/room/${i}?photo=1" aria-hidden="true" tabindex="-1"><img alt="" width="90" height="60" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a><a href="/room/${i}">Riad ${i}</a>`).join('')),
  '/links': page('Links', `<a href="/go?spc=${'q'.repeat(180)}&url=%2Fproduct%2F42">Kettle</a><a href="/hotel?label=${'z'.repeat(190)}&checkin=2026-12-30">Riad</a><a href="/item?dib=${'y'.repeat(300)}&keywords=cable">Cable</a><a href="/click?spc=${'x'.repeat(500)}&url=%2Fproduct%2F43%3Fdib%3D${'w'.repeat(200)}%26size%3D2">Lamp</a><a href="/paper.pdf?hm=${'v'.repeat(220)}">Paper</a>`),
}

live('live browser tool', serving(PAGES), async ({ folder, open }) => {
  await check('letters are real key presses, several in one call, and a held key repeats', async () => {
    await open('/keys')
    await act({ action: 'press', key: 'j k Shift+j' })
    assert.deepEqual(await value('seen'), ['j KeyJ', 'k KeyK', 'J KeyJ'])
    await act({ action: 'press', key: 'ArrowRight', ms: 1200 })
    const seen = await value('seen.slice(3)') as string[]
    assert.ok(seen[0] === 'ArrowRight ArrowRight' && seen.length > 2 && seen.slice(1).every(one => one.endsWith('again')), seen.join())
  })
  await check('scroll moves the panel a person would scroll, and says how far it is', async () => {
    await open('/panel')
    const down = await act({ action: 'scroll', direction: 'down' })
    assert.ok((await value('p.scrollTop') as number) > 200, down.text.slice(0, 300))
    assert.match(down.text, /Scrolled the panel "Messages" \d+px; now at \d+ of \d+/)
    await act({ action: 'scroll', direction: 'bottom' })
    assert.equal(await value('Math.round(p.scrollTop + p.clientHeight) >= p.scrollHeight - 1'), true)
  })
  await check('a point read off the screenshot is pressed where it was seen, also on a dense screen', async () => {
    await getBrowserSession().resize(1280, 900, { scale: 2 })
    await open('/canvas')
    const clicked = await act({ action: 'click', ...(await seenAt('red')) })
    assert.equal(await value('o.textContent'), 'hit', clicked.text.slice(0, 300))
    await act({ action: 'resize', width: 0, height: 0 })
  })
  await check('the same holds for a picture of the whole page or of one element, and nothing off screen is pressed blindly', async () => {
    const board = refOf(await open('/far'), '"Board"')
    await act({ action: 'click', ...(await seenAt('red', { ref: board })) })
    await act({ action: 'scroll', direction: 'down', amount: 100 })
    const far = await seenAt('blue', { full: true })
    const blind = await act({ action: 'click', ...far })
    assert.match(blind.text, /not on screen, so nothing was pressed\. I scrolled to it/)
    await act({ action: 'click', ...(await seenAt('blue')) })
    assert.deepEqual(await value('hits'), ['inside', 'far'])
    await act({ action: 'resize', width: 0, height: 0 })
  })
  await check('words are pressed where they stand: a cell, its name, a heading, a card; a part of "Buy now" is not', async () => {
    await open('/words-in')
    for (const text of ['15', 'Friday 17', "Don't return it", 'Delivery', 'Riad Atlas']) await act({ action: 'click', text })
    assert.match((await act({ action: 'click', text: 'Buy' })).text, /would press "Buy now", so nothing was pressed/)
    assert.deepEqual(await value('hits'), ['15', '16', 'returns', 'delivery', 'card'])
  })
  await check('a button that was rebuilt is pressed once, by number and by words', async () => {
    const ref = refOf(await open('/rebuilt'), 'Export list')
    await value('draw()||1')
    const byRef = await act({ action: 'click', ref })
    assert.match(byRef.text, /The page had rebuilt @\d+ "Export list", so I used the new one/)
    assert.equal(await value('o.textContent'), '1')
    await value('setInterval(draw,250)')
    await act({ action: 'click', text: 'Export list' })
    assert.equal(await value('o.textContent'), '2')
  })
  await check('a question of the page gets Cancel first, and the same action again means yes', async () => {
    const ref = refOf(await open('/ask'), 'Archive the project')
    const first = await act({ action: 'click', ref })
    assert.match(first.text, /The page asked: "Archive it for everybody\?"\. I pressed Cancel/)
    assert.equal(await value('o.textContent'), 'still here')
    await act({ action: 'click', ref })
    assert.equal(await value('o.textContent'), 'archived')
  })
  await check('a file is attached through the button that asks for it', async () => {
    const file = join(folder, 'photo.txt')
    await writeFile(file, 'a small photo')
    const ref = refOf(await open('/attach'), 'Add a photo')
    assert.match((await act({ action: 'click', ref })).text, /The page asks for a file here/)
    const done = await act({ action: 'upload', ref, files: [file] })
    assert.ok(done.ok, done.text.slice(0, 400))
    assert.equal(await value('o.textContent'), 'photo.txt: a small photo')
  })
  await check('the right button, a held Shift and a long press arrive as such', async () => {
    const ref = refOf(await open('/mouse'), 'Card'), said: string[] = []
    for (const how of [{}, { key: 'Shift' }, { ms: 700 }, { button: 'right' }]) {
      await act({ action: 'click', ref, ...how })
      said.push(await value('o.textContent'))
    }
    assert.deepEqual(said, ['plain', 'with shift', 'long press', 'menu'])
  })
  await check('a changed name counts as an effect, and a dead button is not called a success', async () => {
    const list = await open('/state')
    assert.doesNotMatch((await act({ action: 'click', ref: refOf(list, 'Like') })).text, /NO OBSERVABLE EFFECT/)
    const dead = await act({ action: 'click', ref: refOf(list, 'Broken') })
    assert.match(dead.text, /NO OBSERVABLE EFFECT/)
    assert.match(dead.text, /The press did reach "Broken"/)
  })
  await check('what only looks different counts and is named, also when it comes late: a dark page, a chosen size, a seat, the next picture', async () => {
    await open('/look')
    for (const [text, told] of [['Night', 'page +dark'], ['XL', '+selected'], ['Side view', 'img → side.png'], ['XL', '-selected'], ['Keep', '+saved']] as const) {
      const pressed = await act({ action: 'click', text })
      assert.ok(pressed.text.includes(`the look changed: ${told} ·`), `${text}: ${pressed.text.slice(0, 200)}`)
    }
    const list = await act({ action: 'observe' })
    assert.match((await act({ action: 'click', ref: refOf(list, 'Seat 4') })).text, /the look changed: fill: orange ·/)
    assert.match((await act({ action: 'click', ref: refOf(list, 'Dead') })).text, /NO OBSERVABLE EFFECT/)
  })
  await check('hover and drag work by position, on what the browser itself moves and on what a page moves', async () => {
    await open('/slider')
    assert.match((await act({ action: 'hover', x: 130, y: 220 })).text, /Hint/)
    await act({ action: 'drag', x: 168, y: 110, toX: 400, toY: 110 })
    assert.ok(Math.abs(Number(await value('r.value')) - 50) <= 3, String(await value('r.value')))
    const grip = await act({ action: 'drag', x: 110, y: 310, toX: 400, toY: 310 })
    assert.match(grip.text, /the dragged element moved by 290,0px/)
  })
  await check('a page with drag-and-drop gets the real thing, once', async () => {
    const list = await open('/board')
    const moved = await act({ action: 'drag', ref: refOf(list, 'Milk'), toRef: refOf(list, 'Eggs') })
    assert.equal(await value('o.textContent'), 'Bread,Eggs,Milk after 1 drop, trusted', moved.text.slice(0, 300))
  })
  await check('what can only be dragged has a number too, and a small page tells its words', async () => {
    const list = await open('/mixer')
    assert.match(list.text, /^@\d+ div "Blue Hour" \(draggable\)$/m)
    assert.match(list.text, /^@\d+ input = "Track 4"$/m, 'the item above is not its name')
    assert.match(list.text, /^@\d+ select "Sound" = "Loud"$/m)
    assert.match(list.text, /^Text: "Volume 80 Track 3"$/m, 'without what the closed list holds')
    const opened = await act({ action: 'click', ref: refOf(list, '"Sound"') })
    assert.match(opened.text, /This list holds: Loud \| Quiet\. Choose with fill\./)
    assert.match((await act({ action: 'fill', ref: refOf(list, '"Sound"'), value: 'Quiet' })).text, /select "Sound" = "Quiet"/)
    await act({ action: 'drag', ref: refOf(list, 'Blue Hour'), toRef: refOf(list, 'Morning Ferry') })
    assert.equal(await value("s.innerText.replace(/\\n+/g,',')"), 'Blue Hour,Morning Ferry')
  })
  await check('a box that only its label shows is listed, pressed and ticked by number', async () => {
    const list = await open('/filter')
    assert.match(list.text, /^@\d+ input "Free cancellation" \(unchecked\)$/m)
    assert.match(list.text, /^@\d+ input "9\.0 or more" \(unchecked\)$/m)
    assert.match(list.text, /^@\d+ input "2 stars" \(unchecked\)$/m)
    const ticked = await act({ action: 'click', ref: refOf(list, 'Free cancellation') })
    assert.match(ticked.text, /"Free cancellation" \(checked\)/)
    assert.match(ticked.text, /filtered true/)
    await act({ action: 'click', ref: refOf(list, '9.0 or more') })
    assert.equal(await value('r9.checked'), true)
    const photo = join(folder, 'photo.txt')
    await writeFile(photo, 'x')
    await act({ action: 'upload', ref: refOf(list, '[file] "Add a photo"'), files: [photo] })
    assert.equal(await value('o.textContent'), 'photo.txt')
  })
  await check('x/y count what was looked at last: positions the page told, or the screenshot', async () => {
    const where = "(()=>{const r=k.getBoundingClientRect();return {x:r.x+10,y:r.y+10}})()"
    await open('/mixer')
    await act({ action: 'screenshot' })
    const told = await act({ action: 'eval', js: where })
    assert.match(told.text, /x\/y now count the window's own pixels/)
    const { x, y } = await value(where) as { x: number; y: number }
    await act({ action: 'drag', x, y, toX: 120, toY: y })
    assert.equal(await value('v.textContent'), '30')
    await act({ action: 'screenshot' })
    const missed = await act({ action: 'click', x: 700, y: 400 })
    assert.match(missed.text, /x\/y were taken as pixels of the last screenshot/)
  })
  await check('JavaScript is answered like in the browser console, and what ran is never run again', async () => {
    await open('/names')
    const say = async (js: string) => /Result:\n([\s\S]*)$/.exec((await act({ action: 'eval', js })).text)?.[1]
    assert.equal(await say('const rows = [1]; rows.length'), '1')
    assert.equal(await say('const rows = [1, 2]; rows.length'), '2', 'a name may be used again')
    assert.equal(await say('rows.length'), '2', 'and later code sees the newest')
    assert.equal(await say('const mine = [9]; mine.length'), '1', 'also a name that the page has')
    assert.equal(await say('const r = await fetch(location.href); r.status'), '200')
    assert.equal(await say('const r = await fetch(location.href); r.text().then(t => t.length > 9)'), 'true')
    assert.equal(await say('return 5 // five'), '5')
    assert.equal(await say('() => document.title'), '"Names"')
    assert.equal(await say('Number("x")'), '"NaN"')
    assert.equal(await say('const to = "/other"; ({ to })'), '{"to":"/other"}')
    assert.match((await act({ action: 'eval', js: 'window.n++; JSON.parse("bad")' })).text, /JavaScript failed: SyntaxError/)
    assert.match((await act({ action: 'eval', js: 'const x = ;' })).text, /Unexpected token ';'/)
    assert.equal(await value('n'), 1)
  })
  await check('text with tabs and lines goes from cell to cell', async () => {
    const list = await open('/grid')
    assert.ok(list.ok)
    await value('cells[0].focus()||1')
    await act({ action: 'type', text: 'a1\tb1\nc2\td2' })
    assert.deepEqual(await value('cells.map(cell=>cell.textContent)'), ['a1', 'b1', 'c2', 'd2', '', ''])
  })
  await check('a long link stays usable', async () => {
    await open('/links')
    const { text } = await act({ action: 'read' })
    assert.match(text, /\[Kettle\]\(\S+url=%2Fproduct%2F42\)/)
    assert.match(text, /\[Riad\]\(\S+checkin=2026-12-30\)/)
    assert.match(text, /\[Cable\]\(\S+\/item\?keywords=cable\)/)
    assert.match(text, /\[Lamp\]\(\S+\/click\?url=%2Fproduct%2F43%3Fsize%3D2\)/)
    assert.match(text, /\[Paper\]\(\S+hm=v{220}\)/)
    assert.doesNotMatch(text, /zzzz|yyyy|xxxx|wwww/)
  })
  await check('a press that keeps missing is not repeated forever, and never called a success', async () => {
    const seen = await open('/sheet'), begun = Date.now()
    const pressed = await act({ action: 'click', ref: refOf(seen, 'Save it') })
    assert.match(pressed.text, /kept landing beside it/)
    assert.deepEqual(await value('[+o.textContent, sheet <= 3]'), [1, true])
    const menu = await act({ action: 'click', ref: refOf(seen, 'Save it'), button: 'right' })
    assert.ok(!menu.ok && /did not reach/.test(menu.text), menu.text.slice(0, 300))
    assert.equal(await value('+o.textContent'), 1, 'no left press in place of a right one')
    assert.ok(Date.now() - begun < 6_000)
  })
  await check('what stands in good view is pressed there, and a page that takes a scroll back does not stop it', async () => {
    const seen = await open('/route')
    const press = async (name: string) => { const r = await act({ action: 'click', ref: refOf(seen, `"${name}"`) }); assert.ok(r.ok, r.text.slice(0, 300)) }
    await press('Details')
    assert.deepEqual(await value('[o.textContent,moves]'), ['1', 0])
    await press('Steps')
    assert.equal(await value('o.textContent'), '12')
  })
  await check('a target is hit itself: a link in pieces, a link without a box, a ring, a button that is cut off', async () => {
    const seen = await open('/shapes')
    for (const [name, hash] of [['"to the end"', '#pieces'], ['"Card"', '#card'], ['"Offer"', '#offer'], ['"Rent"', '#ring'], ['"Cut"', '#cut']] as const) {
      const pressed = await act({ action: 'click', ref: refOf(seen, name) })
      assert.ok(pressed.ok, `${name}: ${pressed.text.slice(0, 300)}`)
      assert.equal(await value('location.hash'), hash)
    }
  })
  await check('a drop-down list under a label of the page says how to choose', async () => {
    const list = refOf(await open('/covered-list'), 'select')
    assert.match((await act({ action: 'click', ref: list })).text, /Choose with fill on this ref\. It holds: Featured \| Price: Low to High/)
    assert.ok((await act({ action: 'fill', ref: list, value: 'Price: Low to High' })).ok)
    assert.equal(await value('s.value'), 'low')
  })
  await check('nameless copies of a link do not fill the list', async () => {
    const lines = (await open('/cards')).text.split('\n').filter(row => /^@\d/.test(row))
    assert.equal(lines.length, 3, lines.join('\n'))
  })
  await check('a button without a word goes by its icon, and none is folded away', async () => {
    const seen = await open('/icons')
    assert.equal(seen.text.split('\n').filter(row => /^@\d/.test(row)).length, 9, seen.text)
    await act({ action: 'click', ref: refOf(seen, '(refresh icon)') })
    assert.equal(await value('o.textContent'), 'refresh')
    assert.ok(refOf(seen, '(trash icon)') && refOf(seen, '"Copy link"') && refOf(seen, '→ /orders/late'))
  })
  await check('text reaches editors that keep their own copy of it: once, whole and with its lines', async () => {
    const code = 'def f(x):\n    if x:\n        return 1\n    return 2'
    const seen = await open('/editors'), modern = await value('!!window.EditContext')
    if (modern) assert.ok(refOf(seen, '"Code" = "old"'), 'the list tells what stands in a code editor')
    for (const [name, where] of [['"Post"', 'post'], ['"Code"', 'src'], ['"Article"', 'whole.contentDocument.body.innerText'], ['"Reply"', 'real.value']] as const) {
      if (name === '"Code"' && !modern) continue
      const filled = await act({ action: 'fill', ref: refOf(seen, name), value: code })
      assert.ok(filled.ok, `${name}: ${filled.text.slice(0, 300)}`)
      assert.equal(String(await value(where)).replace(/\u00a0/g, ' ').replace(/\n+/g, '\n').trim(), code, name)
    }
  })
  await check('a code fills its small boxes one by one, and a limit is respected and told', async () => {
    const seen = await open('/code')
    const code = await act({ action: 'fill', ref: refOf(seen, '"Digit 1"'), value: '123456' })
    assert.equal(await value("d.map(b=>b.value).join('|')"), '1|2|3|4|5|6')
    assert.doesNotMatch(code.text, /not exactly/)
    const bio = await act({ action: 'fill', ref: refOf(seen, '"Bio"'), value: 'I like long walks' })
    assert.equal(await value('bio.value'), 'I like lon')
    assert.match(bio.text, /now reads "I like lon"/)
  })
  await check('words are waited for wherever they show: a field, a frame, a price with its own kind of space', async () => {
    await open('/words')
    for (const text of ['45 MAD', 'table for two', 'Paid in full']) {
      const found = await act({ action: 'wait', text })
      assert.ok(found.ok, found.text.slice(0, 200))
    }
  })
})
