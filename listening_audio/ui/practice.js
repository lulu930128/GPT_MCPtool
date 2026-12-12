import { App } from '@modelcontextprotocol/ext-apps';

const app = new App({name:'practice-player', version:'1.0.0'}, {});
const $ = selector => document.querySelector(selector);
const player = $('audio'), loop = $('#loop'), speed = $('#speed'), restart = $('#restart');
const download = $('#download'), status = $('#status'), details = $('details');
let revision = 0, url, selected, connected = false;
function reset(message) {
  revision++;
  selected = null;
  player.oncanplay = player.onerror = null;
  player.pause();
  player.removeAttribute('src');
  player.load();
  if (url) URL.revokeObjectURL(url);
  url = undefined;
  speed.selectedIndex = 2;
  player.playbackRate = 1;
  player.loop = false;
  loop.setAttribute('aria-pressed','false');
  speed.disabled = restart.disabled = loop.disabled = download.disabled = true;
  details.hidden = true;
  details.open = false;
  $('#lines').replaceChildren();
  $('#title').textContent = '聽力練習';
  $('#count').textContent = '';
  status.textContent = message;
}
async function loadClip() {
  if (!selected || !connected) return;
  const current = revision, clip = selected;
  const caps = app.getHostCapabilities();
  download.disabled = !caps?.downloadFile;
  if (!caps?.serverResources) {
    status.textContent = download.disabled ? '目前的應用程式不支援音檔播放或下載。' : '目前無法直接播放，請下載 WAV 練習。';
    return;
  }
  const unavailable = () => {
    if (revision !== current) return;
    speed.disabled = restart.disabled = loop.disabled = true;
    status.textContent = download.disabled ? '音檔無法播放，請重新開啟播放器。' : '音檔無法播放，請嘗試下載 WAV。';
  };
  try {
    const result = await app.readServerResource({uri:clip.resourceUri}, {timeout:20000});
    if (revision !== current) return;
    const file = result.contents[0];
    if (result.contents.length !== 1 || file?.uri !== clip.resourceUri || file.mimeType !== 'audio/wav'
      || typeof file.blob !== 'string' || file.blob.length !== 4 * Math.ceil(clip.bytes / 3)) return unavailable();
    const raw = atob(file.blob);
    if (raw.length !== clip.bytes || !raw.startsWith('RIFF') || raw.slice(8,12) !== 'WAVE') return unavailable();
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; ++i) bytes[i] = raw.charCodeAt(i);
    url = URL.createObjectURL(new Blob([bytes], {type:'audio/wav'}));
    player.onerror = unavailable;
    player.oncanplay = () => {
      if (current !== revision) return;
      player.oncanplay = null;
      speed.disabled = restart.disabled = loop.disabled = false;
      status.textContent = download.disabled ? '目前的應用程式不支援下載。' : '';
    };
    player.src = url;
  } catch { unavailable(); }
}
app.ontoolinput = () => reset('等待音檔…');
app.ontoolcancelled = () => reset('已取消播放。');
app.ontoolresult = result => {
  reset('正在讀取音檔…');
  const clip = result.structuredContent;
  if (result.isError || !clip?.ok || !/^[a-f0-9]{64}$/.test(clip.audioId) || !['en','ja'].includes(clip.language))
    return reset('找不到音檔，請確認音檔編號。');
  if (clip.state === 'generating') return reset('正在產生音檔，完成後請重新開啟播放器。');
  if (clip.state !== 'ready' || clip.resourceUri !== 'listening-audio://practice/' + clip.audioId + '.wav'
    || clip.mimeType !== 'audio/wav' || !Number.isSafeInteger(clip.bytes) || clip.bytes < 44 || clip.bytes > 12582912)
    return reset('音檔資料不完整。');
  selected = clip;
  $('#title').textContent = clip.language === 'ja' ? '日文聽力' : '英文聽力';
  $('#count').textContent = clip.segmentCount + ' 段';
  const lines = result._meta?.segments;
  if (Array.isArray(lines) && lines.length === clip.segmentCount) {
    for (const line of lines) {
      const row = document.createElement('p'), name = document.createElement('strong');
      name.textContent = ({female:'A', male:'B', narrator:'旁白'})[line.voice];
      row.lang = clip.language;
      row.append(name, document.createTextNode(line.text));
      $('#lines').append(row);
    }
    details.hidden = false;
  }
  void loadClip();
};
loop.onclick = () => { player.loop = !player.loop; loop.setAttribute('aria-pressed',String(player.loop)); };
speed.onchange = () => { player.playbackRate = parseFloat(speed.value); };
player.onratechange = () => {
  speed.selectedIndex = [...speed.options].findIndex(o => parseFloat(o.value) === player.playbackRate);
};
restart.onclick = async () => {
  const current = revision;
  player.currentTime = 0;
  try { await player.play(); } catch { if (current === revision) status.textContent = '請按播放器的播放鍵。'; }
};
download.onclick = async () => {
  if (download.disabled || !selected) return;
  const current = revision;
  download.disabled = true;
  status.textContent = '請確認下載請求。';
  try {
    const result = await app.downloadFile({ contents: [{ type:'resource_link', uri:selected.resourceUri,
      name:selected.language + '-' + selected.audioId.slice(0,12) + '.wav', mimeType:'audio/wav' }] }, {timeout:60000});
    if (current === revision) status.textContent = result.isError ? '下載未完成。' : '已送出下載請求，請確認檔案。';
  } catch { if (current === revision) status.textContent = '下載失敗，請稍後重試。'; }
  finally { if (current === revision) download.disabled = false; }
};
window.addEventListener('pagehide', () => reset(''));
const timer = setTimeout(() => reset('播放器連線逾時，請重新開啟。'), 15000);
app.connect().then(() => { clearTimeout(timer); connected = true; void loadClip(); })
  .catch(() => { clearTimeout(timer); reset('播放器連線失敗。'); });
