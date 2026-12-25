import { BrowserFault } from './controller.js';
import { siteOrigin } from './access.js';

const fail = (code, message) => { throw new BrowserFault(code, message); };
const discovery = new Set(['Page.enable', 'DOM.enable', 'Runtime.enable', 'Network.enable', 'Log.enable', 'Target.setAutoAttach', 'Page.getFrameTree']);
const debugOperations = new Set(['page.profile', 'page.performance', 'page.inspect']);
const objectMethods = new Set(['Runtime.callFunctionOn', 'DOM.describeNode', 'DOM.focus', 'DOM.scrollIntoViewIfNeeded', 'DOM.setFileInputFiles']);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const web = value => typeof value === 'string' && /^https?:/.test(value);
const inherited = value => value === 'about:blank' || value === 'about:srcdoc';
const canonical = value => { try { return siteOrigin(value); } catch { return inherited(value) ? value : 'unsupported:'; } };

// This gates agent operations, not page-initiated requests or JavaScript. Public
// Chrome APIs do not provide a document-isolated CPU profiler or a site firewall.
//
// An address read earlier proves nothing about the document a command reaches.
// Scripts and element actions therefore carry an identity that Chrome refuses
// after a navigation. Input and captures have no such identity, so every frame
// is read again from Chrome immediately before them, and captures afterwards.
export function installAccessControl(controller, pages, access) {
  const tops = new Map(), versions = new Map(), epochs = new Map(), active = new Map();
  const tokens = new WeakMap(), admissions = new WeakMap(), objects = new Map(), detaching = new Map();
  const initialNavigation = new Map(), history = new Map(), observed = new Map();
  let revision = 0;
  const epoch = tabId => epochs.get(tabId) || 0;
  const original = {
    current: controller.current.bind(controller), run: controller.run.bind(controller), execute: controller.execute.bind(controller),
    safeTab: controller.safeTab.bind(controller), end: controller.end.bind(controller), removed: controller.removed.bind(controller),
    pageExecute: pages.execute.bind(pages), rawSend: pages.rawSend.bind(pages), event: pages.event.bind(pages),
  };
  controller.access = access; pages.access = access;
  const observe = (tabId, urls) => {
    const origins = observed.get(tabId) || new Set(); observed.set(tabId, origins);
    for (const url of urls) if (origins.size < 512) origins.add(url); else origins.add('*');
  };
  const stateFor = tabId => pages.frames.tabs.get(tabId);
  const ownerFor = tabId => {
    const owner = controller.state.tabs[tabId];
    if (!owner) fail('TAB_NOT_OWNED', 'Claim this tab in the current session before interacting with it.');
    controller.owned(owner.sessionId, tabId); return owner;
  };
  const topUrls = tabId => {
    const urls = [...(tops.get(tabId) || [])];
    const state = stateFor(tabId), frame = state?.frames.get(state.mainFrameId);
    if (frame?.url && !inherited(frame.url)) initialNavigation.delete(tabId);
    if (frame?.url && !(frame.url === 'about:blank' && initialNavigation.has(tabId))) urls.push(canonical(frame.url));
    if (!urls.length) fail('SITE_ACCESS_REQUIRED', 'Refresh this tab before requesting website access.');
    const resolved = urls.map(url => inherited(url) ? controller.state.tabs[tabId]?.openerOrigin || 'unsupported:' : url);
    // Chrome knows whose origin a blank document really runs with.
    const origin = state?.contexts.get(state.mainFrameId)?.origin;
    return [...new Set(web(origin) ? [...resolved, canonical(origin)] : resolved)];
  };
  const checkUrl = (url, id, capability = 'ordinary', prompt = true) => {
    if (prompt) return access.check(url, id, capability, controller.storedSession(id)?.name);
    if (!access.allows(url, id, capability)) fail('SITE_ACCESS_REQUIRED', 'Website access is not allowed.');
  };
  const checkTop = (tabId, id, prompt = true) => { const urls = topUrls(tabId); for (const url of urls) checkUrl(url, id, 'ordinary', prompt); observe(tabId, urls); };
  const frameUrls = (tabId, frameId) => {
    const state = stateFor(tabId); const urls = []; const seen = new Set();
    let frame = state?.frames.get(frameId);
    if (!frame) fail('FRAME_UNAVAILABLE', 'The frame must be discovered before accessing its document.');
    while (frame) {
      if (seen.has(frame.frameId) || seen.size >= 64) fail('FRAME_UNAVAILABLE', 'The frame ancestry could not be verified.');
      seen.add(frame.frameId);
      if (!inherited(frame.url)) urls.push(canonical(frame.url));
      const origin = state.contexts.get(frame.frameId)?.origin;
      if (web(origin)) urls.push(canonical(origin));
      if (!frame.parentFrameId) break;
      frame = state.frames.get(frame.parentFrameId);
      if (!frame) fail('FRAME_UNAVAILABLE', 'The frame ancestry could not be verified.');
    }
    return [...new Set([...urls, ...topUrls(tabId)])];
  };
  const checkFrame = (tabId, frameId, id, capability = 'ordinary', prompt = true) => {
    checkTop(tabId, id, prompt);
    if (frameId === undefined) {
      for (const url of topUrls(tabId)) checkUrl(url, id, capability, prompt);
      return;
    }
    const urls = frameUrls(tabId, frameId);
    for (const url of urls) checkUrl(url, id, 'ordinary', prompt);
    // A blank frame inherits the first non-blank ancestor's origin.
    checkUrl(urls[0], id, capability, prompt);
    observe(tabId, urls);
  };
  const checkAll = (tabId, id, capability = 'ordinary', rendererOnly = false, prompt = true) => {
    checkTop(tabId, id, prompt);
    for (const frame of stateFor(tabId)?.frames.values() || []) {
      if (!rendererOnly || frame.sessionKey === '') checkFrame(tabId, frame.frameId, id, capability, prompt);
    }
    if (capability === 'debug') for (const url of topUrls(tabId)) checkUrl(url, id, 'debug', prompt);
  };
  const objectKey = (target, id) => JSON.stringify([target.sessionId || '', id]);
  const remember = (target, objectId, frameId) => {
    const entries = objects.get(target.tabId) || new Map(); objects.set(target.tabId, entries);
    entries.set(objectKey(target, objectId), { frameId, sessionKey: target.sessionId || '' }); if (entries.size > 2048) entries.delete(entries.keys().next().value);
  };
  const resolveFrame = (target, args = {}) => {
    const state = stateFor(target.tabId);
    if (args.frameId !== undefined) return args.frameId;
    const contextId = args.contextId ?? args.executionContextId;
    if (contextId !== undefined) {
      const world = pages.frames.world(target.tabId, target.sessionId, contextId);
      if (world) return world.frameId;
      fail('FRAME_UNAVAILABLE', 'The execution context could not be associated with an approved frame.');
    }
    if (args.objectId !== undefined) {
      const object = objects.get(target.tabId)?.get(objectKey(target, args.objectId));
      if (object) return object.frameId;
    }
    const scope = pages.scopes.get(target.tabId);
    if (scope && (scope.target.sessionId || '') === (target.sessionId || '')) return scope.frameId;
    if (target.sessionId) {
      const candidates = [...(state?.frames.values() || [])].filter(frame => frame.sessionKey === target.sessionId);
      const frame = candidates.find(item => !candidates.some(parent => parent.frameId === item.parentFrameId));
      if (!frame) fail('FRAME_UNAVAILABLE', 'The child target must be discovered before accessing its document.');
      return frame.frameId;
    }
    return state?.mainFrameId;
  };
  const selected = (tabId, operation, args) => {
    if (operation === 'page.performance' && ['stop', 'status', 'read', 'clear'].includes(args.action)) {
      const retained = pages.debugging.timelines.get(tabId)?.frameId ?? pages.debugging.artifacts.get(`${tabId}:trace`)?.metadata.frameId;
      if (retained) return retained;
    }
    return args.frameId ?? (args.ref ? pages.referenceSnapshot(tabId, args.ref)?.frameId : undefined) ?? stateFor(tabId)?.mainFrameId;
  };
  const makeGuard = (id, tabId, generation, deadlineMs, expectedEpoch = epoch(tabId)) => () => {
    original.current(generation); controller.deadline(deadlineMs); controller.session(id);
    if (tabId !== undefined) {
      controller.owned(id, tabId);
      if (epoch(tabId) !== expectedEpoch) fail('SITE_ACCESS_REVOKED', 'Website access changed during this command. Inspect the task and explicitly retry if appropriate.');
      checkTop(tabId, id);
    }
  };
  const detach = tabId => {
    if (detaching.has(tabId)) return detaching.get(tabId);
    // Mark revoked synchronously; cleanup may need bounded unguarded CDP calls.
    epochs.set(tabId, epoch(tabId) + 1); objects.delete(tabId); history.delete(tabId);
    const task = Promise.resolve(pages.detach(tabId)).finally(() => { if (detaching.get(tabId) === task) detaching.delete(tabId); });
    detaching.set(tabId, task); return task;
  };

  controller.current = value => {
    const token = tokens.get(value);
    if (token) { original.current(token.generation); token.guard(); }
    else original.current(value);
  };
  controller.safeTab = async tabId => {
    const version = versions.get(tabId) || 0; const tab = await original.safeTab(tabId);
    if ((versions.get(tabId) || 0) === version) {
      // Only a newly-created agent tab is judged by its pending URL alone while
      // Chrome still reports the empty initial document. That URL follows
      // redirects. User tabs and captured popups keep their ordinary rules.
      const initial = initialNavigation.get(tabId);
      const waiting = initial && (!tab.url || tab.url === 'about:blank') && web(tab.pendingUrl);
      if (!waiting && !/^https?:/.test(tab.url || '')) initialNavigation.delete(tabId);
      tops.set(tabId, [...new Set((waiting ? [tab.pendingUrl] : [tab.url, tab.pendingUrl]).filter(Boolean).map(canonical))]);
    }
    return tab;
  };
  controller.execute = async command => {
    if (!command?.args || typeof command.args !== 'object' || Array.isArray(command.args)) return original.execute(command);
    const args = { ...command.args };
    admissions.set(args, { epoch: epoch(args.tabId), revision });
    try { return await original.execute({ ...command, args }); }
    finally { admissions.delete(args); }
  };
  // A single operation may need several distinct origins or capabilities.
  // Limit the whole sequence to one approval window and revalidate after
  // every decision. This helper runs only before dispatch, never on retry.
  const preflight = async (check, tabId, deadline) => {
    for (;;) {
      try { check(); return; } catch (error) {
        if (!error.request || !access.waitForDecision) throw error;
        await access.waitForDecision(error, deadline);
        if (tabId !== undefined) await controller.safeTab(tabId);
      }
    }
  };
  controller.run = async (id, operation, args, generation = controller.generation, deadlineMs) => {
    if (operation === 'access.status') {
      original.current(generation); controller.deadline(deadlineMs); controller.session(id);
      const snapshot = access.snapshot();
      const result = { ...snapshot, sites: [], once: [], pending: [], truncated: false };
      const encoder = new TextEncoder(); let bytes = encoder.encode(JSON.stringify(result)).length;
      for (const kind of ['pending', 'once', 'sites']) {
        for (const item of snapshot[kind]) {
          if (kind !== 'sites' && item.sessionId !== id) continue;
          const size = encoder.encode(JSON.stringify(item)).length + 1;
          if (bytes + size > 74000) { result.truncated = true; break; }
          // Request handles belong to the paired desktop, never to a tool.
          delete item.requestId;
          result[kind].push(item); bytes += size;
        }
      }
      return result;
    }
    const guarded = operation === 'tabs.activity' || operation === 'tabs.open' || operation === 'tabs.claim' || operation === 'tabs.navigate' || operation.startsWith('page.');
    if (!guarded) return original.run(id, operation, args, generation, deadlineMs);
    original.current(generation); controller.deadline(deadlineMs); controller.session(id);
    const tabId = operation === 'tabs.open' ? undefined : args.tabId;
    const admission = admissions.get(args);
    const unownedClaim = operation === 'tabs.claim' && !controller.state.tabs[tabId];
    if (admission && ((tabId === undefined || unownedClaim) ? admission.revision !== revision : admission.epoch !== epoch(tabId))) fail('SITE_ACCESS_REVOKED', 'Website access changed while this command was queued. Explicitly retry if appropriate.');
    if (operation === 'tabs.claim') {
      const owner = controller.state.tabs[tabId];
      if (owner && owner.sessionId !== id) fail('TAB_BUSY', 'Another browser session owns this tab.');
    } else if (tabId !== undefined) controller.owned(id, tabId);
    const expectedEpoch = epoch(tabId), expectedRevision = revision;
    if (tabId !== undefined) await controller.safeTab(tabId);
    // safeTab is asynchronous. Stop, disconnect, deadlines and policy changes
    // must win before a pending request is created or any mutation is dispatched.
    const check = () => {
      original.current(generation); controller.deadline(deadlineMs); controller.session(id);
      if ((tabId === undefined || unownedClaim) && revision !== expectedRevision) fail('SITE_ACCESS_REVOKED', 'Website access changed during this command. Explicitly retry if appropriate.');
      if (epoch(tabId) !== expectedEpoch) fail('SITE_ACCESS_REVOKED', 'Website access changed during this command. Explicitly retry if appropriate.');
      if (operation === 'tabs.claim') {
        const owner = controller.state.tabs[tabId];
        if (owner && owner.sessionId !== id) fail('TAB_BUSY', 'Another browser session owns this tab.');
      } else if (tabId !== undefined) controller.owned(id, tabId);
      if (tabId !== undefined) checkTop(tabId, id, !access.waitForDecision || operation !== 'tabs.activity');
      if (operation === 'tabs.open' || operation === 'tabs.navigate') checkUrl(args.url, id);
    };
    // Only wait before dispatch. A redirect or a late frame check must never
    // cause an operation that already ran to execute a second time.
    const approvalDeadline = Math.min(deadlineMs ?? Infinity, Date.now() + 46500);
    if (access.waitForDecision && operation !== 'tabs.activity') await preflight(check, tabId, approvalDeadline);
    check(); const token = {}; tokens.set(token, { generation, guard: check });
    if (tabId !== undefined) active.set(tabId, { id, generation, deadlineMs, approvalDeadline, epoch: expectedEpoch, operation, args });
    try {
      const result = await original.run(id, operation, args, token, deadlineMs);
      check();
      if (operation === 'tabs.open' && result?.tabId !== undefined) {
        // Chrome can briefly expose neither URL while a new background tab
        // commits its first document. Only re-read that same tab. Never issue
        // a second create or substitute the requested origin for a real URL.
        let tab;
        for (let attempt = 0; ; attempt++) {
          check(); controller.owned(id, result.tabId);
          try { tab = await controller.safeTab(result.tabId); break; }
          catch (error) {
            if (error.code !== 'INVALID_ARGUMENT') throw error;
            if (attempt >= 20) fail('TAB_NOT_READY', 'The tab was created but its URL is not available yet. Inspect the existing task tabs before continuing. Do not open another tab.');
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        }
        check(); controller.owned(id, result.tabId);
        try { checkTop(result.tabId, id); }
        catch (error) {
          if (!['SITE_ACCESS_REQUIRED', 'SITE_BLOCKED'].includes(error.code)) throw error;
          // The tab exists and belongs to this task. Failing here would lose its
          // ID and invite a second tab, so report it without the page's details.
          return { tabId: result.tabId, opened: true, accessRequired: { code: error.code, message: `The new tab was redirected. ${error.message} Continue in this tab; do not open another one.` } };
        }
        return { ...result, ...controller.describe(tab) };
      }
      return result;
    } finally { if (tabId !== undefined) active.delete(tabId); tokens.delete(token); }
  };
  pages.execute = async (tabId, operation, args, assertOwned = () => {}) => {
    const operationState = active.get(tabId), id = ownerFor(tabId).sessionId;
    const guard = makeGuard(id, tabId, operationState?.generation ?? controller.generation, operationState?.deadlineMs, operationState?.epoch ?? epoch(tabId));
    const check = () => { assertOwned(); guard(); };
    const contentCheck = () => {
      if (operation === 'page.profile') checkAll(tabId, id, 'debug', true);
      else if (debugOperations.has(operation)) checkFrame(tabId, selected(tabId, operation, args), id, 'debug');
      else if (operation === 'page.snapshot' || operation === 'page.screenshot' || operation === 'page.dialog') checkAll(tabId, id);
      else if (!['page.frames', 'page.console', 'page.network', 'page.emulate'].includes(operation)) checkFrame(tabId, selected(tabId, operation, args), id);
    };
    check(); if (detaching.has(tabId)) { await detaching.get(tabId); check(); }
    // Frame selection may first require discovery, which is safe with the main
    // site's grant. All content CDP calls below are checked independently.
    if (access.waitForDecision && debugOperations.has(operation) && !stateFor(tabId)?.frames.size) {
      await pages.attach(tabId);
      check();
    }
    if (stateFor(tabId)?.frames.size || operation === 'page.profile') {
      if (access.waitForDecision) {
        await preflight(() => { check(); contentCheck(); }, tabId, operationState?.approvalDeadline);
        check();
      }
      contentCheck();
    }
    const result = await original.pageExecute(tabId, operation, args, check);
    check(); contentCheck();
    // Listing frames must not reveal the path or query of a site without access.
    if (operation === 'page.frames') return { ...result, frames: result.frames.map(frame => web(frame.url) && !access.allows(frame.url, id) ? { ...frame, url: canonical(frame.url), name: '', accessRequired: true } : frame) };
    return result;
  };
  // Name the one document a command may reach. Chrome rejects the command if
  // that document is gone, even if we have not heard about the navigation yet.
  const bind = (target, method, args) => {
    if (method === 'Runtime.evaluate') {
      const state = stateFor(target.tabId), { contextId, ...rest } = args;
      const world = args.uniqueContextId !== undefined ? [...state?.worlds.values() || []].find(item => item.uniqueId === args.uniqueContextId)
        : contextId !== undefined ? pages.frames.world(target.tabId, target.sessionId, contextId)
          : state?.contexts.get(resolveFrame(target));
      if (!world?.uniqueId || world.sessionKey !== (target.sessionId || '')) fail('PAGE_CHANGED', 'The page changed before this action could be tied to it. Inspect the page again.');
      return { frameId: world.frameId, args: { ...rest, uniqueContextId: world.uniqueId } };
    }
    if (objectMethods.has(method) && !objects.get(target.tabId)?.has(objectKey(target, args.objectId))) fail('PAGE_CHANGED', 'This element does not belong to a page that is still open. Inspect the page again.');
    return { frameId: resolveFrame(target, args), args };
  };
  // Input lands on whatever is on screen when it arrives, and a capture shows
  // it. Ask Chrome for every document now, and wait out navigations under way.
  const settle = async (tabId, id, documents, patient, check) => {
    const deadline = Date.now() + (patient === false ? 500 : 2000);
    const navigating = next => {
      if (web(next?.url)) checkUrl(next.url, id);
      fail('PAGE_NAVIGATING', 'The page is still navigating. Wait for it to finish, then inspect it before repeating this action.');
    };
    for (;;) {
      // Chrome does not answer for a tab whose next page is still on its way.
      const answer = pages.unlessDialog(tabId, () => pages.frames.refresh(tabId)).then(() => true); answer.catch(() => {});
      let timer; const late = new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now()), false); });
      const answered = await Promise.race([answer, late]).finally(() => clearTimeout(timer)); check();
      const { frames, leaving, mainFrameId } = stateFor(tabId);
      if (!answered) navigating(leaving.get(mainFrameId));
      for (const [frameId, loaderId] of documents || []) if (frames.get(frameId)?.loaderId !== loaderId) fail('PAGE_CHANGED', 'The page navigated during this action. Inspect the new page before continuing.');
      const next = !patient ? undefined : [...leaving].find(([frameId, item]) => documents?.has(frameId) || (!inherited(item.url) && !access.allows(item.url, id)))?.[1];
      if (!next) return;
      if (Date.now() >= deadline) navigating(next);
      await delay(50); check();
    }
  };
  const sameDocuments = (first, second) => first.size === second.size && [...first].every(([frameId, loaderId]) => second.get(frameId) === loaderId);
  pages.rawSend = async (target, method, args = {}, mutation = false, documents = pages.expected.get(target.tabId)) => {
    const tabId = target.tabId, running = active.get(tabId), id = ownerFor(tabId).sessionId;
    const guard = makeGuard(id, tabId, running?.generation ?? controller.generation, running?.deadlineMs, running?.epoch ?? epoch(tabId));
    const input = method.startsWith('Input.'), capture = method === 'Page.captureScreenshot';
    let bound = { args };
    const check = () => {
      guard();
      if (discovery.has(method)) return;
      const capability = debugOperations.has(running?.operation) || method.startsWith('Profiler.') || method.startsWith('Performance.') ? 'debug' : 'ordinary';
      checkFrame(tabId, bound.frameId, id, capability);
      if (input || capture || ['Accessibility.getFullAXTree', 'Page.handleJavaScriptDialog'].includes(method)) checkAll(tabId, id);
      if (method.startsWith('Profiler.')) checkAll(tabId, id, 'debug', true);
      if (method === 'Page.navigateToHistoryEntry') {
        const url = history.get(tabId)?.get(args.entryId);
        if (!url) fail('SITE_ACCESS_REQUIRED', 'Read the current navigation history before selecting an entry.');
        checkUrl(url, id); observe(tabId, [canonical(url)]);
      }
    };
    const admit = () => { guard(); if (!discovery.has(method)) bound = bind(target, method, args); check(); };
    admit(); if (detaching.has(tabId)) { await detaching.get(tabId); admit(); }
    // A release only ends a press this document already received, so it need not
    // wait for the navigation that the press may have started.
    if (input) await settle(tabId, id, documents || pages.frames.documents(tabId, stateFor(tabId)?.mainFrameId), !['mouseReleased', 'keyUp'].includes(args.type), check);
    let result;
    for (let attempt = 0; ; attempt++) {
      if (capture) await settle(tabId, id, undefined, undefined, check);
      const before = capture ? pages.frames.documents(tabId) : undefined;
      result = await original.rawSend(target, method, bound.args, mutation);
      if (!capture) break;
      await settle(tabId, id, undefined, undefined, check);
      if (sameDocuments(before, pages.frames.documents(tabId))) break;
      if (attempt >= 2) fail('PAGE_CHANGED', 'The page kept changing while it was being captured. Wait for it to settle, then try again.');
    }
    check();
    if (method === 'Page.createIsolatedWorld' && !await pages.frames.createdWorld(stateFor(tabId), target.sessionId, result.executionContextId)) fail('PAGE_CHANGED', 'The page changed before it could be inspected. Try again.');
    if (method === 'Accessibility.getFullAXTree') {
      // A frame keeps its ID across navigations. The tree is only from the
      // approved document if that document's own context is still alive.
      const context = stateFor(tabId)?.contexts.get(bound.frameId);
      if (!context?.uniqueId) fail('PAGE_CHANGED', 'The page changed while it was being read. Try again.');
      await original.rawSend(target, 'Runtime.evaluate', { expression: '0', returnByValue: true, uniqueContextId: context.uniqueId }); check();
    }
    if (method === 'DOM.resolveNode' && result.object?.objectId) {
      // Node numbers restart in every renderer, so an old number can name a node
      // of a new page. Chrome only accepts the handle inside its own document.
      const context = stateFor(tabId)?.contexts.get(bound.frameId);
      if (!context?.uniqueId) fail('PAGE_CHANGED', 'The page changed while the element was being resolved. Inspect the page again.');
      const owned = await original.rawSend(target, 'Runtime.callFunctionOn', { uniqueContextId: context.uniqueId, functionDeclaration: 'function() { return true; }', arguments: [{ objectId: result.object.objectId }], returnByValue: true }); check();
      if (owned.result?.value !== true) fail('PAGE_CHANGED', 'The element no longer belongs to this page. Inspect the page again.');
    }
    if (method === 'Page.getNavigationHistory') history.set(tabId, new Map((result.entries || []).filter(entry => Number.isInteger(entry.id) && typeof entry.url === 'string').map(entry => [entry.id, entry.url])));
    const objectId = result.object?.objectId || result.result?.objectId;
    if (objectId && bound.frameId) remember(target, objectId, bound.frameId);
    if (method === 'Runtime.releaseObject') objects.get(tabId)?.delete(objectKey(target, args.objectId));
    return result;
  };

  controller.tabOpened = (tabId, url) => { initialNavigation.set(tabId, canonical(url)); };
  controller.indicatorAllowed = async tabId => {
    try {
      await controller.safeTab(tabId);
      checkTop(tabId, ownerFor(tabId).sessionId, false); return true;
    } catch { return false; } // Passive renewal must not request new website access.
  };

  controller.navigationChanged = async (tabId, url) => {
    versions.set(tabId, (versions.get(tabId) || 0) + 1); tops.set(tabId, [canonical(url)]);
    const owner = controller.state.tabs[tabId]; if (!owner) return;
    try { controller.session(owner.sessionId); checkTop(tabId, owner.sessionId, false); }
    catch { await detach(tabId); }
  };
  controller.revokeAccess = async change => {
    revision++;
    const affected = [];
    for (const key of Object.keys(controller.state.tabs)) {
      const tabId = Number(key); let matches = change.origin === null || observed.get(tabId)?.has(change.origin) || observed.get(tabId)?.has('*');
      try {
        const urls = [...topUrls(tabId)];
        for (const frame of stateFor(tabId)?.frames.values() || []) urls.push(...frameUrls(tabId, frame.frameId));
        matches ||= urls.includes(change.origin);
      } catch { matches = true; }
      if (matches) affected.push(detach(tabId));
      // Do not close tabs or change ownership: the user can inspect and release
      // them, and explicit later commands still require fresh access checks.
    }
    await Promise.all(affected);
  };
  controller.end = async id => { try { return await original.end(id); } finally { access.endSession(id); } };
  controller.removed = tabId => { tops.delete(tabId); versions.delete(tabId); epochs.set(tabId, epoch(tabId) + 1); objects.delete(tabId); history.delete(tabId); observed.delete(tabId); initialNavigation.delete(tabId); return original.removed(tabId); };

  const eventAllowed = (source, method, params) => {
    try {
      const id = ownerFor(source.tabId).sessionId; checkTop(source.tabId, id, false);
      const contextId = params.executionContextId ?? params.exceptionDetails?.executionContextId;
      let frameId = params.frameId;
      if (contextId !== undefined) frameId = resolveFrame(source, { contextId });
      if (method === 'Network.requestWillBeSent' && frameId === undefined) return false;
      if (method.startsWith('Network.') && method !== 'Network.requestWillBeSent') {
        const request = pages.diagnostics.tabs.get(source.tabId)?.network.pending.get(JSON.stringify([source.sessionId || '', params.requestId]));
        if (!request) return false;
        frameId ??= request.entry.frameId;
      }
      if (frameId === undefined && source.sessionId) frameId = resolveFrame(source);
      if (frameId !== undefined) checkFrame(source.tabId, frameId, id, 'ordinary', false);
      else {
        const url = params.entry?.url || params.exceptionDetails?.url || (method === 'Page.javascriptDialogOpening' ? params.url : undefined);
        if (!url) return false;
        if (!inherited(url)) { checkUrl(url, id, 'ordinary', false); observe(source.tabId, [canonical(url)]); }
        // Events without a document identity may concern any embedded context.
        checkAll(source.tabId, id, 'ordinary', false, false);
      }
      return true;
    } catch { return false; }
  };
  pages.event = (source, method, params = {}) => {
    if (method === 'Runtime.executionContextsCleared') {
      const entries = objects.get(source.tabId);
      for (const [key, object] of entries || []) if (object.sessionKey === (source.sessionId || '')) entries.delete(key);
    }
    const dataEvent = ['Runtime.consoleAPICalled', 'Runtime.exceptionThrown', 'Log.entryAdded', 'Page.javascriptDialogOpening'].includes(method) || method.startsWith('Network.');
    if (dataEvent && !eventAllowed(source, method, params)) { pages.frames.event(source, method, params); return; }
    original.event(source, method, params);
    if (method === 'Page.frameNavigated' && !params.frame?.parentId && !source.sessionId && params.frame?.url) void controller.navigationChanged(source.tabId, params.frame.url).catch(() => {});
    const profile = pages.debugging.profiles.get(source.tabId);
    if (['Page.frameNavigated', 'Target.attachedToTarget', 'Runtime.executionContextCreated'].includes(method) && profile && !profile.cancelled && ['starting', 'recording', 'stopping'].includes(profile.phase)) {
      try { checkAll(source.tabId, ownerFor(source.tabId).sessionId, 'debug', true, false); }
      catch { void detach(source.tabId).catch(() => {}); }
    }
  };
  return { navigationChanged: controller.navigationChanged, revokeAccess: controller.revokeAccess };
}
