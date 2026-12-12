import { readFileSync } from 'node:fs';
export const PLAYER_URI = 'ui://listening-audio/practice-v1.html';
export function playerHtml() {
  return readFileSync(new URL('../ui/practice.html', import.meta.url), 'utf8');
}
export const DOWNLOAD_UI_URI = 'ui://listening-audio/question-download-v1.html';
export function downloadHtml() {
  return readFileSync(new URL('../ui/question-download.html', import.meta.url), 'utf8');
}
