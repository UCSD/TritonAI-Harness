import { installTaskUi } from './task-ui.js';
const $ = id => document.getElementById(id);
async function request(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) throw new Error(response?.error || 'The extension is unavailable.');
  return response.value;
}
function error(message) { $('error').textContent = message || ''; $('error').hidden = !message; }
function formatStatus(state) {
  if (state.state === 'connected') {
    return state.mode === 'auto' ? `Connected · automatic (localhost:${state.port})` : `Connected · localhost:${state.port}`;
  }
  if (state.state === 'connecting') return state.detail || 'Connecting to local bridge…';
  if (state.state === 'waiting') return state.detail || 'Waiting for the desktop app…';
  if (state.state === 'busy') return state.detail || 'Connected in another Chrome profile.';
  return 'Bridge disconnected';
}
function renderConnectionControls(state) {
  const autoBox = $('auto-connection');
  const manualDetails = $('manual-connection');
  if (!autoBox || !manualDetails) return;
  if (state.nativePairing) {
    autoBox.hidden = false;
    $('auto-connect').textContent = state.mode === 'auto' && state.state !== 'disconnected' ? 'Retry connection' : 'Connect automatically';
    $('auto-disconnect').disabled = state.mode === 'off' && state.state === 'disconnected';
  } else {
    autoBox.hidden = true;
    manualDetails.open = true;
  }
}
let connectionError = '';
function render(state) {
  $('status').textContent = formatStatus(state);
  // A recovered connection clears its own message, never one about an action.
  if (state.error) error(state.error);
  else if (connectionError && $('error').textContent === connectionError) error('');
  connectionError = state.error || '';
  renderConnectionControls(state);
  renderTasks(state);
}
async function perform(message) {
  try { error(''); render(await request(message)); return true; }
  catch (failure) { error(failure.message); return false; }
}
$('auto-connect')?.addEventListener('click', () => perform({ type: 'connect.auto' }));
$('auto-disconnect')?.addEventListener('click', () => perform({ type: 'disconnect' }));
$('connect-form').addEventListener('submit', async event => {
  event.preventDefault(); await perform({ type: 'connect', port: Number($('port').value), token: $('token').value }); $('token').value = '';
});
$('disconnect').addEventListener('click', () => perform({ type: 'disconnect' }));
const renderTasks = installTaskUi($, perform);
try {
  const settings = await request({ type: 'settings' }); $('port').value = settings.port;
  if ($('manual-connection')) $('manual-connection').open = !settings.nativePairing || settings.mode === 'manual';
  if (settings.paired) { $('token').placeholder = 'Saved · leave blank to reuse'; $('token-hint').textContent = 'A pairing token is saved on this computer.'; }
  render(await request({ type: 'status' }));
} catch (failure) { error(failure.message); }
setInterval(() => { request({ type: 'status' }).then(render).catch(failure => { connectionError = failure.message; error(failure.message); }); }, 1500);
