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
const root = await mkdtemp(join(tmpdir(),"jev-viewport-smoke-"));
const extension = join(root,"extension");
await cp(new URL("../dist/",import.meta.url),extension,{recursive:true});
const manifestPath = join(extension,"manifest.json");
const manifest = JSON.parse(await readFile(manifestPath,"utf8"));
// CDP cannot grant activeTab through a real browser keyboard gesture. Give
// this disposable test copy native capture permission; never change dist.
manifest.host_permissions = [...new Set([...manifest.host_permissions,...manifest.optional_host_permissions,"<all_urls>"])];
await writeFile(manifestPath,JSON.stringify(manifest));
let browser,server;
try {
  // In headed macOS Chrome, captureVisibleTab can clip an emulated viewport
  // to the physical window. Use headless Chrome for fixed-size pixel checks.
  browser = await puppeteer.launch({executablePath,headless:true,userDataDir:join(root,"profile"),enableExtensions:true,args:["--no-sandbox","--disable-dev-shm-usage","--disable-crash-reporter"]});
  await browser.installExtension(extension);
  const target = await browser.waitForTarget(target=>target.type()==="service_worker"&&target.url().includes("background.js"),{timeout:60000});
  const worker = await target.createCDPSession(), requests=[], reviews=[], heldReviews=[];
  let reviewMode="consistent", holdReview=false, wrongDraft=false, invalidAnswerOutputs=0, invalidReviewOutputs=0;
  const reply=async(event,data)=>worker.send("Fetch.fulfillRequest",{requestId:event.requestId,responseCode:200,responseHeaders:[{name:"content-type",value:"application/json"}],body:Buffer.from(JSON.stringify({choices:[{message:{content:JSON.stringify(data)}}]})).toString("base64")});
  const reviewReply=payload=>{
    const checked=consistentAnswerReview(payload);
    if(reviewMode==="conflict"||(reviewMode==="correct"&&checked.answerOptionLabels.includes("C")))return {verdict:"inconsistent",answerOptionLabels:["D"],reason:"Draft and explanation disagree with the question."};
    return checked;
  };
  await worker.send("Fetch.enable",{patterns:[{urlPattern:"https://api.openai.com/*",requestStage:"Request"}]});
  worker.on("Fetch.requestPaused",event=>{
    const payload=JSON.parse(event.request.postData);
    if(isAnswerReview(payload)){
      reviews.push(payload);
      if(invalidReviewOutputs>0){invalidReviewOutputs--;void reply(event,{verdict:"consistent",answerOptionLabels:["D"]});return;}
      if(reviewMode==="unavailable") {
        void worker.send("Fetch.fulfillRequest",{requestId:event.requestId,responseCode:503,body:Buffer.from("review temporarily unavailable").toString("base64")});
        return;
      }
      if(holdReview)heldReviews.push({event,payload});else void reply(event,reviewReply(payload));
      return;
    }
    requests.push(payload);
    const data=payload.response_format?.json_schema?.name==="direct_answer"
      ? {answerOptionIds:["option_4"],explanation:"元组不可变。",knowledgePoints:["Python 元组"],uncertainty:"Mocked model"}
      : payload.response_format?.json_schema?.name==="question"
      ? {questionType:"single",stem:"tp1=(1,2,3)，向元组添加4的方法是？",options:[{label:"A",text:"append"},{label:"B",text:"insert"},{label:"C",text:"extend"},{label:"D",text:"以上方法都不对"}],context:"",visualDependency:false,visualDependencyReason:"",ignoredText:"参考答案 D"}
      : {answerOptionLabels:["D"],explanation:"元组不可变。",knowledgePoints:["Python 元组"],uncertainty:"Mocked model"};
    if(wrongDraft&&!payload.messages.some(message=>message.role==="assistant"))Object.assign(data,{answerOptionIds:["option_3"],answerOptionLabels:["C"],explanation:"Contradictory draft must never be displayed."});
    if(invalidAnswerOutputs>0){invalidAnswerOutputs--;Object.assign(data,{explanation:undefined,knowledgePoints:"not an array"});}
    void reply(event,data);
  });
  const options=await browser.newPage();
  await options.goto(`chrome-extension://${new URL(target.url()).host}/options.html`);
  await options.evaluate(async()=>{
    await chrome.storage.local.set({settings:{llm:{baseUrl:"https://api.openai.com/v1",model:"smoke",vision:"supported",structuredOutput:"supported"},confirmVisionUpload:true,disabledHosts:[],useWebGpu:false,ocrThreshold:0.5},savedSecrets:{llmApiKey:"smoke-only"}});
    await chrome.storage.session.set({secrets:{llmApiKey:"smoke-only"}});
  });
  await options.waitForFunction(async()=>(await chrome.scripting.getRegisteredContentScripts()).some(script=>script.id==="jev-swot-content"));
  await options.reload({waitUntil:"networkidle0"});
  await options.waitForFunction(()=>document.querySelector('[name="reasoningEffort"]')?.value==="low");
  await options.select('[name="reasoningEffort"]',"none");
  await options.click('button[type="submit"]');
  await options.waitForFunction(async()=>(await chrome.storage.local.get("settings")).settings.llm.reasoningEffort==="none");
  await options.reload({waitUntil:"networkidle0"});
  await options.waitForFunction(()=>document.querySelector('[name="reasoningEffort"]')?.value==="none");
  await options.select('[name="reasoningEffort"]',"low");
  await options.click('button[type="submit"]');
  await options.waitForFunction(async()=>(await chrome.storage.local.get("settings")).settings.llm.reasoningEffort==="low");
  console.log("Settings smoke: thinking level defaults to low and persists after save/reload");
  const image=await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="560"><rect width="600" height="560" fill="white"/><rect width="600" height="16" fill="#00ff00"/><g font-size="24" font-family="monospace"><text x="20" y="60">tp1 = (1, 2, 3). Add 4 to tp1?</text><text x="30" y="150">A. append</text><text x="30" y="240">B. insert</text><text x="30" y="330">C. extend</text><text x="30" y="420">D. None of the above</text><text x="30" y="510">Reference answer: D</text></g><rect y="544" width="600" height="16" fill="#ff0000"/></svg>')).png().toBuffer();
  let imageFetches=0;
  const picture='<img src="/picture.png" style="width:600px;height:560px">';
  const words='<div>tp1 = (1, 2, 3). Add 4 to tp1?</div><div>A. append</div><div>B. insert</div><div>C. extend</div><div>D. None of the above</div>';
  server=createServer((request,response)=>{
    if(request.url==="/picture.png"){imageFetches++;response.setHeader("content-type","image/png");response.end(image);return;}
    response.setHeader("content-type","text/html; charset=utf-8");
    if(request.url==="/frame-content"){response.end(`<body style="margin:0">${picture}</body>`);return;}
    const route=request.url.slice(1);
    if(route==="dom-many"){
      const question=index=>`<section class="question"><h2>Text question ${index}: which code is correct?</h2><label><input type="radio" name="q${index}">A. append</label><label><input type="radio" name="q${index}">B. insert</label><label><input type="radio" name="q${index}">C. extend</label><label><input type="radio" name="q${index}">D. None of the above</label></section>`;
      response.end(`<!doctype html><html><body style="margin:0">${question(1)}${question(2)}</body></html>`);return;
    }
    if(route==="mixed"||route==="mixed-css"){
      const question=index=>`<section class="question"><h2>Text question ${index}</h2>${["append","insert","extend","None of the above"].map((word,i)=>`<label><input type="radio" name="q${index}">${"ABCD"[i]}. ${word}</label>`).join("")}</section>`;
      response.end(`<!doctype html><style>body{margin:0}section{padding:12px;width:760px;box-sizing:border-box;background:white}h2{margin:0;font:20px/24px sans-serif}label{display:block;line-height:24px}img{display:block}</style>${question(1)}${question(2)}${question(3)}<section class="question" id="mixed-image"><h2>Image question</h2>${route==="mixed-css"?'<label><input type="radio">A. append</label><label><input type="radio">B. insert</label><label><input type="radio">C. extend</label><label><input type="radio">D. None of the above<div style="width:600px;height:440px;background-image:url(/picture.png);background-size:600px 440px"></div></label>':picture}</section>${question(5)}<div style="height:800px"></div>`);return;
    }
    if(["dom","dom-custom","dom-decorated","incomplete"].includes(route)){
      const html=`<!doctype html><html><body style="margin:0"><section class="question"><h2>tp1 = (1, 2, 3). Add 4 to tp1?</h2><label><input type="radio" name="q">A. append</label><label><input type="radio" name="q">B. insert</label><label><input type="radio" name="q">C. extend</label><label><input type="radio" name="q">D. ${route!=="incomplete"?'None of the above':''}</label></section></body></html>`;
      const decorated=html.replace('</section>','<div data-ad style="background-image:url(/picture.png);width:400px;height:140px"></div><iframe style="display:none;width:400px;height:200px"></iframe><iframe style="width:1px;height:1px"></iframe></section>').replace('</head>','</head>');
      response.end(route==='dom-custom'?html.replace(/<input[^>]*>/g,''):route==='dom-decorated'?'<style>label{display:block;height:100px;background-image:url(/picture.png);background-size:16px 16px;background-repeat:no-repeat;padding-left:24px}</style>'+decorated:html);return;
    }

    const content=route==="background"?'<div style="width:600px;height:560px;background:url(/picture.png) no-repeat"></div>'
      :route==="canvas"?'<canvas id="pixels" width="600" height="560"></canvas><script>const image=new Image;image.src="/picture.png";image.onload=()=>document.querySelector("canvas").getContext("2d").drawImage(image,0,0)</script>'
      :route==="frame"?`<iframe style="border:0;width:620px;height:580px" src="http://localhost:${server.address().port}/frame-content"></iframe>`
      :route==="shadow"?`<closed-quiz></closed-quiz><script>document.querySelector('closed-quiz').attachShadow({mode:'closed'}).innerHTML=${JSON.stringify(picture)}</script>`
      :route==="plain"?`<div style="background:white;padding:20px;font:26px/3 monospace">${words}</div>`
      :route==="long"?'<img src="/picture.png" style="width:600px;height:1800px">':picture;
    response.end(`<!doctype html><html><head><style>body{margin:0;background:#ddeeff}.unrelated{height:1600px}article{font:24px sans-serif}.screen{position:fixed;inset:20px;background:#111;display:flex;justify-content:center;align-items:flex-start;overflow:hidden;z-index:1000;padding:20px;box-sizing:border-box}</style></head><body>
      <article class="question unrelated">An unrelated underlying question<label>A. Ignore</label><label>B. Ignore</label><img src="/picture.png"><img src="/picture.png"></article>
      <div class="screen">${content}</div><script>window.__scrollEvents=0;addEventListener('scroll',()=>window.__scrollEvents++,true)</script></body></html>`);
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const quiz=await browser.newPage();
  const session=await quiz.createCDPSession();
  const tree=async()=>(await session.send("Accessibility.getFullAXTree")).nodes;
  const text=async()=>(await tree()).map(node=>node.name?.value??"").join(" ");
  const click=async(name)=>{
    const button=(await tree()).find(node=>["button","checkbox"].includes(node.role?.value)&&node.name?.value===name);
    if(!button?.backendDOMNodeId)throw new Error(`Missing control ${name}: ${await text()}`);
    const {object}=await session.send("DOM.resolveNode",{backendNodeId:button.backendDOMNodeId});
    await session.send("Runtime.callFunctionOn",{objectId:object.objectId,functionDeclaration:"function(){this.click()}",returnByValue:true});
  };
  const until=async(predicate,label)=>{
    const deadline=Date.now()+45000;
    while(!await predicate()){
      if(Date.now()>deadline)throw new Error(`Timed out ${label}: ${await text()}`);
      await new Promise(resolve=>setTimeout(resolve,75));
    }
  };
  const trigger=async()=>quiz.evaluate(()=>document.body.dispatchEvent(new MouseEvent("dblclick",{bubbles:true,altKey:true})));
  const normalized=async(bytes)=>sharp(bytes).removeAlpha().raw().toBuffer({resolveWithObject:true});
  for(const route of ["viewer","background","canvas","frame","shadow","plain"]){
    await quiz.setViewport({width:1000,height:700,deviceScaleFactor:route==="plain"?2:1});
    await quiz.goto(`http://127.0.0.1:${server.address().port}/${route}`,{waitUntil:"networkidle0"});
    await quiz.bringToFront();await quiz.evaluate(()=>scrollTo(0,150));
    await new Promise(resolve=>setTimeout(resolve,100));
    const reference=await options.evaluate(()=>chrome.tabs.captureVisibleTab({format:"png"}));
    const expected=await normalized(Buffer.from(reference.split(',')[1],"base64"));
    const before=requests.length,fetches=imageFetches,tabs=(await browser.pages()).length;
    await quiz.evaluate(()=>{window.__scrollEvents=0;window.__bodyBefore=document.body.innerHTML});
    await trigger();
    await expandCompactFailure(session);await until(async()=>(await text()).includes("允许本次上传"),"screenshot upload consent");
    if(await quiz.$('[data-jev-swot-root="page-results"]')||(await text()).includes("开始整页分析"))throw new Error("Legacy DOM scan/confirmation still present");
    if(requests.length!==before)throw new Error("Screenshot uploaded before consent");
    // Change displayed pixels after capture. Consent must submit the captured
    // view, rather than recapturing the consent panel or a different question.
    if(route==="viewer")await quiz.evaluate(()=>document.querySelector('.screen').style.background='#223344');
    await click("允许本次上传");
    await until(async()=>(await text()).includes("答案 D"),"screenshot answer");
    if(requests.length!==before+1)throw new Error("Whole-page recognition submitted extra DOM questions");
    const parts=requests.at(-1).messages[1].content.filter(part=>part.type==="image_url");
    // Reassemble overlapping vision tiles to compare every browser pixel.
    const crops=[];let width=0,height=0;
    const content=requests.at(-1).messages[1].content;
    for(let index=0;index<content.length;index++)if(content[index].type==="image_url"){
      const bytes=Buffer.from(content[index].image_url.url.split(',')[1],"base64");
      const size=await sharp(bytes).metadata();
      const bounds=content[index-1].text?.includes("原图区域 ")?JSON.parse(content[index-1].text.split("原图区域 ")[1]):{x:0,y:0,width:size.width,height:size.height};
      width=Math.max(width,bounds.x+bounds.width);height=Math.max(height,bounds.y+bounds.height);
      crops.push({input:Buffer.from(content[index].image_url.url.split(',')[1],"base64"),left:bounds.x,top:bounds.y});
    }
    const actual=await normalized(await sharp({create:{width,height,channels:3,background:'white'}}).composite(crops).png().toBuffer());
    if(width!==expected.info.width||height!==expected.info.height||!actual.data.equals(expected.data))throw new Error(`Model did not receive the actual browser view for ${route} (${width}x${height})`);
    await click("查看详情");
    await until(async()=>requests.length===before+2&&(await text()).includes("元组不可变"),"same screenshot answer and explanation/details");
    const detailParts=requests.at(-1).messages[1].content.filter(part=>part.type==="image_url");
    if(JSON.stringify(parts)!==JSON.stringify(detailParts))throw new Error("Details did not reuse the captured screenshot");
    const state=await quiz.evaluate(()=>({y:scrollY,events:window.__scrollEvents,body:window.__bodyBefore===document.body.innerHTML}));
    if(state.y!==150||state.events!==0||(route!=="viewer"&&!state.body)||imageFetches!==fetches||(await browser.pages()).length!==tabs)throw new Error(`Recognition changed page or fetched original images: ${JSON.stringify(state)}`);
    if(!requests[before].messages[0].content.includes("正确答案"))throw new Error("Existing answers were not excluded by the vision prompt");
    console.log(`Viewport smoke: ${route}, exact browser pixels ${width}x${height}, screenshot consent/details, no DOM scan/original fetch/scroll/new tabs`);
  }

  await quiz.goto(`http://127.0.0.1:${server.address().port}/dom`,{waitUntil:"networkidle0"});await quiz.bringToFront();
  const domBefore=requests.length;
  const bodyBefore=await quiz.evaluate(()=>document.body.innerHTML);
  await trigger();
  await until(async()=>(await text()).includes("答案 D"),"complete DOM answer without screenshot");
  if(requests.length!==domBefore+1)throw new Error("Complete DOM question used screenshot recognition");
  if((await text()).includes("允许本次上传")||(await text()).includes("开始整页分析"))throw new Error("Complete text question required confirmation");
  const domRequest=requests.at(-1);
  if(domRequest.messages.some(message=>Array.isArray(message.content)&&message.content.some(part=>part.type==="image_url"))||!JSON.stringify(domRequest).includes("None of the above"))throw new Error("Complete DOM model request did not contain text options only");
  if(await quiz.evaluate(()=>document.body.innerHTML)!==bodyBefore)throw new Error("DOM recognition changed the page");
  await click("查看详情");
  await until(async()=>(await text()).includes("元组不可变"),"DOM answer and explanation");
  if(requests.length!==domBefore+1)throw new Error("DOM explanation unnecessarily requested image details");
  console.log("Hybrid smoke: complete text question uses DOM text only, zero screenshots/uploads/confirmations, answer and explanation available");
  await quiz.goto(`http://127.0.0.1:${server.address().port}/dom-custom`,{waitUntil:"networkidle0"});await quiz.bringToFront();
  const customBefore=requests.length;await trigger();
  await until(async()=>(await text()).includes("答案 D"),"complete text without native controls");
  if(requests.length!==customBefore+1||(await text()).includes("允许本次上传"))throw new Error("Custom text options required screenshot recognition");
  console.log("Hybrid smoke: complete custom DOM options without native controls use ordinary text model, zero screenshots");
  await quiz.goto(`http://127.0.0.1:${server.address().port}/dom-decorated`,{waitUntil:"networkidle0"});await quiz.bringToFront();
  const decoratedBefore=requests.length;await trigger();
  await until(async()=>(await text()).includes("答案 D"),"decorative backgrounds stay text-only");
  if(requests.length!==decoratedBefore+1||Array.isArray(requests.at(-1).messages[1].content))throw new Error("Custom CSS radios, ads or hidden/tracking frames triggered screenshot recognition");
  console.log("Decorative paint: custom radio backgrounds, ads, hidden/tracking frames use one text request and zero image uploads");
  await quiz.goto(`http://127.0.0.1:${server.address().port}/dom-many`,{waitUntil:"networkidle0"});await quiz.bringToFront();
  const manyBefore=requests.length;await trigger();
  await until(async()=>(await text()).includes("已处理 2 / 2 题"),"multiple text questions auto-start");
  if(requests.length!==manyBefore+2||(await text()).includes("开始整页分析"))throw new Error("Multiple text questions were flattened, captured, or required start confirmation");
  console.log("Hybrid smoke: multiple complete text questions analyzed separately, automatic start, zero screenshots");
  for (const mixedRoute of ["mixed","mixed-css"]) {
  await quiz.goto(`http://127.0.0.1:${server.address().port}/${mixedRoute}`,{waitUntil:"networkidle0"});await quiz.bringToFront();
  await quiz.evaluate(()=>scrollTo(0,80));
  const mixedBefore=requests.length, mixedFetches=imageFetches;
  await trigger();
  await until(async()=>(await text()).includes("已处理 5 / 5 题")&&(await text()).includes("允许本次上传"),"mixed page completes text rows without image consent");
  if(requests.length!==mixedBefore+4||requests.slice(mixedBefore).some(payload=>Array.isArray(payload.messages[1].content)))throw new Error("Mixed page captured a text question or flattened the batch");
  if(await quiz.evaluate(()=>scrollY)!==80)throw new Error("Mixed capture did not restore the original position");
  await click("允许本次上传");
  await until(async()=>requests.length===mixedBefore+5&&!(await text()).includes("允许本次上传"),"mixed image retry");
  const mixedImage=requests.at(-1).messages[1].content.find(part=>part.type==="image_url").image_url.url;
  const referenceRect=await quiz.evaluate(()=>{
    document.querySelector('[data-jev-swot-root="page-results"]').style.display="none";
    const target=document.querySelector("#mixed-image");scrollTo(0,target.getBoundingClientRect().y+scrollY-8);
    const r=target.getBoundingClientRect();
    return {x:r.x,y:r.y,width:r.width,height:r.height,viewportWidth:innerWidth};
  });
  // Wait for the overlay removal and scroll to be painted before taking the
  // independent native reference (the production capture also waits for paint).
  await quiz.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  const mixedReference=await options.evaluate(()=>chrome.tabs.captureVisibleTab({format:"png"}));
  const referenceBytes=Buffer.from(mixedReference.split(',')[1],"base64");
  // Native capture can differ from CDP's emulated devicePixelRatio. Derive
  // the actual screenshot scale exactly as the stitching implementation does.
  const referenceScale=(await sharp(referenceBytes).metadata()).width/referenceRect.viewportWidth;
  const nativeRect={left:Math.round(referenceRect.x*referenceScale),top:Math.round(referenceRect.y*referenceScale),width:Math.round(referenceRect.width*referenceScale),height:Math.round(referenceRect.height*referenceScale)};
  const referencePixels=await normalized(await sharp(referenceBytes).extract(nativeRect).png().toBuffer());
  const mixedPixels=await normalized(Buffer.from(mixedImage.split(',')[1],"base64"));
  if(!mixedPixels.data.equals(referencePixels.data)) {
    await writeFile('/tmp/jev-mixed-actual.png',Buffer.from(mixedImage.split(',')[1],"base64"));
    await writeFile('/tmp/jev-mixed-reference.png',await sharp(referenceBytes).extract(nativeRect).png().toBuffer());
    throw new Error(`Mixed question image differs from its native browser pixels: ${mixedRoute}; diagnostics /tmp/jev-mixed-{actual,reference}.png`);
  }
  await quiz.evaluate(()=>{scrollTo(0,80);document.querySelector('[data-jev-swot-root="page-results"]').style.display="";});
  if(imageFetches!==mixedFetches)throw new Error("Mixed flow refetched an original image URL");
  console.log(`Mixed page ${mixedRoute}: 3 text + 1 image + 1 offscreen text, four text requests, one consented image, exact cropped browser pixels, original position restored`);
  }
  await quiz.goto(`http://127.0.0.1:${server.address().port}/incomplete`,{waitUntil:"networkidle0"});await quiz.bringToFront();
  const incompleteBefore=requests.length;
  const incompleteReference=await options.evaluate(()=>chrome.tabs.captureVisibleTab({format:"png"}));
  const expectedIncomplete=await normalized(Buffer.from(incompleteReference.split(',')[1],"base64"));
  await trigger();
  await expandCompactFailure(session);await until(async()=>(await text()).includes("允许本次上传"),"incomplete DOM falls back to screenshot");
  await click("允许本次上传");
  await until(async()=>(await text()).includes("答案 D"),"incomplete DOM screenshot answer");
  const incompleteImages=requests.at(-1).messages[1].content.filter(part=>part.type==="image_url");
  if(requests.length!==incompleteBefore+1||incompleteImages.length!==1)throw new Error("Incomplete DOM did not use screenshot recognition");
  const actualIncomplete=await normalized(Buffer.from(incompleteImages[0].image_url.url.split(',')[1],"base64"));
  if(!actualIncomplete.data.equals(expectedIncomplete.data))throw new Error("Incomplete DOM did not use the original current-view screenshot");
  console.log("Hybrid smoke: incomplete DOM options automatically fall back to the current visible screenshot");
  // The first contradictory draft must remain invisible while review is held.
  // Both DOM and native screenshots must reconsider the selected answer.
  for(const route of ["dom","incomplete"]){
    await quiz.goto(`http://127.0.0.1:${server.address().port}/${route}`,{waitUntil:"networkidle0"});await quiz.bringToFront();
    wrongDraft=true;reviewMode="correct";holdReview=true;
    const before=requests.length,reviewBefore=reviews.length;
    await trigger();
    if(route==="incomplete"){await expandCompactFailure(session);await until(async()=>(await text()).includes("允许本次上传"),"consent before consistency review");await click("允许本次上传");}
    await until(async()=>heldReviews.length===1,"independent review pending");
    const pending=await text();
    if(pending.includes("答案 C")||pending.includes("答案 D")||pending.includes("Contradictory draft"))throw new Error("Unchecked draft became visible before review finished");
    holdReview=false;
    const held=heldReviews.shift();await reply(held.event,reviewReply(held.payload));
    await until(async()=>(await text()).includes("答案 D"),"reconsidered answer");
    if(requests.length!==before+2||reviews.length!==reviewBefore+2)throw new Error("Reconsideration was skipped or not independently checked");
    if(route==="incomplete"){
      const imageParts=payload=>payload.messages[1].content.filter(part=>part.type==="image_url");
      const source=JSON.stringify(imageParts(requests[before]));
      for(const payload of [requests[before+1],...reviews.slice(reviewBefore)])if(JSON.stringify(imageParts(payload))!==source)throw new Error("Review did not reuse the authorized screenshot");
    }
    console.log(`Consistency smoke: ${route}, draft withheld, answer changed C to D, second review passed, original input reused`);
  }
  await quiz.goto(`http://127.0.0.1:${server.address().port}/incomplete`,{waitUntil:"networkidle0"});await quiz.bringToFront();
  reviewMode="conflict";wrongDraft=false;
  const failedBefore=requests.length,failedReviews=reviews.length;
  await trigger();await expandCompactFailure(session);await until(async()=>(await text()).includes("允许本次上传"),"unresolved review consent");await click("允许本次上传");
  await expandCompactFailure(session);await until(async()=>(await text()).includes("需复核"),"unresolved consistency");
  if(requests.length!==failedBefore+4||reviews.length!==failedReviews+4||(await text()).includes("答案 D"))throw new Error("Unresolved vision answer escaped through OCR or became visible");
  await click("×");
  if(await quiz.$('[data-jev-swot-root]'))throw new Error("Review failure could not be dismissed");
  console.log("Consistency smoke: unresolved vision contradiction shows review required, no OCR bypass, close works");
  reviewMode="consistent";wrongDraft=false;
  for(const phase of ["answer","review"]){
    await quiz.goto(`http://127.0.0.1:${server.address().port}/dom`,{waitUntil:"networkidle0"});await quiz.bringToFront();
    invalidAnswerOutputs=phase==="answer"?3:0;invalidReviewOutputs=phase==="review"?2:0;
    const before=requests.length,reviewBefore=reviews.length;
    await trigger();await until(async()=>(await text()).includes("答案 D"),`${phase} validation recovery`);
    if(requests.length!==before+(phase==="answer"?4:1)||reviews.length!==reviewBefore+(phase==="review"?3:1))throw new Error("Validation retry count was not bounded");
    const retried=phase==="answer"?requests.slice(before+1):reviews.slice(reviewBefore+1);
    for(const payload of retried){const feedback=JSON.parse(payload.messages.at(-1).content);if(!feedback.validationErrors?.length||feedback.maxRetries!==3)throw new Error("Validation feedback omitted concrete errors or retry limit");}
    console.log(`Validation loop smoke: ${phase} output corrected, bounded retries, concrete error feedback, answer released only after review`);
  }
  await quiz.goto(`http://127.0.0.1:${server.address().port}/incomplete`,{waitUntil:"networkidle0"});await quiz.bringToFront();
  invalidAnswerOutputs=4;
  const exhaustedBefore=requests.length,exhaustedReviews=reviews.length;
  await trigger();await expandCompactFailure(session);await click("允许本次上传");
  await expandCompactFailure(session);await until(async()=>(await text()).includes("已重试 3 次"),"validation exhaustion details");
  if(requests.length!==exhaustedBefore+4||reviews.length!==exhaustedReviews)throw new Error("Invalid output exhausted its budget but started another answer/review/OCR task");
  const retryImages=payload=>JSON.stringify(payload.messages[1].content.filter(part=>part.type==="image_url"));
  const originalImages=retryImages(requests[exhaustedBefore]);
  if(requests.slice(exhaustedBefore).some(payload=>retryImages(payload)!==originalImages))throw new Error("Validation retry did not reuse the authorized pixels");
  console.log("Validation loop smoke: initial output plus three retries, final error stays compact, same authorized images reused, no OCR bypass");
  await quiz.goto(`http://127.0.0.1:${server.address().port}/dom`,{waitUntil:"networkidle0"});await quiz.bringToFront();
  reviewMode="correct";wrongDraft=true;holdReview=true;
  const cancelBefore=requests.length;
  await trigger();await until(async()=>heldReviews.length===1,"cancellable review pending");
  await click("取消识别");
  const cancelled=heldReviews.shift();await reply(cancelled.event,reviewReply(cancelled.payload)).catch(()=>undefined);
  await new Promise(resolve=>setTimeout(resolve,150));
  if(requests.length!==cancelBefore+1||await quiz.$('[data-jev-swot-root]'))throw new Error("Cancellation during review left UI or started reconsideration");
  reviewMode="consistent";wrongDraft=false;holdReview=false;
  console.log("Consistency smoke: cancellation during review removes progress and prevents reconsideration");
  for(const route of ["dom","incomplete"]){
    await quiz.goto(`http://127.0.0.1:${server.address().port}/${route}`,{waitUntil:"networkidle0"});await quiz.bringToFront();
    reviewMode="unavailable";
    const before=requests.length,reviewBefore=reviews.length;
    await trigger();
    if(route==="incomplete"){await expandCompactFailure(session);await until(async()=>(await text()).includes("允许本次上传"),"review-outage consent");await click("允许本次上传");}
    await until(async()=>(await text()).includes("未完成复核"),"marked reference after review outage");
    if(!(await text()).includes("参考答案 D")||(await text()).includes("重新判断"))throw new Error("Review outage hid the reference or opened the correction editor");
    if(requests.length!==before+1||reviews.length!==reviewBefore+1)throw new Error("Review outage unnecessarily retried/reconsidered");
    for(const payload of [requests.at(-1),reviews.at(-1)])if(payload.reasoning_effort!=="low")throw new Error("Thinking level was not used for answer and review");
    await click("查看详情");
    await until(async()=>(await text()).includes("复核暂未完成"),"review warning survives detail extraction");
    console.log(`Consistency smoke: ${route}, review unavailable, marked reference visible, no editor or reconsideration, thinking level low, warning retained in details`);
  }
  reviewMode="consistent";
  const origin=`http://127.0.0.1:${server.address().port}`;
  await quiz.goto(`${origin}/viewer`,{waitUntil:"networkidle0"});await trigger();
  await expandCompactFailure(session);await until(async()=>(await text()).includes("允许本次上传"),"remember site consent");
  await click("当前网站后续都允许");await click("允许本次上传");
  await until(async()=>(await text()).includes("答案 D"),"remembered site answer");
  const grants=await options.evaluate(async()=>(await chrome.storage.local.get("visionUploadOrigins")).visionUploadOrigins);
  if(grants?.join(',')!==origin)throw new Error("Website grant was not persisted");
  await quiz.reload({waitUntil:"networkidle0"});await trigger();
  await until(async()=>(await text()).includes("答案 D"),"direct screenshot answer on authorized site");
  if((await text()).includes("允许本次上传"))throw new Error("Authorized website was prompted again");
  await quiz.goto(`http://localhost:${server.address().port}/viewer`,{waitUntil:"networkidle0"});await trigger();
  await expandCompactFailure(session);await until(async()=>(await text()).includes("允许本次上传"),"other website still requires consent");
  await options.evaluate(async origin=>chrome.runtime.sendMessage({type:"REVOKE_VISION_SITE",origin}),origin);
  const revoked=await options.evaluate(async()=>(await chrome.storage.local.get("visionUploadOrigins")).visionUploadOrigins);
  if(revoked?.length)throw new Error("Website consent was not revoked");
  console.log("Viewport smoke: site consent persists, later recognition starts directly, origin isolation and revocation verified");
  if(process.argv.includes("--recovery")){
    const before=requests.length;
    await click("仅本地 OCR（不上传截图）");
    await until(async()=>(await text()).includes("答案 D")||(await text()).includes("校正"),"local OCR fallback");
    if(requests.slice(before).some(payload=>payload.messages[1].content instanceof Array&&payload.messages[1].content.some(part=>part.type==="image_url")))throw new Error("Local-only choice uploaded screenshot");
    console.log("Viewport smoke: local-only OCR uses captured pixels without image upload");
  }
} finally {
  await browser?.close();
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
  await rm(root,{recursive:true,force:true});
}
