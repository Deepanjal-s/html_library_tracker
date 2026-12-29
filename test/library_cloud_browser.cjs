// Librarian books/copies/loans/reservations on the school database, "Import from this browser", and the
// student's loans and reservations. Everything is stubbed: the PIN service, a small in-memory stand-in for the
// school's Supabase REST API (enough of PostgREST for this page), the SSO server and Firebase. Made-up data only.
// supabase-js comes from the CDN, or from SUPABASE_JS=<path to dist/umd/supabase.js> to run offline.
// Run from the repository root: node test/library_cloud_browser.cjs (Playwright installed or PLAYWRIGHT_MODULE set).
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fs=require('node:fs'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const SITE='https://library.test',PROJECT='https://stub.supabase.co',SCHOOL='school-1',DAY=86400000;
const b64=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
const ANON=`${b64({alg:'HS256',typ:'JWT'})}.${b64({role:'anon',iss:'supabase'})}.sig`;
const FIREBASE=`window.firebase={apps:[],initializeApp(){this.apps.push(1);},auth:Object.assign(()=>({onAuthStateChanged(cb){setTimeout(()=>cb(null));},
 signInWithPopup:async()=>{window.__googleClicked=true;},signOut:async()=>{}}),{GoogleAuthProvider:function(){}})};`;
const uuid=()=>crypto.randomUUID(),iso=t=>new Date(t).toISOString();

// ---------- The school database (made-up rows) ----------
const S1='11111111-1111-4111-8111-111111111111',S2='22222222-2222-4222-8222-222222222222';
const db={
 students:[{id:S1,school_id:SCHOOL,admission_number:'TEST-001',name:'Test Student 001',class:'8',section:'A'},
  {id:S2,school_id:SCHOOL,admission_number:'TEST-002',name:'Test Student 002',class:'8',section:'A'}],
 library_books:[],library_copies:[],library_loans:[],library_reservations:[],
};
function seed(){
 const book=(title,isbn)=>{const b={id:uuid(),school_id:SCHOOL,title,author:'Made-up Author',isbn,tags:['test'],legacy_id:null,created_at:iso(Date.now()-30*DAY)};db.library_books.push(b);return b;};
 const copy=(b,acc)=>{const c={id:uuid(),school_id:SCHOOL,book_id:b.id,accession_no:acc,status:'available',legacy_id:null,created_at:b.created_at};db.library_copies.push(c);return c;};
 const late=book('TEST-020 Late Book','111');const lateCopy=copy(late,'9001');
 db.library_loans.push({id:uuid(),school_id:SCHOOL,copy_id:lateCopy.id,student_id:S1,issued_at:iso(Date.now()-20*DAY),due_at:iso(Date.now()-6*DAY),returned_at:null,issued_by:null,legacy_id:null});
 const wanted=book('TEST-021 Wanted Book','222');copy(wanted,'9002');
 db.library_reservations.push({id:uuid(),school_id:SCHOOL,book_id:wanted.id,student_id:S2,status:'pending',loan_id:null,decided_by:null,legacy_id:null,created_at:iso(Date.now()-DAY),updated_at:iso(Date.now()-DAY)});
}
seed();
let currentUser=null;const users={'admin@test.local':['ledger','admin'],'librarian@test.local':['library','librarian']};
const isbnKey=v=>String(v||'').replace(/[^0-9Xx]/g,'').toUpperCase();
class PgError extends Error{constructor(code,message,status=409){super(message);this.code=code;this.status=status;}}
function insertRow(table,row,d=db){
 const r={id:uuid(),created_at:iso(Date.now()),updated_at:iso(Date.now()),legacy_id:null,...row};
 if(table==='library_books'){if(isbnKey(r.isbn)&&d.library_books.some(b=>isbnKey(b.isbn)===isbnKey(r.isbn)))throw new PgError('23505','duplicate key value violates unique constraint "library_books_isbn"');r.tags=r.tags||[];}
 if(table==='library_copies'){if(d.library_copies.some(c=>c.accession_no===r.accession_no))throw new PgError('23505','duplicate key value violates unique constraint "library_copies_school_id_accession_no_key"');r.status=r.status||'available';}
 if(table==='library_loans'){
  r.issued_at=r.issued_at||iso(Date.now());r.due_at=r.due_at||iso(new Date(r.issued_at).getTime()+14*DAY);r.returned_at=r.returned_at||null;
  if(!('issued_by' in row))r.issued_by=r.legacy_id?null:currentUser&&currentUser.id;
  if(!r.returned_at&&d.library_loans.some(l=>l.copy_id===r.copy_id&&!l.returned_at))throw new PgError('23505','duplicate key value violates unique constraint "library_loans_one_open"');
 }
 if(table==='library_reservations'){r.status=r.status||'pending';
  if(['pending','approved'].includes(r.status)&&d.library_reservations.some(x=>x.student_id===r.student_id&&x.book_id===r.book_id&&['pending','approved'].includes(x.status)))throw new PgError('23505','duplicate key value violates unique constraint "library_reservations_one_open"');}
 d[table].push(r);return r;
}
// library_import_local, following migration 013's rules (legacy ids, ISBN merge, admission-number matching).
function importLocal(payload,dryRun){
 const d=dryRun?JSON.parse(JSON.stringify(db)):db;const n={books_new:0,books_duplicate:0,books_merged_isbn:0,copies_new:0,copies_duplicate:0,copies_conflict:0,loans_new:0,loans_duplicate:0,
  loans_unmatched_student:0,loans_unmatched_book:0,loans_conflict:0,reservations_new:0,reservations_duplicate:0,reservations_unmatched_student:0,reservations_unmatched_book:0,reservations_conflict:0,skipped_invalid:0};
 const adm=Object.fromEntries((payload.students||[]).map(s=>[s.id,s.admissionNumber]));const unmatched=[];
 const student=id=>d.students.find(s=>s.admission_number===(adm[id]||id));
 for(const b of payload.books||[]){
  if(!b.id||!b.title){n.skipped_invalid++;continue;}
  if(d.library_copies.some(c=>c.legacy_id===b.id)){n.books_duplicate++;n.copies_duplicate++;continue;}
  let book=d.library_books.find(x=>isbnKey(b.isbn)&&isbnKey(x.isbn)===isbnKey(b.isbn));
  if(book)n.books_merged_isbn++;else{book=insertRow('library_books',{school_id:SCHOOL,title:b.title,author:b.author||null,isbn:b.isbn||null,tags:b.tags||[],legacy_id:b.id},d);n.books_new++;}
  insertRow('library_copies',{school_id:SCHOOL,book_id:book.id,accession_no:b.id,legacy_id:b.id,status:b.status==='archived'?'archived':'available'},d);n.copies_new++;
 }
 for(const l of [...(payload.loans||[])].sort((a,b)=>String(a.issuedAt).localeCompare(String(b.issuedAt)))){
  if(d.library_loans.some(x=>x.legacy_id===l.id)){n.loans_duplicate++;continue;}
  const s=student(l.studentId);if(!s){n.loans_unmatched_student++;if(!unmatched.includes(l.studentId))unmatched.push(l.studentId);continue;}
  const c=d.library_copies.find(x=>x.legacy_id===l.bookId);if(!c){n.loans_unmatched_book++;continue;}
  try{insertRow('library_loans',{school_id:SCHOOL,copy_id:c.id,student_id:s.id,issued_at:l.issuedAt,due_at:l.dueAt,returned_at:l.returnedAt,legacy_id:l.id},d);n.loans_new++;}catch{n.loans_conflict++;}
 }
 for(const r of payload.reservations||[]){
  if(d.library_reservations.some(x=>x.legacy_id===r.id)){n.reservations_duplicate++;continue;}
  const s=student(r.studentId);if(!s){n.reservations_unmatched_student++;if(!unmatched.includes(r.studentId))unmatched.push(r.studentId);continue;}
  const c=d.library_copies.find(x=>x.legacy_id===r.bookId);if(!c){n.reservations_unmatched_book++;continue;}
  try{insertRow('library_reservations',{school_id:SCHOOL,book_id:c.book_id,student_id:s.id,status:r.status,legacy_id:r.id},d);n.reservations_new++;}catch{n.reservations_conflict++;}
 }
 return {...n,dry_run:dryRun,unmatched_students:unmatched};
}
const calls=[];
// Backend migration 014: library_find_students / library_get_students / library_count_students, following its rules. rpcMode switches to
// "function not there yet" (PGRST202) or "no Library access" (42501); rpcDelay slows chosen searches (stale-answer test).
let rpcMode='ok',countMode='ok';const rpcDelay={},rpcLog=[];
const studentCols=s=>({id:s.id,admission_number:s.admission_number,name:s.name,class:s.class,section:s.section,roll_number:s.roll_number||null});
function studentRpc(path,body){
 if(path==='rpc/library_count_students'){
  rpcLog.push({fn:'count'});const mode=rpcMode!=='ok'?rpcMode:countMode;
  if(mode==='missing')throw new PgError('PGRST202','Could not find the function public.library_count_students without parameters in the schema cache',404);
  if(mode==='denied')throw new PgError('42501','Library access required.',403);
  return db.students.filter(s=>s.status!=='inactive').length;
 }
 if(rpcMode==='missing')throw new PgError('PGRST202',`Could not find the function public.${path.slice(4)} in the schema cache`,404);
 if(rpcMode==='denied')throw new PgError('42501','Library access required.',403);
 const [,role]=users[currentUser.email];
 if(path==='rpc/library_find_students'){
  const q=String(body.p_query??'').trim().toLowerCase();rpcLog.push({fn:'find',q:body.p_query,limit:body.p_limit});
  if(q.length<2&&!(q===''&&['admin','super_admin'].includes(role)))throw new PgError('22023','Type at least 2 characters to search for a student.',400);
  return db.students.filter(s=>s.status!=='inactive'&&(q===''||s.name.toLowerCase().includes(q)||s.admission_number.toLowerCase().startsWith(q)))
   .sort((a,b)=>a.name.toLowerCase().localeCompare(b.name.toLowerCase())).slice(0,Math.max(1,Math.min(body.p_limit??20,50))).map(studentCols);
 }
 const ids=body.p_ids||[];rpcLog.push({fn:'get',n:ids.length});
 if(ids.length>50)throw new PgError('22023','Ask for at most 50 students at a time.',400);
 return db.students.filter(s=>ids.includes(s.id)).map(studentCols);
}
function rest(method,url,body,headers){
 const path=url.pathname.replace('/rest/v1/','');calls.push(`${method} ${path}`);
 if(path==='rpc/ledger_school_id')return SCHOOL;
 if(['rpc/library_find_students','rpc/library_get_students','rpc/library_count_students'].includes(path))return studentRpc(path,body);
 if(path==='rpc/library_import_local'){calls.push(`import dry_run=${body.dry_run}`);return importLocal(body.payload,body.dry_run);}
 if(path==='rpc/library_issue_reservation'){
  const r=db.library_reservations.find(x=>x.id===body.p_reservation);const c=db.library_copies.find(x=>x.id===body.p_copy);
  if(!r||!['pending','approved'].includes(r.status))throw new PgError('P0001','This reservation cannot be issued.',400);
  const loan=insertRow('library_loans',{school_id:SCHOOL,copy_id:c.id,student_id:r.student_id});Object.assign(r,{status:'issued',loan_id:loan.id,decided_by:currentUser.id});return loan;
 }
 if(path==='app_access'){const a=users[currentUser&&currentUser.email];return a?[{app_name:a[0],app_role:a[1],is_active:true,school_id:SCHOOL}]:[];}
 if(!(path in db))throw new PgError('42P01','relation does not exist',404);
 // Row-level security: a Library-only account cannot read students (the Ledger's students policy).
 const visible=()=>path==='students'&&users[currentUser.email][0]!=='ledger'?[]:db[path];
 const filters=[...url.searchParams].filter(([k])=>!['select','order','limit','offset','columns'].includes(k));
 const match=row=>filters.every(([k,v])=>{const x=row[k];
  if(v==='is.null')return x==null;if(v==='not.is.null')return x!=null;if(v.startsWith('eq.'))return String(x)===v.slice(3);
  if(v.startsWith('in.('))return v.slice(4,-1).split(',').includes(String(x));throw new Error('filter '+k+'='+v);});
 if(method==='GET'){
  let rows=visible().filter(match);const order=url.searchParams.get('order');
  if(order){const [col,dir]=order.split('.');rows=[...rows].sort((a,b)=>(String(a[col]??'')<String(b[col]??'')?-1:String(a[col]??'')>String(b[col]??'')?1:0)*(dir==='desc'?-1:1));}
  // Like Supabase: at most 1,000 rows per request, whatever limit was asked for.
  const from=Number(url.searchParams.get('offset')||0);return rows.slice(from,from+Math.min(1000,Number(url.searchParams.get('limit')||1000)));
 }
 if(method==='POST')return (Array.isArray(body)?body:[body]).map(r=>insertRow(path,r));
 if(method==='PATCH'){const rows=db[path].filter(match);rows.forEach(r=>Object.assign(r,body,{updated_at:iso(Date.now())}));return rows;}
 if(method==='DELETE'){const rows=db[path].filter(match);db[path]=db[path].filter(r=>!rows.includes(r));return rows;}
}
// ---------- Student routes of the SSO server (W15a), for student S1 ----------
let studentSignedIn=false;
function library(method,path,body){
 const book=id=>db.library_books.find(b=>b.id===id);
 if(path==='/api/library/my-loans')return db.library_loans.filter(l=>l.student_id===S1).map(l=>{const c=db.library_copies.find(x=>x.id===l.copy_id),b=book(c.book_id);
  return {id:l.id,book_id:b.id,title:b.title,author:b.author,accession_no:c.accession_no,issued_at:l.issued_at,due_at:l.due_at,returned_at:l.returned_at,overdue:!l.returned_at&&new Date(l.due_at)<new Date()};});
 if(path==='/api/library/my-reservations')return db.library_reservations.filter(r=>r.student_id===S1).map(r=>({id:r.id,book_id:r.book_id,title:book(r.book_id).title,author:book(r.book_id).author,status:r.status,created_at:r.created_at,updated_at:r.updated_at}));
 if(path==='/api/library/catalog')return db.library_books.map(b=>{const cs=db.library_copies.filter(c=>c.book_id===b.id&&c.status==='available');
  return {id:b.id,title:b.title,author:b.author,isbn:b.isbn,tags:b.tags,copies:cs.length,available:cs.filter(c=>!db.library_loans.some(l=>l.copy_id===c.id&&!l.returned_at)).length};}).filter(b=>b.copies>0);
 if(method==='POST'&&path==='/api/library/reservations'){
  if(!book(body.bookId))throw new PgError('LIBRARY_RULE','Book not found.',400);
  try{const r=insertRow('library_reservations',{school_id:SCHOOL,book_id:body.bookId,student_id:S1});return {id:r.id,book_id:r.book_id,status:r.status,created_at:r.created_at};}
  catch{throw new PgError('LIBRARY_RULE','You already have an open reservation for this book.',400);}
 }
 const m=path.match(/^\/api\/library\/reservations\/([^/]+)\/cancel$/);
 if(method==='POST'&&m){const r=db.library_reservations.find(x=>x.id===m[1]&&x.student_id===S1&&x.status==='pending');
  if(!r)throw new PgError('LIBRARY_RULE','Reservation not found or it can no longer be cancelled.',400);r.status='cancelled';return {id:r.id,status:r.status};}
 throw new PgError('NOT_FOUND','This endpoint does not exist.',404);
}

// ---------- This browser's old data (made-up) ----------
const LOCAL={
 lib_books:[{id:'bk_1',title:'TEST-001 Atlas',author:'Made-up Author',isbn:'333',tags:['maps'],status:'borrowed',borrowedBy:'TEST-001'},
  {id:'bk_2',title:'TEST-002 Poems',author:'Made-up Poet',isbn:'',tags:[],status:'available'},
  {id:'bk_3',title:'TEST-003 Same ISBN as Wanted',isbn:'2-2-2',tags:[],status:'available'}],
 lib_students:[{id:'TEST-001',admissionNumber:'TEST-001',name:'Test Student 001'},{id:'TEST-009',admissionNumber:'TEST-009',name:'Test Student 009'}],
 lib_transactions:[{id:'tx_1',bookId:'bk_1',studentId:'TEST-001',type:'borrow',createdAt:iso(Date.now()-3*DAY),dueDate:iso(Date.now()+11*DAY)},
  {id:'tx_2',bookId:'bk_2',studentId:'TEST-009',type:'borrow',createdAt:iso(Date.now()-2*DAY)}],
 lib_reservations:[{id:'res_1',bookId:'bk_2',studentId:'TEST-001',status:'pending',createdAt:iso(Date.now()-DAY)}],
 lib_reasons:['Typo'],
};

(async()=>{
 const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE}:{})});
 let passed=0;const ok=(cond,msg)=>{assert.ok(cond,msg);passed++;console.log('ok -',msg);};
 try{
  const ctx=await browser.newContext({viewport:{width:1280,height:900}});
  const page=await ctx.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.accept(d.type()==='prompt'?(page.__prompt||d.defaultValue()):undefined));
  await page.route('**/*',async route=>{
   const request=route.request(),url=new URL(request.url());let body={};try{body=request.postDataJSON()||{};}catch{}
   if(url.hostname==='sso.technikh.com'){
    const headers={'Access-Control-Allow-Origin':SITE,'Access-Control-Allow-Credentials':'true','Access-Control-Allow-Headers':'content-type,x-csrf-token'};
    const json=(status,data)=>route.fulfill({status,headers,json:data});
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
    const session={student:{name:'Test Student 001'},school:{name:'Test School'},accountKey:'a',csrfToken:'csrf-1',expiresAt:Date.now()+3600000,passwords:true,mustSetPassword:false};
    if(url.pathname==='/api/auth/session')return studentSignedIn?json(200,session):json(401,{error:{code:'SIGN_IN_REQUIRED',message:'Sign in.'}});
    if(url.pathname==='/api/auth/logout'){studentSignedIn=false;return route.fulfill({status:204,headers});}
    if(url.pathname==='/api/auth/login'){if(body.classPin!=='123456')return json(401,{error:{code:'STUDENT_REJECTED',message:"Those details didn't work."}});studentSignedIn=true;return json(200,session);}
    // Like the real server: every POST must be JSON.
    if(request.method()==='POST'&&!(request.headers()['content-type']||'').startsWith('application/json'))return json(415,{error:{code:'JSON_REQUIRED',message:'Send an application/json request.'}});
    if(url.pathname.startsWith('/api/library/')){
     if(!studentSignedIn)return json(401,{error:{code:'SIGN_IN_REQUIRED',message:'Sign in.'}});
     if(request.method()==='POST'&&request.headers()['x-csrf-token']!=='csrf-1')return json(403,{error:{code:'CSRF_REQUIRED',message:'Refresh.'}});
     try{const data=library(request.method(),url.pathname,body);return json(request.method()==='POST'&&url.pathname.endsWith('/reservations')?201:200,{data});}
     catch(e){return json(e.status,{error:{code:e.code,message:e.message}});}
    }
    return json(404,{error:{code:'NOT_FOUND',message:'no'}});
   }
   if(url.hostname==='expressjs-api-intranet-nameserver.onrender.com')return route.fulfill({json:body.pin==='5050'?{success:true,name:'Test School',config:{url:PROJECT,anonKey:ANON}}:{success:false}});
   if(url.hostname==='html-library-tracker.onrender.com'||url.hostname==='localhost')return route.abort();
   if(url.origin===PROJECT){
    const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'GET,POST,PATCH,DELETE,OPTIONS','Access-Control-Expose-Headers':'*'};
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
    if(url.pathname==='/auth/v1/token'){
     if(!(body.email in users)||body.password!=='right-password')return route.fulfill({status:400,headers,json:{error:'invalid_grant',error_description:'Invalid login credentials',msg:'Invalid login credentials'}});
     currentUser={email:body.email,id:'u-'+body.email.split('@')[0]};
     const token=`${b64({alg:'HS256',typ:'JWT'})}.${b64({sub:currentUser.id,role:'authenticated',exp:Math.floor(Date.now()/1000)+3600})}.sig`;
     return route.fulfill({headers,json:{access_token:token,token_type:'bearer',expires_in:3600,expires_at:Math.floor(Date.now()/1000)+3600,refresh_token:'r',user:{id:currentUser.id,email:currentUser.email,user_metadata:{full_name:currentUser.email.split('@')[0]}}}});
    }
    if(url.pathname==='/auth/v1/user')return route.fulfill({headers,json:{id:currentUser.id,email:currentUser.email,user_metadata:{}}});
    if(url.pathname==='/auth/v1/logout')return route.fulfill({status:204,headers});
    const wait=url.pathname==='/rest/v1/rpc/library_find_students'?rpcDelay[String(body.p_query||'').trim().toLowerCase()]||0:0;
    if(wait)await new Promise(r=>setTimeout(r,wait));
    try{
     const out=rest(request.method(),url,body,request.headers());
     const single=(request.headers()['accept']||'').includes('vnd.pgrst.object');
     if(single&&Array.isArray(out)){if(out.length!==1)return route.fulfill({status:406,headers,json:{code:'PGRST116',message:'JSON object requested, multiple (or no) rows returned'}});return route.fulfill({headers,json:out[0]});}
     return route.fulfill({status:request.method()==='POST'&&!url.pathname.includes('/rpc/')?201:200,headers,json:out});
    }catch(e){return route.fulfill({status:e.status||400,headers,json:{code:e.code,message:e.message,details:null,hint:null}});}
   }
   if(url.hostname==='www.gstatic.com')return route.fulfill({body:url.pathname.includes('firebase-app')?FIREBASE:'',contentType:'text/javascript'});
   if(url.hostname==='cdn.jsdelivr.net'&&url.pathname.includes('supabase-js')){
    if(process.env.SUPABASE_JS)return route.fulfill({body:fs.readFileSync(process.env.SUPABASE_JS),contentType:'text/javascript'});
    return route.continue();
   }
   if(url.pathname.includes('chart.js'))return route.fulfill({body:'window.Chart=function(){return {destroy(){},update(){}};};',contentType:'text/javascript'});
   if(url.hostname!=='library.test')return route.fulfill({body:'',contentType:'text/javascript'});
   const name=url.pathname==='/'?'index.html':url.pathname.slice(1);if(!fs.existsSync(name))return route.fulfill({status:404,body:''});
   route.fulfill({body:fs.readFileSync(name),contentType:name.endsWith('.js')?'text/javascript':'text/html'});
  });

  // ---- No typed-in Supabase settings any more, and no project in the page ----
  await page.goto(SITE+'/');await page.waitForFunction(()=>document.getElementById('librarianPinBtn').onclick);
  ok(await page.locator('#supabaseUrl, #supabaseKey').count()===0,'Settings: the Supabase URL/key fields are gone');
  const sources=['index.html','library-cloud.js','librarian-signin.js','library-student-sso.js','library-import.js','library-student-api.js'].map(f=>fs.readFileSync(f,'utf8')).join('\n');
  ok(!/lib_supabase_(url|key)/.test(sources),'No lib_supabase_url / lib_supabase_key anywhere');
  ok(!/https:\/\/[a-z0-9]{20}\.supabase\.co/.test(sources),'No hard-coded Supabase project');
  // This browser's old data, set before the librarian signs in.
  await page.evaluate(local=>{for(const [k,v] of Object.entries(local))localStorage.setItem(k,JSON.stringify(v));},LOCAL);
  const snapshot=()=>page.evaluate(()=>JSON.stringify(Object.keys(localStorage).filter(k=>k.startsWith('lib_')).sort().map(k=>[k,localStorage.getItem(k)])));
  const before=await snapshot();
  const localFilter=await page.innerHTML('#catalogFilter');
  ok(!/Out of stock/.test(localFilter),'Older mode: the catalog filter has no "Out of stock"');
  await page.reload();await page.waitForFunction(()=>document.getElementById('librarianPinBtn').onclick);

  // ---- Librarian (Ledger admin: can see students) ----
  async function librarianSignIn(email){
   await page.click('#librarianPinBtn');
   if(await page.isVisible('#librarianPinStep')){await page.fill('#librarianPin','5050');await page.click('#librarianPinSubmit');}
   await page.waitForSelector('#librarianEmailStep',{state:'visible'});
   await page.fill('#librarianEmail',email);await page.fill('#librarianPassword','right-password');await page.click('#librarianSubmit');
   await page.waitForFunction(()=>document.body.classList.contains('cloud-mode')&&document.getElementById('statusText').textContent==='Online');
  }
  await librarianSignIn('admin@test.local');
  const nav=async name=>{await page.click(`#mainNav button[data-page="${name}"]`);await page.waitForTimeout(150);};
  ok(await page.isVisible('#importBanner'),'Dashboard: import banner shows because this browser has old data');
  ok(/1 overdue loan/.test(await page.textContent('#recentActivity')),'Dashboard: overdue loans are counted');
  await nav('catalog');
  await page.waitForSelector('#catalogBody tr[data-copy]');
  const lateRow=page.locator('#catalogBody tr',{hasText:'TEST-020 Late Book'});
  ok(/overdue/.test(await lateRow.textContent())&&/Test Student 001 \(@TEST-001\)/.test(await lateRow.textContent()),'Catalog: an overdue copy shows "overdue" and who has it');

  // Add a book with its first copy, then a second copy.
  await page.click('button:has-text("+ Add Book")');
  ok(await page.isVisible('#bookAccession')&&!(await page.isVisible('#bookStatus')),'Add book (school database): accession no. instead of a status');
  await page.fill('#bookTitle','TEST-030 New Book');await page.fill('#bookAuthor','Made-up Writer');await page.fill('#bookIsbn','978-0-00-000030-0');await page.fill('#bookTags','#science #test');
  await page.fill('#bookAccession','5001');await page.click('#bookModal button:has-text("Save")');
  await page.waitForSelector('#catalogBody tr:has-text("Copy #5001")');
  ok(db.library_books.some(b=>b.title==='TEST-030 New Book'&&b.tags.join()==='science,test')&&db.library_copies.some(c=>c.accession_no==='5001'),'Add book: library_books + library_copies rows written');
  page.__prompt='5002';await page.locator('#catalogBody tr:has-text("Copy #5001") [data-cloud-action="add-copy"]').click();
  await page.waitForSelector('#catalogBody tr:has-text("Copy #5002")');
  ok(db.library_copies.filter(c=>c.book_id===db.library_books.find(b=>b.title==='TEST-030 New Book').id).length===2,'Add copy: a second copy of the same book');
  await page.click('button:has-text("+ Add Book")');await page.fill('#bookTitle','TEST-031 Same ISBN');await page.fill('#bookIsbn','9780000000300');await page.fill('#bookAccession','5003');
  await page.click('#bookModal button:has-text("Save")');await page.waitForSelector('.toast:has-text("same ISBN"), .toast:has-text("ISBN already exists")');
  ok(!db.library_books.some(b=>b.title==='TEST-031 Same ISBN'),'Add book with an ISBN that exists: refused with "add a copy instead"');
  await page.click('#bookModal .modal-close');

  // Issue copy 5001 to TEST-002 (due date from the database default), then return it.
  await page.locator('#catalogBody tr:has-text("Copy #5001") [data-cloud-action="issue"]').click();
  ok(/TEST-030 New Book \(#5001\)/.test(await page.inputValue('#borrowBook')),'Issue: the copy is filled in');
  ok(/14 days/.test(await page.textContent('#cloudBorrowHint')),'Issue: the 14-day due date is explained');
  await page.fill('#borrowStudent','Test Student 002 (@TEST-002)');await page.click('#borrowModal button:has-text("Submit")');
  await page.waitForSelector('#catalogBody tr:has-text("Copy #5001"):has-text("on loan")');
  const loan=db.library_loans.find(l=>l.copy_id===db.library_copies.find(c=>c.accession_no==='5001').id);
  ok(loan&&loan.student_id===S2&&Math.round((new Date(loan.due_at)-new Date(loan.issued_at))/DAY)===14&&loan.issued_by==='u-admin','Issue: loan written for TEST-002, due 14 days later (database default), issued by the librarian');
  await page.locator('#catalogBody tr:has-text("Copy #5002") [data-cloud-action="issue"]').click();
  await page.fill('#borrowStudent','@TEST-404');await page.click('#borrowModal button:has-text("Submit")');
  await page.waitForSelector('.toast:has-text("Student not found")');ok(true,'Issue to an unknown student is refused');
  await page.click('#borrowModal .modal-close');
  await nav('transactions');
  ok(await page.locator('#txBody tr').count()===2&&/overdue/.test(await page.textContent('#txBody')),'Loans page: both open loans, overdue shown');
  await page.selectOption('#txFilter','overdue');ok(await page.locator('#txBody tr').count()===1,'Loans page: "Overdue" filter');
  await page.selectOption('#txFilter','all');
  await page.locator('#txBody tr:has-text("TEST-030") [data-cloud-action="return"]').click();
  await page.waitForSelector('#txBody tr:has-text("TEST-030"):has-text("returned")');
  ok(loan.returned_at!=null,'Return: returned_at set');

  // Reservations: approve, then issue (picks a free copy), and cancel.
  await nav('reservations');await page.waitForSelector('#adminReservations [data-res]');
  const res=db.library_reservations[0];
  await page.locator(`[data-res="${res.id}"] [data-cloud-action="approve"]`).click();
  await page.waitForFunction(id=>/approved/.test(document.querySelector(`[data-res="${id}"]`).textContent),res.id);
  ok(res.status==='approved'&&res.decided_by==='u-admin','Reservation approved');
  await page.locator(`[data-res="${res.id}"] [data-cloud-action="issue-res"]`).click();
  await page.waitForFunction(()=>/No open reservations/.test(document.getElementById('adminReservations').textContent));
  ok(res.status==='issued'&&db.library_loans.some(l=>l.id===res.loan_id&&l.student_id===S2),'Reservation issued: loan made through library_issue_reservation');
  ok(/TEST-021 Wanted Book/.test(await page.textContent('#activeBorrowedBooks')),'Currently borrowed list shows the issued book');
  await nav('students');ok(/TEST-001/.test(await page.textContent('#studentsPageList')),'Students page lists the Ledger students (read only)');
  // ---- W18: the count comes from library_count_students; "—" when it cannot be counted ----
  const activeCount=()=>db.students.filter(s=>s.status!=='inactive').length;
  ok(await page.textContent('#totalStudents')===String(activeCount())&&activeCount()>0,'Students page: "Total Students" shows library_count_students');
  ok(await page.textContent('#studentCount')===`(${activeCount()})`,'Dashboard: "Students (N)" shows library_count_students');
  ok(rpcLog.some(r=>r.fn==='count'),'The count is asked through library_count_students');
  countMode='denied';await page.evaluate(()=>window.LibraryCloud.refresh());
  ok(await page.textContent('#totalStudents')==='—'&&await page.textContent('#studentCount')==='','Count refused (42501): "Total Students" shows "—" and the dashboard count is blank');
  ok(await page.locator('#toastContainer .toast.error').filter({hasText:/Library access|schema cache|count/i}).count()===0,'Count refused: no error pop-up for the count');
  countMode='missing';await page.evaluate(()=>window.LibraryCloud.refresh());
  ok(await page.textContent('#totalStudents')==='—'&&await page.textContent('#studentCount')==='','Count function missing: "Total Students" shows "—"');
  countMode='ok';await page.evaluate(()=>window.LibraryCloud.refresh());
  ok(await page.textContent('#totalStudents')===String(activeCount()),'Count is back after the function answers again');

  // ---- W17: students through library_find_students (014), never the students table ----
  const finds=()=>rpcLog.filter(r=>r.fn==='find');
  await page.fill('#studentSearch','TEST-002');await page.waitForFunction(()=>/Test Student 002/.test(document.getElementById('studentsPageList').textContent));
  ok(!/Test Student 001/.test(await page.textContent('#studentsPageList')),'Students page: search by admission number goes through library_find_students');
  await page.fill('#studentSearch','x');await page.waitForTimeout(400);
  ok(/Type at least 2 letters/.test(await page.textContent('#studentsPageList')),'Students page: one letter asks for at least 2');
  await page.fill('#studentSearch','');
  await nav('catalog');await page.locator('#catalogBody tr:has-text("Copy #5002") [data-cloud-action="issue"]').click();
  let n=finds().length;
  await page.click('#borrowStudent');await page.keyboard.type('T');await page.waitForTimeout(500);
  ok(finds().length===n&&/Type at least 2 letters/.test(await page.textContent('#studentAutocomplete')),'Picker: 1 character sends nothing and says "Type at least 2 letters"');
  await page.fill('#borrowStudent','');n=finds().length;
  await page.type('#borrowStudent','Test Stu',{delay:40});await page.waitForSelector('#studentAutocomplete .item[data-value]');
  ok(finds().length===n+1&&finds().at(-1).q==='Test Stu','Picker: typing quickly sends one search after the pause (debounced)');
  await page.fill('#borrowStudent','zzz-nobody');await page.waitForSelector('#studentAutocomplete :text("No students found")');ok(true,'Picker: "No students found"');
  rpcDelay['test student 00']=900;n=finds().length;
  await page.fill('#borrowStudent','Test Student 00');await page.waitForTimeout(400);
  ok(/Searching/.test(await page.textContent('#studentAutocomplete')),'Picker: shows "Searching…" while waiting');
  await page.fill('#borrowStudent','Test Student 002');await page.waitForSelector('#studentAutocomplete .item[data-value]');
  await page.waitForTimeout(900);
  const items=await page.locator('#studentAutocomplete .item[data-value]').allTextContents();
  ok(finds().length===n+2&&items.length===1&&/Test Student 002/.test(items[0]),'Picker: the slow answer to the older query is ignored');
  delete rpcDelay['test student 00'];
  await page.click('#studentAutocomplete .item[data-value]');
  ok(await page.inputValue('#borrowStudent')==='Test Student 002 (@TEST-002)','Picker: picking fills the student');
  await page.click('#borrowModal button:has-text("Submit")');
  await page.waitForSelector('#catalogBody tr:has-text("Copy #5002"):has-text("on loan")');
  const picked=db.library_loans.find(l=>l.copy_id===db.library_copies.find(c=>c.accession_no==='5002').id&&!l.returned_at);
  ok(picked&&picked.student_id===S2,'Picker: the loan is issued with the picked student_id');
  await page.locator('#catalogBody tr:has-text("Copy #5002") [data-cloud-action="return"]').click();
  await page.waitForSelector('#catalogBody tr:has-text("Copy #5002"):has-text("available")');
  await page.locator('#catalogBody tr:has-text("Copy #5002") [data-cloud-action="issue"]').click();
  rpcMode='missing';await page.click('#borrowStudent');await page.keyboard.type('Test S');
  await page.waitForSelector('#studentAutocomplete :text("run migration 014")');ok(true,'Picker: function missing says "ask the admin to run migration 014"');
  rpcMode='denied';await page.fill('#borrowStudent','Test St');await page.click('#borrowStudent');
  await page.waitForSelector('#studentAutocomplete :text("does not have Library access")');ok(true,'Picker: 42501 says the account has no Library access');
  rpcMode='ok';await page.click('#borrowModal .modal-close');
  ok(!calls.includes('GET students'),'The students table is never read directly');

  // ---- Import from this browser: preview, confirm, then a second run is all duplicates ----
  await nav('settings');
  ok(await page.isVisible('#importLocalBtn'),'Settings: "Import from this browser" is shown');
  await page.click('#importLocalBtn');await page.waitForSelector('#importPreview [data-import-headline]');
  const cell=async(what,col)=>(await page.locator(`#importPreview tr:has(td:text-is("${what}")) td[data-count="${col}"]`).textContent()).trim();
  ok(/Preview: nothing has been saved yet/.test(await page.textContent('#importPreview')),'Import preview headline');
  ok(await cell('Books (titles)','new')==='2'&&/joined an existing book with the same ISBN/.test(await page.textContent('#importPreview')),'Preview: 2 new books, 1 joined by ISBN');
  ok(await cell('Copies','new')==='3'&&await cell('Loans','new')==='1'&&await cell('Reservations','new')==='1','Preview: 3 copies, 1 loan, 1 reservation new');
  ok(/@TEST-009.*Test Student 009/s.test(await page.textContent('#importPreview [data-unmatched]')),'Preview: unmatched student listed with the local name');
  ok(!db.library_copies.some(c=>c.legacy_id),'Preview changed nothing in the school database');
  await page.setViewportSize({width:390,height:844});
  ok(await page.evaluate(()=>document.documentElement.scrollWidth<=390),'390 px: import preview has no sideways scroll');
  await page.setViewportSize({width:1280,height:900});
  await page.click('#importConfirmBtn');await page.waitForSelector('#importPreview :text("Import finished.")');
  ok(db.library_copies.filter(c=>c.legacy_id).length===3&&db.library_loans.some(l=>l.legacy_id==='tx_1'),'Import: copies and the loan written');
  await page.click('#importCancelBtn');await page.click('#importLocalBtn');
  await page.waitForSelector('#importPreview :text("Everything here is already in the school database")');
  ok(await page.locator('#importConfirmBtn').count()===0&&await cell('Copies','duplicate')==='3'&&await cell('Loans','duplicate')==='1'&&await cell('Reservations','duplicate')==='1','Second run: all duplicates, nothing to confirm');
  ok(await snapshot()===before,'This browser\'s lib_* data is byte-for-byte unchanged');
  ok(calls.filter(c=>c==='import dry_run=false').length===1,'Only one real import call');
  await nav('catalog');ok(/TEST-001 Atlas/.test(await page.textContent('#catalogBody')),'Imported books appear in the catalog');

  // ---- Out of stock: no copies, or only archived ones; never a book that is only on loan ----
  const stats=async()=>[await page.textContent('#statBooks'),await page.textContent('#statBorrowed'),await page.textContent('#statAvailable')].join();
  const rowsOf=title=>page.locator('#catalogBody tr',{hasText:title}),stock=page.locator('#catalogBody .badge-out');
  ok(await stock.count()===0&&await page.locator('#outOfStockNote').isHidden(),'Every book has an active copy: no "Out of stock" badge and no dashboard line');
  const addBook=(title,...copies)=>{const b=insertRow('library_books',{school_id:SCHOOL,title,author:'Made-up Author',isbn:null,tags:['test']});
   return [b,...copies.map(([accession_no,status])=>insertRow('library_copies',{school_id:SCHOOL,book_id:b.id,accession_no,status}))];};
  const statsBefore=await stats();
  const [empty]=addBook('TEST-040 No Copies Yet');
  addBook('TEST-041 All Archived',['7001','archived'],['7002','archived']);
  addBook('TEST-042 One Archived',['7003','archived']);
  await page.evaluate(()=>window.LibraryCloud.refresh());
  ok(await stats()===statsBefore,'Dashboard: titles without active copies do not change Total / Borrowed / Available');
  const [,onLoan]=addBook('TEST-043 Only On Loan',['7004','available'],['7005','archived']);
  insertRow('library_loans',{school_id:SCHOOL,copy_id:onLoan.id,student_id:S2});
  await page.evaluate(()=>window.LibraryCloud.refresh());
  ok(await rowsOf('TEST-040').count()===1&&/Out of stock/.test(await rowsOf('TEST-040').textContent()),'A book with no copies: one row, "Out of stock"');
  ok(await rowsOf('TEST-041').count()===2&&await rowsOf('TEST-041').locator('.badge-out').count()===1&&/All 2 copies are archived/.test(await rowsOf('TEST-041').first().textContent()),'Only archived copies: a row per copy, "Out of stock" said once');
  ok(await rowsOf('TEST-041').locator('[data-cloud-action="restore-copy"]').count()===2,'Archived copies keep their restore buttons');
  ok(await rowsOf('TEST-043').count()===2&&await rowsOf('TEST-043').locator('.badge-out').count()===0,'A book whose active copy is on loan is not out of stock');
  ok(await rowsOf('TEST-040').locator('.btn-primary').count()===1&&/Add copy/.test(await rowsOf('TEST-040').locator('.btn-primary').textContent()),'Out-of-stock row: "Add copy" is the one main button');
  await page.fill('#catalogSearch','7002');
  ok(await page.locator('#catalogBody tr').count()===1&&await stock.count()===1,'Searching for the second archived copy still says "Out of stock"');
  await page.fill('#catalogSearch','');
  await page.selectOption('#catalogFilter',{label:'Out of stock'});
  const listed=await page.locator('#catalogBody tr strong').allTextContents();
  ok(listed.join('|')==='TEST-040 No Copies Yet|TEST-041 All Archived|TEST-042 One Archived','Filter "Out of stock": each title once, nothing else');
  await page.selectOption('#catalogFilter','archived');
  ok(await page.locator('#catalogBody tr').count()===4,'Filter "Archived": still every archived copy');
  await nav('dashboard');
  ok(await page.textContent('#outOfStockNote')==='3 book titles are out of stock'&&await page.isVisible('#outOfStockNote'),'Dashboard: says how many titles are out of stock');
  // 375 px: badge and button are on the screen without scrolling sideways.
  await page.setViewportSize({width:375,height:812});
  ok(await page.isVisible('#outOfStockNote')&&await page.evaluate(()=>document.documentElement.scrollWidth<=375),'375 px: dashboard has no sideways scroll');
  await nav('catalog');await page.selectOption('#catalogFilter','all');
  const inside=async loc=>{const b=await loc.boundingBox();return Boolean(b)&&b.x>=0&&b.x+b.width<=375;};
  for(const title of ['TEST-040','TEST-041'])ok(await inside(rowsOf(title).locator('.badge-out'))&&await inside(rowsOf(title).locator('.btn-primary')),`375 px: ${title} badge and "Add copy" are on the screen`);
  ok(await page.evaluate(()=>{const t=document.querySelector('#page-catalog .table-wrap');return document.documentElement.scrollWidth<=375&&t.scrollWidth<=t.clientWidth;}),'375 px: catalog has no sideways scroll');
  await page.setViewportSize({width:1280,height:900});
  // Adding a copy, or restoring one, puts the book back in stock.
  page.__prompt='7010';await rowsOf('TEST-040').locator('[data-cloud-action="add-copy"]').click();
  await page.waitForSelector('#catalogBody tr:has-text("Copy #7010"):has-text("available")');
  ok(db.library_copies.some(c=>c.book_id===empty.id&&c.accession_no==='7010')&&await rowsOf('TEST-040').locator('.badge-out').count()===0,'"Add copy" adds the copy and the book is in stock');
  await rowsOf('Copy #7003').locator('[data-cloud-action="restore-copy"]').click();
  await page.waitForSelector('#catalogBody tr:has-text("Copy #7003"):has-text("available")');
  ok(await rowsOf('TEST-042').locator('.badge-out').count()===0&&await page.textContent('#outOfStockNote')==='1 book title is out of stock','Restoring a copy puts the book back in stock');
  await rowsOf('Copy #7003').locator('[data-cloud-action="archive-copy"]').click();
  await page.waitForSelector('#catalogBody tr:has-text("Copy #7003"):has-text("Out of stock")');
  ok(true,'Archiving the last active copy makes the book out of stock');
  await page.selectOption('#catalogFilter','none');

  // ---- Library-only librarian: finds students through the 014 functions ----
  await page.click('#logoutBtn');await page.waitForSelector('#loginPage',{state:'visible'});
  ok(await page.innerHTML('#catalogFilter')===localFilter&&await page.inputValue('#catalogFilter')==='all'&&!(await page.evaluate(()=>getComputedStyle(document.getElementById('outOfStockNote')).display!=='none')),'Sign out: the older filter choices are back and the dashboard line is gone');
  ok(!(await page.evaluate(()=>document.body.classList.contains('cloud-mode'))),'Sign out leaves the school-database mode');
  // 55 more made-up students with past loans, and one loan of a student the school does not return: 58 ids.
  const extra=Array.from({length:55},(_,i)=>({id:uuid(),school_id:SCHOOL,admission_number:`TEST-${100+i}`,name:`Test Student ${100+i}`,class:'7',section:'B',status:i===54?'inactive':'active'}));
  db.students.push(...extra);const ghost=uuid(),copy9001=db.library_copies.find(c=>c.accession_no==='9001').id;
  for(const sid of [...extra.map(x=>x.id),ghost])db.library_loans.push({id:uuid(),school_id:SCHOOL,copy_id:copy9001,student_id:sid,issued_at:iso(Date.now()-40*DAY),due_at:iso(Date.now()-26*DAY),returned_at:iso(Date.now()-30*DAY),issued_by:null,legacy_id:null});
  let gets=rpcLog.length;
  await librarianSignIn('librarian@test.local');
  const getCalls=rpcLog.slice(gets).filter(r=>r.fn==='get').map(r=>r.n).sort((a,b)=>b-a);
  ok(getCalls.join()==='50,8','Names on loans: library_get_students asked in chunks of 50 (50 + 8 ids)');
  ok(/Type at least 2 letters/.test(await page.textContent('#studentQuickList')),'Library-only account: dashboard student search asks for 2 letters (no full list)');
  await nav('transactions');const tx=await page.textContent('#txBody');
  ok(/Test Student 001 \(@TEST-001\)/.test(tx)&&/Test Student 153 \(@TEST-153\)/.test(tx),'Library-only account: loans show names from library_get_students');
  ok(/Test Student 154 \(@TEST-154\)/.test(tx),'Names on loans include a student who has left (inactive)');
  ok(tx.includes(`Student #${ghost.slice(0,6)}`),'A student the school does not return shows "Student #xxxxxx"');
  ok(await page.textContent('#studentCount')===`(${activeCount()})`,'Library-only account: the dashboard count is a number');
  gets=rpcLog.length;await page.evaluate(()=>window.LibraryCloud.refresh());
  ok(!rpcLog.slice(gets).some(r=>r.fn==='get'),'Refresh: names come from the session cache, no new library_get_students call');
  await nav('catalog');await page.locator('#catalogBody tr:has-text("Copy #5002") [data-cloud-action="issue"]').click();
  const hint=await page.textContent('#cloudBorrowHint');
  ok(/14 days/.test(hint)&&!/ask the school admin|cannot see the student list/.test(hint),'Library-only account: the issue dialog no longer says to ask for student access');
  await page.click('#borrowStudent');await page.keyboard.type('TEST-150');await page.waitForSelector('#studentAutocomplete .item[data-value]');
  await page.click('#studentAutocomplete .item[data-value]');await page.click('#borrowModal button:has-text("Submit")');
  await page.waitForSelector('#catalogBody tr:has-text("Copy #5002"):has-text("Test Student 150")');
  ok(db.library_loans.some(l=>l.student_id===extra[50].id&&!l.returned_at),'Library-only account: issues a loan to a student found by admission number');
  await page.setViewportSize({width:390,height:844});
  await nav('students');await page.fill('#studentSearch','Test Student 1');await page.waitForSelector('#studentsPageList table');
  ok(await page.evaluate(()=>document.documentElement.scrollWidth<=390),'390 px: students page search results have no sideways scroll');
  await page.setViewportSize({width:1280,height:900});
  await page.click('#logoutBtn');await page.waitForSelector('#loginPage',{state:'visible'});
  // Migration 014 not applied yet: loans fall back to "Student #", and the issue dialog says what to do.
  rpcMode='missing';await librarianSignIn('librarian@test.local');
  await nav('transactions');ok(/Student #/.test(await page.textContent('#txBody')),'Without migration 014: loans show "Student #xxxxxx"');
  ok(await page.textContent('#totalStudents')==='—'&&await page.textContent('#studentCount')==='','Without migration 014: the count shows "—" (Students page) and is blank on the dashboard');
  await nav('catalog');await page.locator('#catalogBody tr:has-text("TEST-021") [data-cloud-action="issue"]').first().click();
  ok(/run migration 014/.test(await page.textContent('#cloudBorrowHint')),'Without migration 014: the issue dialog says "ask the admin to run migration 014"');
  await page.click('#borrowModal .modal-close');rpcMode='ok';
  ok(!calls.includes('GET students'),'Library-only account never reads the students table');
  // ---- More than 1,000 copies: every page of the list is read ----
  const many={id:uuid(),school_id:SCHOOL,title:'TEST-900 Many Copies',author:null,isbn:null,tags:[],legacy_id:null,created_at:iso(Date.now())};
  const last={...many,id:uuid(),title:'TEST-901 Last Copy'};db.library_books.push(many,last);
  for(let i=0;i<1000;i++)db.library_copies.push({id:uuid(),school_id:SCHOOL,book_id:many.id,accession_no:'M'+String(i).padStart(4,'0'),status:'available',legacy_id:null,created_at:many.created_at});
  db.library_copies.push({id:uuid(),school_id:SCHOOL,book_id:last.id,accession_no:'Z9999',status:'available',legacy_id:null,created_at:many.created_at});
  await page.evaluate(()=>window.LibraryCloud.refresh());await page.click('button[data-page="catalog"]');
  await page.selectOption('#catalogFilter','all');await page.fill('#catalogSearch','TEST-901');
  await page.waitForFunction(()=>/TEST-901/.test(document.querySelector('#catalogBody').textContent));
  const lastRow=await page.textContent('#catalogBody');
  ok(/#Z9999/.test(lastRow)&&!/Out of stock/.test(lastRow),'A copy after the first 1,000 is read, so its book is not "Out of stock"');
  await page.fill('#catalogSearch','');
  await page.click('#logoutBtn');await page.waitForSelector('#loginPage',{state:'visible'});

  // ---- Student: my loans and reservations, reserve and cancel ----
  await page.click('#studentSsoOpenBtn');
  await page.fill('#student-pin','5050');await page.fill('#student-admission','TEST-001');await page.fill('#student-class-pin','123456');await page.fill('#student-phone','9000000001');
  await page.click('#student-signin-submit');
  const box='#studentSsoPage [data-student-library]';
  await page.waitForSelector(`${box} [data-loan-state]`);
  ok(await page.locator(`${box} [data-lib-loans] > [data-loan-state="overdue"]`).count()===1,'Student: my overdue loan is marked overdue');
  ok(/TEST-001 Atlas/.test(await page.textContent(`${box} [data-lib-loans]`)),'Student: the imported loan is in my loans');
  ok(/Overdue: 1/.test(await page.textContent(`${box} [data-loan-summary]`)),'Student: overdue summary');
  ok(/TEST-002 Poems/.test(await page.textContent(`${box} [data-lib-reservations]`)),'Student: the imported reservation is listed');
  await page.fill(`${box} [data-lib-search]`,'TEST-030');
  await page.click(`${box} [data-lib-reserve]`);
  await page.waitForFunction(b=>/TEST-030 New Book/.test(document.querySelector(b+' [data-lib-reservations]').textContent),box);
  const mine=db.library_reservations.find(r=>r.student_id===S1&&db.library_books.find(b=>b.id===r.book_id).title==='TEST-030 New Book');
  ok(mine&&mine.status==='pending','Student: reserve writes a pending reservation through /api/library/reservations');
  ok(/Reserved/.test(await page.textContent(`${box} [data-lib-catalog]`)),'Student: the book now shows "Reserved"');
  await page.click(`${box} [data-reservation="${mine.id}"] [data-lib-cancel]`);
  await page.waitForFunction(id=>!document.querySelector(`[data-reservation="${id}"] [data-lib-cancel]`),mine.id);
  ok(mine.status==='cancelled','Student: cancel goes through /api/library/reservations/:id/cancel');
  await page.setViewportSize({width:390,height:844});
  ok(await page.evaluate(()=>document.documentElement.scrollWidth<=390),'390 px: student page has no sideways scroll');
  ok(!(await page.evaluate(()=>JSON.stringify(localStorage))).includes('123456'),'No class PIN stored');
  await page.click('#studentSsoPage [data-sso-signout]');await page.waitForSelector(`${box}`,{state:'hidden'});
  ok(true,'Student sign-out hides the library lists');
  ok(errors.length===0,'No page errors'+(errors.length?': '+errors.join(' | '):''));
  console.log(`PASS: ${passed} checks (librarian books/copies/loans/reservations, out of stock, import preview -> confirm -> all duplicates, student loans/reservations)`);
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1);});
