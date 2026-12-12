// Local AppBridge fixture, never connects to a remote Host or a speech engine.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { playerHtml } from '../dist/src/download-app.js';
import { wav } from '../dist/tests/fixtures.js';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const sample = Buffer.concat([wav(),Buffer.alloc(63968)]);
sample.writeUInt32LE(sample.length-8,4);
sample.writeUInt32LE(sample.length-44,40);
const host = `
import {AppBridge, PostMessageTransport} from '@modelcontextprotocol/ext-apps/app-bridge';
const kind = location.search.slice(1);
const frame = document.querySelector('iframe');
const bridge = new AppBridge(null,{name:'test',version:'1'},{
  ...(kind === 'unsupported' ? {} : {serverResources:{}}), downloadFile:{}
});
const audioId = '1'.repeat(64), uri = 'listening-audio://practice/' + audioId + '.wav';
window.reads = 0;
bridge.onreadresource = async request => {
  if (request.uri !== uri) throw Error('URI');
  window.reads++;
  return {contents:[{uri,mimeType:'audio/wav',blob:kind === 'bad' ? 'bad' : '${sample.toString('base64')}'}]};
};
bridge.ondownloadfile = async ({contents}) => {
  window.saved = contents[0];
  return {};
};
window.show = state => bridge.sendToolResult({
  structuredContent:{ok:true,language:'ja',state,segmentCount:2,audioId,resourceUri:uri,mimeType:'audio/wav',bytes:${sample.length}},
  _meta:{segments:[{voice:'male',text:'駅はどこですか。'},{voice:'female',text:'右にあります。'}]},content:[]
});
bridge.oninitialized = () => window.show('ready');
await bridge.connect(new PostMessageTransport(frame.contentWindow,frame.contentWindow));
frame.src = '/app';`;
const bundle = await build({stdin:{contents:host,resolveDir:process.cwd()},bundle:true,write:false,format:'esm',platform:'browser'});
const server = createServer((req,res) => {
  if (req.url === '/app') {
    res.setHeader('Content-Type','text/html');
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; media-src blob:");
    res.end(playerHtml());
  } else if (req.url === '/host.js') {
    res.setHeader('Content-Type','text/javascript'); res.end(bundle.outputFiles[0].text);
  } else {
    res.setHeader('Content-Type','text/html');
    res.end('<body style="margin:0"><iframe sandbox="allow-scripts" style="border:0;width:100%;height:420px"></iframe><script type="module" src="/host.js"></script>');
  }
});
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
let browser;
try {
  await mkdir('.tmp/practice-ui',{recursive:true});
  browser = await chromium.launch({channel:process.env.BROWSER_CHANNEL || 'msedge',headless:true});
  const page = await browser.newPage({viewport:{width:448,height:430}});
  page.setDefaultTimeout(12000);
  page.on('pageerror',e => console.error(e.message));
  for (const kind of ['ready','unsupported','bad']) {
    await page.goto('http://127.0.0.1:' + server.address().port + '/?' + kind);
    const frame = page.frameLocator('iframe');
    const el = name => frame.locator(name);
    if (kind !== 'ready') {
      await el('#status').filter({hasText:kind === 'bad' ? '無法播放' : '無法直接播放'}).waitFor();
      assert.ok(await el('#restart').isDisabled());
      assert.ok(await el('#download').isEnabled());
      continue;
    }
    await el('#restart:enabled').waitFor();
    assert.equal(await el('#lines').isVisible(),false);
    await el('main').screenshot({path:'.tmp/practice-ui/player.png'});
    await el('summary').click();
    assert.match(await el('#lines').innerText(),/駅はどこ/);
    await el('#speed').selectOption({label:'0.75×'});
    await el('#loop').click();
    await el('#restart').click();
    await page.waitForTimeout(400);
    const state = await el('audio').evaluate(a => [a.currentTime,a.loop,a.playbackRate,a.paused]);
    assert.ok(state[0]>0);
    assert.deepEqual(state.slice(1),[true,0.75,false]);
    await el('audio').evaluate(a => {a.currentTime = a.duration - 0.05;});
    await page.waitForTimeout(400);
    assert.ok(await el('audio').evaluate(a => a.currentTime < 1 && !a.paused));
    await el('#download').click();
    await page.waitForFunction(() => window.saved);
    assert.equal(await page.evaluate(() => window.saved.name),'ja-111111111111.wav');
    assert.equal(await page.evaluate(() => window.reads),1);
    await page.setViewportSize({width:320,height:430});
    await page.emulateMedia({colorScheme:'dark'});
    assert.ok(await el('body').evaluate(e=>e.scrollWidth<=e.clientWidth));
    await el('main').screenshot({path:'.tmp/practice-ui/compact.png'});
    await page.evaluate(() => window.show('generating'));
    await el('#restart:disabled').waitFor();
    assert.equal(await el('audio').getAttribute('src'),null);
    assert.equal(await el('#lines').textContent(),'');
  }
  console.log('PASS: AppBridge WAV playback, loop, speed, transcript, download request, unsupported Host, invalid WAV, stale state.');
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
}
