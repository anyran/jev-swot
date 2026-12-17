import { expandCompactFailure } from "./overlay-smoke.mjs";
import { isAnswerReview, consistentAnswerReview } from "./answer-review-mock.mjs";
import puppeteer from "puppeteer-core";
import { access, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import sharp from "sharp";

let executablePath;
const candidates = process.platform === "darwin"
  ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
  : process.platform === "win32"
    ? [process.env.ProgramFiles && join(process.env.ProgramFiles,"Google/Chrome/Application/chrome.exe"), process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA,"Google/Chrome/Application/chrome.exe")]
    : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
for (const candidate of [process.env.CHROME_PATH, ...candidates].filter(Boolean)) {
  try { await access(candidate); executablePath = candidate; break; } catch { /* next */ }
}
if (!executablePath) throw new Error("Chrome/Chromium not found; set CHROME_PATH.");
const root = await mkdtemp(join(tmpdir(),"jev-scroll-smoke-")), extension = join(root,"extension");
await cp(new URL("../dist/",import.meta.url),extension,{recursive:true});
const manifestPath=join(extension,"manifest.json"),manifest=JSON.parse(await readFile(manifestPath,"utf8"));
// Only this disposable CDP test copy gets native capture permission. Real
// browser commands grant activeTab; the production manifest stays unchanged.
manifest.host_permissions=[...new Set([...manifest.host_permissions,...manifest.optional_host_permissions,"<all_urls>"])];
await writeFile(manifestPath,JSON.stringify(manifest));
// Invoke the actual registered page-capture command in this disposable copy;
// headless Chrome cannot synthesize an operating-system shortcut/activeTab grant.
const backgroundPath=join(extension,'assets/background.js');
const background=await readFile(backgroundPath,'utf8'),commandAnchor='chrome.commands.onCommand.addListener(';
if(!background.includes(commandAnchor))throw new Error('Missing registered command handler');
await writeFile(backgroundPath,background.replace(commandAnchor,commandAnchor+'globalThis.__capturePageCommand='));

let browser,server;
try {
  const picture=async(width,height)=>sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="white"/><rect width="${width}" height="22" fill="#00ff00"/><rect y="${height-22}" width="${width}" height="22" fill="#ff0000"/><g font-family="monospace" font-size="32"><text x="20" y="100">Which code is correct?</text><text x="20" y="500">A. append</text><text x="20" y="1000">B. insert</text><text x="20" y="1500">C. extend</text><text x="20" y="${height-100}">D. None of the above</text></g><rect y="${Math.floor(height/2)}" width="${width}" height="22" fill="#0000ff"/></svg>`)).png().toBuffer();
  const pictures={document:await picture(900,2600),panel:await picture(800,2400)};
  const codePictures=await Promise.all(['A','B','C','D'].map(label=>sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="2400" height="2600"><rect width="2400" height="2600" fill="#f6f6f6"/><g font-size="38" font-family="monospace" fill="#111"><text x="40" y="70">${label}. public class SequencePrint {</text>${Array.from({length:36},(_,i)=>`<text x="80" y="${150+i*64}">${i%3===0?'synchronized (lock) {':i%3===1?'    while (turn != threadId) lock.wait();':'    System.out.println(num++);'}</text>`).join('')}<text x="40" y="2520">} // END OF OPTION ${label}</text></g><rect y="2580" width="2400" height="20" fill="${{A:'#ff0000',B:'#00aa00',C:'#0000ff',D:'#ff00ff'}[label]}"/></svg>`)).png().toBuffer()));
  const debugExam = await readFile(new URL("../debug-exam.html",import.meta.url),"utf8");
  let imageFetches=0;
  server=createServer((request,response)=>{
    if(request.url==='/debug-exam'){response.setHeader('content-type','text/html; charset=utf-8');response.end(debugExam);return;}

    if(request.url.startsWith('/code-')){
      imageFetches++;const index=Number(request.url.match(/code-(\d)/)[1]);response.setHeader('content-type','image/png');response.end(codePictures[index]);return;
    }
    if(request.url==='/long-code'){
      response.setHeader('content-type','text/html; charset=utf-8');
      response.end(`<!doctype html><html><head><style>body{margin:0;height:3600px;background:#eee}aside{position:fixed;top:200px;left:0;width:540px;height:1900px;background:white}#panel{position:fixed;left:600px;top:200px;width:2760px;height:1828px;overflow-y:auto;background:white}#panel header{position:sticky;top:0;height:96px;background:#334455;color:white}#panel p{height:192px;margin:0}img{display:block;width:2400px;height:2600px;margin-left:40px}</style></head><body><aside>答题情况</aside><div id="panel"><header>单选题 — 1分</header><p>以下代码尝试使用 Java 并发工具实现三个线程顺序打印数字，请选择正确且高效的实现方式。</p>${codePictures.map((_,i)=>`<img src="/code-${i}.png">`).join('')}</div></body></html>`);return;
    }
    if(request.url.startsWith('/picture-')){
      imageFetches++;
      if(request.headers['sec-fetch-dest']!=='image'){response.setHeader('content-type','text/html');response.end('<html>Protected image</html>');return;}
      const kind=request.url.includes('document')?'document':'panel';response.setHeader('content-type','image/png');response.end(pictures[kind]);return;
    }
    const kind=request.url.slice(1)==='document'?'document':'panel';
    response.setHeader('content-type','text/html; charset=utf-8');
    response.end(`<!doctype html><html><head><style>body{margin:0;${kind==='document'?'padding:80px 0 60px':'height:2200px'}}img{display:block}#panel{position:fixed;left:100px;top:50px;width:800px;height:560px;overflow-y:auto;scroll-behavior:smooth;background:white}#panel header{position:sticky;top:0;height:44px;line-height:44px;background:#334455;color:white}#top{position:fixed;top:0;left:0;width:100%;height:64px;background:#334455;color:white}#bottom{position:fixed;bottom:0;left:0;width:100%;height:40px;background:#556677;color:white}</style></head><body>
      ${kind==='document'?'<div id="top">Sticky page header</div><section class="question" style="width:900px;margin-left:50px"><img src="/picture-document.png" width="900" height="2600"></section><div id="bottom">Sticky page footer</div>':'<div id="panel"><header>Sticky question header</header><img src="/picture-panel.png" width="800" height="2400"></div>'}
      <script>window.__scrolls=0;window.__panelScrolls=0;addEventListener('scroll',event=>{if(event.target===document)window.__scrolls++;else window.__panelScrolls++},true)</script></body></html>`);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  // In headed macOS Chrome, captureVisibleTab can clip an emulated viewport
  // to the physical window. Use headless Chrome for fixed-size pixel checks.
  browser=await puppeteer.launch({executablePath,headless:true,userDataDir:join(root,'profile'),enableExtensions:true,args:['--no-sandbox','--disable-dev-shm-usage','--disable-crash-reporter']});
  await browser.installExtension(extension);
  const target=await browser.waitForTarget(target=>target.type()==='service_worker'&&target.url().includes('background.js'),{timeout:60000});
  const worker=await target.createCDPSession(),requests=[],reviews=[];
  await worker.send('Fetch.enable',{patterns:[{urlPattern:'https://api.openai.com/*',requestStage:'Request'}]});
  worker.on('Fetch.requestPaused',event=>{
    const payload=JSON.parse(event.request.postData);
    if(isAnswerReview(payload)){
      reviews.push(payload);
      void worker.send("Fetch.fulfillRequest",{requestId:event.requestId,responseCode:200,responseHeaders:[{name:"content-type",value:"application/json"}],body:Buffer.from(JSON.stringify({choices:[{message:{content:JSON.stringify(consistentAnswerReview(payload))}}]})).toString("base64")});
      return;
    }
    requests.push(payload);
    const structured=payload.response_format?.json_schema?.name==='question';
    const data=structured?{questionType:'single',stem:'Which code is correct?',options:[{label:'A',text:'append'},{label:'B',text:'insert'},{label:'C',text:'extend'},{label:'D',text:'None of the above'}],context:'',visualDependency:false,visualDependencyReason:'',ignoredText:''}:{answerOptionLabels:['D'],explanation:'完整题目包含最后一个选项。',knowledgePoints:[],uncertainty:'Mocked model'};
    void worker.send('Fetch.fulfillRequest',{requestId:event.requestId,responseCode:200,responseHeaders:[{name:'content-type',value:'application/json'}],body:Buffer.from(JSON.stringify({choices:[{message:{content:JSON.stringify(data)}}]})).toString('base64')});
  });
  const options=await browser.newPage();
  await options.goto(`chrome-extension://${new URL(target.url()).host}/options.html`);
  await options.evaluate(async()=>{
    await chrome.storage.local.set({settings:{llm:{baseUrl:'https://api.openai.com/v1',model:'smoke',vision:'supported',structuredOutput:'supported'},confirmVisionUpload:true,disabledHosts:[],useWebGpu:false},savedSecrets:{llmApiKey:'smoke-only'}});
    await chrome.storage.session.set({secrets:{llmApiKey:'smoke-only'}});
  });
  const quiz=await browser.newPage(),errors=[];quiz.on('pageerror',error=>errors.push(error.message));
  await quiz.setViewport({width:1000,height:700});
  const session=await quiz.createCDPSession();
  const text=async()=>(await session.send('Accessibility.getFullAXTree')).nodes.map(node=>node.name?.value??'').join(' ');
  const click=async name=>{
    const {nodes}=await session.send('Accessibility.getFullAXTree');
    const node=nodes.find(node=>node.role?.value==='button'&&node.name?.value===name);
    if(!node?.backendDOMNodeId)throw new Error(`Missing ${name}: ${await text()}`);
    const {object}=await session.send('DOM.resolveNode',{backendNodeId:node.backendDOMNodeId});
    await session.send('Runtime.callFunctionOn',{objectId:object.objectId,functionDeclaration:'function(){this.click()}',returnByValue:true});
  };
  const until=async(predicate,label)=>{
    const deadline=Date.now()+60000;
    while(!await predicate()){
      if(Date.now()>deadline)throw new Error(`Timed out ${label}: ${await text()}`);
      await new Promise(resolve=>setTimeout(resolve,60));
    }
  };
  const trigger=()=>quiz.evaluate(()=>document.body.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,altKey:true})));
  const raw=async image=>sharp(image).removeAlpha().raw().toBuffer();
  const reconstruct=async payload=>{
    const parts=payload.messages[1].content,crops=[];let width=0,height=0;
    for(let index=0;index<parts.length;index++)if(parts[index].type==='image_url'){
      const input=Buffer.from(parts[index].image_url.url.split(',')[1],'base64'),size=await sharp(input).metadata();
      const rect=parts[index-1].text?.includes('原图区域 ')?JSON.parse(parts[index-1].text.split('原图区域 ')[1]):{x:0,y:0,width:size.width,height:size.height};
      width=Math.max(width,rect.x+rect.width);height=Math.max(height,rect.y+rect.height);crops.push({input,left:rect.x,top:rect.y});
    }
    return sharp({create:{width,height,channels:3,background:'white'}}).composite(crops).png().toBuffer();
  };
  for(const kind of ['document','panel']){
    await quiz.goto(`http://127.0.0.1:${server.address().port}/${kind}`,{waitUntil:'networkidle0'});await quiz.bringToFront();
    await quiz.evaluate(kind=>{scrollTo({top:kind==='document'?450:250,behavior:'instant'});if(kind==='panel')document.querySelector('#panel').scrollTo({top:320,behavior:'instant'})},kind);
    await new Promise(resolve=>setTimeout(resolve,150));
    const state=await quiz.evaluate(()=>({y:scrollY,inner:document.querySelector('#panel')?.scrollTop,html:document.body.innerHTML}));
    await quiz.evaluate(()=>{window.__scrolls=0;window.__panelScrolls=0});
    const before=requests.length,fetches=imageFetches,tabs=(await browser.pages()).length;
    await trigger();await expandCompactFailure(session);await until(async()=>(await text()).includes('允许本次上传'),`${kind} foreground scrolling and restoration`);
    const after=await quiz.evaluate(()=>({y:scrollY,inner:document.querySelector('#panel')?.scrollTop,html:document.body.innerHTML,outerScrolls:window.__scrolls,innerScrolls:window.__panelScrolls}));
    if(after.y!==state.y||after.inner!==state.inner||after.html!==state.html||requests.length!==before)throw new Error(`Capture did not restore the page before upload consent: ${JSON.stringify(after)}`);
    if(kind==='document'?after.outerScrolls<2:after.innerScrolls<2)throw new Error('Capture did not scroll in the foreground');
    await click('允许本次上传');await until(async()=>(await text()).includes('答案 D'),`${kind} answer`);
    if(requests.length!==before+1)throw new Error('Scrolling frames were submitted as separate answer requests');
    const merged=await reconstruct(requests.at(-1));
    let captured;
    if(kind==='document')captured=await sharp(merged).extract({left:50,top:80,width:900,height:2600}).png().toBuffer();
    else{
      const first=await sharp(merged).extract({left:100,top:94,width:800,height:516}).png().toBuffer();
      const tail=await sharp(merged).extract({left:100,top:700,width:800,height:1884}).png().toBuffer();
      captured=await sharp({create:{width:800,height:2400,channels:3,background:'white'}}).composite([{input:first,left:0,top:0},{input:tail,left:0,top:516}]).png().toBuffer();
    }
    if(!(await raw(captured)).equals(await raw(pictures[kind])))throw new Error(`${kind} stitched question lost pixels, repeated a header, or missed the final option`);
    const images=requests.at(-1).messages[1].content.filter(part=>part.type==='image_url');
    await click('查看详情');await until(async()=>requests.length===before+2&&(await text()).includes('完整题目包含最后一个选项'),`${kind} detail screenshot reuse`);
    if(JSON.stringify(images)!==JSON.stringify(requests.at(-1).messages[1].content.filter(part=>part.type==='image_url')))throw new Error('Details recaptured a different scroll position');
    if(imageFetches!==fetches||(await browser.pages()).length!==tabs)throw new Error('Scrolling fetched original image URLs or opened tabs');
    console.log(`Scroll smoke: ${kind}, foreground scrolling, complete original question pixels including final option, sticky header/footer handled, original positions restored, site upload consent and detail reuse verified`);
  }
  // Match the reported native screenshot size: a fixed exam panel,
  // four long code-image options, and a 3420px-wide native browser capture.
  await quiz.setViewport({width:3420,height:2148,deviceScaleFactor:1});
  await quiz.goto(`http://127.0.0.1:${server.address().port}/long-code`,{waitUntil:'networkidle0'});await quiz.bringToFront();
  await quiz.evaluate(()=>{scrollTo(0,200);document.querySelector('#panel').scrollTop=320});
  const longState=await quiz.evaluate(()=>{
    const panel=document.querySelector('#panel'),area=panel.getBoundingClientRect();
    return {html:document.body.innerHTML,y:scrollY,top:panel.scrollTop,height:panel.scrollHeight,area:{x:area.x,y:area.y,width:panel.clientWidth,height:panel.clientHeight},images:[...panel.querySelectorAll('img')].map(img=>{const rect=img.getBoundingClientRect();return {x:rect.x-area.x,y:rect.y-area.y+panel.scrollTop,width:rect.width,height:rect.height}})};
  });
  const longBefore=requests.length,longReviews=reviews.length,longFetches=imageFetches;
  await trigger();await expandCompactFailure(session);await until(async()=>(await text()).includes('允许本次上传'),'long code automatic capture beyond 24 million pixels');
  const restored=await quiz.evaluate(()=>({y:scrollY,top:document.querySelector('#panel').scrollTop,html:document.body.innerHTML}));
  if(restored.y!==longState.y||restored.top!==longState.top||restored.html!==longState.html||requests.length!==longBefore)throw new Error('Long code page was not restored before consent');
  await click('允许本次上传');await until(async()=>(await text()).includes('答案 D'),'long code native tile answer');
  if(requests.length!==longBefore+1||reviews.length!==longReviews+1)throw new Error('Long question fragments were answered independently or review was skipped');
  const payload=requests.at(-1),merged=await reconstruct(payload),size=await sharp(merged).metadata();
  if(size.width*size.height<=24000000)throw new Error(`Regression fixture did not exceed the old pixel limit: ${JSON.stringify({size,state:longState,dpr:await quiz.evaluate(()=>devicePixelRatio),images:payload.messages[1].content.filter(part=>part.type==='image_url').length})}`);
  const nativeImages=payload.messages[1].content.filter(part=>part.type==='image_url');
  for(const image of nativeImages){const meta=await sharp(Buffer.from(image.image_url.url.split(',')[1],'base64')).metadata();if(meta.width>1600||meta.height>1600)throw new Error('Recognition received a giant image instead of bounded native tiles');}
  if(JSON.stringify(nativeImages)!==JSON.stringify(reviews.at(-1).messages[1].content.filter(part=>part.type==='image_url')))throw new Error('Consistency review did not reuse all long code tiles');
  const area=longState.area,firstCovered=area.height;
  const first=await sharp(merged).extract({left:area.x,top:area.y,width:area.width,height:firstCovered}).png().toBuffer();
  const tail=await sharp(merged).extract({left:area.x,top:2148,width:area.width,height:(longState.height-firstCovered)}).png().toBuffer();
  const panel=await sharp({create:{width:area.width,height:longState.height,channels:3,background:'white'}}).composite([{input:first,left:0,top:0},{input:tail,left:0,top:firstCovered}]).png().toBuffer();
  for(const [index,image] of longState.images.entries()){
    const captured=await sharp(panel).extract({left:image.x,top:image.y,width:image.width,height:image.height}).png().toBuffer();
    if(!(await raw(captured)).equals(await raw(codePictures[index])))throw new Error(`Long code option ${index+1} was resized, clipped, or lost at a seam`);
  }
  await click('查看详情');await until(async()=>requests.length===longBefore+2&&(await text()).includes('完整题目包含最后一个选项'),'long code details reuse');
  if(JSON.stringify(nativeImages)!==JSON.stringify(requests.at(-1).messages[1].content.filter(part=>part.type==='image_url'))||imageFetches!==longFetches)throw new Error('Long code details recaptured or fetched source images');
  console.log(`Scroll smoke: 3420px-wide exam panel, four code-image options, ${size.width}x${size.height} virtual capture, ${nativeImages.length} native tiles, all option pixels and final lines preserved, review/details reused, original position restored`);
  // Use the checked-in exam UI, not a simplified image-only panel. Its labels
  // contain only "选项 A" and their sibling images carry the actual long code.
  await quiz.setViewport({width:1366,height:768,deviceScaleFactor:1});
  await quiz.goto(`http://127.0.0.1:${server.address().port}/debug-exam`,{waitUntil:'networkidle0'});await quiz.bringToFront();
  await quiz.waitForFunction(()=>[...document.images].every(image=>image.complete));
  const lastSample=await quiz.evaluate(()=>{
    const panel=document.querySelector('#questionScroll');panel.scrollTop=panel.scrollHeight;
    const image=panel.querySelectorAll('img')[3],rect=image.getBoundingClientRect(),area=panel.getBoundingClientRect();
    const sample={left:Math.ceil(rect.x)+12,top:Math.floor(rect.bottom)-100,width:160,height:70};
    return {sample,outputTop:innerHeight+sample.top-area.y-panel.clientTop+panel.scrollTop-panel.clientHeight};
  });
  await new Promise(resolve=>setTimeout(resolve,100));
  const expectedLast=await sharp(await quiz.screenshot()).extract(lastSample.sample).png().toBuffer();
  await quiz.evaluate(()=>{document.querySelector('#questionScroll').scrollTop=180;});
  await new Promise(resolve=>setTimeout(resolve,100));
  const debugState=await quiz.evaluate(()=>{
    const panel=document.querySelector('#questionScroll');window.__debugScrolls=0;panel.addEventListener('scroll',()=>window.__debugScrolls++);
    return {top:panel.scrollTop,html:document.querySelector('#questionContent').innerHTML,height:panel.scrollHeight,viewport:panel.clientHeight};
  });
  const debugBefore=requests.length;
  const command=await worker.send('Runtime.evaluate',{expression:"globalThis.__capturePageCommand('capture-page')",awaitPromise:true,returnByValue:true});
  if(command.exceptionDetails)throw new Error('Page capture shortcut handler failed');
  await until(async()=>requests.length>debugBefore||await quiz.evaluate(()=>window.__debugScrolls>1),'debug exam begins scrolling');
  if(requests.length>debugBefore)throw new Error('Real debug exam sent option captions as a complete text question instead of capturing the code');
  await expandCompactFailure(session);await until(async()=>(await text()).includes('允许本次上传'),'real debug exam upload consent');
  const debugAfter=await quiz.evaluate(()=>({top:document.querySelector('#questionScroll').scrollTop,html:document.querySelector('#questionContent').innerHTML,scrolls:window.__debugScrolls}));
  if(debugAfter.top!==debugState.top||debugAfter.html!==debugState.html||debugAfter.scrolls<3||requests.length!==debugBefore)throw new Error('Real debug exam did not scroll, restore, or preserve upload consent');
  await click('允许本次上传');await until(async()=>(await text()).includes('答案 D'),'real debug exam answer');
  const debugImage=await reconstruct(requests.at(-1)),debugSize=await sharp(debugImage).metadata();
  if(debugSize.height!==768+debugState.height-debugState.viewport)throw new Error('Real debug exam lost offscreen question content');
  const actualLast=await sharp(debugImage).extract({...lastSample.sample,top:lastSample.outputTop}).png().toBuffer();
  if(!(await raw(actualLast)).equals(await raw(expectedLast)))throw new Error('Last code option differs from the native browser pixels');
  console.log(`Scroll smoke: actual debug-exam.html via capture-page shortcut, label/image siblings, ${debugSize.width}x${debugSize.height}, last code lines pixel-exact, consent and reading position preserved`);
  // The same UI's text options also live beside their labels. They must carry
  // the complete prompt and answer bodies, without a screenshot fallback.
  await quiz.reload({waitUntil:'networkidle0'});await quiz.select('#scenarioSelect','literature');
  const textBefore=requests.length;await trigger();await until(async()=>requests.length>textBefore,'real debug exam text question');
  const textPayload=JSON.stringify(requests[textBefore]);
  if(!textPayload.includes('下列对文学名著的表述')||!textPayload.includes('诸葛亮')||textPayload.includes('image_url'))throw new Error('Real debug exam text prompt/options were omitted or unnecessarily captured');
  await until(async()=>(await text()).includes('答案 D'),'real debug exam text answer');
  console.log('Scroll smoke: actual debug-exam.html text option bodies and full prompt sent without images');
  await quiz.setViewport({width:1000,height:700,deviceScaleFactor:1});
  // Cancellation must restore both the document and the inner panel, even
  // while a native screenshot is awaiting its rate-limit slot.
  for(const action of ['escape','switch-tab']){
    await quiz.goto(`http://127.0.0.1:${server.address().port}/panel`,{waitUntil:'networkidle0'});await quiz.bringToFront();
    await quiz.evaluate(()=>{scrollTo({top:250,behavior:'instant'});document.querySelector('#panel').scrollTo({top:320,behavior:'instant'})});
    await new Promise(resolve=>setTimeout(resolve,100));const before=requests.length;
    await trigger();await until(async()=>await quiz.evaluate(()=>document.querySelector('#panel').scrollTop!==320),'scroll starts before interruption');
    let other;
    if(action==='escape')await quiz.keyboard.press('Escape');else other=await browser.newPage();
    await until(async()=>await quiz.evaluate(()=>scrollY===250&&document.querySelector('#panel').scrollTop===320),'positions restored after interruption');
    if(other){await other.close();await quiz.bringToFront();}
    await new Promise(resolve=>setTimeout(resolve,300));
    if(requests.length!==before)throw new Error('Interrupted capture uploaded partial screenshots');
    if(action==='escape'&&await quiz.$('[data-jev-swot-root]'))throw new Error('Escape left an error popup after cancellation');
    console.log(`Scroll smoke: ${action}, restored document and panel positions, no partial upload`);
  }
  if(errors.length)throw new Error(`Uncaught page errors: ${JSON.stringify(errors)}`);
} finally {
  await browser?.close();if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
  await rm(root,{recursive:true,force:true});
}
