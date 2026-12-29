// The "Kits & Materials" page (library-items.js): list, search, add, edit, archive, stock and history. Everything is
// stubbed: the PIN service, Firebase and an in-memory school database that follows backend migration 015 (on_hand and
// upsert refused, unique names, no stock below 0, archived items, history rows, 1,000 rows per request). Made-up data only.
// supabase-js comes from the CDN, or from SUPABASE_JS=<path to dist/umd/supabase.js> to run offline.
// ITEMS_SCREENSHOTS=<folder> also saves items-*.png there.
// Run from the repository root: node test/library_items_browser.cjs (Playwright installed or PLAYWRIGHT_MODULE set).
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const SITE='https://library.test',PROJECT='https://stub.supabase.co',SCHOOL='school-1',MAX_ROWS=1000,SHOTS=process.env.ITEMS_SCREENSHOTS;
const b64=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
const ANON=`${b64({alg:'HS256',typ:'JWT'})}.${b64({role:'anon',iss:'supabase'})}.sig`;
const FIREBASE=`window.firebase={apps:[],initializeApp(){this.apps.push(1);},auth:Object.assign(()=>({onAuthStateChanged(cb){window.__google=cb;setTimeout(()=>cb(null));},
 signInWithPopup:async()=>{},signOut:async()=>{window.__google(null);}}),{GoogleAuthProvider:function(){}})};`;
const users={'admin@test.local':['library','admin'],'librarian@test.local':['library','librarian']};
let currentUser=null;
class PgError extends Error{constructor(code,message,status=400){super(message);this.code=code;this.status=status;}}

// ---------- The school database, following migration 015 ----------
const db={library_items:[],library_item_moves:[]};
let clock=Date.UTC(2026,11,1,9),installed=true,denied=false;
const tick=()=>new Date(clock+=60000).toISOString();
const same=(a,b)=>a.kind===b.kind&&a.name.trim().toLowerCase()===b.name.trim().toLowerCase();
const WRITABLE=['kind','name','unit','class_level','subject','contents','returnable','status'];
function checkItem(item,id){
 if(!['kit','material'].includes(item.kind)||!item.name||!item.name.trim()||item.name.length>200||!item.unit.trim()||item.unit.length>30||(item.contents||'').length>2000)throw new PgError('23514','violates check constraint');
 if(db.library_items.some(x=>x.id!==id&&same(x,item)))throw new PgError('23505','duplicate key value violates unique constraint "library_items_name"',409);
}
function allowed(row,columns){const bad=Object.keys(row).find(k=>!columns.includes(k));if(bad)throw new PgError('42501','permission denied for table library_items',403);}
function addItem(row){
 const item={id:crypto.randomUUID(),unit:'piece',class_level:null,subject:null,contents:null,returnable:true,on_hand:0,status:'active',...row};
 checkItem(item,item.id);db.library_items.push(item);return item;
}
function changeStock({p_item,p_mode,p_qty,p_note}){
 if(!['add','remove','set'].includes(p_mode))throw new PgError('22023','Choose add, remove or set.');
 if(!Number.isInteger(p_qty)||p_qty<(p_mode==='set'?0:1)||p_qty>100000)throw new PgError('22023','Enter 1 or more.');
 const note=(p_note||'').trim()||null;if(note&&note.length>300)throw new PgError('22023','Keep the note to 300 characters or less.');
 const item=db.library_items.find(x=>x.id===p_item);if(!item)throw new PgError('P0001','Item not found.');
 if(item.status!=='active')throw new PgError('P0001','This item is archived. Make it active again to change its stock.');
 const next=p_mode==='add'?item.on_hand+p_qty:p_mode==='remove'?item.on_hand-p_qty:p_qty;
 if(next<0)throw new PgError('P0001',`Only ${item.on_hand} in stock. You cannot remove ${p_qty}.`);
 if(next>100000)throw new PgError('P0001',`There are ${item.on_hand} in stock and the most is 100000. You cannot add ${p_qty}.`);
 if(next!==item.on_hand){
  addMove(item,next-item.on_hand,{add:'stock_in',remove:'damaged',set:'correction'}[p_mode],note);
 }
 return {id:item.id,on_hand:next};
}
function addMove(item,delta,reason,note=null){
 item.on_hand+=delta;db.library_item_moves.push({id:crypto.randomUUID(),school_id:SCHOOL,item_id:item.id,delta,on_hand_after:item.on_hand,reason,note,actor_id:'secret-actor',student_id:null,loan_id:null,created_at:tick()});
}
const log=[];
function rest(method,url,body,headers){
 const table=url.pathname.replace('/rest/v1/','');log.push({method,table,body,range:[url.searchParams.get('offset'),url.searchParams.get('limit')],order:url.searchParams.get('order'),select:url.searchParams.get('select')});
 if(table==='rpc/ledger_school_id')return SCHOOL;
 if(table==='rpc/library_count_students')return 0;
 if(table==='app_access'){const [app,role]=users[currentUser.email];return [{app_name:app,app_role:role,is_active:true,school_id:SCHOOL}];}
 if(['library_books','library_copies','library_loans','library_reservations'].includes(table))return [];
 if(table==='rpc/library_change_item_stock'){
  if(!installed)throw new PgError('PGRST202','Could not find the function public.library_change_item_stock in the schema cache',404);
  return changeStock(body);
 }
 if(!(table in db)||!installed)throw new PgError('PGRST205',`Could not find the table 'public.${table}' in the schema cache`,404);
 if(denied)throw new PgError('42501','permission denied for table '+table,403);
 const filters=[...url.searchParams].filter(([k])=>!['select','order','limit','offset','columns','on_conflict'].includes(k));
 const match=row=>filters.every(([k,v])=>{assert.ok(v.startsWith('eq.'),'filter '+k+'='+v);return String(row[k])===v.slice(3);});
 const cols=(url.searchParams.get('select')||'*').split(',');
 const pick=row=>Object.fromEntries(cols.map(c=>{assert.ok(c in row,'column '+c);return [c,row[c]];}));
 if(method==='GET'){
  const order=(url.searchParams.get('order')||'').split(',').filter(Boolean).map(o=>o.split('.'));
  const rows=db[table].filter(match).sort((a,b)=>{for(const [c,dir] of order){if(a[c]!==b[c])return (a[c]<b[c]?-1:1)*(dir==='desc'?-1:1);}return 0;});
  const from=Number(url.searchParams.get('offset')||0);
  return rows.slice(from,from+Math.min(MAX_ROWS,Number(url.searchParams.get('limit')||MAX_ROWS))).map(pick);
 }
 if(table!=='library_items')throw new PgError('42501','permission denied for table '+table,403);
 if(method==='POST'){
  if(/resolution=/.test(headers.prefer||'')||url.searchParams.has('on_conflict'))throw new PgError('42501','permission denied for table library_items',403);
  assert.ok(!Array.isArray(body));allowed(body,['school_id',...WRITABLE]);
  if(body.school_id!==SCHOOL)throw new PgError('42501','new row violates row-level security policy',403);
  return [pick(addItem(body))];
 }
 if(method==='PATCH'){
  allowed(body,WRITABLE);const rows=db.library_items.filter(match);
  rows.forEach(r=>{checkItem({...r,...body},r.id);Object.assign(r,body);});return rows.map(pick);
 }
 throw new PgError('42501','permission denied for table library_items',403); // no delete
}
const HTML='<img src=x onerror="window.__xss=1"><b>Bold</b> & "quoted"';
const make=(kind,name,on_hand,more={})=>addItem({kind,name,on_hand,...more});
const cardboard=make('material','Cardboard sheets',0,{unit:'sheet',returnable:false,class_level:'6',subject:'Craft'});
const optics=make('kit','Light and lenses kit',3,{class_level:'8',subject:'Physics',contents:'2 lenses, 1 prism, 1 torch'});
make('kit','Circuit kit 10',4,{class_level:'7',subject:'Physics'});make('kit','Circuit kit 2',6,{class_level:'7',subject:'Physics'});
const scissors=make('material','Scissors',0,{unit:'pair'});
make('material','Old globe',2,{status:'archived'});
const evil=make('kit',HTML,1,{unit:'<i>u</i>',class_level:'<i>c</i>',subject:'<i>s</i>',contents:HTML});
addMove(scissors,20,'stock_in','New box');addMove(scissors,-2,'damaged','Broken');addMove(scissors,-3,'correction');addMove(scissors,-1,'issue');addMove(scissors,1,'return');

(async()=>{
 const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE}:{})});
 let passed=0;const ok=(cond,msg)=>{assert.ok(cond,msg);passed++;console.log('ok -',msg);};
 try{
  const ctx=await browser.newContext({viewport:{width:1280,height:900}});
  const page=await ctx.newPage(),errors=[],dialogs=[];page.on('pageerror',e=>errors.push(e.message));
  let accept=true;page.on('dialog',d=>{dialogs.push(d.message());return accept?d.accept():d.dismiss();});
  // hook(method, table, run): a test can hold back, lose or change one answer. run() is the database's own work.
  let hook=null;
  await page.route('**/*',async route=>{
   const request=route.request(),url=new URL(request.url());let body={};try{body=request.postDataJSON()||{};}catch{}
   if(url.hostname==='expressjs-api-intranet-nameserver.onrender.com')return route.fulfill({json:{success:true,name:'Test School',config:{url:PROJECT,anonKey:ANON}}});
   if(url.origin===PROJECT){
    const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'GET,POST,PATCH,DELETE,OPTIONS','Access-Control-Expose-Headers':'*'};
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
    if(url.pathname==='/auth/v1/token'){
     currentUser={email:body.email,id:'u-'+body.email.split('@')[0]};const exp=Math.floor(Date.now()/1000)+3600;
     return route.fulfill({headers,json:{access_token:`${b64({alg:'HS256',typ:'JWT'})}.${b64({sub:currentUser.id,role:'authenticated',exp})}.sig`,token_type:'bearer',expires_in:3600,expires_at:exp,refresh_token:'r',user:{id:currentUser.id,email:currentUser.email,user_metadata:{}}}});
    }
    if(url.pathname==='/auth/v1/user')return route.fulfill({headers,json:{id:currentUser.id,email:currentUser.email,user_metadata:{}}});
    if(url.pathname==='/auth/v1/logout')return route.fulfill({status:204,headers});
    const run=()=>rest(request.method(),url,body,request.headers());
    try{
     const out=hook?await hook(request.method(),url.pathname.replace('/rest/v1/',''),run):run();
     if(out==='lost')return route.abort('connectionreset');
     if((request.headers()['accept']||'').includes('vnd.pgrst.object')&&Array.isArray(out)){
      if(out.length!==1)return route.fulfill({status:406,headers,json:{code:'PGRST116',message:'Cannot coerce the result to a single JSON object'}});
      return route.fulfill({headers,json:out[0]});
     }
     return route.fulfill({headers,json:out});
    }catch(e){return route.fulfill({status:e.status||500,headers,json:{code:e.code||'XX000',message:e.message,details:null,hint:null}});}
   }
   if(url.hostname==='www.gstatic.com')return route.fulfill({body:url.pathname.includes('firebase-app')?FIREBASE:'',contentType:'text/javascript'});
   if(url.hostname==='cdn.jsdelivr.net'&&url.pathname.includes('supabase-js')){
    if(process.env.SUPABASE_JS)return route.fulfill({body:fs.readFileSync(process.env.SUPABASE_JS),contentType:'text/javascript'});
    return route.continue();
   }
   if(url.pathname.includes('chart.js'))return route.fulfill({body:'window.Chart=function(){return {destroy(){},update(){}};};',contentType:'text/javascript'});
   if(url.hostname==='sso.technikh.com')return route.fulfill({status:401,headers:{'Access-Control-Allow-Origin':SITE,'Access-Control-Allow-Credentials':'true'},json:{error:{code:'SIGN_IN_REQUIRED',message:'Sign in.'}}});
   if(url.hostname!=='library.test')return route.abort();
   const name=url.pathname==='/'?'index.html':url.pathname.slice(1);if(!fs.existsSync(name))return route.fulfill({status:404,body:''});
   route.fulfill({body:fs.readFileSync(name),contentType:name.endsWith('.js')?'text/javascript':'text/html'});
  });

  const MENU='#mainNav button[data-page="items"]';
  const text=sel=>page.locator(sel).innerText(),names=()=>page.locator('#itemsBody tr[data-item] .items-name strong').allTextContents();
  const row=item=>page.locator(`#itemsBody tr[data-item="${item.id}"]`),act=(item,action)=>row(item).locator(`[data-item-action="${action}"]`);
  const closed=sel=>page.waitForFunction(s=>!document.querySelector(s).open,sel),has=(sel,part)=>page.waitForFunction(([s,p])=>document.querySelector(s).textContent.includes(p),[sel,part]);
  const focused=()=>page.evaluate(()=>{const e=document.activeElement;return e.id||[e.dataset.itemAction,e.dataset.id].join(':');});
  const noScroll=()=>page.evaluate(()=>document.documentElement.scrollWidth<=390&&[...document.querySelectorAll('dialog[open]')].every(d=>d.scrollWidth<=d.clientWidth));
  const rpcs=()=>log.filter(l=>l.table==='rpc/library_change_item_stock');
  async function signIn(email){
   await page.click('#librarianPinBtn');
   if(await page.isVisible('#librarianPinStep')){await page.fill('#librarianPin','5050');await page.click('#librarianPinSubmit');}
   await page.fill('#librarianEmail',email);await page.fill('#librarianPassword','right-password');await page.click('#librarianSubmit');
   await page.waitForFunction(()=>document.body.classList.contains('cloud-mode')&&document.getElementById('statusText').textContent==='Online');
  }
  async function signOut(){await page.click('#logoutBtn');await page.waitForSelector('#loginPage',{state:'visible'});}
  async function openPage(){await page.click(MENU);await page.waitForFunction(()=>!/Loading|^$/.test(document.getElementById('itemsCount').textContent)||!document.getElementById('itemsError').hidden);}
  const shot=async name=>{
   await page.evaluate(()=>document.getElementById('toastContainer').replaceChildren());
   for(const width of [1280,390]){await page.setViewportSize({width,height:width===390?844:900});await page.waitForTimeout(300);await page.screenshot({path:path.join(SHOTS,`items-${name}-${width}.png`)});}
   await page.setViewportSize({width:1280,height:900});
  };

  // ---- Signed out and Google mode: no menu entry ----
  await page.goto(SITE+'/');await page.waitForFunction(()=>window.LibraryItems&&document.getElementById('librarianPinBtn').onclick);
  ok(!(await page.isVisible(MENU)),'Signed out: no menu entry');
  await page.evaluate(()=>window.__google({uid:'g',displayName:'Google User'}));await page.waitForSelector('#app',{state:'visible'});
  ok(!(await page.isVisible(MENU))&&await page.isVisible('#mainNav button[data-page="catalog"]'),'Google mode: no menu entry, the other pages are there');
  await page.evaluate(()=>window.LibraryItems.open());ok(!log.some(l=>l.table==='library_items'),'Google mode: nothing is read');
  await signOut();

  // ---- Librarian: the list ----
  await signIn('librarian@test.local');
  ok((await page.locator('#mainNav button').allTextContents()).findIndex(t=>/Kits & Materials/.test(t))===2&&await page.isVisible(MENU),'Librarian: "Kits & Materials" comes after Catalog');
  ok(!log.some(l=>l.table==='library_items'),'Items are read only when the page is opened');
  await openPage();
  const list=await names();
  ok(JSON.stringify(list)===JSON.stringify([HTML,'Cardboard sheets','Circuit kit 2','Circuit kit 10','Light and lenses kit','Scissors']),'List: sorted by name, archived left out');
  ok(await text('#itemsCount')==='6 items, 1 out of stock','List: "6 items, 1 out of stock"');
  const cells=(await row(cardboard).locator('td').allTextContents()).map(t=>t.trim());
  ok(/^Cardboard sheets/.test(cells[0])&&cells.slice(1,7).join('|')==='Material|sheet|6|Craft|0 Out of stock|No','List: kind, unit, class, subject, stock, returnable; stock 0 has the badge');
  ok(await row(optics).locator('.badge').count()===0&&/Yes/.test(await text(`tr[data-item="${optics.id}"] td[data-label="Returnable"]`)),'List: an item in stock has no badge');
  ok(await page.locator('#page-items img, #page-items i, #page-items b').count()===0,'HTML in name, unit, class, subject and contents is shown as text');
  const filter=v=>page.selectOption('#itemsFilter',v);
  await filter('kit');ok((await names()).length===4&&!(await names()).includes('Scissors'),'Filter: Kits');
  await filter('material');ok((await names()).join()==='Cardboard sheets,Scissors','Filter: Materials');
  await filter('out');ok((await names()).join()==='Cardboard sheets','Filter: Out of stock');
  await filter('archived');ok((await names()).join()==='Old globe'&&await text('#itemsCount')==='1 archived item'&&await page.locator('#itemsBody [data-item-action="stock"]').count()===0,'Filter: Archived; no Update stock button');
  await filter('all');
  for(const [query,want] of [['LENSES KIT','Light and lenses kit'],['craft','Cardboard sheets'],['prism','Light and lenses kit'],['7','Circuit kit 2,Circuit kit 10'],['nothing-like-this','']]){
   await page.fill('#itemsSearch',query);assert.equal((await names()).join(),want,query);}
  ok(/No kits or materials found/.test(await text('#itemsBody'))&&await text('#itemsCount')==='0 items, 0 out of stock','Search: name, class, subject, contents; nothing found is said');
  await page.fill('#itemsSearch','');

  // ---- Add and edit ----
  await page.focus('#itemsAddBtn');await page.keyboard.press('Enter');
  ok(await focused()==='itemKind'&&/Stock starts at 0\. Use Update stock after saving\./.test(await text('#itemDialog'))&&await page.inputValue('#itemUnit')==='piece','Add: focus goes into the window, unit is piece, the stock line is there');
  const labelled=await page.evaluate(()=>[...document.querySelectorAll('#page-items input,#page-items select,.items-dialog input,.items-dialog select,.items-dialog textarea')].filter(e=>!e.labels.length&&!e.getAttribute('aria-label')).map(e=>e.id));
  ok(labelled.length===0,'Every field has a label');
  await page.keyboard.press('Escape');await closed('#itemDialog');ok(await focused()==='itemsAddBtn','Escape closes the window and focus goes back to the button');
  await page.click('#itemsAddBtn');await page.click('#itemSave');ok(/Name is required/.test(await text('#itemError')),'Add: a name is required');
  await page.fill('#itemName','  light and LENSES kit ');await page.click('#itemSave');await has('#itemError','This kit is already in the list.');
  ok(await text('#itemError')==='This kit is already in the list.'&&await page.inputValue('#itemName')==='  light and LENSES kit ','Add: the same name twice is refused, the text stays');
  await page.selectOption('#itemKind','material');await page.fill('#itemName','Old Globe');await page.click('#itemSave');await has('#itemError','This material is already in the list.');
  ok(/It is archived/.test(await text('#itemError')),'Add: the name of an archived item says that it is archived');
  await page.fill('#itemName','Glue sticks');await page.fill('#itemUnit','');await page.fill('#itemClass','5');await page.fill('#itemContents','Box of 12');await page.uncheck('#itemReturnable');
  let n=log.length;await page.keyboard.press('Tab');await page.evaluate(()=>{const b=document.getElementById('itemSave');b.click();b.click();});await closed('#itemDialog');
  const glue=db.library_items.find(i=>i.name==='Glue sticks');const inserts=log.slice(n).filter(l=>l.method==='POST'&&l.table==='library_items');
  ok(inserts.length===1&&!('on_hand' in inserts[0].body)&&glue.unit==='piece'&&glue.class_level==='5'&&glue.subject===null&&glue.returnable===false&&glue.on_hand===0,'Add: one plain insert without on_hand; empty unit is piece');
  ok(/Out of stock/.test(await row(glue).innerText())&&/"Glue sticks" added/.test(await text('#itemsSay')),'Add: the new item is in the list and is announced');
  await act(glue,'edit').click();
  ok(await focused()==='itemName'&&await page.inputValue('#itemContents')==='Box of 12'&&!(await page.isChecked('#itemReturnable')),'Edit: the window has the item\'s values');
  await page.fill('#itemSubject','Craft');n=log.length;await page.keyboard.press('Enter');await closed('#itemDialog');
  const patch=log.slice(n).find(l=>l.method==='PATCH');
  ok(glue.subject==='Craft'&&patch&&!('on_hand' in patch.body)&&!log.slice(n).some(l=>l.method==='POST'),'Edit: a plain update without on_hand');
  ok(await focused()===`edit:${glue.id}`,'Edit: focus goes back to the Edit button, also after the list was drawn again');
  await act(glue,'edit').click();await page.fill('#itemName','Scissors');await page.click('#itemSave');await has('#itemError','This material is already in the list.');
  await page.click('#itemDialog .modal-close');ok(glue.name==='Glue sticks','Edit: a name that exists is refused');
  await act(evil,'edit').click();ok(await page.inputValue('#itemName')===HTML,'Edit: HTML in a name is plain text in the field');await page.keyboard.press('Escape');

  // ---- Archive and restore ----
  accept=false;await act(glue,'archive').click();ok(glue.status==='active'&&/Archive "Glue sticks"/.test(dialogs.at(-1)),'Archive: asks first; "Cancel" changes nothing');
  accept=true;await act(glue,'archive').click();await row(glue).waitFor({state:'detached'});
  ok(glue.status==='archived'&&/archived/.test(await text('#itemsSay')),'Archive: the item leaves the list');
  await filter('archived');await act(glue,'restore').click();await row(glue).waitFor({state:'detached'});await filter('all');
  ok(glue.status==='active'&&await act(glue,'stock').count()===1,'Restore: the item is back');
  ok(!log.some(l=>l.method==='DELETE')&&!/delete/i.test(await text('#page-items')),'There is no delete');

  // ---- Update stock ----
  const mode=v=>page.check(`input[name="stockMode"][value="${v}"]`),save=()=>page.click('#stockSave');
  await act(glue,'stock').click();
  ok(await page.evaluate(()=>document.activeElement.name==='stockMode')&&await page.locator('#stockDialog [role="alert"]').count()===1,'Update stock: focus goes to the first choice');
  for(const bad of ['','0','1.5','-2','abc','100001']){await page.fill('#stockQty',bad);await save();assert.ok((await text('#stockError')).startsWith('Enter '),bad);}
  ok(rpcs().length===0,'Update stock: only whole numbers from 1 to 100000 are sent');
  await page.fill('#stockQty','12');ok(await text('#stockPreview')==='New stock: 12 (0 + 12)','Update stock: the new stock is shown before saving');
  await page.fill('#stockNote',HTML);
  ok(await page.getAttribute('#stockNote','maxlength')==='300','Update stock: a note has at most 300 characters');
  let release;hook=async(m,t,run)=>{if(t==='rpc/library_change_item_stock')await new Promise(r=>{release=r;});return run();};
  await page.evaluate(()=>{const b=document.getElementById('stockSave');b.click();b.click();});await page.keyboard.press('Escape');
  await page.waitForFunction(()=>document.getElementById('stockSave').textContent==='Saving…');while(!release)await page.waitForTimeout(20);
  ok(await page.evaluate(()=>document.getElementById('stockDialog').open),'Update stock: the window waits for the answer');
  addMove(glue,5,'stock_in','Someone else');release();await closed('#stockDialog');hook=null;
  ok(rpcs().length===1&&JSON.stringify(rpcs()[0].body)===JSON.stringify({p_item:glue.id,p_mode:'add',p_qty:12,p_note:HTML}),'Update stock: a double click sends once');
  ok(glue.on_hand===17&&await row(glue).locator('[data-stock]').textContent()==='17'&&/17 in stock now/.test(await text('#itemsSay')),'Update stock: shows the database\'s number (17), not its own sum (12)');
  ok(await focused()===`stock:${glue.id}`,'Update stock: focus goes back to the button');
  await act(optics,'stock').click();await mode('remove');await page.fill('#stockQty','1');ok(await text('#stockPreview')==='New stock: 2 (3 - 1)','Remove: preview');
  await page.fill('#stockNote','One lens broke');
  await page.fill('#stockQty','5');await save();await has('#stockError','Only 3');
  ok(await text('#stockError')==='Only 3 in stock. You cannot remove 5.'&&await page.inputValue('#stockQty')==='5'&&await page.inputValue('#stockNote')==='One lens broke'&&await page.isChecked('input[value="remove"]'),'Remove too many: the database\'s message, and what was typed stays');
  hook=async(m,t,run)=>{if(t==='library_items')await new Promise(r=>setTimeout(r,1500));return run();};
  await save();await has('#stockError','Only 3');await page.waitForFunction(()=>/Save/.test(document.getElementById('stockSave').textContent));await page.keyboard.press('Escape');
  await page.waitForFunction(()=>!document.getElementById('stockDialog').open,null,{timeout:1000});hook=null;
  ok(true,'After a refusal Escape closes at once, also while the stock is read again');
  await act(optics,'stock').click();await mode('set');await page.fill('#stockQty','3');ok(/stays 3/.test(await text('#stockPreview')),'Set: the same number says that nothing changes');
  await page.fill('#stockQty','0');ok(await text('#stockPreview')==='New stock: 0 (now 3)','Set: preview, 0 is allowed');
  await save();await closed('#stockDialog');
  ok(optics.on_hand===0&&rpcs().at(-1).body.p_mode==='set'&&/Out of stock/.test(await row(optics).innerText()),'Set to 0: "Out of stock" shows');
  await act(scissors,'stock').click();scissors.status='archived';await page.fill('#stockQty','1');await save();await has('#stockError','This item is archived.');
  ok(await page.evaluate(()=>document.getElementById('stockDialog').open),'An item archived by someone else: the database\'s message');
  scissors.status='active';await page.keyboard.press('Escape');await closed('#stockDialog');

  // ---- A lost connection ----
  await openPage();await act(optics,'stock').click();await page.fill('#stockQty','4');n=rpcs().length;
  hook=async(m,t,run)=>{const out=run();return t==='rpc/library_change_item_stock'?'lost':out;};
  await save();await has('#stockError','is 4 now');
  ok(/may or may not be saved\. The stock was 0 and is 4 now\. Check this first/.test(await text('#stockError'))&&rpcs().length===n+1&&await text('#stockNow')==='4 (unit: piece)','Answer lost, change saved: the stock now is shown, with "check this first", and nothing is sent again');
  ok(await page.inputValue('#stockQty')==='4'&&!/try again/i.test(await text('#stockDialog')),'Answer lost: what was typed stays, no "try again"');
  let offline=true;hook=async(m,t,run)=>offline?'lost':run();
  await save();await has('#stockError','cannot be read right now');
  ok(/Check the stock/.test(await text('#stockSave')),'Offline: the button now checks the stock and does not send');
  n=rpcs().length;offline=false;await save();await has('#stockError','is 4 now');
  ok(rpcs().length===n&&/Save/.test(await text('#stockSave'))&&optics.on_hand===4,'Back online: only the stock is read, then Save is back');
  hook=null;await page.keyboard.press('Escape');await closed('#stockDialog');
  ok(await row(optics).locator('[data-stock]').textContent()==='4','After the check the list has the real stock');
  await page.click('#itemsAddBtn');await page.fill('#itemName','Prism set');hook=async(m,t,run)=>{const out=run();return m==='POST'&&t==='library_items'?'lost':out;};
  await page.click('#itemSave');await has('#itemError','may or may not be saved');hook=null;
  await page.keyboard.press('Escape');await page.waitForFunction(()=>/Prism set/.test(document.getElementById('itemsBody').textContent));
  ok(db.library_items.filter(i=>i.name==='Prism set').length===1,'Add with a lost answer: says to look in the list, which is read again');

  // ---- History ----
  await act(scissors,'history').click();await page.waitForSelector('#historyBody tr');
  const moves=(await page.locator('#historyBody tr').allTextContents()).map(t=>t.replace(/\s+/g,' '));
  ok(moves.length===5&&[/\+1 15 Returned/,/-1 14 Lent/,/-3 15 Counted/,/-2 18 Removed Broken/,/\+20 20 Came in New box/].every((re,i)=>re.test(moves[i])),'History: newest first, change, stock after, reason in plain words, note');
  ok(!/actor/.test(await text('#historyDialog'))&&!/actor|student|loan/.test(log.at(-1).select)&&await page.isHidden('#historyMore'),'History: who did it is neither read nor shown');
  await page.keyboard.press('Escape');await closed('#historyDialog');ok(await focused()===`history:${scissors.id}`,'History: Escape closes, focus goes back');
  await act(glue,'history').click();await page.waitForSelector('#historyBody tr');
  ok((await text('#historyBody')).includes(HTML)&&await page.locator('#historyDialog img, #historyDialog b').count()===0,'History: HTML in a note is shown as text');await page.keyboard.press('Escape');
  for(let i=1;i<=115;i++)addMove(cardboard,1,'stock_in','n'+i);
  await act(cardboard,'history').click();await page.waitForSelector('#historyBody tr');const notes=()=>page.locator('#historyBody td[data-label="Note"]').allTextContents();
  ok((await notes()).length===50&&(await notes())[0]==='n115'&&await page.isVisible('#historyMore'),'History: the newest 50, with "Show more"');
  addMove(cardboard,1,'stock_in','meanwhile');await page.click('#historyMore');await page.waitForFunction(()=>document.querySelectorAll('#historyBody tr').length>50);
  await page.click('#historyMore');await page.waitForFunction(()=>document.getElementById('historyMore').hidden);const all=await notes();
  ok(all.length===115&&new Set(all).size===115&&all.at(-1)==='n1','History: "Show more" reaches the oldest, no row twice when a change came in meanwhile');
  await page.keyboard.press('Escape');
  await act(evil,'history').click();await has('#historyCount','No changes yet');ok(true,'History: an item without changes says so');await page.keyboard.press('Escape');

  // ---- 390 px ----
  await page.setViewportSize({width:390,height:844});
  ok(await noScroll()&&await page.isHidden('#itemsTable thead')&&await row(optics).evaluate(e=>getComputedStyle(e).display)==='block'&&await act(optics,'stock').isVisible(),'390 px: each item is a block, no sideways scroll');
  for(const [action,dialog] of [['edit','#itemDialog'],['stock','#stockDialog'],['history','#historyDialog']]){
   await act(evil,action).click();await page.waitForTimeout(100);assert.ok(await noScroll(),dialog);await page.keyboard.press('Escape');await closed(dialog);}
  ok(true,'390 px: the windows have no sideways scroll');
  for(const width of [768,1001,1280]){
   await page.setViewportSize({width,height:900});
   const kind=await row(cardboard).locator('td[data-label="Kind"]').evaluate(e=>{const r=document.createRange();r.selectNodeContents(e);return r.getClientRects().length;});
   assert.ok(kind===1&&await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),width+' px');}
  ok(true,'768 to 1280 px: a very long name does not push the table off the page or break "Material"');

  // ---- Leaving the mode with the page and a window open ----
  await act(optics,'stock').click();
  await page.evaluate(()=>window.LibrarianSignin.signOut().then(()=>showLoginPage()));
  ok(!(await page.evaluate(()=>document.getElementById('stockDialog').open))&&await page.locator('#itemsBody tr[data-item]').count()===0,'Sign out: the window closes and the school\'s items are gone from the page');
  await page.evaluate(()=>window.__google({uid:'g',displayName:'Google User'}));
  ok(await page.isVisible('#page-dashboard')&&!(await page.isVisible('#page-items'))&&await page.locator('.page.active').count()===1,'Then Google mode: the dashboard shows, not a blank page');
  await signOut();

  // ---- Admin, more than 1,000 items ----
  for(let i=1;i<=1200;i++)make('material',`Bulk ${String(i).padStart(4,'0')}`,i%2);
  await signIn('admin@test.local');n=log.length;await openPage();
  const reads=log.slice(n).filter(l=>l.table==='library_items'),total=db.library_items.filter(i=>i.status==='active').length;
  ok(total>1200&&(await names()).length===total&&(await names()).includes('Bulk 1200'),`Admin: all ${total} items are listed`);
  ok(reads.map(r=>r.range.join()).join(' ')==='0,1000 1000,1000'&&reads.every(r=>/^name\.asc,id\.asc$/.test(r.order)),'More than 1,000 items: read page by page, ordered by name and id');
  await page.fill('#itemsSearch','Bulk 0002');await act(db.library_items.find(i=>i.name==='Bulk 0002'),'stock').click();await page.fill('#stockQty','7');await page.keyboard.press('Enter');await closed('#stockDialog');
  ok(db.library_items.find(i=>i.name==='Bulk 0002').on_hand===7,'Admin: can change stock too (Enter saves)');
  // A failed read keeps the list and offers to try again; a refusal says why.
  denied=true;await page.click(MENU);await page.waitForSelector('#itemsRetryBtn',{state:'visible'});
  ok(/does not have Library access/.test(await text('#itemsError'))&&/may be old/.test(await text('#itemsError'))&&(await names()).length===1,'A failed read: says why and keeps the list');
  denied=false;await page.click('#itemsRetryBtn');await page.waitForSelector('#itemsRetryBtn',{state:'hidden'});ok(await page.isHidden('#itemsError'),'"Try again" reads the list again');
  await signOut();

  // ---- Migration 015 not applied ----
  const SETUP='Kits and materials are not set up on the school database yet. Ask the admin to run migration 015.';
  installed=false;await signIn('librarian@test.local');await page.waitForTimeout(200);
  ok(!/015|Kits and materials/.test(await text('#toastContainer'))&&await page.locator('.toast.error').count()===0,'Without migration 015: signing in shows no error');
  await openPage();ok(await text('#itemsError')===SETUP&&await page.isDisabled('#itemsAddBtn')&&await page.isHidden('#itemsTable'),'Without migration 015: the page says what to do');
  await page.click('#mainNav button[data-page="catalog"]');await page.waitForSelector('#page-catalog.active');
  ok(/No books found/.test(await text('#catalogBody'))&&await page.locator('.toast.error').count()===0&&await text('#statusText')==='Online','Without migration 015: the rest works');
  installed=true;await openPage();hook=async(m,t,run)=>{if(t.startsWith('rpc/library_change'))throw new PgError('PGRST202','Could not find the function',404);if(t==='library_item_moves')throw new PgError('42P01','relation does not exist',404);return run();};
  await act(optics,'stock').click();await page.fill('#stockQty','1');await save();await has('#stockError',SETUP);await page.keyboard.press('Escape');
  await act(optics,'history').click();await has('#historyError',SETUP);await page.keyboard.press('Escape');hook=null;
  ok(true,'Stock function or history table missing: the same message in the window');

  if(SHOTS){ // ordinary made-up items only
   db.library_items=db.library_items.filter(i=>i!==evil&&!/^Bulk/.test(i.name));Object.assign(cardboard,{on_hand:0});
   await openPage();await row(evil).waitFor({state:'detached'});await page.evaluate(()=>scrollTo(0,0));await shot('list');
   await act(optics,'stock').click();await mode('remove');await page.fill('#stockQty','1');await page.fill('#stockNote','One lens broke');await shot('update-stock');await page.keyboard.press('Escape');
   await act(scissors,'history').click();await page.waitForSelector('#historyBody tr');await shot('history');await page.keyboard.press('Escape');
  }

  ok(!log.some(l=>l.table==='library_items'&&l.body&&'on_hand' in l.body),'on_hand is never sent');
  ok(!(await page.evaluate(()=>window.__xss)),'No HTML from the database was run');
  ok(errors.length===0,'No page errors'+(errors.length?': '+errors.join(' | '):''));
  console.log(`PASS: ${passed} checks (kits and materials: list, add, edit, archive, stock, history, lost connection, 1,000+ items, migration 015 missing)`);
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1);});
