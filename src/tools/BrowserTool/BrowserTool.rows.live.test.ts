/**
 * A list changes while a model is thinking: a mail arrives, a row goes, all of
 * it is sorted or drawn anew. A number or x/y must stay with the row it was read
 * for, also on a board that is turned or gets another size. Where what was meant
 * has gone, nothing may be pressed. On real Chromium, through the tool.
 * Run: bun run src/tools/BrowserTool/BrowserTool.rows.live.test.ts
 *
 * Uses only small local pages, a hidden browser and a profile of its own.
 */
import assert from 'node:assert/strict'

import { getBrowserSession } from '../../services/browser/browserSession.js'
import { saveFlow } from '../../services/browser/flows.js'
import { runWithCwdOverride } from '../../utils/cwd.js'
import { BrowserTool } from './BrowserTool.js'
import { act, check, inPicture, live, page, refOf, type Result, serving, value } from './liveBrowser.js'

const PEOPLE = ['Ann', 'Bob', 'Cid', 'Dan', 'Eve', 'Fay']
const PAPERS = ['Alder Street order', 'Birch Hill notes', 'Cedar Lane invoice', 'Elm Road photos', 'Fir Court ticket']
const LINES = '<style>ul{margin:0;padding:0}li{display:flex;justify-content:space-between;width:600px;height:44px;border-bottom:1px solid #ccc}</style>'
/**
 * A list that is drawn anew, or whose rows stay and get other words. Every press notes whose row it was,
 * and with `leaves` it takes that row out, as archiving a mail does.
 */
const list = (root: string, names = PEOPLE, verb = 'Archive') =>
  `{const ul=${root}.querySelector('ul'),row=name=>'<li><span>'+name+'</span><button>${verb}</button></li>';top.names=${JSON.stringify(names)};top.got=[];top.leaves=sessionStorage.leaves||'';` +
  "top.anew=()=>{ul.innerHTML=top.names.map(row).join('')};" +
  "top.over=()=>{while(ul.children.length<top.names.length)ul.insertAdjacentHTML('beforeend',row(''));while(ul.children.length>top.names.length)ul.lastChild.remove();top.names.forEach((name,i)=>{ul.children[i].firstChild.textContent=name})};" +
  "top.anew();ul.addEventListener('click',e=>{if(e.target.tagName!=='BUTTON')return;const name=e.target.parentNode.firstChild.textContent;top.got.push(name);if(top.leaves){top.names.splice(top.names.indexOf(name),1);top[top.leaves]()}})}"
const PAGES: Record<string, string> = {
  '/mail': page('Mail', `${LINES}<ul></ul>`, list('document')),
  '/shadow': page('Mail', '<x-list></x-list>', `customElements.define('x-list',class extends HTMLElement{connectedCallback(){this.attachShadow({mode:'open'}).innerHTML='${LINES}<ul></ul>'}});${list("document.querySelector('x-list').shadowRoot")}`),
  '/frame': page('Mail', '<iframe src="/mail" style="width:1000px;height:560px;border:3px solid;margin:20px"></iframe>'),
  '/papers': page('Papers', `${LINES}<ul></ul>`, list('document', PAPERS)),
  '/bin': page('Papers', `${LINES}<ul></ul>`, list('document', PAPERS, 'Delete')),
  // A button that changes what it is called: what is in the basket can be taken out.
  '/basket': page('Basket', `${LINES}<ul></ul>`, "window.got=[];window.names=['Pen','Cup','Bag'];const inside=new Set(),ul=document.querySelector('ul');window.put=name=>{inside.has(name)?inside.delete(name):inside.add(name);ul.innerHTML=names.map(one=>'<li><span>'+one+'</span><button>'+(inside.has(one)?'Remove':'Add')+'</button></li>').join('')};put('Bag');put('Bag');ul.onclick=e=>{if(e.target.tagName!=='BUTTON')return;const name=e.target.parentNode.firstChild.textContent;got.push(e.target.textContent+' '+name);put(name)}"),
  // The words move down into the next line, and with them the only thing that can be bought.
  '/tickets': page('Tickets', `<button id="more">Show earlier ones</button>${LINES}<ul>${'<li><span></span><button></button></li>'.repeat(4)}</ul>`, "const all=['Oslo','Rome','Bern'];const write=()=>document.querySelectorAll('li').forEach((line,i)=>{line.children[0].textContent=all[i]||'';line.children[1].textContent=all[i]==='Rome'?'Buy now':'Sold out'});write();more.onclick=()=>{all.unshift('Kyiv');write()}"),
  // Seen by white or by black. Its pieces stay and are put elsewhere, or all are made anew.
  '/board': page('Board', '<style>#board{position:relative;width:480px;height:480px;background:conic-gradient(#b58863 25%,#f0d9b5 0 50%,#b58863 0 75%,#f0d9b5 0) 0 0/25% 25%}#board b{position:absolute;width:12.5%;height:12.5%}</style><div id="board"></div>',
    "window.got=[];window.black=false;const files='abcdefgh',men={};for(let i=0;i<8;i++){men[files[i]+1]=men[files[i]+8]='♜♞♝♛♚♝♞♜'[i];men[files[i]+2]=men[files[i]+7]='♟'}" +
    'const spot=square=>{const c=files.indexOf(square[0]),r=8-square[1];return black?[7-c,7-r]:[c,r]};' +
    "window.put=()=>{for(const man of board.children){const [c,r]=spot(man.dataset.on);man.style.left=c*12.5+'%';man.style.top=r*12.5+'%'}};" +
    "window.anew=()=>{board.innerHTML=Object.entries(men).map(([on,man])=>'<b data-on='+on+'>'+man+'</b>').join('');put()};anew();" +
    'window.middle=square=>{const box=board.getBoundingClientRect(),[c,r]=spot(square);return [box.left+(c+.5)*box.width/8,box.top+(r+.5)*box.width/8]};' +
    "board.onpointerdown=e=>{const box=board.getBoundingClientRect(),c=Math.floor((e.clientX-box.left)/box.width*8),r=Math.floor((e.clientY-box.top)/box.width*8);got.push(black?files[7-c]+(r+1):files[c]+(8-r))}"),
  // A stand-in is shown until the photo has come.
  '/photos': page('Photos', `<style>.card{float:left;width:240px;margin:10px}.card div,img{width:240px;height:135px;display:block}</style>${['Lake', 'Harbour', 'Forest'].map(name => `<div class="card" data-name="${name}"><div><img alt="no picture yet" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></div><p>${name}</p></div>`).join('')}`,
    "window.got=[];addEventListener('click',e=>got.push((e.target.closest('.card')||document.body).dataset.name))"),
}

/** The number that a model reads for the button in that row, counted from 0. */
function numberIn(seen: Result, row: number): number {
  const line = seen.text.split('\n').filter(one => /^@\d.*"(Archive|Delete)"/.test(one))[row]
  assert.ok(line, seen.text.slice(0, 900))
  return Number(/^@(\d+)/.exec(line)![1])
}
/** The same button in a picture, also in a web component or a frame. */
const inPictureOf = async (...rows: number[]) =>
  inPicture(await value(`(${JSON.stringify(rows)}).map(n=>{const f=document.querySelector('iframe'),x=document.querySelector('x-list'),r=(f?f.contentDocument:x?x.shadowRoot:document).querySelectorAll('li button')[n].getBoundingClientRect(),o=f?f.getBoundingClientRect():{left:0,top:0};return [o.left+(f?f.clientLeft:0)+r.left+r.width/2,o.top+(f?f.clientTop:0)+r.top+r.height/2]})`) as [number, number][])
const change = (code: string) => value(`(()=>{${code};return 0})()`)

live('rows, boards and pictures that change after a look', serving(PAGES), async ({ open, folder, first }) => {
  await check('the first control of a session has the number 0, and that is a number like any other', async () => {
    assert.equal(numberIn(first, 0), 0)
    // The list after the second press shows Zoe there.
    for (const [code, name] of [['0', 'Ann'], ["names.unshift('Zoe');over()", 'Ann'], ['names.reverse();anew()', 'Zoe']] as const) {
      await change(code)
      const { text } = await act({ action: 'click', ref: 0 }, undefined, [])
      assert.deepEqual(await value('got.splice(0)'), [name], `${code}: ${text.slice(0, 400)}`)
    }
  })
  /** Looks, lets the page change, and presses what was in that row then. */
  const press = async (path: string, row: number, by: 'number' | 'x/y', code: string) => {
    await open(path)
    const target = by === 'number' ? { ref: numberIn(await act({ action: 'observe' }), row) } : (await inPictureOf(row))[0]!
    await change(code)
    const { text } = await act({ action: 'click', ...target }, undefined, [])
    return { on: await value('got') as string[], text }
  }
  const each = async (paths: string[], changes: Record<string, string>, then: (on: string[], told: string) => void) => {
    for (const path of paths) {
      for (const [name, code] of Object.entries(changes)) {
        for (const draw of ['anew()', 'over()']) {
          for (const by of ['number', 'x/y'] as const) {
            const { on, text } = await press(path, 2, by, `${code};${draw}`)
            then(on, `${path}, ${name}, ${draw}, by ${by}: pressed ${JSON.stringify(on)}\n${text.slice(0, 400)}`)
          }
        }
      }
    }
  }
  const isCid = (on: string[], told: string) => assert.deepEqual(on, ['Cid'], told)

  await check('a row is pressed wherever it stands now', () =>
    each(['/mail'], { 'a new one on top': "names.unshift('Zoe')", 'sorted the other way': 'names.reverse()', 'those above it gone': 'names.splice(0,2)' }, isCid))
  await check('the same in a web component and in a frame', () =>
    each(['/shadow', '/frame'], { 'a new one on top': "names.unshift('Zoe')" }, isCid))
  await check('a row that has gone is told, and no other one is pressed', () =>
    each(['/mail', '/frame'], { 'its row gone': 'names.splice(2,1)' }, (on, told) => {
      assert.deepEqual(on, [], told)
      assert.match(told, /nothing was (done|pressed)/i)
    }))
  await check('all steps of one reply are meant for what was seen before it', async () => {
    for (const draw of ['anew', 'over']) {
      for (const by of ['number', 'x/y']) {
        // By number also more steps than a page remembers lists.
        const people = by === 'number' ? [...PEOPLE, 'Gus', 'Hal', 'Ida', 'Joe'] : PEOPLE, rows = by === 'number' ? [1, 2, 3, 4, 5, 7, 8, 9] : [1, 3, 4]
        await open('/mail')
        await change(`names=${JSON.stringify(people)};anew()`)
        const seen = by === 'number' ? await act({ action: 'observe' }) : undefined
        const targets = seen ? rows.map(row => ({ ref: numberIn(seen, row) })) : await inPictureOf(...rows)
        await change(`leaves='${draw}'`)
        const reply: unknown[] = [], told: string[] = []
        for (const target of targets) told.push((await act({ action: 'click', ...target }, undefined, reply)).text.slice(0, 200))
        assert.deepEqual(await value('got'), rows.map(row => people[row]), `${draw}, by ${by}:\n${told.join('\n')}`)
      }
    }
  })
  await check('a row that says something else in part is followed, but nothing is deleted on a guess', async () => {
    for (const draw of ['anew()', 'over()']) {
      const card = "names.unshift('Zinnia Way card')", code = `names[2]='Cedar Lane receipt';${card};${draw}`
      const kept = await press('/papers', 2, 'number', code)
      assert.deepEqual(kept.on, ['Cedar Lane receipt'], kept.text.slice(0, 400))
      assert.match(kept.text, /The rows had changed since you saw @\d+, so I used the one it stood for\./)
      const asked = await press('/bin', 2, 'number', code)
      assert.deepEqual(asked.on, [], asked.text.slice(0, 400))
      assert.match(asked.text, /has changed what stands in that row, and nothing was done/)
      assert.deepEqual((await press('/bin', 2, 'number', `${card};${draw}`)).on, ['Cedar Lane invoice'])
      // A place says less than a number: there the ref is asked for as soon as anything has moved.
      for (const [change, told] of [[code, /rows at that spot have changed/], [`${card};${draw}`, /That would press "Delete", so nothing was pressed/]] as const) {
        const { on, text } = await press('/bin', 2, 'x/y', change)
        assert.deepEqual(on, [], text.slice(0, 400))
        assert.match(text, told)
      }
    }
  })
  await check('one number means the same row for a whole reply, however the page draws it in between', async () => {
    for (const draws of [['anew', 'over', 'over'], ['over', 'anew', 'over'], ['anew', 'anew', 'anew']]) {
      await open('/mail')
      const ref = numberIn(await act({ action: 'observe' }), 2), reply: unknown[] = []
      for (const [i, draw] of draws.entries()) {
        await change(`names.unshift('Zoe the ${['first', 'second', 'third'][i]}');${draw}()`)
        await act({ action: 'click', ref }, undefined, reply)
      }
      assert.deepEqual(await value('got'), ['Cid', 'Cid', 'Cid'], draws.join(', '))
    }
  })
  await check('a button that is called something else by now is not pressed in place of the one that was seen', async () => {
    for (const code of ["put('Cup')", "names.unshift('Hat');put('Cup')"]) {
      await open('/basket')
      const ref = refOf(await act({ action: 'observe' }), '(row: Cup)')
      await change(code)
      const { text } = await act({ action: 'click', ref }, undefined, [])
      assert.deepEqual(await value('got'), [], text.slice(0, 400))
    }
    await open('/basket')
    const ref = refOf(await act({ action: 'observe' }), '(row: Cup)'), reply: unknown[] = []
    for (let i = 0; i < 2; i++) await act({ action: 'click', ref }, undefined, reply)
    assert.deepEqual(await value('got'), ['Add Cup'], 'the second press must not undo the first')
  })
  await check('before something is bought the user is asked, also in a later step of a reply', async () => {
    const seen = await open('/tickets'), ref = refOf(seen, '"Buy now"'), reply: unknown[] = []
    const asked = async (of = ref) => (await BrowserTool.checkPermissions!({ action: 'click', ref: of } as never, { messages: reply } as never)).behavior
    assert.equal(await asked(), 'ask')
    await act({ action: 'click', ref: refOf(seen, 'Show earlier ones') }, undefined, reply)
    assert.equal(await asked(), 'ask', 'its old button says "Sold out" now')
    // A replay that breaks off before its first page has come took no list of its own.
    const again = refOf(await open('/tickets'), '"Buy now"')
    getBrowserSession().prepareFlowScope()
    assert.equal(await asked(again), 'ask', 'the list that was seen still has its words')
  })
  await check('a saved replay does what was done, also where the list had moved under the steps', () =>
    runWithCwdOverride(folder, async () => {
      for (const draw of ['anew', 'over']) {
        await act({ action: 'flow', mode: 'clear' })
        await open('/mail')
        const seen = await act({ action: 'observe' }), reply: unknown[] = []
        await change(`leaves='${draw}'`)
        for (const row of [1, 3]) await act({ action: 'click', ref: numberIn(seen, row) }, undefined, reply)
        assert.deepEqual(await value('got'), ['Bob', 'Dan'])
        assert.ok((await act({ action: 'flow', mode: 'save', name: 'two' })).ok)
        // The page begins anew with the first recorded step; from there its rows leave as before.
        await act({ action: 'eval', js: `sessionStorage.leaves='${draw}'` })
        const ran = await act({ action: 'flow', mode: 'run', name: 'two' })
        assert.deepEqual(await value('got'), ['Bob', 'Dan'], `${draw}: ${ran.text.slice(0, 500)}`)
      }
    }))
  await check('a square of a board is found when the board is turned, made anew or gets another size', async () => {
    const small = "board.style.width=board.style.height='320px'"
    for (const [name, code] of Object.entries({ 'turned': 'black=true;put()', 'turned and made anew': 'black=true;anew()', 'smaller': small, 'turned and smaller': `black=true;put();${small}` })) {
      for (const [what, square] of [['a pawn, as there are many', 'c2'], ['a knight', 'g8'], ['an empty square', 'e4']] as const) {
        await open('/board')
        const [at] = await inPicture([await value(`middle('${square}')`) as [number, number]])
        await change(code)
        const { text } = await act({ action: 'click', ...at })
        assert.deepEqual(await value('got'), [square], `${name}, ${what}: ${text.slice(0, 400)}`)
      }
    }
  })
  await check('a photo that takes the place of its stand-in is the same card', async () => {
    await open('/photos')
    const [at] = await inPicture([[380, 80]])
    await change("document.querySelectorAll('.card div').forEach((frame,i)=>{frame.innerHTML='<img alt=\"photo '+i+'\" src=\"data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==\">'});scrollBy(0,0);document.body.style.paddingTop='60px'")
    const { text } = await act({ action: 'click', ...at })
    assert.deepEqual(await value('got'), ['Harbour'], text.slice(0, 400))
  })
  await check('after a replay that stopped halfway, a number still means what was shown before', () =>
    runWithCwdOverride(folder, async () => {
      saveFlow(folder, { version: 1, name: 'stops', createdAt: new Date().toISOString(), steps: [{ action: 'click', target: { text: 'Not there' } }] })
      await open('/mail')
      const ref = numberIn(await act({ action: 'observe' }), 2)
      await change("names.unshift('Zoe');over()")
      assert.match((await act({ action: 'flow', mode: 'run', name: 'stops' }, undefined, [])).text, /diverged at step 1\/1/)
      const { text } = await act({ action: 'click', ref }, undefined, [])
      assert.deepEqual(await value('got'), ['Cid'], text.slice(0, 400))
    }))
}, '/mail')
