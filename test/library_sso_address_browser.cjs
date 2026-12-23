// Which sign-in server the page calls for each site address. Everything is served from this folder; no request
// leaves the browser. Run from the repository root: node test/library_sso_address_browser.cjs
// (Playwright installed or PLAYWRIGHT_MODULE set).
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fs=require('node:fs'),assert=require('node:assert/strict');
const sites=[
 {origin:'https://library.technikh.com',sso:'https://sso.technikh.com'},
 {origin:'https://library.dev.technikh.com',sso:'https://sso.dev.technikh.com'},
 {origin:'https://library.dev.technikh.com.example.com',sso:'https://sso.technikh.com'},
 {origin:'http://localhost:5600',sso:'http://localhost:3001'},
];
(async()=>{
 const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE}:{})});
 try{
  for(const site of sites){
   const page=await browser.newPage(),called=new Set(),sso=new Set(sites.map(s=>s.sso));
   await page.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(sso.has(url.origin)){called.add(url.origin);return route.fulfill({status:401,headers:{'Access-Control-Allow-Origin':site.origin,'Access-Control-Allow-Credentials':'true'},json:{error:{code:'SIGN_IN_REQUIRED',message:'Sign in.'}}});}
    if(url.origin!==site.origin)return route.fulfill({body:'',contentType:'text/javascript'});
    const name=url.pathname==='/'?'index.html':url.pathname.slice(1);if(!fs.existsSync(name))return route.fulfill({status:404,body:''});
    route.fulfill({body:fs.readFileSync(name),contentType:name.endsWith('.js')?'text/javascript':'text/html'});
   });
   const asked=page.waitForRequest(request=>sso.has(new URL(request.url()).origin),{timeout:15000});
   await page.goto(site.origin+'/');await asked;await page.waitForTimeout(300);
   assert.deepEqual([...called],[site.sso],site.origin);await page.close();
  }
  console.log('PASS: live, dev and local pages each use their own sign-in server');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
