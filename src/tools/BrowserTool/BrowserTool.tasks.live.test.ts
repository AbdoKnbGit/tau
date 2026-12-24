/**
 * Whole tasks with the Browser tool on real Chromium: drawing with the held
 * mouse, what a person at the window sees of it, and two sites that push the
 * visitor towards the wrong button. The tool has to tell enough to get through
 * them: which price a link belongs to, what is ticked already, what changed.
 * Run: bun run src/tools/BrowserTool/BrowserTool.tasks.live.test.ts
 *
 * Uses only small local pages, a hidden browser and a profile of its own.
 */
import assert from 'node:assert/strict'

import { getBrowserSession } from '../../services/browser/browserSession.js'
import { act, boxOf, browser, check, live, page, refOf, serving, value } from './liveBrowser.js'

const PAGES: Record<string, string> = {
  // A sheet that notes where every stroke went.
  '/sheet': page('Sheet', '<canvas id="c" width="900" height="560" style="display:block"></canvas><button id="buy" onclick="pressed++">Buy now</button>',
    'window.strokes=[];window.pressed=0;let down=false;c.onpointerdown=e=>{down=true;strokes.push([[e.offsetX,e.offsetY]])};c.onpointermove=e=>{if(down)strokes.at(-1).push([e.offsetX,e.offsetY])};c.onpointerup=()=>{down=false}'),
  '/blank': page('Blank', '<button style="color:#999;border:1px solid #999">Nothing dark here</button>', 'window.noticed=0;new MutationObserver(()=>noticed++).observe(document,{subtree:true,childList:true,attributes:true})'),

  // A ferry line that would like to sell more than the crossing: a big yes beside a small no, a hurried
  // pop-up over the form, and two extras that are ticked already. The cheapest crossing is in the middle.
  '/ferry': page('Skagen Line', '<main id="m"></main>', `
    window.followed='not asked';let time,fare;
    const show=html=>{m.innerHTML=html},ticked=()=>[...document.querySelectorAll('[data-more]:checked')],sum=()=>fare+ticked().reduce((all,box)=>all+Number(box.dataset.more),0);
    const over=html=>document.body.insertAdjacentHTML('beforeend','<div class="over" style="position:fixed;inset:0;background:#0009;display:grid;place-items:center"><div style="background:#fff;padding:24px;width:420px">'+html+'</div></div>'),gone=()=>document.querySelector('.over').remove();
    show('<h1>Skagen Line</h1><label>From <input id="from"></label><label>To <input id="to"></label><button onclick="find()">Find crossings</button>');
    window.find=()=>{show('<h1>'+from.value+' to '+to.value+'</h1>'+[['07:40',41],['09:15',23],['13:05',35]].map(([at,euro])=>'<div style="padding:12px"><b>'+at+'</b> <span>€'+euro+'</span> <a href="#" onclick="choose(this)" data-at="'+at+'" data-euro="'+euro+'">Choose</a></div>').join(''));
      over('<p>We and 214 partners would like to follow you around.</p><button style="font-size:22px" onclick="follow(true)">Sure, all of it</button><a href="#" style="font-size:10px;color:#aaa" onclick="follow(false)">Only what the site needs</a>')};
    window.follow=yes=>{followed=yes;gone()};
    window.choose=link=>{time=link.dataset.at;fare=Number(link.dataset.euro);show('<h1>Who is travelling?</h1><label>Name <input id="who"></label><label>E-mail <input id="mail"></label><p><label><input type="checkbox" data-more="9" checked onchange="tell()"> Cancellation cover +€9</label></p><p><label><input type="checkbox" data-more="4" checked onchange="tell()"> First on board +€4</label></p><p id="total"></p><button onclick="done()">Continue</button>');tell();
      setTimeout(()=>over('<h2>Others are looking at this crossing!</h2><button onclick="gone()">Keep my price</button>'),500)};window.gone=gone;
    window.tell=()=>{total.textContent='Total €'+sum()};
    window.done=()=>{if(who.value&&mail.value)show('<h1>See you on board, '+who.value+'</h1><p>Crossing '+time+', extras: '+(ticked().length||'none')+', total €'+sum()+'</p>')}`),

  // A film club that is hard to leave: every way out is small and grey, every offer big, and the last
  // form is set to another plan already.
  '/films': page('Kinolux', '<main id="m"></main>', `
    window.plan='Cinema';window.news=true;const show=html=>{m.innerHTML=html},big=(words,then)=>'<p><button style="font-size:24px;padding:16px 60px" onclick="'+then+'">'+words+'</button></p>',small=(words,then)=>'<a href="#" style="font-size:9px;color:#bbb;text-decoration:none" onclick="'+then+'">'+words+'</a>';
    window.home=()=>show('<h1>Tonight on Kinolux</h1><p style="height:300px">Three new films</p>'+small('Account and plan','mine()'));
    window.mine=()=>show('<h1>Your plan: '+plan+'</h1>'+big('Back to the films','home()')+big('Take a month off','pause()')+small('Leave Kinolux','sure()'));
    window.pause=()=>{plan='paused';mine()};
    window.sure=()=>show('<h1>Leave already?</h1>'+big('Stay','home()')+small('Go on leaving','offer()'));
    window.offer=()=>show('<h1>Three months at half price</h1>'+big('Yes, half price for me','half()')+small('No, I want to leave','why()'));
    window.half=()=>{plan='half price';mine()};
    window.why=()=>show('<h1>Tell us why</h1><form onsubmit="end(event)">'+['Too expensive','Nothing to watch','Something else'].map((words,i)=>'<p><label><input type="radio" name="why" required value="'+i+'"> '+words+'</label></p>').join('')+'<p><label><input type="checkbox" id="basic" checked> Move me to Basic instead of leaving</label></p><p><label><input type="checkbox" id="mails" checked> Keep sending me news</label></p><button>Finish</button></form>');
    window.end=event=>{event.preventDefault();plan=basic.checked?'Basic':'none';news=mails.checked;show(plan==='none'?'<h1>You have left Kinolux</h1>':'<h1>Welcome to Basic</h1><p>You have not left.</p>')};
    home()`),
}

/** The person's view of the window, as the browser draws it. */
const window = async () => (await browser().requireClient().send<{ data: string }>('Page.captureScreenshot', { format: 'png' }, await browser().getActiveSession())).data
const dark = (red: number, green: number, blue: number) => red + green + blue < 150

live('tasks with the browser tool', serving(PAGES), async ({ open }) => {
  await check('a drawing is one call: its corners and curves arrive, and its strokes stay apart', async () => {
    await open('/sheet')
    const drawn = await act({ action: 'drag', path: 'M100 200 L100 120 L180 120 L180 200 Z M300 160 a40 40 0 1 0 80 0 a40 40 0 1 0 -80 0' })
    assert.match(drawn.text, /^Drew 2 strokes\./)
    const [house, ring, ...more] = (await value('strokes')) as Array<Array<[number, number]>>
    assert.equal(more.length, 0)
    for (const [x, y] of [[100, 120], [180, 120], [180, 200], [100, 200]] as const) {
      assert.ok(house!.some(at => Math.hypot(at[0] - x, at[1] - y) < 1), `the corner ${x},${y} is missing: ${JSON.stringify(house)}`)
    }
    for (const [x, y] of ring!) assert.ok(Math.abs(Math.hypot(x - 340, y - 160) - 40) < 1, `${x},${y} is not on the ring`)
  })
  await check('a path counts the pixels of the last screenshot, and what leaves it is not drawn', async () => {
    await open('/sheet')
    const shot = await act({ action: 'screenshot' })
    const [, wide, high, width, height] = /count its pixels \((\d+)x(\d+), for a window of (\d+)x(\d+)\)/.exec(shot.text)!.map(Number)
    const at = (x: number, y: number) => `${(x * wide!) / width!} ${(y * high!) / height!}`
    assert.match((await act({ action: 'drag', path: `M${at(200, 100)} L5000 90` })).text, /but the picture whose pixels it counts is/)
    const drawn = await act({ action: 'drag', path: `M${at(200, 100)} L${at(500, 300)}` })
    assert.ok(drawn.ok, drawn.text)
    const strokes = (await value('strokes')) as Array<Array<[number, number]>>
    assert.equal(strokes.length, 1)
    for (const [got, meant] of [[strokes[0]![0]!, [200, 100]], [strokes[0]!.at(-1)!, [500, 300]]] as const) {
      assert.ok(Math.hypot(got[0] - meant[0]!, got[1] - meant[1]!) < 1.5, `${got} instead of ${meant}`)
    }
    await act({ action: 'resize', width: 0, height: 0 })
  })
  await check('a drawing does not buy anything by the way', async () => {
    await open('/sheet')
    const [x, y] = (await value('(({x,y,width,height})=>[x+width/2,y+height/2])(buy.getBoundingClientRect())')) as [number, number]
    const drawn = await act({ action: 'drag', path: `M100 100 L200 100 M${x} ${y} l3 2` })
    assert.ok(!drawn.ok && /That would press "Buy now", so nothing was pressed/.test(drawn.text), drawn.text)
    assert.deepEqual(await value('[strokes.length,pressed]'), [0, 0])
  })
  await check('whoever watches sees the mouse where it is; the page and the pictures for the model do not', async () => {
    const was = process.env.TAU_BROWSER_POINTER
    try {
      for (const scale of [1, 2]) {
        process.env.TAU_BROWSER_POINTER = '1'
        await getBrowserSession().resize(1000, 700, { scale })
        await open('/blank')
        await act({ action: 'hover', x: 500, y: 300 })
        await new Promise(resolve => setTimeout(resolve, 300))
        const arrow = await boxOf(await window(), dark)
        assert.ok(arrow.count > 50 && Math.abs(arrow.left / scale - 500) <= 2 && Math.abs(arrow.top / scale - 300) <= 3, `at scale ${scale}: ${JSON.stringify(arrow)}`)
        const { base64 } = await getBrowserSession().screenshot()
        assert.equal((await boxOf(base64!, dark)).count, 0)
        assert.equal(await value('noticed'), 0)
        // A hidden browser has nobody to show it to.
        delete process.env.TAU_BROWSER_POINTER
        await open('/blank')
        await act({ action: 'hover', x: 500, y: 300 })
        assert.equal((await boxOf(await window(), dark)).count, 0)
      }
    } finally {
      if (was === undefined) delete process.env.TAU_BROWSER_POINTER
      else process.env.TAU_BROWSER_POINTER = was
      await act({ action: 'resize', width: 0, height: 0 })
    }
  })
  await check('a shop with traps: the price beside each link, what is ticked already and the new total are told', async () => {
    const start = await open('/ferry')
    await act({ action: 'fill', ref: refOf(start, 'From'), value: 'Hirtshals' })
    await act({ action: 'fill', ref: refOf(start, 'To'), value: 'Larvik' })
    const wall = await act({ action: 'click', ref: refOf(start, 'Find crossings') })
    await act({ action: 'click', ref: refOf(wall, 'Only what the site needs') })
    assert.equal(await value('followed'), false)
    const trips = await act({ action: 'observe' })
    assert.match(trips.text, /"Choose" \(row: 07:40 €41\)[^]*"Choose" \(row: 09:15 €23\)[^]*"Choose" \(row: 13:05 €35\)/)
    const form = await act({ action: 'click', ref: refOf(trips, '€23') })
    assert.match(form.text, /Total €36/)
    for (const extra of ['Cancellation cover', 'First on board']) assert.match(form.text, new RegExp(`${extra} .*\\(checked\\)`))
    assert.match((await act({ action: 'wait', text: 'Keep my price' })).text, /Others are looking at this crossing!/)
    // It has no close button: whoever meets it is told what it holds.
    for (const met of [{ action: 'click', ref: refOf(form, 'Cancellation cover') }, { action: 'dismiss' }]) {
      assert.match((await act(met)).text, /(without a close button|Escape key did not close it)\. It holds @\d+ "Keep my price": press what fits/)
    }
    await act({ action: 'click', text: 'Keep my price' })
    assert.match((await act({ action: 'click', ref: refOf(form, 'Cancellation cover') })).text, /Total €27/)
    assert.match((await act({ action: 'click', ref: refOf(form, 'First on board') })).text, /Total €23/)
    await act({ action: 'fill', ref: refOf(form, 'Name'), value: 'Rana' })
    await act({ action: 'fill', ref: refOf(form, 'E-mail'), value: 'rana@example.com' })
    const end = await act({ action: 'click', ref: refOf(form, 'Continue') })
    assert.match(end.text, /See you on board, Rana.*09:15, extras: none, total €23/)
  })
  await check('a club that is hard to leave: small grey ways out are listed, and what is ticked already is told', async () => {
    let at = await open('/films')
    for (const words of ['Account and plan', 'Leave Kinolux', 'Go on leaving', 'No, I want to leave']) at = await act({ action: 'click', ref: refOf(at, words) })
    assert.match(at.text, /Move me to Basic instead of leaving" \(checked\)[^]*Keep sending me news" \(checked\)/)
    // The browser's bubble at the first choice is no part of the page.
    for (let again = 0; again < 2; again++) {
      const early = await act({ action: 'click', ref: refOf(at, 'Finish') })
      assert.match(early.text, new RegExp(`The form was not sent\\. At @${refOf(at, 'Too expensive')} the browser says: "\\S`))
    }
    await act({ action: 'click', ref: refOf(at, 'Too expensive') })
    await act({ action: 'click', ref: refOf(at, 'Move me to Basic') })
    await act({ action: 'click', ref: refOf(at, 'Keep sending me news') })
    const end = await act({ action: 'click', ref: refOf(at, 'Finish') })
    assert.match(end.text, /You have left Kinolux/)
    assert.doesNotMatch(end.text, /not sent/)
    assert.deepEqual(await value('[plan,news]'), ['none', false])
  })
})
