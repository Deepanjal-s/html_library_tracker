// The admin "Bulk import" page: books, kits and materials from a CSV file into the school database. Everything is
// stubbed: the PIN service, the school's Supabase REST API with a small in-memory library_import_catalog that follows
// the rules of backend migration 016, and Firebase. Nothing real is contacted. Made-up data only.
// supabase-js comes from the CDN, or from SUPABASE_JS=<path to dist/umd/supabase.js> to run offline.
// SCREENSHOTS=<folder> also saves bulk-import-*.png there.
// Run from the repository root: node test/library_bulk_import_browser.cjs (Playwright installed or PLAYWRIGHT_MODULE set).
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const SITE='https://library.test',PROJECT='https://stub.supabase.co',SCHOOL='school-1';
const b64=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
const ANON=`${b64({alg:'HS256',typ:'JWT'})}.${b64({role:'anon',iss:'supabase'})}.sig`;
const FIREBASE=`window.firebase={apps:[],initializeApp(){this.apps.push(1);},auth:Object.assign(()=>({onAuthStateChanged(cb){setTimeout(()=>cb(null));},
 signInWithPopup:async()=>{},signOut:async()=>{}}),{GoogleAuthProvider:function(){}})};`;
const uuid=()=>crypto.randomUUID(),now=()=>new Date().toISOString();
class PgError extends Error{constructor(code,message,status=400){super(message);this.code=code;this.status=status;}}

// ---------- The school database (made-up rows) ----------
const db={library_books:[],library_copies:[],library_loans:[],library_reservations:[],library_items:[]};
const addBook=(d,b)=>{const row={id:uuid(),school_id:SCHOOL,author:null,isbn:null,tags:[],created_at:now(),...b};d.library_books.push(row);return row;};
const late=addBook(db,{title:'TEST-020 Late Book',author:'Made-up Author',isbn:'111'});
db.library_copies.push({id:uuid(),school_id:SCHOOL,book_id:late.id,accession_no:'9001',status:'available',created_at:now()});
db.library_items.push({id:uuid(),school_id:SCHOOL,kind:'kit',name:'TEST-090 Old Kit',on_hand:4,archived:true});
const users={'admin@test.local':['library','admin'],'librarian@test.local':['library','librarian']};
let currentUser=null;

// library_import_catalog, following the rules of migration 016.
const tidy=v=>String(v??'').trim().replace(/\s+/g,' '),same=v=>tidy(v).toLowerCase(),isbnKey=v=>String(v||'').replace(/[^0-9Xx]/g,'').toUpperCase();
function importCatalog(payload,dryRun){
 if(users[currentUser.email][1]!=='admin')throw new PgError('42501','Library admin access required.',403);
 if(payload.rows.length>5000)throw new PgError('22023','At most 5000 rows.');
 const d=dryRun?JSON.parse(JSON.stringify(db)):db,duplicates=[],errors=[],madeBy=new Map();
 const n={books_new:0,books_existing:0,kits_new:0,kits_existing:0,materials_new:0,materials_existing:0};
 for(const r of payload.rows){
  const name=tidy(r.name);
  if(!['book','kit','material'].includes(r.type)){errors.push({row:r.row,message:'Unknown type.'});continue;}
  if(!name){errors.push({row:r.row,message:'Name is missing.'});continue;}
  if(name.length>500){errors.push({row:r.row,message:'Name is too long (500 letters at most).'});continue;}
  let found;
  if(r.type==='book'){
   const key=isbnKey(r.isbn),twins=d.library_books.filter(b=>same(b.title)===same(name)&&same(b.author)===same(r.author));
   found=key?d.library_books.find(b=>isbnKey(b.isbn)===key)||twins.find(b=>!isbnKey(b.isbn)):twins[0];
  }else found=d.library_items.find(i=>i.kind===r.type&&same(i.name)===same(name));
  if(found){
   n[r.type+'s_existing']++;const first=madeBy.get(found.id);
   duplicates.push({row:r.row,type:r.type,name,...(first?{where:'file',same_as_row:first}:{where:'library'})});continue;
  }
  n[r.type+'s_new']++;
  const made=r.type==='book'?addBook(d,{title:name,author:tidy(r.author)||null,isbn:tidy(r.isbn)||null,tags:r.tags}):
   {id:uuid(),school_id:SCHOOL,kind:r.type,name,unit:r.unit,class:r.class,subject:r.subject,contents:r.contents,returnable:r.returnable,on_hand:0,archived:false};
  if(r.type!=='book')d.library_items.push(made);
  madeBy.set(made.id,r.row);
 }
 return {dry_run:dryRun,...n,duplicates:duplicates.slice(0,1000),errors:errors.slice(0,1000),errors_total:errors.length};
}
// adminMode: what library_is_admin does; importMode: 'ok', 'missing' (function not there) or 'offline'; importDelay in ms.
let adminMode='ok',importMode='ok',importDelay=0;const imports=[],outside=[];
function rest(method,url,body){
 const name=url.pathname.replace('/rest/v1/','');
 if(name==='rpc/ledger_school_id')return SCHOOL;
 if(name==='rpc/library_count_students')return 0;
 if(name==='rpc/library_is_admin'){if(adminMode==='error')throw new PgError('XX000','made-up failure',500);return users[currentUser.email][1]==='admin';}
 if(name==='rpc/library_import_catalog'){
  if(importMode==='missing')throw new PgError('PGRST202','Could not find the function public.library_import_catalog(dry_run, payload) in the schema cache',404);
  imports.push({dry:body.dry_run,rows:body.payload.rows});return importCatalog(body.payload,body.dry_run);
 }
 if(name==='app_access'){const [app_name,app_role]=users[currentUser.email];return [{app_name,app_role,is_active:true,school_id:SCHOOL}];}
 if(method!=='GET'||!(name in db))throw new PgError('42P01',`not expected: ${method} ${name}`,404);
 return name==='library_loans'?[]:db[name].slice(Number(url.searchParams.get('offset')||0)).slice(0,1000);
}

// ---------- The CSV files (made-up) ----------
const FILE=`Type,NAME,Author,ISBN,Tags,Unit,Class,Subject,Contents,Returnable,Stock
book,"TEST-101 Sun, Moon and Stars",Made-up Author,978-0-00-000101-1,space;class6,,,,,,25
Book,TEST-102 Rivers,Made-up Author,,,,,,,,3
kit,TEST-103 Magnet Kit,,,,box,6,Science,"2 magnets, 1 compass",yes,4
material,TEST-104 Chart Paper,,,,sheet,,Art,,no,100
book,  test-102   RIVERS ,made-up author,,,,,,,,
book,TEST-020 Late Book (reprint),Somebody Else,1-1-1,,,,,,,
kit,test-090 old kit,,,,,,,,,
toy,TEST-105 Ball,,,,,,,,,
kit,,,,,,,,,,
kit,TEST-106 Weather Kit,,,,,,,,maybe,
book,${'L'.repeat(501)},,,,,,,,,
`;
const LONG='W'.repeat(200),HOSTILE=`title,author,"<img src=x onerror=window.__xss=1>"
<img src=x onerror=window.__xss=2>${LONG},<b>Bold</b>,1
<IMG SRC=x onerror=window.__xss=2>${LONG},<b>bold</b>,1
<img src=x onerror=window.__xss=3>,,1
`;
const BAD=`type,name,returnable
<img src=x onerror=window.__xss=4>,TEST-107 Bad Type,
kit,TEST-108 Bad Value,<img src=x onerror=window.__xss=5>
`;
const PHONE=`type,name,author,returnable
book,TEST-201 Little Boats,Made-up Author,
book,TEST-202 A Very Long Made-up Title About Many Small Boats On One Big River,Made-up Author,
kit,TEST-203 Circuit Kit,,yes
material,TEST-204 Glue Stick,,no
book,TEST-201 little boats,Made-up Author,
kit,TEST-103 Magnet Kit,,
globe,TEST-205 Globe,,
kit,TEST-206 Rope Kit,,perhaps
`;

(async()=>{
 const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE}:{})});
 let passed=0;const ok=(cond,msg)=>{assert.ok(cond,msg);passed++;console.log('ok -',msg);};
 try{
  const page=await browser.newPage({viewport:{width:1280,height:900}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
  page.on('filechooser',()=>{}); // keeps Playwright listening for file pickers, or a quick key press can come before it listens
  await page.route('**/*',async route=>{
   const request=route.request(),url=new URL(request.url());let body={};try{body=request.postDataJSON()||{};}catch{}
   if(url.hostname==='sso.technikh.com')return route.fulfill({status:401,headers:{'Access-Control-Allow-Origin':SITE,'Access-Control-Allow-Credentials':'true'},json:{error:{code:'SIGN_IN_REQUIRED',message:'Sign in.'}}});
   if(url.hostname==='expressjs-api-intranet-nameserver.onrender.com')return route.fulfill({json:{success:true,name:'Test School',config:{url:PROJECT,anonKey:ANON}}});
   if(url.hostname==='html-library-tracker.onrender.com'||url.hostname==='localhost')return route.abort();
   if(url.origin===PROJECT){
    const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'GET,POST,PATCH,DELETE,OPTIONS','Access-Control-Expose-Headers':'*'};
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
    if(url.pathname==='/auth/v1/token'){
     currentUser={email:body.email,id:'u-'+body.email.split('@')[0]};
     const exp=Math.floor(Date.now()/1000)+3600,token=`${b64({alg:'HS256',typ:'JWT'})}.${b64({sub:currentUser.id,role:'authenticated',exp})}.sig`;
     return route.fulfill({headers,json:{access_token:token,token_type:'bearer',expires_in:3600,expires_at:exp,refresh_token:'r',user:{id:currentUser.id,email:currentUser.email,user_metadata:{}}}});
    }
    if(url.pathname==='/auth/v1/user')return route.fulfill({headers,json:{id:currentUser.id,email:currentUser.email,user_metadata:{}}});
    if(url.pathname==='/auth/v1/logout')return route.fulfill({status:204,headers});
    if(url.pathname.endsWith('/library_import_catalog')){
     if(importDelay)await new Promise(r=>setTimeout(r,importDelay));
     if(importMode==='offline')return route.abort();
    }
    try{return await route.fulfill({headers,json:rest(request.method(),url,body)});}
    catch(e){return route.fulfill({status:e.status||400,headers,json:{code:e.code,message:e.message,details:null,hint:null}});}
   }
   if(url.hostname==='www.gstatic.com')return route.fulfill({body:url.pathname.includes('firebase-app')?FIREBASE:'',contentType:'text/javascript'});
   if(url.hostname==='cdn.jsdelivr.net'&&url.pathname.includes('supabase-js')){
    if(process.env.SUPABASE_JS)return route.fulfill({body:fs.readFileSync(process.env.SUPABASE_JS),contentType:'text/javascript'});
    return route.continue();
   }
   if(url.pathname.includes('chart.js'))return route.fulfill({body:'window.Chart=function(){return {destroy(){},update(){}};};',contentType:'text/javascript'});
   if(url.hostname!=='library.test'){if(!/cdn|unpkg/.test(url.hostname))outside.push(url.href);return route.fulfill({body:'',contentType:'text/javascript'});}
   const name=url.pathname==='/'?'index.html':url.pathname.slice(1);if(!fs.existsSync(name))return route.fulfill({status:404,body:''});
   route.fulfill({body:fs.readFileSync(name),contentType:name.endsWith('.js')?'text/javascript':'text/html'});
  });
  const nav=name=>page.click(`#mainNav button[data-page="${name}"]`);
  const shot=async name=>{if(process.env.SCREENSHOTS)await page.locator('#bulkImport').screenshot({path:path.join(process.env.SCREENSHOTS,`bulk-import-${name}.png`)});};
  async function signIn(email){
   await page.click('#librarianPinBtn');
   if(await page.isVisible('#librarianPinStep')){await page.fill('#librarianPin','5050');await page.click('#librarianPinSubmit');}
   await page.waitForSelector('#librarianEmailStep',{state:'visible'});
   const asked=page.waitForResponse(r=>r.url().endsWith('/rpc/library_is_admin')&&r.request().method()==='POST');
   await page.fill('#librarianEmail',email);await page.fill('#librarianPassword','right-password');await page.click('#librarianSubmit');
   await asked;await page.waitForFunction(()=>document.getElementById('statusText').textContent==='Online');
  }
  const signOut=async()=>{await page.click('#logoutBtn');await page.waitForSelector('#loginPage',{state:'visible'});};
  const shown=async()=>{const out=[];for(const [name,id] of [['settings','#bulkImport'],['catalog','#bulkOpenBtn']]){await nav(name);out.push(await page.isVisible(id));}return out.join();};
  const status=()=>page.textContent('#bulkStatus');
  const choose=(text,name='books.csv')=>page.setInputFiles('#bulkFile',{name,mimeType:'text/csv',buffer:Buffer.from(text)});
  const said=text=>page.waitForFunction(t=>document.getElementById('bulkStatus').textContent.includes(t),text);
  const preview=async(text,want='Preview:')=>{await choose(text);await said(want);};
  const count=async(what,col)=>(await page.locator(`#bulkPreview tr:has(td:text-is("${what}")) td[data-count="${col}"]`).textContent()).trim();
  const counts=async()=>{const out=[];for(const what of ['Books','Kits','Materials'])out.push(await count(what,'new')+'/'+await count(what,'existing'));return out.join(' ');};
  const lines=id=>page.locator(`#${id} li`).allTextContents();
  const download=async button=>{const [file]=await Promise.all([page.waitForEvent('download'),page.click(button)]);return [file.suggestedFilename(),fs.readFileSync(await file.path(),'utf8')];};
  const real=()=>imports.filter(i=>!i.dry).length;
  const fits=width=>page.evaluate(w=>document.documentElement.scrollWidth<=w&&[...document.querySelectorAll('#bulkImport, #bulkPreview, .bulk-list')].every(e=>e.scrollWidth<=e.clientWidth),width);

  // ---- Older Google mode: the old book import is gone, students still come from a CSV file ----
  await page.goto(SITE+'/');await page.waitForFunction(()=>document.getElementById('librarianPinBtn').onclick);
  await page.evaluate(()=>enterApp({uid:'g-1',email:'google@test.local',displayName:'Google User'}));
  ok(await shown()==='false,false','Google mode: no bulk import');
  ok(/Books are now imported by an admin after "Librarian: school PIN \+ email"/.test(await page.innerText('#page-catalog .search-bar'))&&await page.locator('button:has-text("Import CSV"):visible').count()===0,'Google mode: one line in the Catalog in place of "Import CSV"');
  ok(await page.evaluate(()=>typeof window.importBooksCSV)==='undefined','The old importBooksCSV is gone');
  await nav('settings');
  const [students]=await Promise.all([page.waitForEvent('filechooser'),page.click('button:has-text("Import students CSV")')]);
  await students.setFiles({name:'students.csv',mimeType:'text/csv',buffer:Buffer.from('id,name,class\nTEST-001,Test Student 001,6A')});
  await page.waitForSelector('.toast:has-text("Imported 1 students")');
  ok(await page.evaluate(()=>JSON.parse(localStorage.getItem('lib_students')).map(s=>s.name+s.class).join())==='Test Student 0016A','Google mode: "Import students CSV" still imports students');
  await page.evaluate(()=>localStorage.clear());await page.reload();await page.waitForFunction(()=>document.getElementById('librarianPinBtn').onclick);

  // ---- Only an admin sees it ----
  await signIn('librarian@test.local');
  ok(await shown()==='false,false','Librarian: no "Bulk import" in Settings and no "Import" in the Catalog');
  await signOut();adminMode='error';await signIn('admin@test.local');
  ok(await shown()==='false,false','library_is_admin fails: not shown');
  await signOut();adminMode='ok';await signIn('admin@test.local');
  await page.waitForFunction(()=>!document.getElementById('bulkImport').hidden);
  ok(await shown()==='true,true','Admin: "Bulk import" in Settings and "Import" in the Catalog');
  await page.click('#bulkOpenBtn');
  ok(await page.isVisible('#bulkImport')&&await page.evaluate(()=>document.activeElement.id)==='bulkChooseBtn','"Import" in the Catalog opens Settings at "Bulk import"');
  ok(/Stock starts at 0\. Librarians add the stock later\./.test(await page.innerText('#bulkImport')),'The page says that stock starts at 0');
  const [chooser]=await Promise.all([page.waitForEvent('filechooser'),page.keyboard.press('Enter')]);
  ok(!chooser.isMultiple(),'Keyboard: Enter on "Choose CSV file" opens the file picker');

  // ---- Template ----
  const [templateName,template]=await download('#bulkTemplateBtn');
  ok(templateName==='library_import_template.csv'&&template.startsWith('type,name,author,isbn,tags,unit,class,subject,contents,returnable\n'),'Template: every column');
  await preview(template);
  ok(await counts()==='1/0 1/0 1/0','Template: its three example rows can be read');

  // ---- Preview: counts, duplicates, problem rows; nothing saved ----
  const before=JSON.stringify(db);
  await preview(FILE);
  ok(await counts()==='2/2 1/1 1/0','Preview: new and already there, for books, kits and materials');
  const dup=await lines('bulkDuplicates');
  ok(dup.length===3&&/^line 6: same as line 3 /.test(dup[0])&&/^line 7: already in the library/.test(dup[1])&&/^line 8: already in the library/.test(dup[2]),'Preview: duplicates in the file and in the library, with their lines');
  const bad=await lines('bulkProblems');
  ok(bad.length===4&&/^line 9: Unknown type "toy"/.test(bad[0])&&/^line 10: The name is missing/.test(bad[1])&&/^line 11: Returnable must be yes or no, not "maybe"/.test(bad[2])&&/^line 12: Name is too long/.test(bad[3]),'Preview: problem rows from the page and from the database, in file order');
  ok(await status()==='Preview: nothing has been saved yet. 4 new, 3 already there, 4 problem rows.','Preview: one sentence with all the counts');
  ok(await page.getAttribute('#bulkStatus','aria-live')==='polite'&&await page.locator('#bulkStatus #bulkPreview, [aria-live] .bulk-list').count()===0,'The sentence is announced, the long lists are not');
  ok(/Columns that are not used: stock\./.test(await page.textContent('#bulkPreview')),'Preview: says that the stock column is not used');
  ok(JSON.stringify(db)===before&&real()===0,'Preview: nothing was saved');
  ok(!JSON.stringify(imports.at(-1).rows).includes('stock')&&imports.at(-1).rows[0].row===2&&imports.at(-1).rows[0].tags.join()==='space,class6','The rows are sent with their line number and tags, without stock');
  const [problemName,problemCsv]=await download('#bulkProblemsBtn');
  ok(problemName==='library_import_problems.csv'&&problemCsv.split('\n').length===5&&problemCsv.startsWith('line,problem,type,name,')&&/\n9,"Unknown type ""toy""\. Use book, kit or material\.",toy,TEST-105 Ball,/.test(problemCsv),'Problem rows can be downloaded as CSV');
  await shot('preview-1280');

  // ---- Cancel and another file forget the preview ----
  await page.click('#bulkCancelBtn');
  ok(await status()===''&&await page.innerHTML('#bulkPreview')===''&&!(await page.isVisible('#bulkConfirmBtn'))&&await page.evaluate(()=>document.activeElement.id)==='bulkChooseBtn','Cancel forgets the preview');
  await preview(FILE);importDelay=700;await choose('title\nTEST-110 Slow File');
  ok(await status()==='Checking the file…'&&await page.innerHTML('#bulkPreview')===''&&!(await page.isVisible('#bulkConfirmBtn')),'Another file: the old preview is gone at once');
  await page.waitForTimeout(100);importDelay=0;await preview('title\nTEST-111 Quick File\nTEST-112 Quick File','2 new');
  await page.waitForTimeout(900);
  ok(await count('Books','new')==='2','A late answer for the older file is ignored');

  // ---- Import now, with a double click ----
  await preview(FILE);importDelay=300;
  await page.dblclick('#bulkConfirmBtn');await page.evaluate(()=>document.getElementById('bulkConfirmBtn').click());
  ok(await page.isDisabled('#bulkChooseBtn')&&await page.isDisabled('#bulkCancelBtn'),'While it is saving, no other file and no Cancel');
  await said('Import finished: 4 new, 3 already there, 4 problem rows.');importDelay=0;
  ok(real()===1,'A double click on "Import now" sends once');
  ok(await counts()==='2/2 1/1 1/0'&&!(await page.isVisible('#bulkConfirmBtn'))&&await page.isVisible('#bulkProblemsBtn'),'Result: the counts, no second "Import now", problem rows can still be downloaded');
  ok(await page.evaluate(()=>document.activeElement.id)==='bulkCancelBtn'&&await page.textContent('#bulkCancelBtn')==='Close','Keyboard: the focus goes to "Close"');
  await shot('result-1280');
  ok(db.library_copies.length===1&&db.library_items.filter(i=>i.name!=='TEST-090 Old Kit').every(i=>i.on_hand===0)&&db.library_items[0].on_hand===4,'No copies, stock 0, and the old kit keeps its stock');
  const chart=db.library_items.find(i=>i.name==='TEST-104 Chart Paper');
  ok(chart.kind==='material'&&chart.returnable===false&&chart.unit==='sheet','The other columns are saved too');
  await nav('catalog');await page.waitForSelector('#catalogBody tr:has-text("TEST-101 Sun, Moon and Stars")');
  const row=title=>page.locator('#catalogBody tr',{hasText:title});
  for(const title of ['TEST-101 Sun, Moon and Stars','TEST-102 Rivers'])ok(await row(title).count()===1&&/Out of stock/.test(await row(title).textContent()),`Catalog: "${title}" is there once, "Out of stock"`);
  ok(!/Out of stock/.test(await row('TEST-020').textContent()),'Catalog: the book that was there keeps its copy');

  // ---- The same file again: nothing new ----
  await page.click('#bulkOpenBtn');const saved=JSON.stringify(db);
  await preview(FILE,'Nothing new to import: 0 new, 7 already there, 4 problem rows.');
  ok(!(await page.isVisible('#bulkConfirmBtn'))&&await counts()==='0/4 0/2 0/1'&&JSON.stringify(db)===saved,'The same file again: nothing new and no "Import now"');

  // ---- Text from the file is never run as HTML ----
  await preview(HOSTILE);
  ok(await count('Books','new')==='2'&&/<IMG SRC=x onerror=window.__xss=2>/.test((await lines('bulkDuplicates'))[0]),'HTML in a title is shown as text');
  await page.setViewportSize({width:390,height:844});ok(await fits(390),'390 px: a very long word does not make the page scroll sideways');await page.setViewportSize({width:1280,height:900});
  await page.click('#bulkConfirmBtn');await said('Import finished');
  await nav('catalog');await page.waitForSelector('#catalogBody tr:has-text("onerror=window.__xss=2")');
  await page.click('#bulkOpenBtn');await preview(BAD,'2 problem rows');
  ok(/Unknown type "<img src=x/.test((await lines('bulkProblems'))[0])&&/not "<img src=x/.test((await lines('bulkProblems'))[1]),'HTML in a bad row is shown as text');
  ok(await page.locator('#bulkImport img, #catalogBody img, #bulkPreview b, #catalogBody b').count()===0&&await page.evaluate(()=>window.__xss)===undefined,'No HTML from the file reached the page');

  // ---- Files and databases that cannot be used ----
  const calls=imports.length;
  await preview('title\n'+Array.from({length:5001},(_,i)=>`TEST Many ${i}`).join('\n'),'The file has 5001 rows');
  ok(/at most 5000/.test(await status())&&imports.length===calls&&!(await page.isVisible('#bulkActions')),'5001 rows: refused before anything is sent');
  await preview('author\nSomebody','needs a "name" column');ok(imports.length===calls,'A file without names: refused before anything is sent');
  await preview('title\n'+Array.from({length:1203},()=>'TEST-102 Rivers').join('\n').replace('TEST-102 Rivers','TEST-113 One New Book'));
  ok((await lines('bulkDuplicates')).at(-1)==='and 201 more'&&await count('Books','existing')==='1201','More than 1000 duplicates: the first 1000 and how many more');
  importMode='offline';await page.click('#bulkConfirmBtn');await said('did not finish');
  ok(/No connection/.test(await status())&&await page.isEnabled('#bulkConfirmBtn')&&await page.isVisible('#bulkDuplicates'),'No connection: says so, and "Import now" can be pressed again');
  importMode='ok';await page.keyboard.press('Enter');await said('Import finished: 2 new');
  ok(db.library_books.filter(b=>b.title==='TEST-113 One New Book').length===1,'Keyboard: "Import now" again after the connection is back');
  importMode='missing';await preview(FILE,'Bulk import is not set up on the school database yet. Ask the admin to run migration 016.');
  ok(!(await page.isVisible('#bulkActions')),'Function missing: says to run migration 016');importMode='ok';
  users['admin@test.local'][1]='librarian';await preview(FILE,'Only an admin of the school library can import.');ok(true,'No longer an admin: the database refuses and the page says so');
  users['admin@test.local'][1]='admin';

  // ---- 390 px ----
  await page.setViewportSize({width:390,height:844});
  await nav('catalog');ok(await page.isVisible('#bulkOpenBtn')&&await page.evaluate(()=>document.documentElement.scrollWidth<=390),'390 px: Catalog with "Import" has no sideways scroll');
  await page.click('#bulkOpenBtn');await preview(PHONE);await page.click('.bulk-help summary');
  ok(await counts()==='2/1 1/1 1/0'&&await fits(390),'390 px: the preview has no sideways scroll');
  await page.click('.bulk-help summary');await shot('preview-390');
  await page.click('#bulkConfirmBtn');await said('Import finished');ok(await fits(390),'390 px: the result has no sideways scroll');await shot('result-390');
  await page.setViewportSize({width:1280,height:900});

  // ---- Sign out forgets everything ----
  await preview('title\nTEST-120 Not Imported');await signOut();
  ok(await status()===''&&await page.innerHTML('#bulkPreview')==='','Sign out forgets the preview');
  await signIn('librarian@test.local');ok(await shown()==='false,false','A librarian who signs in next does not see it');
  ok(!db.library_books.some(b=>/TEST-120|TEST-11[012]/.test(b.title)),'Nothing that was only previewed is in the database');
  ok(outside.length===0,'No request to any other site'+(outside.length?': '+outside.join(' '):''));
  ok(errors.length===0,'No page errors'+(errors.length?': '+errors.join(' | '):''));
  console.log(`PASS: ${passed} checks (bulk import: admins only, preview, import, duplicates, problem rows, 390 px)`);
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1);});
