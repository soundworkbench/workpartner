// Real browser tests for the build output; selectors mirror the Orca 1.4.281 bundle.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, cpSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, extname } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const root = resolve(import.meta.dirname, '../..');
const scratch = mkdtempSync(join(tmpdir(), 'orca-brand-browser-'));
const web = join(scratch, 'web'), brand = join(scratch, 'brand');
mkdirSync(web); mkdirSync(brand);
const logo = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><rect width="80" height="80" rx="16" fill="#3478ab"/><path d="M20 42l14 14 28-32" fill="none" stroke="white" stroke-width="8"/></svg>';
writeFileSync(join(brand, 'favicon.svg'), logo);
writeFileSync(join(brand, 'skin.json'), JSON.stringify({productName:{zh:'示例伙伴',en:'Example Partner'},orcaDefaultBotName:'示例助手'}));
const welcome = `<div id="welcome" class="absolute inset-0"><div><div class="flex flex-col"><div class="size-20"><img alt="Orca logo" src="data:,old"></div><h1 class="text-4xl">ORCA</h1><button>添加项目</button></div></div><div class="absolute bottom-6"><button id="github">打开 GitHub</button></div></div>`;
const card = (name = '示例助手', id = 'default') => `<div data-bot-sidebar-entry="${id}"><div data-worktree-card-surface="true" onclick="window.cardClicks++"><span>${name}</span></div><div role="button" data-bot-sidebar-chat="${id}-home" aria-label="主聊天" onclick="window.homeClicks++; document.querySelector('#welcome')?.remove()">主聊天</div></div>`;
writeFileSync(join(web, 'web-index.html'), `<html><head><title>Orca Web</title><style>.absolute.inset-0{margin:40px 20px 20px 240px}.size-20{width:80px;height:80px}aside{float:left;width:200px}body{font:16px sans-serif}.dark{background:#171717;color:white}</style></head><body><div class="titlebar-app-name"><span class="titlebar-app-name-main">Orca</span></div><aside id="bots"><button id="mobile">Orca Mobile</button><button id="projects">Projects</button></aside><main>${welcome}</main><input id="composer"><div id="ordinary">Orca Web discussion</div><script>window.homeClicks=0;window.cardClicks=0;</script></body></html>`);
writeFileSync(join(web, '.orca-web-client-files.json'), JSON.stringify(['web-index.html']));
function rebrand(directory) {
  const result = spawnSync('python3', ['-I', join(root,'image/rebrand/rebrand-orca.py'), directory, brand, join(root,'image/rebrand/orca-overlay')], {encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr);
}
rebrand(web);
const official = process.env.ORCA_WEB_DIR;
const officialWeb = join(scratch,'app/out/web');
if (official) {
  cpSync(official, officialWeb, {recursive:true});
  rebrand(officialWeb);
}
const server = createServer((req,res) => {
  const url = new URL(req.url,'http://localhost');
  const real = url.pathname.startsWith('/official/');
  const directory = real ? officialWeb : web;
  const path = decodeURIComponent(url.pathname.replace(/^\/(?:official\/)?/,'')) || 'web-index.html';
  const listed = JSON.parse(readFileSync(join(directory,'.orca-web-client-files.json')));
  if (!listed.includes(path)) {res.writeHead(404).end(); return;}
  const type = {'.js':'text/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.json':'application/json','.png':'image/png'}[extname(path)] || 'application/octet-stream';
  res.writeHead(200,{'Content-Type':`${type}; charset=utf-8`}); res.end(readFileSync(join(directory,path)));
});
await new Promise(done=>server.listen(0,'127.0.0.1',done));
const base = `http://127.0.0.1:${server.address().port}`;
const executablePath = process.env.CHROMIUM_BIN || ['/usr/bin/google-chrome','/usr/bin/chromium'].find(existsSync);
const browser = await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});
const errors=[];
let daemon;
async function pageWith(seed) {
  const context=await browser.newContext({locale:'en-US'});
  const page=await context.newPage();
  page.on('pageerror',error=>errors.push(error.message));
  if(seed) await page.addInitScript(seed);
  await page.goto(base);
  return page;
}
const pause = page => page.waitForTimeout(650);
try {
  let page=await pageWith();
  assert.equal(await page.title(),'示例伙伴');
  assert.equal(await page.locator('.titlebar-app-name-main').textContent(),'示例伙伴');
  assert.equal(await page.locator('h1').textContent(),'示例伙伴');
  assert.equal(await page.locator('#github').isVisible(),false);
  assert.equal(await page.locator('#mobile').isVisible(),true);
  assert.equal(await page.locator('#projects').isVisible(),true);
  assert.equal(await page.locator('img').evaluate(img=>img.complete&&img.naturalWidth>0),true);
  for (const path of JSON.parse(readFileSync(join(web,'.orca-web-client-files.json'))).filter(p=>p.startsWith('assets/'))) {
    assert.equal((await page.request.get(`${base}/${path}`)).status(),200,path);
  }
  await page.evaluate(()=>{document.title='Orca';});
  await page.waitForFunction(()=>document.title==='示例伙伴');
  await page.evaluate(()=>{document.title='Discussion of Orca Web';});
  await pause(page); assert.equal(await page.title(),'Discussion of Orca Web');
  assert.equal(await page.locator('#ordinary').textContent(),'Orca Web discussion');
  // Delayed bot loading, another bot with the same Home Chat label, and one-shot navigation.
  await page.locator('#bots').evaluate((el,html)=>el.insertAdjacentHTML('beforeend',html),card('其他助手','other'));
  await pause(page); assert.equal(await page.evaluate(()=>window.homeClicks),0);
  await page.locator('#bots').evaluate((el,html)=>el.insertAdjacentHTML('beforeend',html),card());
  await page.waitForFunction(()=>window.homeClicks===1);
  await page.locator('main').evaluate((el,html)=>el.innerHTML=html,welcome);
  await pause(page); assert.equal(await page.evaluate(()=>window.homeClicks),1);
  await page.context().close();

  // A folded list still exposes the verified native bot card home action.
  page=await pageWith();
  await page.locator('#bots').evaluate((el,html)=>{el.insertAdjacentHTML('beforeend',html);el.querySelector('[data-bot-sidebar-chat]').remove();},card());
  await page.waitForFunction(()=>window.cardClicks===1);
  await page.context().close();
  // An upstream first-run informational tip is not user navigation.
  page=await pageWith();
  await page.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<div role="dialog">First-run tip</div>'));
  await page.locator('#bots').evaluate((el,html)=>el.insertAdjacentHTML('beforeend',html),card());
  await page.waitForFunction(()=>window.homeClicks===1);
  await page.context().close();
  // Real trusted pointer/keyboard actions cancel the default before and during the grace period.
  for (const action of ['pointer','keyboard','pending']) {
    page=await pageWith();
    if(action==='pending') await page.locator('#bots').evaluate((el,html)=>el.insertAdjacentHTML('beforeend',html),card());
    if(action==='keyboard') await page.keyboard.press('Tab'); else await page.locator('#projects').click();
    if(action!=='pending') await page.locator('#bots').evaluate((el,html)=>el.insertAdjacentHTML('beforeend',html),card());
    await pause(page); assert.equal(await page.evaluate(()=>window.homeClicks),0,action);
    await page.locator('#composer').fill('Input still works');
    assert.equal(await page.locator('#composer').inputValue(),'Input still works');
    await page.context().close();
  }
  for (const scenario of ['restored','no-welcome','ambiguous']) {
    page=await pageWith(scenario==='restored'?()=>localStorage.setItem('orca.web.workspaceSession.v1.host',JSON.stringify({activeWorktreeId:'saved-chat'})):undefined);
    if(scenario==='no-welcome') await page.locator('#welcome').evaluate(el=>el.remove());
    await page.locator('#bots').evaluate((el,html)=>el.insertAdjacentHTML('beforeend',html),card()+(scenario==='ambiguous'?card('示例助手','second'):''));
    await pause(page); assert.equal(await page.evaluate(()=>window.homeClicks),0,scenario);
    await page.context().close();
  }
  // Screenshots cover light/dark and a narrow layout without changing Orca tool visibility.
  page=await pageWith();
  mkdirSync(join(root,'tools/browser-tests/output'),{recursive:true});
  for (const dark of [false,true]) {
    await page.evaluate(dark=>document.documentElement.classList.toggle('dark',dark),dark);
    await page.screenshot({path:join(root,`tools/browser-tests/output/orca-brand-${dark?'dark':'light'}.png`)});
  }
  await page.context().close();
  if(official && process.env.ORCA_REAL_BIN) {
    const context=await browser.newContext({locale:'en-US'});
    page=await context.newPage();
    const probe=createServer();
    await new Promise(done=>probe.listen(0,'127.0.0.1',done));
    const port=probe.address().port;
    await new Promise(done=>probe.close(done));
    const env={...process.env};
    for(const key of Object.keys(env)) if(key.startsWith('ORCA_')) delete env[key];
    Object.assign(env,{HOME:join(scratch,'home'),ORCA_USER_DATA_PATH:join(scratch,'data'),
      ORCA_SERVE_SUPERVISOR_APP_ROOT:join(scratch,'app'),DO_NOT_TRACK:'1',ORCA_TELEMETRY_DISABLED:'1',IS_SANDBOX:'1'});
    mkdirSync(env.HOME);
    mkdirSync(join(scratch,'fake-bin'));
    writeFileSync(join(scratch,'fake-bin/codex'),'#!/bin/sh\nif [ "$1" = --version ]; then echo "codex-cli 0.169.1"; exit 0; fi\nexit 1\n',{mode:0o755});
    env.PATH=`${join(scratch,'fake-bin')}:${env.PATH}`;
    env.CODEX_HOME=join(scratch,'codex-home');
    // The CLI resolves its server entry from the supplied app root. Reuse that
    // read-only code while serving only the copied, branded renderer.
    const packageRoot=resolve(realpathSync(process.env.ORCA_REAL_BIN),'../..');
    symlinkSync(join(packageRoot,'out/main'),join(scratch,'app/out/main'));
    for(const name of ['orcad','runtimes','VERSION','LICENSE','bin']) {
      symlinkSync(join(packageRoot,name),join(scratch,'app',name));
    }
    let diagnostics='';
    daemon=spawn(process.env.ORCA_REAL_BIN,['serve','--bind','127.0.0.1','--port',String(port),'--pairing-address',`ws://127.0.0.1:${port}`,'--refuse-public'],{env,detached:true,stdio:['ignore','pipe','pipe']});
    for(const stream of [daemon.stdout,daemon.stderr]) stream.on('data',chunk=>{
      diagnostics+=chunk.toString().split('\n').filter(line=>!/pair|token|secret/i.test(line)).join('\n');
    });
    const origin=`http://127.0.0.1:${port}`;
    let ready=false;
    for(let i=0;i<100;i++) {
      if(daemon.exitCode!==null) break;
      try { if((await page.request.get(`${origin}/web-index.html`)).status()===200){ready=true;break;} } catch {}
      await page.waitForTimeout(200);
    }
    assert.ok(ready,`isolated orcad serves the temporary branded package (exit ${daemon.exitCode}): ${diagnostics}`);
    const pair=spawnSync(process.env.ORCA_REAL_BIN,['pair','--address',`ws://127.0.0.1:${port}`,'--json'],{env,encoding:'utf8',timeout:15000});
    assert.equal(pair.status,0,'isolated pairing succeeded');
    const pairing=JSON.parse(pair.stdout).result.pairingUrl;
    // Pair only to this disposable daemon; never use a production profile or credential.
    await page.goto(`${origin}/web-index.html#pairing=${encodeURIComponent(pairing)}`);
    await page.waitForFunction(()=>!!window.api?.settings,{timeout:30000});
    assert.equal(await page.evaluate(async()=>(await window.api.settings.get()).uiLanguage),'zh');
    await page.waitForFunction(()=>document.body.innerText.includes('连接')||document.body.innerText.includes('添加'),{timeout:30000});
    assert.equal(await page.locator('h1[data-wp-orca-heading]').textContent(),'示例伙伴');
    const created=await page.evaluate(()=>window.api.runtime.call({method:'bots.create',params:{name:'示例助手',agent:'codex'}}));
    assert.equal(created.ok,true,JSON.stringify(created.error));
    await page.reload();
    await page.waitForFunction(()=>!!document.querySelector('[data-bot-sidebar-entry]'),{timeout:30000});
    await page.waitForTimeout(1000);
    await page.waitForFunction(()=>!document.querySelector('h1[data-wp-orca-heading]'),{timeout:30000});
    assert.ok(await page.locator('[data-worktree-card-active="primary"]').count(),'native Home Chat is active');
    const dismiss=page.getByRole('dialog').getByRole('button',{name:'关闭',exact:true});
    if(await dismiss.count()) await dismiss.click();
    for(const path of JSON.parse(readFileSync(join(officialWeb,'.orca-web-client-files.json'))).filter(p=>p.startsWith('assets/wp-'))) {
      assert.equal((await page.request.get(`${origin}/${path}`)).status(),200,'orcad allowlist: '+path);
    }
    await page.screenshot({path:join(root,'tools/browser-tests/output/orca-brand-official-chat.png')});
    await page.emulateMedia({colorScheme:'dark'});
    await page.screenshot({path:join(root,'tools/browser-tests/output/orca-brand-official-dark.png')});
    for(const width of [390,360]) {
      await page.setViewportSize({width,height:844});
      await page.screenshot({path:join(root,`tools/browser-tests/output/orca-brand-official-${width}.png`)});
    }
    await page.setViewportSize({width:1280,height:800});
    await page.evaluate(()=>window.api.settings.set({uiLanguage:'en'}));
    await page.reload();
    await page.waitForFunction(()=>!!window.api?.settings);
    assert.equal(await page.evaluate(async()=>(await window.api.settings.get()).uiLanguage),'en');
    await page.screenshot({path:join(root,'tools/browser-tests/output/orca-brand-official.png')});
    await context.close();
    console.log('PASS: official package + isolated orcad: zh default, native Home Chat navigation, en persists after reload');
  }
  assert.deepEqual(errors,[]);
  console.log('PASS: branding, manifest serving, delayed Home Chat, folded card, trusted interaction, restoration, ambiguity, one-shot and title guards');
} finally {
  await browser.close();
  if(daemon) {
    try {process.kill(-daemon.pid,'SIGTERM');} catch {}
    await Promise.race([new Promise(done=>daemon.once('exit',done)),new Promise(done=>setTimeout(done,3000))]);
  }
  await new Promise(done=>server.close(done)); rmSync(scratch,{recursive:true,force:true});
}
