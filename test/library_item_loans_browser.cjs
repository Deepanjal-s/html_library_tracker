// Lending on the "Kits & Materials" page (library-item-loans.js): Lend / Hand out, "Lent out", Finished and Take back.
// Everything is stubbed: the PIN service, Firebase and an in-memory school database that follows backend migrations 015
// and 017 (one answer per request id, p_left, stock never below 0, history rows, 1,000 rows per request) and the student
// functions of 014. Made-up data only. supabase-js comes from the CDN, or from SUPABASE_JS=<path to
// dist/umd/supabase.js> to run offline. LOANS_SCREENSHOTS=<folder> also saves item-loans-*.png there.
// Run from the repository root: node test/library_item_loans_browser.cjs (Playwright installed or PLAYWRIGHT_MODULE set).
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const SITE='https://library.test',PROJECT='https://stub.supabase.co',SCHOOL='school-1',MAX_ROWS=1000,SHOTS=process.env.LOANS_SCREENSHOTS;
const b64=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
const ANON=`${b64({alg:'HS256',typ:'JWT'})}.${b64({role:'anon',iss:'supabase'})}.sig`;
const FIREBASE=`window.firebase={apps:[],initializeApp(){this.apps.push(1);},auth:Object.assign(()=>({onAuthStateChanged(cb){window.__google=cb;setTimeout(()=>cb(null));},
 signInWithPopup:async()=>{},signOut:async()=>{window.__google(null);}}),{GoogleAuthProvider:function(){}})};`;
const users={'admin@test.local':['library','admin'],'librarian@test.local':['library','librarian']};
let currentUser=null;
class PgError extends Error{constructor(code,message,status=400){super(message);this.code=code;this.status=status;}}

// ---------- The school database, following migrations 014, 015 and 017 ----------
const DAY=86400000,uid=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const db={library_items:[],library_item_moves:[],library_item_loans:[]},students=[];
let clock=Date.now()-3600000,loans017=true,students014=true,serial=0;
const tick=()=>new Date(clock+=10).toISOString();
function addItem(kind,name,on_hand,more={}){
 const item={id:crypto.randomUUID(),school_id:SCHOOL,kind,name,unit:'piece',class_level:null,subject:null,contents:null,returnable:true,on_hand,status:'active',...more};db.library_items.push(item);return item;
}
function addStudent(name,admission_number,cls,section,status='active'){const s={id:uid(++serial),name,admission_number,class:cls,section,roll_number:null,status};students.push(s);return s;}
function addMove(item,delta,reason,more={}){
 item.on_hand+=delta;db.library_item_moves.push({id:crypto.randomUUID(),school_id:SCHOOL,item_id:item.id,delta,on_hand_after:item.on_hand,reason,note:null,actor_id:'u',student_id:null,loan_id:null,created_at:tick(),...more});
}
function addLoan(item,student,qty,dueDays,more={}){
 const loan={id:crypto.randomUUID(),school_id:SCHOOL,item_id:item.id,student_id:student.id||student,qty,returned_qty:0,lost_qty:0,issued_at:new Date(Date.now()+(dueDays-14)*DAY).toISOString(),
  due_at:new Date(Date.now()+dueDays*DAY).toISOString(),closed_at:null,note:null,lost_note:null,request_id:null,issued_by:'u',...more};db.library_item_loans.push(loan);return loan;
}
const refuse=(message,code='P0001')=>{throw new PgError(code,message);};
const whole=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
function cleanNote(note){const text=(note||'').trim()||null;if(text&&text.length>300)refuse('Keep the note to 300 characters or less.','22023');return text;}
function issue({p_item,p_student,p_qty,p_due_at=null,p_note=null,p_request=null}){
 if(!whole(p_qty,1,1000))refuse('Enter 1 to 1000.','22023');const note=cleanNote(p_note);
 const item=db.library_items.find(i=>i.id===p_item);if(!item)refuse('Item not found.');
 const answer=l=>({loan_id:l.id,item_id:item.id,on_hand:item.on_hand,qty:l.qty,due_at:l.due_at,closed:l.closed_at!==null});
 const before=p_request&&db.library_item_loans.find(l=>l.request_id===p_request);
 if(before){if(before.item_id!==p_item||before.student_id!==p_student||before.qty!==p_qty)refuse('This request was already used for another loan.');return answer(before);}
 if(item.status!=='active')refuse('This item is archived.');
 const student=students.find(s=>s.id===p_student&&s.status==='active');if(!student)refuse('Student not found.');
 if(item.returnable&&p_due_at&&new Date(p_due_at)<=new Date())refuse('The due date must be in the future.','22023');
 if(!item.returnable&&p_due_at)refuse('This item does not come back. Leave the due date empty.','22023');
 if(p_qty>item.on_hand)refuse(`Only ${item.on_hand} in stock. You cannot lend ${p_qty}.`);
 const now=new Date().toISOString(),loan=addLoan(item,student,p_qty,14,{issued_at:now,note,request_id:p_request,...(item.returnable?(p_due_at?{due_at:p_due_at}:{}):{due_at:null,closed_at:now})});
 addMove(item,-p_qty,'issue',{loan_id:loan.id,student_id:student.id,note});return answer(loan);
}
function giveBack({p_loan,p_left,p_returned,p_lost=0,p_note=null}){
 if(!whole(p_returned,0,1000)||!whole(p_lost,0,1000)||p_returned+p_lost<1)refuse('Enter 1 or more.','22023');const note=cleanNote(p_note);
 const loan=db.library_item_loans.find(l=>l.id===p_loan);if(!loan)refuse('Loan not found.');
 const item=db.library_items.find(i=>i.id===loan.item_id),left=loan.qty-loan.returned_qty-loan.lost_qty;
 if(loan.closed_at||left!==p_left)refuse('This loan was changed meanwhile. Look at it again.');
 if(p_returned+p_lost>left)refuse(`Only ${left} still out.`,'22023');
 loan.returned_qty+=p_returned;loan.lost_qty+=p_lost;if(p_lost&&note)loan.lost_note=[loan.lost_note,note].filter(Boolean).join('; ');
 if(p_returned)addMove(item,p_returned,'return',{loan_id:loan.id,student_id:loan.student_id,note});
 if(p_returned+p_lost===left)loan.closed_at=new Date().toISOString();
 return {loan_id:loan.id,item_id:item.id,on_hand:item.on_hand,left:left-p_returned-p_lost,closed:loan.closed_at!==null};
}
const missing=name=>{throw new PgError('PGRST202',`Could not find the function public.${name} in the schema cache`,404);};
const studentCols=({status,...s})=>s;
function rpc(name,body){
 if(name==='ledger_school_id')return SCHOOL;
 if(name==='library_count_students')return 0;
 if(name==='library_find_students'){
  if(!students014)missing(name);const q=body.p_query.trim().toLowerCase();assert.ok(q.length>=2&&body.p_limit<=50);
  return students.filter(s=>s.status==='active'&&(s.name.toLowerCase().includes(q)||s.admission_number.toLowerCase().startsWith(q))).slice(0,body.p_limit).map(studentCols);
 }
 if(name==='library_get_students'){if(!students014)missing(name);assert.ok(body.p_ids.length<=50);return students.filter(s=>body.p_ids.includes(s.id)).map(studentCols);}
 if(name==='library_change_item_stock'){const i=db.library_items.find(x=>x.id===body.p_item);addMove(i,body.p_qty,'stock_in');return {id:i.id,on_hand:i.on_hand};}
 if(!loans017)missing(name);
 if(name==='library_issue_item')return issue(body);
 if(name==='library_return_item')return giveBack(body);
 missing(name);
}
const log=[];
function rest(method,url,body){
 const table=url.pathname.replace('/rest/v1/',''),params=url.searchParams;log.push({method,table,body,params:Object.fromEntries(params)});
 if(table.startsWith('rpc/'))return rpc(table.slice(4),body);
 if(table==='app_access'){const [app,role]=users[currentUser.email];return [{app_name:app,app_role:role,is_active:true,school_id:SCHOOL}];}
 if(['library_books','library_copies','library_loans','library_reservations'].includes(table))return [];
 if(!(table in db)||(table==='library_item_loans'&&!loans017))throw new PgError('PGRST205',`Could not find the table 'public.${table}' in the schema cache`,404);
 if(method!=='GET')throw new PgError('42501','permission denied for table '+table,403);
 const filters=[...params].filter(([k])=>!['select','order','limit','offset'].includes(k));
 const match=row=>filters.every(([k,v])=>v==='is.null'?row[k]===null:v==='not.is.null'?row[k]!==null:v.startsWith('gt.')?row[k]>v.slice(3):(assert.ok(v.startsWith('eq.'),k+'='+v),String(row[k])===v.slice(3)));
 const order=(params.get('order')||'').split(',').filter(Boolean).map(o=>o.split('.')),from=Number(params.get('offset')||0);
 return db[table].filter(match).sort((a,b)=>{for(const [c,dir] of order)if(a[c]!==b[c])return (a[c]<b[c]?-1:1)*(dir==='desc'?-1:1);return 0;})
  .slice(from,from+Math.min(MAX_ROWS,Number(params.get('limit')||MAX_ROWS)))
  .map(row=>Object.fromEntries(params.get('select').split(',').map(c=>{assert.ok(c in row,'column '+c);return [c,row[c]];})));
}
const HTML='<img src=x onerror="window.__xss=1"><b>Bold</b> & "quoted"';
const optics=addItem('kit','Light and lenses kit',6,{class_level:'8',subject:'Physics',contents:'2 lenses, 1 prism, 1 torch'});
const scissors=addItem('material','Scissors',12,{unit:'pair'}),card=addItem('material','Cardboard sheets',40,{unit:'sheet',returnable:false});
const empty=addItem('kit','Magnet kit',0),globe=addItem('material','Old globe',2,{status:'archived'}),evil=addItem('kit',HTML,3);
const asha=addStudent('Asha Rao','TEST-001','7','B'),ravi=addStudent('Ravi Shah','TEST-002','6','A'),gone=addStudent('Gita Nair','TEST-003','8','C','left'),bad=addStudent(HTML,'<i>9</i>','<i>c</i>','<i>s</i>');
const meera=addStudent('Meera Iyer','TEST-005','8','A');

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
  const text=sel=>page.locator(sel).innerText(),shown=sel=>page.isVisible(sel);
  const row=item=>page.locator(`#itemsBody tr[data-item="${item.id}"]`),act=(item,action)=>row(item).locator(`[data-item-action="${action}"]`);
  const loanRow=loan=>page.locator(`#loansBody tr[data-loan="${loan.id}"]`),takeBack=loan=>loanRow(loan).locator('[data-take-back]');
  const closed=sel=>page.waitForFunction(s=>!document.querySelector(s).open,sel),has=(sel,part)=>page.waitForFunction(([s,p])=>document.querySelector(s).textContent.includes(p),[sel,part]);
  // The focus comes back just after a window closes, so this waits a moment for it.
  const focusOn=want=>page.waitForFunction(w=>{const e=document.activeElement;return (e.id||e.dataset.takeBack||[e.dataset.itemAction,e.dataset.id].join(':'))===w;},want,{timeout:2000}).then(()=>true,()=>false);
  const noScroll=()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&[...document.querySelectorAll('dialog[open]')].every(d=>d.scrollWidth<=d.clientWidth));
  const sent=name=>log.filter(l=>l.table==='rpc/'+name),issues=()=>sent('library_issue_item'),returns=()=>sent('library_return_item');
  const loanNames=()=>page.locator('#loansBody tr[data-loan] .items-name strong').allTextContents();
  const twice=id=>page.evaluate(i=>{const b=document.getElementById(i);b.click();b.click();},id);
  const loadedLoans=()=>page.waitForFunction(()=>document.getElementById('loansTable').getAttribute('aria-busy')==='false');
  const lentOut=async()=>{await page.click('#itemsViewBtn');await page.click('#loansViewBtn');await loadedLoans();};
  const showItems=()=>page.click('#itemsViewBtn');
  async function filter(value){await page.selectOption('#loansFilter',value);await loadedLoans();}
  async function choose(query,student){await page.fill('#lendSearch',query);await page.click(`#lendResults [data-student="${student.id}"]`);}
  const localDay=days=>{const d=new Date();d.setDate(d.getDate()+days);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;};
  const dayEnd=days=>{const d=new Date();d.setDate(d.getDate()+days);d.setHours(23,59,59,999);return d.toISOString();};
  const lostAfter=name=>async(m,t,run)=>{const out=run();return t==='rpc/'+name?'lost':out;};
  const lostBefore=name=>async(m,t,run)=>t==='rpc/'+name?'lost':run();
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
   for(const width of [1280,390]){await page.setViewportSize({width,height:width===390?844:900});await page.waitForTimeout(300);await page.screenshot({path:path.join(SHOTS,`item-loans-${name}-${width}.png`)});}
   await page.setViewportSize({width:1280,height:900});
  };

  await page.goto(SITE+'/');await page.waitForFunction(()=>window.LibraryItemLoans&&document.getElementById('librarianPinBtn').onclick);
  await signIn('librarian@test.local');ok(!log.some(l=>l.table==='library_item_loans'),'Loans are read only when the page is opened');
  await openPage();await act(optics,'lend').waitFor();

  // ---- The buttons ----
  ok(await act(optics,'lend').innerText()==='Lend'&&await act(card,'lend').innerText()==='Hand out','Buttons: "Lend", and "Hand out" for an item that does not come back');
  ok(await act(empty,'lend').count()===0,'No button for an item without stock');
  await page.selectOption('#itemsFilter','archived');ok(await row(globe).count()===1&&await act(globe,'lend').count()===0,'No button for an archived item');await page.selectOption('#itemsFilter','all');
  ok(await page.getAttribute('#itemsViewBtn','aria-pressed')==='true'&&await page.getAttribute('#loansViewBtn','aria-pressed')==='false','Two views, the pressed one is marked');

  // ---- Lend: find the student ----
  await act(optics,'lend').focus();await page.keyboard.press('Enter');
  ok(await focusOn('lendSearch')&&await text('#lendDialogTitle')==='Lend: Light and lenses kit'&&await page.inputValue('#lendQty')==='1','Lend: focus goes to the student search, one is the default');
  ok(await page.inputValue('#lendDue')===localDay(14)&&await page.getAttribute('#lendDue','min')===localDay(0),'Lend: due in 14 days, not in the past');
  const unlabelled=await page.evaluate(()=>[...document.querySelectorAll('#loansView input,#loansView select,#lendDialog input,#lendDialog textarea,#backDialog input,#backDialog textarea')].filter(e=>!e.labels.length&&!e.getAttribute('aria-label')).map(e=>e.id));
  ok(unlabelled.length===0,'Every field has a label');
  await page.keyboard.press('Escape');await closed('#lendDialog');ok(await focusOn(`lend:${optics.id}`),'Escape closes the window and focus goes back to the button');
  await act(optics,'lend').click();let n=sent('library_find_students').length;
  await page.fill('#lendSearch','a');await page.waitForTimeout(400);ok(sent('library_find_students').length===n&&/at least 2/.test(await text('#lendFound')),'Search: nothing is sent for one letter');
  await page.locator('#lendSearch').fill('');await page.locator('#lendSearch').pressSequentially('asha',{delay:30});await page.waitForSelector('#lendResults button');
  ok(sent('library_find_students').length===n+1&&sent('library_find_students').at(-1).body.p_query==='asha','Search: waits while typing, one request');
  ok((await text('#lendResults button')).replace(/\s+/g,' ')==='Asha Rao Class 7 · Section B · Admission no. TEST-001'&&/1 student found/.test(await text('#lendFound')),'Search: name, class, section, admission number');
  let releaseOld;hook=async(m,t,run)=>{if(t==='rpc/library_find_students'){const out=run();if(log.at(-1).body.p_query==='ravi')await new Promise(r=>{releaseOld=r;});return out;}return run();};
  await page.fill('#lendSearch','ravi');while(!releaseOld)await page.waitForTimeout(20);
  await page.fill('#lendSearch','TEST-005');await has('#lendResults','Meera');releaseOld();await page.waitForTimeout(150);hook=null;
  ok(/Meera/.test(await text('#lendResults'))&&!/Ravi/.test(await text('#lendResults')),'Search: by admission number; an old answer that comes late is ignored');
  await page.fill('#lendSearch','zzz');await has('#lendFound','No students found');
  await page.fill('#lendSearch','Gita');await has('#lendFound','No students found');ok(true,'Search: nobody found is said; a student who left is not offered');
  hook=lostBefore('library_find_students');await page.fill('#lendSearch','asha');await has('#lendFound','No connection');hook=null;await page.keyboard.press('Enter');await page.waitForSelector('#lendResults button');
  ok(await page.evaluate(()=>document.getElementById('lendDialog').open)&&issues().length===0,'Search without a connection says so; Enter searches again and does not lend');
  await page.fill('#lendSearch',HTML.slice(0,12));await page.waitForSelector('#lendResults button');
  ok((await text('#lendResults')).includes(HTML)&&await page.locator('#lendDialog img,#lendDialog b,#lendDialog i').count()===0,'Search: HTML in a name, class or section is text');

  // ---- Lend: checks, preview, save ----
  await page.click('#lendSave');ok(await text('#lendError')==='Choose a student from the list.'&&await focusOn('lendSearch'),'Lend: a student is needed');
  await page.fill('#lendSearch','asha');await page.waitForSelector('#lendResults button');await page.keyboard.press('Enter');
  ok(await focusOn('lendQty')&&/Asha Rao/.test(await text('#lendStudent'))&&!(await shown('#lendSearch')),'Enter takes the only student found; focus goes to the number');
  await page.click('#lendChange');ok(await focusOn('lendSearch')&&!(await shown('#lendChosen')),'"Change student" goes back to the search');await choose('TEST-001',asha);
  for(const badQty of ['','0','1.5','-1','x','1001']){await page.fill('#lendQty',badQty);await page.click('#lendSave');assert.ok((await text('#lendError')).startsWith('Enter '),badQty);}
  await page.fill('#lendQty','2');await page.fill('#lendDue',localDay(-1));await page.click('#lendSave');assert.match(await text('#lendError'),/in the past/);
  await page.fill('#lendDue','');await page.click('#lendSave');assert.match(await text('#lendError'),/Choose a due date/);
  ok(issues().length===0,'Lend: only whole numbers 1 to 1000 and a due date that is not past are sent');
  await page.fill('#lendDue',localDay(0));ok(await text('#lendPreview')==='New stock: 4 (6 - 2)','Lend: the new stock is shown before saving');
  ok(await page.getAttribute('#lendNote','maxlength')==='300','Lend: a note has at most 300 characters');await page.fill('#lendNote',HTML);
  let release;hook=async(m,t,run)=>{if(t==='rpc/library_issue_item')await new Promise(r=>{release=r;});return run();};
  await twice('lendSave');await page.keyboard.press('Escape');while(!release)await page.waitForTimeout(20);
  ok(await page.evaluate(()=>document.getElementById('lendDialog').open),'Lend: the window waits for the answer');
  addMove(optics,5,'stock_in');release();await closed('#lendDialog');hook=null;
  const first=issues()[0].body;
  ok(issues().length===1&&/^[0-9a-f-]{36}$/.test(first.p_request)&&JSON.stringify({...first,p_request:0})===JSON.stringify({p_item:optics.id,p_student:asha.id,p_qty:2,p_due_at:dayEnd(0),p_note:HTML,p_request:0}),'Lend: a double click sends once; due today means the end of today, local time');
  ok(optics.on_hand===9&&await row(optics).locator('[data-stock]').textContent()==='9'&&/2 × "Light and lenses kit" lent to Asha Rao\. Due .+\. 9 in stock now\./.test(await text('#itemsSay')),'Lend: shows the database\'s stock (9), not its own sum (4), and announces it');
  ok(await focusOn(`lend:${optics.id}`),'Lend: focus goes back to the button');

  // ---- Hand out ----
  await act(card,'lend').click();ok(await text('#lendDialogTitle')==='Hand out: Cardboard sheets'&&!(await shown('#lendDue'))&&/Hand out/.test(await text('#lendSave')),'Hand out: its own words and no due date');
  await choose('ravi',ravi);await page.fill('#lendQty','10');ok(/New stock: 30 .*Nothing to bring back/.test(await text('#lendPreview')),'Hand out: says that nothing comes back');
  await page.keyboard.press('Enter');await closed('#lendDialog');
  ok(issues().at(-1).body.p_due_at===null&&issues().at(-1).body.p_request!==first.p_request&&/10 × "Cardboard sheets" handed out to Ravi Shah\. 30 in stock now/.test(await text('#itemsSay')),'Hand out: no due date is sent, a new window has a new request id');

  // ---- Refusals ----
  await act(scissors,'lend').click();await choose('meera',meera);await page.fill('#lendQty','5');await page.fill('#lendNote','For craft');addMove(scissors,-9,'damaged');
  await page.click('#lendSave');await has('#lendError','Only 3');await has('#lendNow','3 (');
  ok(await text('#lendError')==='Only 3 in stock. You cannot lend 5.'&&await page.inputValue('#lendQty')==='5'&&await page.inputValue('#lendNote')==='For craft'&&/Meera/.test(await text('#lendStudent')),'Refused: the database\'s message, what was typed stays, the stock is read again');
  meera.status='left';await page.fill('#lendQty','2');ok(await text('#lendPreview')==='New stock: 1 (3 - 2)','Refused: the preview uses the new stock');
  await page.click('#lendSave');await has('#lendError','Student not found.');meera.status='active';
  await page.click('#lendSave');await closed('#lendDialog');ok(scissors.on_hand===1&&db.library_item_loans.length===3,'After a refusal it can be corrected and saved');
  await act(scissors,'lend').click();await choose('meera',meera);scissors.returnable=false;scissors.status='archived';await page.click('#lendSave');await has('#lendError','archived');await has('#lendDialogTitle','Hand out');
  ok(!(await shown('#lendDue')),'Refused: an item changed by someone else is shown as it is now');Object.assign(scissors,{returnable:true,status:'active'});await page.keyboard.press('Escape');await closed('#lendDialog');await openPage();

  // ---- Lend: a lost connection ----
  addMove(scissors,9,'stock_in');await openPage();await act(scissors,'lend').click();await choose('ravi',ravi);await page.fill('#lendQty','3');await page.fill('#lendDue',localDay(5));
  n=issues().length;hook=lostAfter('library_issue_item');await page.click('#lendSave');await has('#lendError','may or may not be saved');
  ok(/Try again/.test(await text('#lendSave'))&&await focusOn('lendSave')&&await page.isDisabled('#lendQty')&&await page.isDisabled('#lendDue')&&await page.isDisabled('#lendChange')&&issues().length===n+1,'Answer lost: "Try again" is offered, nothing can be changed, nothing is sent by itself');
  await page.click('#lendSave');await page.waitForFunction(()=>/Try again/.test(document.getElementById('lendSave').textContent));hook=null;await page.click('#lendSave');await closed('#lendDialog');
  const tries=issues().slice(n).map(l=>JSON.stringify(l.body));
  ok(tries.length===3&&new Set(tries).size===1&&scissors.on_hand===7&&db.library_item_loans.filter(l=>l.student_id===ravi.id&&l.item_id===scissors.id).length===1&&/7 in stock now/.test(await text('#itemsSay')),'Tried three times with the same request id: lent once');
  await act(scissors,'lend').click();await choose('meera',meera);await page.fill('#lendQty','4');n=issues().length;hook=lostBefore('library_issue_item');await page.click('#lendSave');await has('#lendError','may or may not');hook=null;
  await page.click('#lendCheck');await has('#lendError','It was not saved');
  ok(await page.isEnabled('#lendQty')&&!(await shown('#lendCheck'))&&await page.inputValue('#lendQty')==='4'&&issues().length===n,'Check, not saved: the fields open again');
  await page.fill('#lendQty','1');hook=lostAfter('library_issue_item');await page.click('#lendSave');await has('#lendError','may or may not');hook=null;await page.click('#lendCheck');await closed('#lendDialog');
  ok(issues().length===n+1&&scissors.on_hand===6&&/1 × "Scissors" lent to Meera Iyer.*6 in stock now/.test(await text('#itemsSay')),'Check, saved: the window closes with the real stock, nothing is sent again');
  await act(scissors,'lend').click();await choose('ravi',ravi);await page.fill('#lendQty','6');n=issues().length;hook=lostAfter('library_issue_item');await page.click('#lendSave');await has('#lendError','may or may not');
  await page.keyboard.press('Escape');await closed('#lendDialog');hook=null;await has('#itemsSay','Press Lend on this item again');await page.waitForFunction(id=>document.querySelector(`tr[data-item="${id}"] [data-stock]`).textContent==='0',scissors.id);
  await act(scissors,'lend').click();ok(await page.inputValue('#lendQty')==='6'&&/Ravi/.test(await text('#lendStudent'))&&/may or may not/.test(await text('#lendError')),'Closed without an answer: "Lend" goes on with the same try, also when the stock is 0 now');
  await page.click('#lendSave');await closed('#lendDialog');ok(scissors.on_hand===0&&issues().at(-1).body.p_request===issues().at(-2).body.p_request&&await act(scissors,'lend').count()===0,'And it is lent once');
  await act(optics,'lend').click();await choose('ravi',ravi);hook=async(m,t,run)=>{if(t==='rpc/library_issue_item')return 'lost';return run();};await page.click('#lendSave');await has('#lendError','may or may not');
  hook=async(m,t,run)=>{if(t==='rpc/library_issue_item')throw new PgError('42501','Library access required.',403);return run();};await page.click('#lendSave');await has('#lendError','still not known');
  ok(await page.isDisabled('#lendQty'),'A refusal that says nothing about the first try keeps it open');hook=null;await page.click('#lendCheck');await has('#lendError','It was not saved');await page.keyboard.press('Escape');await closed('#lendDialog');

  // ---- Lent out ----
  db.library_item_loans.length=0;scissors.on_hand=8;optics.on_hand=4;
  const late=addLoan(optics,asha,3,-5,{returned_qty:1,note:HTML}),later=addLoan(scissors,ravi,4,-1),soon=addLoan(scissors,gone,2,2),far=addLoan(evil,bad,1,9),old=addLoan(globe,uid(999),1,12);
  await lentOut();
  ok(await text('#loansCount')==='5 open, 2 late'&&!(await shown('#itemsView')),'Lent out: "5 open, 2 late"');
  ok(JSON.stringify(await loanNames())===JSON.stringify(['Light and lenses kit','Scissors','Scissors',HTML,'Old globe']),'Lent out: the longest late first, then by due date; archived items have their name');
  const tds=(await loanRow(late).locator('td').allInnerTexts()).map(t=>t.replace(/\s+/g,' ').trim());
  ok(/^Asha Rao Class 7 · Section B · Admission no\. TEST-001$/.test(tds[1])&&tds[2]==='2 of 3'&&/\d{4}/.test(tds[3])&&/\d{4} Late$/.test(tds[4]),'Lent out: student, how many are still out, lent on, due on, "Late"');
  ok(await loanRow(soon).locator('.badge').count()===0&&/Gita Nair/.test(await loanRow(soon).innerText()),'A student who left has the name; a loan that is not late has no badge');
  ok(/Unknown student/.test(await loanRow(old).innerText()),'A student without a name: "Unknown student"');
  ok(await page.locator('#loansView img,#loansView b,#loansView i').count()===0&&(await loanRow(late).innerText()).includes(HTML),'HTML in item, student and note is text');
  for(const [query,count] of [['SCISSORS',2],['asha',1],['test-002',1],['nobody',0]]){await page.fill('#loansSearch',query);assert.equal((await loanNames()).length,count,query);}
  ok(/No loans found/.test(await text('#loansBody')),'Search: item, student, admission number');await page.fill('#loansSearch','');
  await filter('late');ok((await loanNames()).length===2&&await text('#loansCount')==='5 open, 2 late','Filter: Late');await filter('all');

  // ---- Take back ----
  await takeBack(late).focus();await page.keyboard.press('Enter');
  ok(await focusOn('backReturned')&&await page.inputValue('#backReturned')==='2'&&await page.inputValue('#backLost')==='0'&&await text('#backLeft')==='2'&&/Asha Rao/.test(await text('#backWho')),'Take back: all that are out is the default, 0 lost');
  ok(await text('#backPreview')==='After saving: Nothing stays out. The loan is finished.','Take back: says what stays out');
  await page.keyboard.press('Escape');await closed('#backDialog');ok(await focusOn(late.id),'Take back: Escape closes, focus goes back');
  await takeBack(later).click();
  for(const [a,b] of [['','0'],['0','0'],['4','1'],['1.5','0'],['1',''],['-1','2']]){await page.fill('#backReturned',a);await page.fill('#backLost',b);await page.click('#backSave');assert.match(await text('#backError'),/^(Enter|Only)/,a+'/'+b);}
  ok(returns().length===0,'Take back: together 1 to the number still out');
  await page.fill('#backReturned','2');await page.fill('#backLost','1');await page.fill('#backNote',' One broke ');ok(await text('#backPreview')==='After saving: 1 stays out.','Take back: "1 stays out"');
  await twice('backSave');await closed('#backDialog');
  ok(returns().length===1&&JSON.stringify(returns()[0].body)===JSON.stringify({p_loan:later.id,p_left:4,p_returned:2,p_lost:1,p_note:'One broke'}),'Take back: a double click sends once, with the number shown as p_left');
  ok((await loanRow(later).innerText()).includes('Lost or broken: One broke'),'The note about lost ones is shown on the loan');
  ok(scissors.on_hand===10&&await loanRow(later).locator('[data-left]').innerText()==='1'&&/2 came back, 1 lost or broken\. 1 stays out\. 10 in stock now/.test(await text('#itemsSay'))&&await focusOn(later.id),'Take back: only what came back is in stock; the row, the message and the focus are right');
  await takeBack(later).click();later.returned_qty=2;later.qty=6;await page.click('#backSave');await has('#backError','changed meanwhile');await has('#backLeft','3');
  ok(await text('#backError')==='This loan was changed meanwhile. Look at it again.'&&await page.inputValue('#backReturned')==='1','Changed meanwhile: the message, the number is read again, what was typed stays');
  await page.fill('#backReturned','3');await page.click('#backSave');await closed('#backDialog');await loanRow(later).waitFor({state:'detached'});
  ok(later.closed_at&&await text('#loansCount')==='4 open, 1 late'&&await focusOn('loansSearch'),'Nothing left: the loan leaves the list');
  await takeBack(soon).click();n=returns().length;hook=lostAfter('library_return_item');await page.fill('#backReturned','1');await page.click('#backSave');await has('#backError','is out now');hook=null;
  ok(/may or may not be saved\. 2 were out and 1 is out now/.test(await text('#backError'))&&await text('#backLeft')==='1'&&returns().length===n+1&&await page.inputValue('#backReturned')==='','Answer lost, saved: the loan is read again and nothing is sent twice');
  await page.click('#backSave');ok(returns().length===n+1&&/^Enter/.test(await text('#backError')),'Then Save needs a new number');
  hook=lostBefore('library_return_item');await page.fill('#backReturned','1');await page.click('#backSave');await has('#backError','as before');hook=null;ok(await page.inputValue('#backReturned')==='1','Answer lost, not saved: "1 is still out, as before", the number stays');
  let offline=true;hook=async(m,t,run)=>offline&&/loan|return/.test(t)?'lost':run();await page.click('#backSave');await has('#backError','cannot be read right now');n=returns().length;
  ok(/Check the loan/.test(await text('#backSave')),'Offline: the button checks and does not send');offline=false;await page.click('#backSave');await has('#backError','as before');ok(returns().length===n&&soon.returned_qty===1,'Back online: only the loan is read');
  hook=lostAfter('library_return_item');await page.click('#backSave');await has('#backError','Nothing more to take back');hook=null;ok(!(await shown('#backSave'))&&soon.closed_at,'Answer lost, all back: nothing can be sent any more');
  await page.click('#backDialog .modal-footer [data-items-close]');await closed('#backDialog');ok(await loanRow(soon).count()===0,'The finished loan left the list');
  await takeBack(old).click();await page.fill('#backReturned','0');await page.fill('#backLost','1');await page.click('#backSave');await closed('#backDialog');ok(globe.on_hand===2&&old.lost_qty===1&&old.closed_at,'All lost, archived item: finished, the stock does not change');

  // ---- Finished ----
  const handed=addLoan(card,ravi,10,0,{due_at:null,closed_at:new Date().toISOString()});await filter('finished');
  const result=l=>loanRow(l).locator('td[data-label="Result"]').innerText();
  ok(await loanRow(handed).count()===1&&await result(handed)==='10 handed out'&&await result(later)==='5 came back, 1 lost'&&await result(old)==='1 lost'&&await result(soon)==='2 came back'&&await page.locator('[data-take-back]').count()===0,'Finished: how many came back, were lost or were handed out');
  ok(await text('#loansCount')==='4 finished loans'&&!(await shown('#loansMore')),'Finished: the count');
  const extra=[];for(let i=1;i<=115;i++)extra.push(addLoan(card,ravi,i,0,{due_at:null,closed_at:new Date(Date.now()-i*3600000).toISOString()}));
  await filter('finished');const order=()=>page.locator('#loansBody tr[data-loan]').evaluateAll(r=>r.map(e=>e.dataset.loan));
  ok((await order()).length===50&&await text('#loansCount')==='The newest 50 finished loans'&&(await order())[0]===[handed,old,soon,later].sort((a,b)=>a.closed_at<b.closed_at?1:a.closed_at>b.closed_at?-1:a.id<b.id?1:-1)[0].id,'Finished: the newest 50 first');
  await page.fill('#loansSearch','asha');ok(/0 found in the newest 50 finished loans\. Show more/.test(await text('#loansCount')),'Finished: a search says that it looks in the loans shown');await page.fill('#loansSearch','');
  addLoan(card,ravi,1,0,{due_at:null,closed_at:new Date().toISOString()});await page.click('#loansMore');await page.waitForFunction(()=>document.querySelectorAll('#loansBody tr').length>50);
  ok(await page.evaluate(()=>document.activeElement.dataset.loan===document.querySelectorAll('#loansBody tr')[50].dataset.loan),'"Show more": focus goes to the first new row');
  await page.click('#loansMore');await page.waitForFunction(()=>document.getElementById('loansMore').hidden);const all=await order();
  ok(all.length===119&&new Set(all).size===119&&all.at(-1)===extra.at(-1).id,'"Show more" reaches the oldest, no row twice when a loan was finished meanwhile');await filter('all');

  // ---- History ----
  await showItems();await act(scissors,'history').click();await page.waitForSelector('#historyBody tr');
  ok(/Returned/.test(await text('#historyBody'))&&/Lent/.test(await text('#historyBody'))&&/One broke/.test(await text('#historyBody')),'The item\'s history says "Lent" and "Returned"');await page.keyboard.press('Escape');

  // ---- 390 px ----
  await page.setViewportSize({width:390,height:844});await act(optics,'lend').click();await choose('test',asha);assert.ok(await noScroll(),'lend');await page.keyboard.press('Escape');await closed('#lendDialog');
  await lentOut();assert.ok(await noScroll(),'scroll');assert.ok(await page.isHidden('#loansTable thead'),'head');ok(await loanRow(late).evaluate(e=>getComputedStyle(e).display)==='block','390 px: each loan is a block, no sideways scroll');
  await takeBack(far).click();ok(await noScroll(),'390 px: the windows have no sideways scroll');await page.keyboard.press('Escape');await closed('#backDialog');
  for(const width of [768,1001,1280]){await page.setViewportSize({width,height:900});assert.ok(await noScroll(),'loans '+width);await showItems();assert.ok(await noScroll(),'items '+width);await lentOut();}
  ok(true,'768 to 1280 px: no sideways scroll');

  // ---- Failed reads ----
  hook=lostBefore('library_get_students');await signOut();await signIn('librarian@test.local');await openPage();ok(await shown('#itemsView')&&!(await shown('#loansView')),'A new sign-in starts with the items');
  await lentOut();ok(/No connection/.test(await text('#loansError'))&&/Unknown student/.test(await loanRow(late).innerText()),'Names cannot be read: says so, the loans are there');
  hook=null;await page.click('#loansRetryBtn');await has('#loansBody','Asha Rao');ok(!(await shown('#loansError')),'"Try again" reads the names');
  hook=async(m,t,run)=>t==='library_item_loans'?'lost':run();await page.click(MENU);await has('#loansError','may be old');ok((await loanNames()).length===2,'A failed read keeps the list and says that it may be old');hook=null;await page.click('#loansRetryBtn');await page.waitForSelector('#loansError',{state:'hidden'});
  const fresh=addItem('kit','Magnifier set',1);addLoan(fresh,asha,1,3);await lentOut();await has('#loansBody','Magnifier set');ok(true,'An item added by someone else gets its name');

  // ---- More than 1,000 open loans ----
  const many=Array.from({length:120},(_,i)=>addStudent(`Bulk Student ${i+1}`,`B-${i+1}`,'5','A'));for(let i=0;i<2100;i++)addLoan(scissors,many[i%120],1,20+i/100);
  n=log.length;await lentOut();const reads=log.slice(n).filter(l=>l.table==='library_item_loans'),names=log.slice(n).filter(l=>l.table==='rpc/library_get_students');
  ok(await text('#loansCount')==='2103 open, 1 late'&&(await loanNames()).length===2103,'More than 1,000 open loans: all 2,103 are there');
  ok(reads.length===3&&reads.every(r=>r.params.order==='id.asc'&&r.params.limit==='1000')&&names.map(r=>r.body.p_ids.length).sort((a,b)=>a-b).join()==='20,50,50','Read 1,000 at a time in a fixed order, names 50 ids at a time');
  db.library_item_loans=db.library_item_loans.filter(l=>!many.some(s=>s.id===l.student_id));

  // ---- Sign out with a window open ----
  await lentOut();await takeBack(late).click();await page.evaluate(()=>window.LibrarianSignin.signOut().then(()=>showLoginPage()));
  ok(!(await page.evaluate(()=>document.getElementById('backDialog').open))&&await page.locator('#loansBody tr[data-loan]').count()===0&&!/Asha/.test(await page.evaluate(()=>document.getElementById('page-items').textContent+document.getElementById('lendDialog').textContent+document.getElementById('backDialog').textContent)),'Sign out: the window closes and no names stay on the page');

  // ---- Migrations 014 and 017 not applied ----
  students014=false;await signIn('admin@test.local');await openPage();await act(optics,'lend').click();await page.fill('#lendSearch','asha');await has('#lendFound','migration 014');
  ok(await text('#lendFound')==='Student search is not set up on the school database yet. Ask the admin to run migration 014.','Without migration 014: the student search says so');await page.keyboard.press('Escape');await closed('#lendDialog');
  await lentOut();ok(/migration 014/.test(await text('#loansError'))&&(await loanNames()).length===3,'Without migration 014: the loans are there without names');students014=true;await signOut();
  const SETUP='Lending is not set up on the school database yet. Ask the admin to run migration 017.';
  loans017=false;await page.evaluate(()=>document.getElementById('toastContainer').replaceChildren());await signIn('librarian@test.local');await openPage();await page.waitForTimeout(200);
  ok(await page.locator('[data-item-action="lend"]').count()===0&&await row(optics).count()===1&&!(await shown('#itemsError'))&&await page.locator('.toast.error').count()===0,'Without migration 017: the items are there, without Lend buttons and without an error');
  await act(optics,'stock').click();await page.fill('#stockQty','1');await page.click('#stockSave');await closed('#stockDialog');ok(optics.on_hand===5,'Without migration 017: Update stock works as before');
  await lentOut();ok(await text('#loansError')===SETUP&&!(await shown('#loansTable'))&&!(await shown('#loansRetryBtn')),'Without migration 017: "Lent out" says what to do');
  loans017=true;await showItems();await openPage();await act(optics,'lend').waitFor();hook=async(m,t,run)=>{if(t==='rpc/library_issue_item')throw new PgError('PGRST202','Could not find the function',404);return run();};
  await act(optics,'lend').click();await choose('asha',asha);await page.click('#lendSave');await has('#lendError',SETUP);hook=null;ok(true,'Only the function missing: the same message in the window');await page.keyboard.press('Escape');await closed('#lendDialog');

  if(SHOTS){ // ordinary made-up data only
   db.library_items=db.library_items.filter(i=>i!==evil);db.library_item_loans=db.library_item_loans.filter(l=>l!==far);late.note='For the science fair';addLoan(scissors,ravi,4,-1);addLoan(scissors,gone,2,2);addLoan(optics,meera,1,9);
   await openPage();await act(optics,'lend').waitFor();await row(evil).waitFor({state:'detached'});await act(optics,'lend').click();await choose('meera',meera);await page.fill('#lendQty','2');await page.fill('#lendNote','For the science club');await shot('lend');await page.keyboard.press('Escape');await closed('#lendDialog');
   await lentOut();await page.evaluate(()=>{document.activeElement.blur();scrollTo(0,0);});await shot('lent-out');await takeBack(late).click();await page.fill('#backReturned','1');await shot('take-back');await page.keyboard.press('Escape');
  }

  ok(!log.some(l=>/^library_item/.test(l.table)&&l.method!=='GET'),'Loans, items and history are never written directly');
  ok(!(await page.evaluate(()=>window.__xss)),'No HTML from the database was run');
  ok(errors.length===0,'No page errors'+(errors.length?': '+errors.join(' | '):''));
  console.log(`PASS: ${passed} checks (lending kits and materials: lend, hand out, lent out, finished, take back, lost connection, 1,000+ loans, migrations 014 and 017 missing)`);
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1);});
