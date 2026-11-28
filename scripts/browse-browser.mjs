// Optional local Playwright driver: PLAYWRIGHT_CORE points at an existing installation.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const require=createRequire(import.meta.url), {chromium}=require(process.env.PLAYWRIGHT_CORE||'playwright-core');
const [evidence,mode]=process.argv.slice(2), site='http://127.0.0.1:5000';
const hx=s=>Buffer.from(s).toString('hex'), group=`/browse/g-${hx('org.example')}/`, project=`${group}a-${hx('demo')}/`, version=v=>project+`v-${hx(v)}/`;
const browser=await chromium.launch({executablePath:process.env.BROWSER_BIN||undefined});
const ctx=await browser.newContext({viewport:{width:1280,height:800},ignoreHTTPSErrors:true});
await ctx.grantPermissions(['clipboard-read','clipboard-write'],{origin:site});
const page=await ctx.newPage(),requests=[],errors=[];
page.on('request',r=>requests.push([r.method(),r.url()]));page.on('pageerror',e=>errors.push(e.message));
const goto=async p=>assert.equal((await page.goto(site+p)).status(),200,p);
const text=s=>page.locator(s).innerText();
const visible=()=>page.locator('.coords:visible').count();
async function paste(button,status,source){
  const expected=await page.locator(source).textContent();await page.locator(button).click();
  const label=await page.locator(source).evaluate(e=>e.closest('.sum')?.querySelector('strong')?.textContent||'');
  await page.waitForFunction(([sel,label])=>document.querySelector(sel).textContent===('已复制 '+label).trim(),[status,label]);
  await page.evaluate(()=>{let t=document.createElement('textarea');t.id='paste-target';document.body.append(t);t.focus()});
  await page.keyboard.press(process.platform==='darwin'?'Meta+V':'Control+V');
  const result=await page.locator('#paste-target').inputValue();await page.locator('#paste-target').evaluate(t=>t.remove());assert.equal(result,expected);return result;
}
async function shot(name){assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name+' overflow');await page.screenshot({path:join(evidence,name+'.png')});}
async function check(){
  if(mode==='attachment'){
    const path=`/browse/g-${hx('org.special')}/a-${hx('index.html')}/v-${hx('index.html')}/`;
    await goto(path);assert.equal((await page.reload()).status(),200);assert.match(await text('aside'),/仅附件/);
    for(const lang of ['g','m']){await page.locator('#'+lang).click();assert.doesNotMatch(await text('#code'),/implementation|<dependency>/);assert.match(await text('#code'),/\/maven\//);}
    assert.equal(await page.locator('.file a').getAttribute('href'),'/maven/org/special/index.html/index.html/index.html-index.html-sources.jar');return;
  }
  await goto('/');assert.equal(await visible(),3);await shot('desktop-index');
  for(const [q,n] of [['org.example:demo:2.0',1],['demo',3],['<img src=x onerror=alert(1)>',0],['',3]]){await page.locator('#q').fill(q);assert.equal(await visible(),n);assert.equal(await page.locator('#empty').isVisible(),!n);}
  const row='.coords[data-coordinate="org.example:demo:2.0"]';
  await page.locator(`${row} .chip`).first().click();assert.equal(page.url(),site+group);assert.equal(await visible(),2);await page.goBack();
  await page.locator(`${row} .artifact`).click();assert.equal(page.url(),site+project);assert.deepEqual(await page.locator('.release strong').allTextContents(),['1.0','2.0']);
  assert.match(await text('aside'),/固定版本.*1\.0/);await shot('desktop-project');await page.goBack();
  const bb=await page.locator(row).boundingBox(), x=bb.x+bb.width-5, y=bb.y+bb.height/2;
  const target=await page.evaluate(([x,y])=>document.elementFromPoint(x,y)?.outerHTML,[x,y]);
  console.log('Row blank-space hit:',target);await Promise.all([page.waitForURL(site+project,{timeout:5000}),page.mouse.click(x,y)]);
  await page.locator(`.release[href="${version('2.0')}"]`).click();assert.equal(page.url(),site+version('2.0'));await page.goBack();await goto('/');
  await page.locator(`${row} .chip`).last().click();assert.equal(page.url(),site+version('2.0'));assert.equal((await page.reload()).status(),200);assert.deepEqual(await page.locator('.crumb a,.crumb span').allTextContents(),['构件目录','org.example','demo','2.0']);
  assert.equal(await page.locator('#g').getAttribute('aria-pressed'),'true');await shot('desktop-version');
  const clips={};for(const k of ['g','m']){await page.locator('#'+k).click();clips[k]=await paste('#copy','#msg','#code');}writeFileSync(join(evidence,'clipboard.json'),JSON.stringify(clips,null,2));
  await goto(version('1.0'));
  for(const f of await page.locator('.file').all()){
    const href=await f.locator('a').getAttribute('href'), b=f.locator('.reveal'), panel='#'+await b.getAttribute('aria-controls');
    await b.focus();await page.keyboard.press('Space');assert.equal(await b.getAttribute('aria-expanded'),'true');assert.equal(page.url(),site+version('1.0'));
    assert.match(await text(panel+' p'),/作者来源：.+\n选取依据：.+\n构建时已读取完整表示：\d+ 字节/);
    for(const [i,alg] of ['sha256','sha1'].entries()){const sidecar=await ctx.request.get(site+href+'.'+alg);assert.equal(sidecar.status(),200);const val=await sidecar.text();const sum=`${panel} .sum:nth-child(${i+1})`;
      const provenance=await text(sum+' small');if(href.endsWith('1.0.jar')&&alg==='sha1')assert.match(provenance,/sidecar/);else if(href.endsWith('-runtime.jar')&&alg==='sha256')assert.match(provenance,/Gradle module/);else assert.match(provenance,/按构建字节计算/);
      assert.equal(await paste(sum+' button',panel+' [role=status]',sum+' code'),val.trim());}
    await b.click();assert.equal(await b.getAttribute('aria-expanded'),'false');
  }
  await page.emulateMedia({reducedMotion:'reduce'});assert.equal(await page.locator('.digest').first().evaluate(e=>getComputedStyle(e).transitionDuration),'0s');
  await page.setViewportSize({width:390,height:844});for(const [n,p] of [['index','/'],['project',project],['version',version('2.0')]]){await goto(p);await shot('mobile-'+n);}
  const cdp=await ctx.newCDPSession(page),{targetInfo}=await cdp.send('Target.getTargetInfo');
  await cdp.send('Browser.setPermission',{permission:{name:'clipboard-write',allowWithoutSanitization:false},setting:'denied',origin:site,browserContextId:targetInfo.browserContextId});
  await cdp.send('Browser.setPermission',{permission:{name:'clipboard-write',allowWithoutSanitization:true},setting:'denied',origin:site,browserContextId:targetInfo.browserContextId});
  await page.locator('#copy').click();await page.waitForFunction(()=>document.querySelector('#msg').textContent.includes('手动'));assert.equal(await page.evaluate(()=>getSelection().toString()),await page.locator('#code').textContent());
  await page.locator('.reveal').first().click();await page.locator('.copy-sum').first().click();await page.waitForFunction(()=>document.querySelector('.values [role=status]').textContent.includes('手动'));assert.equal(await page.evaluate(()=>getSelection().toString()),await page.locator('.sum code').first().textContent());
  const jarRequests=()=>requests.filter(([,url])=>new URL(url).pathname.endsWith('.jar'));assert.equal(jarRequests().length,0,'implicit JAR request');
  await Promise.all([page.waitForEvent('download'),page.locator('.file a[href$=".jar"]').first().click()]);assert.ok(jarRequests().length>=1);
  await page.setViewportSize({width:1280,height:800});for(const n of ['index','project','version']){await page.goto(pathToFileURL(resolve('docs/plans/public-browse/design',n+'.html')).href);await shot('baseline-'+n);}
}
try {await check();assert.deepEqual(errors,[]);console.log('Browser passed: '+mode+'; Chromium '+browser.version());}
finally{writeFileSync(join(evidence,'browser-'+mode+'.json'),JSON.stringify({browser:browser.version(),requests,errors},null,2));await browser.close();}
