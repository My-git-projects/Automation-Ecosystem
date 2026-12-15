const fs=require('fs'), path=require('path');
const { remote } = require('webdriverio');
function creds(){
  const txt=fs.readFileSync('home-server/data/DEMO-USERS.txt','utf8');
  for(const line of txt.split(/\r?\n/)){
    if(/admin/i.test(line)){
      const m=line.match(/([A-Za-z0-9!@#$%^&*]+)\s*[\/:]\s*([^\s,;]+)/)||line.match(/(\S+)\s+(\S+)/);
      // Prefer explicit user/pass tokens on the admin line without printing them.
      const toks=line.replace(/[:=]/g,' ').split(/\s+/).filter(Boolean);
      const ui=toks.findIndex(t=>/^admin/i.test(t));
      const user=ui>=0?toks[ui]:'admin';
      const pass=toks.slice(ui+1).find(t=>t.length>1&&/^[A-Za-z0-9!@#$%^&*]+$/.test(t));
      if(user&&pass&&pass!==user) return {user,pass};
    }
  }
  throw new Error('admin credential parse failed');
}
(async()=>{
  const {user,pass}=creds();
  const d=await remote({hostname:'127.0.0.1',port:4723,logLevel:'warn',capabilities:{
    platformName:'Android','appium:automationName':'UiAutomator2','appium:udid':process.env.ANDROID_UDID||'AQ5TAUGUYTAA9DFM',
    'appium:appPackage':'com.family.homeserver','appium:appActivity':'.MainActivity','appium:noReset':true,
    'appium:newCommandTimeout':300,'appium:ignoreHiddenApiPolicyError':true,'appium:uiautomator2ServerInstallTimeout':120000,
    'appium:chromedriverExecutable':path.resolve('tests/android-functional/.chromedriver/x/chromedriver-win64/chromedriver.exe')}});
  const snap=async(n)=>{ await d.saveScreenshot(`tests/android-functional/evidence/${n}.png`);
    const info=await d.execute(()=>({url:location.href,title:document.title,body:document.body.innerText.slice(0,800)}));
    console.log(`--${n}-- url=${info.url} title=${info.title}\nbody: ${info.body.replace(/\n+/g,' | ')}`); };
  try{
    await d.pause(3000);
    const ctxs=await d.getContexts(); console.log('contexts:',ctxs.join(','));
    const wv=ctxs.find(c=>c.includes('WEBVIEW')); if(!wv) throw new Error('no webview ctx');
    await d.switchContext(wv); await d.pause(1500);
    await snap('02-login-screen');
    const hasLogin=await d.execute(()=>!!document.querySelector('#username'));
    if(hasLogin){
      const u=await d.$('#username'); await u.waitForExist({timeout:10000}); await u.setValue(user);
      const p=await d.$('#password'); await p.setValue(pass);
      await snap('03-login-filled');
      await d.$('#submitBtn').click();
      await d.pause(4000);
    } else console.log('already logged in (noReset session), skipping login');
    await snap('04-after-login');
    // list clickable nav/text candidates for next steps
    const items=await d.execute(()=>Array.from(document.querySelectorAll('a,button,[role=tab],[data-view]')).slice(0,80).map(e=>({tag:e.tagName,text:(e.innerText||'').trim().slice(0,40),href:e.getAttribute('href'),cls:(e.className||'').toString().slice(0,50)})));
    console.log('NAV:',JSON.stringify(items));
    const clickText=async(t)=>{ const ok=await d.execute((txt)=>{const els=[...document.querySelectorAll('button,a')].filter(e=>(e.innerText||'').trim()===txt&&e.offsetParent!==null); if(els[0]){els[0].click();return true;} return false;},t); await d.pause(2500); console.log('click',t,ok); };
    await clickText('Files'); await snap('05-files');
    await clickText('Notepad'); await snap('06-notepad');
    await clickText('Overview'); await snap('07-back-overview');
    await clickText('Logout'); await d.pause(3000); await snap('08-after-logout');
  } finally { await d.deleteSession().catch(()=>{}); }
})().catch(e=>{console.error('ERR',e.message);process.exit(1)});
