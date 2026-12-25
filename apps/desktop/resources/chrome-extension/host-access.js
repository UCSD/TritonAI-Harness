import { BrowserFault } from './controller.js';

// A managed build must authenticate the desktop before accepting commands.
// A process listening on a stale loopback port must not receive the pairing
// secret or be able to impersonate the desktop's approval UI. Each side proves
// the port it uses, so that process cannot relay the exchange to the desktop.
export async function hostProof(secret, port, role, clientNonce, serverNonce) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = await crypto.subtle.sign('HMAC', key, encoder.encode([role, port, clientNonce, serverNonce].join(':')));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function installHostAccess(controller, access, send) {
  const waiters = new Set();
  let last;
  function publish() {
    for (const settle of waiters) settle();
    const { pending, once, sites, allowAll, warning } = access.snapshot();
    const state = { pending, once, sites, allowAll, warning };
    const message = JSON.stringify({ type: 'access.state', state });
    if (last !== message && send(message)) last = message;
  }

  function clear(id) {
    const tasks = new Set([...access.once.keys(), ...Array.from(access.pending.values(), item => item.sessionId)]);
    for (const task of tasks) if (id === undefined || id === task) access.endSession(task);
    if (id === undefined) last = undefined;
    publish();
  }

  // Wake blocked preflight checks immediately, before stop/end waits for the
  // session scheduler. Neither a cancelled command nor a late approval replays.
  const stop = controller.stop.bind(controller);
  controller.stop = id => { clear(id); return stop(id); };
  const execute = controller.execute.bind(controller);
  controller.execute = command => {
    if (command?.type === 'command' && command.operation === 'session.end' && typeof command.sessionId === 'string') clear(command.sessionId);
    return execute(command);
  };
  access.waitForDecision = (error, deadline) => {
    const request = error.request;
    publish();
    return new Promise((resolve, reject) => {
      const settle = () => {
        if (Array.from(access.pending.values()).includes(request)) return;
        clearTimeout(timer);
        waiters.delete(settle);
        if (access.allows(request.origin, request.sessionId, request.capability)) resolve();
        else reject(new BrowserFault('SITE_ACCESS_DENIED', 'Website access was denied or cancelled. Do not retry without a new user request.'));
      };
      const timer = setTimeout(() => {
        waiters.delete(settle);
        reject(error);
      }, Math.max(0, Math.min(45000, (deadline ?? Infinity) - Date.now() - 1500)));
      waiters.add(settle);
      settle();
    });
  };

  async function change({ action, requestId, decision, origin, capability, enabled }) {
    if (action === 'revoke') await access.revoke(origin, capability);
    else if (action === 'forget') await access.forget(origin);
    else if (action === 'allowAll') await access.setAllowAll(enabled);
    else if (action === 'decide') {
      const entry = [...access.pending.entries()].find(([, item]) => item.requestId === requestId);
      if (!entry) throw new BrowserFault('ACCESS_CHANGED', 'This permission request is no longer active.');
      const [key, request] = entry;
      controller.session(request.sessionId);
      if (decision === 'deny') access.pending.delete(key);
      else if (decision === 'block') await access.block(request.origin, request.capability);
      else if (decision === 'once' || decision === 'always') await access.grant({ ...request, scope: decision });
      else throw new BrowserFault('INVALID_ARGUMENT', 'Invalid website decision.');
    } else throw new BrowserFault('INVALID_ARGUMENT', 'Unsupported access change.');
    publish();
    return true;
  }
  return { publish, clear, change };
}
