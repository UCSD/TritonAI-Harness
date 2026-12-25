import { BrowserController, BrowserFault } from './controller.js';
import { PageAdapter } from './pages.js';
import { WebsiteAccess, trustedAccessSender } from './access.js';
import { installAccessControl } from './access-control.js';
import { hostProof, installHostAccess } from './host-access.js';
import { APPROVAL_APP, BRAND_COLOR, DEFAULT_PORT, NATIVE_HOST_NAME } from './build-config.js';

const STATE_KEY = 'browserState'; const SETTINGS_KEY = 'bridgeSettings'; const ACCESS_KEY = APPROVAL_APP ? 'hostWebsiteAccess' : 'websiteAccess';
const CREDENTIAL_PATTERN = /^[\x21-\x7e]{32,256}$/;
const pages = new PageAdapter(chrome);
const controller = new BrowserController(chrome, pages, state => chrome.storage.session.set({ [STATE_KEY]: state }));
const access = new WebsiteAccess({
  approvalApp: APPROVAL_APP,
  save: policy => chrome.storage.local.set({ [ACCESS_KEY]: policy }),
  onRevoke: change => controller.revokeAccess?.(change),
});
installAccessControl(controller, pages, access);
controller.paused = true;
// A local installation marker distinguishes a restarted browser (which loses
// storage.session) from a different profile. Only a verified companion sees it.
async function loadHostProfileId() {
  const { hostProfileId } = await chrome.storage.local.get('hostProfileId');
  if (typeof hostProfileId === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(hostProfileId)) return hostProfileId;
  const id = crypto.randomUUID();
  await chrome.storage.local.set({ hostProfileId: id });
  return id;
}
const hostProfile = APPROVAL_APP ? loadHostProfileId().catch(() => undefined) : null;
const ready = Promise.all([
  chrome.storage.session.get(STATE_KEY).then(saved => controller.restore(saved[STATE_KEY])),
  chrome.storage.local.get(ACCESS_KEY).then(saved => access.restore(saved[ACCESS_KEY])),
]);
let socket; let reconnectTimer; let heartbeat; let connectionState = 'disconnected'; let lastError = ''; let statusDetail = '';
let configuredPort = DEFAULT_PORT; let connectionGeneration = 0; let activeMode = NATIVE_HOST_NAME ? 'auto' : 'off';
let retryDelayMs = 5000; let settingsTail = Promise.resolve();

const host = APPROVAL_APP ? installHostAccess(controller, access, message => {
  if (connectionState !== 'connected' || socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(message);
  return true;
}) : null;

function normalizeSettings(raw) {
  const port = Number.isInteger(raw?.port) && raw.port >= 1024 && raw.port <= 65535 ? raw.port : DEFAULT_PORT;
  const token = typeof raw?.token === 'string' ? raw.token : '';
  if (!raw) {
    return NATIVE_HOST_NAME
      ? { mode: 'auto', enabled: true, port: DEFAULT_PORT, token: '' }
      : { mode: 'off', enabled: false, port: DEFAULT_PORT, token: '' };
  }
  if (raw.enabled === false || raw.mode === 'off') return { mode: 'off', enabled: false, port, token };
  if (raw.mode === 'auto' && NATIVE_HOST_NAME) return { mode: 'auto', enabled: true, port, token };
  if (raw.enabled && token) return { mode: 'manual', enabled: true, port, token };
  return NATIVE_HOST_NAME && raw.enabled !== false
    ? { mode: 'auto', enabled: true, port, token }
    : { mode: 'off', enabled: false, port, token };
}

function serializeSettings(task) {
  const run = settingsTail.then(task);
  settingsTail = run.catch(() => {});
  return run;
}

async function reconnectWithSettings(update) {
  // Serialize the writes only. Disconnect must be able to invalidate a slow
  // settings read or native pairing response via connectionGeneration.
  await serializeSettings(update);
  await connect();
  return connectionInfo();
}

function connectionInfo() {
  return {
    state: connectionState,
    port: configuredPort,
    error: lastError,
    detail: statusDetail,
    mode: activeMode,
    nativePairing: Boolean(NATIVE_HOST_NAME),
    ...(host ? {} : { access: access.snapshot() }),
    sessions: Object.entries(controller.state.sessions).filter(([, session]) => !session.ended).map(([sessionId, session]) => ({
      sessionId,
      name: session.name,
      stopped: !!session.stopped,
      tabs: Object.entries(controller.state.tabs).filter(([, tab]) => tab.sessionId === sessionId).map(([tabId, tab]) => ({ tabId: Number(tabId), created: tab.created, disposition: tab.disposition })),
    })),
  };
}

async function badge() {
  const count = connectionInfo().sessions.length;
  const requests = host ? 0 : access.pending.size;
  await chrome.action.setBadgeText({ text: connectionState === 'connected' ? (requests ? '?' : count ? String(count) : 'ON') : '' });
  await chrome.action.setBadgeBackgroundColor({ color: requests ? '#996000' : BRAND_COLOR });
}

function scheduleReconnect(delayMs = 5000) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => { void connect(); }, delayMs);
}

function nextRetryDelay() {
  const delay = retryDelayMs;
  retryDelayMs = Math.min(30000, retryDelayMs * 2);
  return delay;
}

async function requestNativePairing() {
  if (!NATIVE_HOST_NAME || typeof chrome.runtime?.sendNativeMessage !== 'function') {
    return { status: 'waiting', detail: 'Waiting for the desktop app.' };
  }
  let response;
  try {
    response = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { version: 1, type: 'pair' });
  } catch {
    return { status: 'waiting', detail: 'Waiting for the desktop app.' };
  }
  if (!response || typeof response !== 'object') {
    return { status: 'waiting', detail: 'Waiting for the desktop app.' };
  }
  if (response.status === 'ready') {
    const port = Number(response.port);
    const ticket = typeof response.ticket === 'string' && CREDENTIAL_PATTERN.test(response.ticket) ? response.ticket : undefined;
    const token = typeof response.token === 'string' && CREDENTIAL_PATTERN.test(response.token) ? response.token : undefined;
    if (Number.isInteger(port) && port >= 1024 && port <= 65535 && (ticket || token)) {
      return { status: 'ready', port, ticket, token };
    }
    return { status: 'waiting', detail: 'Waiting for the desktop app.' };
  }
  if (response.status === 'disabled') {
    return { status: 'waiting', detail: 'Browser automation is disabled in the desktop app.' };
  }
  if (response.status === 'busy') {
    return { status: 'busy', detail: 'Connected in another Chrome profile.' };
  }
  return { status: 'waiting', detail: 'Waiting for the desktop app.' };
}

async function connect() {
  const generation = connectionGeneration;
  await ready;
  if (generation !== connectionGeneration || (socket && [WebSocket.OPEN, WebSocket.CONNECTING].includes(socket.readyState))) return;
  const saved = await chrome.storage.local.get(SETTINGS_KEY);
  if (generation !== connectionGeneration || (socket && [WebSocket.OPEN, WebSocket.CONNECTING].includes(socket.readyState))) return;
  const settings = normalizeSettings(saved[SETTINGS_KEY]);
  activeMode = settings.mode;
  if (!settings.enabled || settings.mode === 'off') {
    connectionState = 'disconnected'; statusDetail = ''; lastError = '';
    void badge();
    return;
  }

  let port = settings.port;
  let ticket;
  let token;
  if (settings.mode === 'auto') {
    connectionState = 'connecting'; statusDetail = 'Connecting to desktop app…'; lastError = '';
    const paired = await requestNativePairing();
    if (generation !== connectionGeneration || (socket && [WebSocket.OPEN, WebSocket.CONNECTING].includes(socket.readyState))) return;
    if (paired.status !== 'ready') {
      connectionState = paired.status;
      statusDetail = paired.detail;
      lastError = '';
      void badge();
      if (paired.status === 'waiting') scheduleReconnect(nextRetryDelay());
      return;
    }
    port = paired.port;
    ticket = paired.ticket;
    token = paired.token;
  } else {
    if (!settings.token) { connectionState = 'disconnected'; statusDetail = ''; return; }
    token = settings.token;
  }

  configuredPort = port;
  connectionState = 'connecting';
  statusDetail = '';
  const url = ticket || host
    ? `ws://127.0.0.1:${configuredPort}/extension`
    : `ws://127.0.0.1:${configuredPort}/extension?token=${encodeURIComponent(token)}`;
  const candidate = new WebSocket(url);
  socket = candidate;
  let authenticated = !ticket && !host;
  const nonce = host ? crypto.randomUUID() : null;
  const prove = (role, serverNonce) => hostProof(ticket || token, port, role, nonce, serverNonce);
  let proved = false;
  const helloTimeout = host ? setTimeout(() => {
    if (candidate === socket && !authenticated) candidate.close();
  }, 5000) : undefined;

  const markConnected = () => {
    clearTimeout(helloTimeout);
    authenticated = true;
    connectionState = 'connected';
    lastError = '';
    statusDetail = '';
    retryDelayMs = 5000;
    controller.paused = false;
    clearInterval(heartbeat);
    heartbeat = setInterval(() => { if (candidate.readyState === WebSocket.OPEN) candidate.send(JSON.stringify({ type: 'ping' })); }, 20000);
    host?.publish();
    void controller.refreshIndicators();
    void badge();
  };

  candidate.onopen = async () => {
    if (socket !== candidate) { candidate.close(); return; }
    if (host) {
      const proof = await prove('identify', '');
      if (candidate === socket && candidate.readyState === WebSocket.OPEN) candidate.send(JSON.stringify({ type: 'host.hello', nonce, proof, mode: ticket ? 'automatic' : 'manual' }));
      return;
    }
    const hello = ticket
      ? { type: 'hello', version: 1, browser: 'Chrome', ticket }
      : { type: 'hello', version: 1, browser: 'Chrome' };
    candidate.send(JSON.stringify(hello));
    if (!ticket) markConnected();
  };
  candidate.onmessage = async event => {
    if (candidate !== socket || typeof event.data !== 'string' || event.data.length > 1000000) return;
    let command;
    try {
      command = JSON.parse(event.data);
      if (host && !authenticated && command.type === 'host.challenge') {
        const serverNonce = command.nonce;
        if (typeof serverNonce !== 'string' || serverNonce.length !== 36 ||
            command.proof !== await prove('desktop', serverNonce)) {
          candidate.close(); return;
        }
        const proof = await prove('extension', serverNonce);
        const profileId = await hostProfile;
        if (candidate !== socket || candidate.readyState !== WebSocket.OPEN) return;
        proved = true;
        candidate.send(JSON.stringify({ type: 'hello', version: 1, browser: 'Chrome', proof, profileId }));
        return;
      }
      if (command.type === 'hello_ack') {
        if (host && !proved) { candidate.close(); return; }
        if (!authenticated) markConnected();
        return;
      }
      if (!authenticated) return;
      if (command.type === 'ping') { candidate.send(JSON.stringify({ type: 'pong' })); return; }
      if (command.type === 'pong') return;
      let result;
      if (host && command.type === 'host.access') {
        if (!Number.isFinite(command.deadlineMs)) throw new BrowserFault('INVALID_COMMAND', 'Missing deadline.');
        controller.deadline(command.deadlineMs);
        result = await host.change(command.args);
      } else result = await controller.execute(command);
      host?.publish();
      if (candidate === socket && candidate.readyState === WebSocket.OPEN) candidate.send(JSON.stringify({ type: 'result', id: command.id, result: result === undefined ? null : result }));
    } catch (error) {
      host?.publish();
      if (command && typeof command.id === 'string' && candidate === socket && candidate.readyState === WebSocket.OPEN) {
        candidate.send(JSON.stringify({ type: 'result', id: command.id, error: { code: error instanceof BrowserFault ? error.code : 'BROWSER_ERROR', message: String(error.message || error).slice(0, 1000) } }));
      }
    }
    void badge();
  };
  candidate.onerror = () => {
    if (activeMode === 'manual') {
      lastError = 'Cannot reach the local bridge. Check that it is running and the pairing token matches.';
    }
  };
  candidate.onclose = event => {
    if (candidate !== socket) return;
    clearInterval(heartbeat); socket = undefined; controller.suspend(); host?.clear();
    void pages.disconnect();
    if (event?.code === 4409) {
      connectionState = 'busy';
      statusDetail = 'Connected in another Chrome profile.';
      lastError = '';
      void badge();
      return;
    }
    if (activeMode === 'auto') {
      connectionState = 'waiting';
      statusDetail = 'Waiting for the desktop app.';
      void badge();
      scheduleReconnect(nextRetryDelay());
      return;
    }
    connectionState = 'disconnected';
    statusDetail = '';
    void badge();
    scheduleReconnect();
  };
}

async function disconnect() {
  connectionGeneration++;
  clearTimeout(reconnectTimer); clearInterval(heartbeat); controller.suspend();
  const old = socket; socket = undefined; host?.clear(); old?.close(); connectionState = 'disconnected';
  statusDetail = '';
  await pages.disconnect(); await badge();
}

async function handleMessage(message) {
  await ready;
  if (message?.type === 'status') return connectionInfo();
  if (message?.type === 'settings') {
    const saved = await chrome.storage.local.get(SETTINGS_KEY);
    const settings = normalizeSettings(saved[SETTINGS_KEY]);
    return {
      port: settings.port,
      enabled: settings.enabled,
      paired: Boolean(settings.token),
      mode: settings.mode,
      nativePairing: Boolean(NATIVE_HOST_NAME),
    };
  }
  if (host && !['connect.auto', 'connect', 'disconnect'].includes(message?.type)) {
    throw new Error('Manage tasks and website access in ' + APPROVAL_APP + '.');
  }
  if (message?.type === 'access.grant') {
    if (message.scope === 'once') {
      const session = Object.hasOwn(controller.state.sessions, message.sessionId) && controller.state.sessions[message.sessionId];
      if (!session || session.ended || session.stopped) throw new Error('This browser task has ended.');
    }
    await access.grant({ origin: message.origin, sessionId: message.sessionId, capability: message.capability, scope: message.scope });
    await badge();
    return connectionInfo();
  }
  if (message?.type === 'access.block') { await access.block(message.origin, message.capability); await badge(); return connectionInfo(); }
  if (message?.type === 'access.revoke') { await access.revoke(message.origin, message.capability); await badge(); return connectionInfo(); }
  if (message?.type === 'access.forget') { await access.forget(message.origin); await badge(); return connectionInfo(); }
  if (message?.type === 'access.allowAll') { await access.setAllowAll(message.enabled); await badge(); return connectionInfo(); }
  if (message?.type === 'connect.auto') {
    if (!NATIVE_HOST_NAME) throw new Error('Automatic pairing is not configured in this build.');
    return reconnectWithSettings(async () => {
      const { bridgeSettings: old } = await chrome.storage.local.get(SETTINGS_KEY);
      retryDelayMs = 5000;
      await disconnect();
      await chrome.storage.local.set({ [SETTINGS_KEY]: { ...old, mode: 'auto', enabled: true, port: DEFAULT_PORT } });
    });
  }
  if (message?.type === 'connect') {
    return reconnectWithSettings(async () => {
      const port = Number(message.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Use a port between 1024 and 65535.');
      const { bridgeSettings: old } = await chrome.storage.local.get(SETTINGS_KEY);
      const token = typeof message.token === 'string' && message.token.trim() ? message.token.trim() : old?.token;
      if (typeof token !== 'string' || !CREDENTIAL_PATTERN.test(token)) {
        if (NATIVE_HOST_NAME && !(typeof message.token === 'string' && message.token.trim())) {
          retryDelayMs = 5000;
          await disconnect();
          await chrome.storage.local.set({ [SETTINGS_KEY]: { ...old, mode: 'auto', enabled: true, port: DEFAULT_PORT } });
          return;
        }
        throw new Error('Paste the pairing token printed by the local bridge.');
      }
      retryDelayMs = 5000;
      await disconnect();
      await chrome.storage.local.set({ [SETTINGS_KEY]: { mode: 'manual', port, token, enabled: true } });
    });
  }
  if (message?.type === 'disconnect') {
    return serializeSettings(async () => {
      const { bridgeSettings: settings } = await chrome.storage.local.get(SETTINGS_KEY);
      activeMode = 'off';
      lastError = '';
      await chrome.storage.local.set({ [SETTINGS_KEY]: { ...settings, mode: 'off', enabled: false } });
      await disconnect();
      await controller.stop();
      return connectionInfo();
    });
  }
  if (message?.type === 'stop') { await controller.stop(message.sessionId); await badge(); return connectionInfo(); }
  if (message?.type === 'show') {
    const session = controller.state.sessions[message.sessionId];
    if (!session || session.ended) throw new Error('This task has ended.');
    const [tabId] = Object.entries(controller.state.tabs).find(([, tab]) => tab.sessionId === message.sessionId) || [];
    if (tabId === undefined) throw new Error('This task has no open tabs.');
    const tab = await chrome.tabs.get(Number(tabId));
    if (tab.groupId >= 0) await chrome.tabGroups.update(tab.groupId, { collapsed: false });
    await chrome.tabs.update(tab.id, { active: true }); await chrome.windows.update(tab.windowId, { focused: true }); return connectionInfo();
  }
  throw new Error('Unsupported extension request.');
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!trustedAccessSender(sender, chrome.runtime)) {
    respond({ ok: false, error: 'Open the extension popup or connection screen to change browser settings.' });
    return false;
  }
  handleMessage(message).then(value => respond({ ok: true, value }), error => respond({ ok: false, error: String(error.message || error) }));
  return true;
});
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'bridge-reconnect') void connect(); });
chrome.runtime.onInstalled.addListener(() => { void chrome.alarms.create('bridge-reconnect', { periodInMinutes: 0.5 }); void connect(); });
chrome.runtime.onStartup.addListener(() => { void chrome.alarms.create('bridge-reconnect', { periodInMinutes: 0.5 }); void connect(); });
chrome.tabs.onCreated.addListener(tab => controller.created(tab));
chrome.tabs.onRemoved.addListener(tabId => { void ready.then(() => controller.removed(tabId)); });
chrome.tabs.onUpdated.addListener((tabId, changes) => {
  if (changes.status === 'complete') void ready.then(() => controller.refreshIndicators(tabId));
  if (changes.url || changes.status === 'loading') pages.invalidate(tabId);
  if (changes.url) void ready.then(() => controller.navigationChanged?.(tabId, changes.url)).catch(() => {
    controller.suspend(); lastError = 'Website access could not be verified after navigation. Disconnect and reconnect before continuing.';
    void pages.disconnect(); void badge();
  });
});
chrome.debugger.onEvent.addListener((source, method, params) => {
  pages.event(source, method, params);
  if (method === 'Page.windowOpen') controller.windowOpened(source, params);
});
chrome.webNavigation.onCreatedNavigationTarget.addListener(details => controller.navigationTarget(details));
chrome.debugger.onDetach.addListener((source, reason) => {
  const unexpected = pages.attached.has(source.tabId);
  pages.detached(source.tabId);
  if (unexpected && reason === 'canceled_by_user') {
    const owner = controller.state.tabs[source.tabId];
    if (owner) void controller.stop(owner.sessionId).then(badge);
  }
});
chrome.downloads.onCreated.addListener(item => { void ready.then(() => controller.downloaded(item)); });
void chrome.alarms.create('bridge-reconnect', { periodInMinutes: 0.5 });
// Renew the document-side lease only while the bridge and task are active.
setInterval(() => { void ready.then(() => controller.refreshIndicators()); }, 20000);
void connect();
