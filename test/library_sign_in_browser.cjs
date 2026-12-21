// Student sign-in (class PIN, first password, own password) and librarian sign-in (school PIN + email/password,
// app_access check). The SSO, PIN service, Supabase project and Firebase are stubbed; nothing real is contacted.
// supabase-js comes from the CDN, or from SUPABASE_JS=<path to dist/umd/supabase.js> to run offline.
// Run from the repository root: node test/library_sign_in_browser.cjs (Playwright installed or PLAYWRIGHT_MODULE set).
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fs=require('node:fs'),assert=require('node:assert/strict');
const SITE='https://library.test',PROJECT='https://stub.supabase.co';
const b64=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
const ANON=`${b64({alg:'HS256',typ:'JWT'})}.${b64({role:'anon',iss:'supabase'})}.sig`;
const FIREBASE=`window.firebase={apps:[],initializeApp(){this.apps.push(1);},auth:Object.assign(()=>({onAuthStateChanged(cb){setTimeout(()=>cb(null));},
 signInWithPopup:async()=>{window.__googleClicked=true;},signOut:async()=>{}}),{GoogleAuthProvider:function(){}})};`;
(async()=>{
 const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE}:{})});
 try{
  const page=await browser.newPage({viewport:{width:1280,height:900}}),errors=[],sent=[];page.on('pageerror',e=>errors.push(e.message));
  let password=null,signedIn=false;
  const users={'librarian@test.local':'library/librarian','admin@test.local':'ledger/admin','teacher@test.local':'diary/teacher','outsider@test.local':''};
  let current=null;
  await page.route('**/*',async route=>{
   const request=route.request(),url=new URL(request.url()),body=request.postData()?(()=>{try{return request.postDataJSON();}catch{return {};}})():{};
   if(url.hostname==='sso.technikh.com'){
    const headers={'Access-Control-Allow-Origin':SITE,'Access-Control-Allow-Credentials':'true','Access-Control-Allow-Headers':'content-type,x-csrf-token'};
    const json=(status,data)=>route.fulfill({status,headers,json:data});
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
    const session={student:{name:'Test Student 001'},school:{name:'Test School'},accountKey:'a',csrfToken:'c',expiresAt:Date.now()+3600000,passwords:true,mustSetPassword:!password};
    if(url.pathname==='/api/auth/session')return signedIn?json(200,session):json(401,{error:{code:'SIGN_IN_REQUIRED',message:'Sign in.'}});
    if(url.pathname==='/api/auth/logout'){signedIn=false;return route.fulfill({status:204,headers});}
    // Library routes (W15b): this test only checks sign-in, so the student has no loans, reservations or books.
    if(url.pathname.startsWith('/api/library/'))return signedIn?json(200,{data:[]}):json(401,{error:{code:'SIGN_IN_REQUIRED',message:'Sign in.'}});
    sent.push({path:url.pathname,body});
    const ok=url.pathname.endsWith('/password')||body.method==='class_pin'?body.classPin==='123456'&&body.phone==='9000000001':password&&body.password===password;
    if(!ok)return json(401,{error:{code:'STUDENT_REJECTED',message:"Those details didn't work."}});
    if(url.pathname.endsWith('/password'))password=body.newPassword;
    signedIn=true;return json(200,{...session,mustSetPassword:!password});
   }
   if(url.hostname==='expressjs-api-intranet-nameserver.onrender.com'){
    return route.fulfill({json:body.pin==='5050'?{success:true,name:'Test School',config:{url:PROJECT,anonKey:ANON}}:{success:false}});
   }
   if(url.origin===PROJECT){
    const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'GET,POST,PATCH,DELETE,OPTIONS'};
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
    if(url.pathname==='/auth/v1/token'){
     if(!(body.email in users)||body.password!=='right-password')return route.fulfill({status:400,headers,json:{error:'invalid_grant',error_description:'Invalid login credentials',msg:'Invalid login credentials'}});
     current=body.email;const id='u-'+current.split('@')[0];
     const token=`${b64({alg:'HS256',typ:'JWT'})}.${b64({sub:id,role:'authenticated',exp:Math.floor(Date.now()/1000)+3600})}.sig`;
     return route.fulfill({headers,json:{access_token:token,token_type:'bearer',expires_in:3600,expires_at:Math.floor(Date.now()/1000)+3600,refresh_token:'r',user:{id,email:current,user_metadata:{full_name:current.split('@')[0]}}}});
    }
    if(url.pathname==='/auth/v1/logout')return route.fulfill({status:204,headers});
    if(url.pathname==='/rest/v1/rpc/ledger_school_id')return route.fulfill({headers,json:'school-1'});
    if(url.pathname==='/rest/v1/app_access'){
     const [app,role]=(users[current]||'/').split('/');
     return route.fulfill({headers,json:app?[{app_name:app,app_role:role,is_active:true,school_id:'school-1'}]:[]});
    }
    return route.fulfill({status:404,headers,json:{}});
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
  await page.goto(SITE+'/');await page.waitForFunction(()=>document.getElementById('studentSsoOpenBtn').onclick);

  // Student: wrong class PIN, class PIN, first password, sign out, own password.
  await page.click('#studentSsoOpenBtn');
  await page.fill('#student-pin','5050');await page.fill('#student-admission','TEST-001');await page.fill('#student-class-pin','000000');await page.fill('#student-phone','9000000001');
  await page.click('#student-signin-submit');await page.waitForFunction(()=>/didn't work/.test(document.getElementById('student-signin-error').textContent));
  assert.equal(await page.inputValue('#student-class-pin')+await page.inputValue('#student-phone'),'');
  await page.fill('#student-class-pin','123456');await page.fill('#student-phone','9000000001');await page.click('#student-signin-submit');
  await page.waitForSelector('#studentSsoPage:not([hidden]) [data-sso-password]:not([hidden])');
  assert.equal((await page.textContent('#studentSsoPage [data-sso-name]')).trim(),'Test Student 001');
  await page.click('#studentSsoPage [data-sso-set-password]');const field=name=>page.locator(`.student-password-dialog input[name="${name}"]`);
  assert.equal(await field('pin').inputValue(),'5050');
  for(const [name,value] of Object.entries({admission:'TEST-001',phone:'9000000001',classPin:'123456',newPassword:'a good password',repeat:'a good password'}))await field(name).fill(value);
  await page.click('.student-password-dialog button[type=submit]');await page.waitForSelector('.student-password-dialog',{state:'detached'});
  assert.equal(await page.isVisible('#studentSsoPage [data-sso-password]'),false);
  await page.click('#studentSsoPage [data-sso-signout]');await page.waitForSelector('#studentSsoPage [data-sso-signed-out]:not([hidden])');
  await page.click('#studentSsoBackBtn');await page.click('#studentSsoOpenBtn');await page.check('input[name="student-method"][value="password"]');
  assert.equal(await page.locator('#student-class-pin').isVisible(),false);
  await page.fill('#student-admission','TEST-001');await page.fill('#student-password','a good password');await page.click('#student-signin-submit');
  await page.waitForSelector('#studentSsoPage:not([hidden]) [data-sso-signed-in]:not([hidden])');
  assert.deepEqual(sent.at(-1).body,{method:'password',admission:'TEST-001',password:'a good password',pin:'5050'});
  assert.doesNotMatch(await page.evaluate(()=>JSON.stringify({...localStorage,...sessionStorage})),/a good password|123456|9000000001/);
  await page.click('#studentSsoBackBtn');
  console.log('PASS: student class PIN, first password and own password sign-in');

  // Librarian: wrong PIN, wrong password, outsider and teacher refused, librarian and Ledger admin allowed.
  const librarian=async(email,pass)=>{await page.fill('#librarianEmail',email);await page.fill('#librarianPassword',pass);await page.click('#librarianSubmit');
   await page.waitForFunction(()=>document.getElementById('app').classList.contains('visible')||document.getElementById('librarianError').textContent.trim());
   return page.evaluate(()=>document.getElementById('app').classList.contains('visible'));};
  await page.click('#librarianPinBtn');await page.fill('#librarianPin','1111');await page.click('#librarianPinSubmit');
  await page.waitForFunction(()=>/Unable to retrieve/.test(document.getElementById('librarianError').textContent));
  await page.fill('#librarianPin','5050');await page.click('#librarianPinSubmit');await page.waitForSelector('#librarianEmailStep',{state:'visible'});
  assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(Object.entries(localStorage).filter(([k])=>!k.includes('studentSchoolPin')))),/5050/);
  assert.equal(await librarian('librarian@test.local','wrong'),false);assert.match(await page.textContent('#librarianError'),/Wrong email or password/);
  for(const who of ['outsider','teacher']){assert.equal(await librarian(`${who}@test.local`,'right-password'),false);assert.match(await page.textContent('#librarianError'),/not a librarian/);}
  assert.equal(await librarian('librarian@test.local','right-password'),true);
  assert.equal((await page.textContent('#userNameDisplay')).trim(),'librarian');
  await page.click('#mainNav button[data-page="student"]');
  assert.ok(await page.isVisible('#studentSsoCard')&&await page.isVisible('#studentLoginCard'));
  assert.equal((await page.textContent('#studentSsoCard [data-sso-name]')).trim(),'Test Student 001');
  await page.click('#logoutBtn');await page.waitForFunction(()=>!document.getElementById('app').classList.contains('visible'));
  await page.click('#librarianPinBtn');assert.equal(await librarian('admin@test.local','right-password'),true);
  await page.click('#logoutBtn');await page.waitForFunction(()=>!document.getElementById('app').classList.contains('visible'));
  await page.click('#googleLoginBtn');assert.equal(await page.evaluate(()=>window.__googleClicked),true);
  console.log('PASS: librarian school PIN + email sign-in with the app_access check; Google button unchanged');
  assert.deepEqual(errors,[]);
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
