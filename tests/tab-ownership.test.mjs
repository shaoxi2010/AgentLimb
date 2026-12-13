import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../kernel/control/background/router.js';
import { createTabOwnership } from '../kernel/control/background/tab-ownership.js';

const USER_TAB = { id: 1, windowId: 1, active: true, url: 'https://gemini.google.com/app', status: 'complete', groupId: -1 };

function installChrome() {
  const tabs = new Map([[USER_TAB.id, { ...USER_TAB }]]);
  const groups = new Map();
  const messages = [];
  const calls = { windowsCreate: [], tabsCreate: [], tabsUpdate: [], windowsUpdate: [] };
  let nextId = 100;
  globalThis.chrome = {
    tabs: {
      messages,
      get: async (id) => { if (!tabs.has(id)) throw new Error('no tab'); return { ...tabs.get(id) }; },
      query: async () => [...tabs.values()].map((t) => ({ ...t })),
      update: async (id, patch) => { calls.tabsUpdate.push([id, patch]); Object.assign(tabs.get(id), patch); return { ...tabs.get(id) }; },
      create: async (props) => {
        calls.tabsCreate.push(props);
        const tab = { id: nextId++, windowId: props.windowId, active: props.active, url: props.url, status: 'complete', groupId: -1 };
        tabs.set(tab.id, tab);
        return { ...tab };
      },
      group: async ({ tabIds }) => { for (const id of tabIds) tabs.get(id).groupId = 7; return 7; },
      ungroup: async (id) => { tabs.get(id).groupId = -1; },
      remove: async (id) => { tabs.delete(id); },
      sendMessage: async (id, msg) => { messages.push([id, msg]); return { ok: true, tree: '', count: 0 }; },
    },
    tabGroups: {
      query: async () => [...groups.values()],
      get: async (id) => groups.get(id),
      update: async () => {},
    },
    windows: {
      get: async (id) => { if (id !== 50) throw new Error('no window'); return { id }; },
      create: async (props) => {
        calls.windowsCreate.push(props);
        const tab = { id: nextId++, windowId: 50, active: true, url: props.url, status: 'complete', groupId: -1 };
        tabs.set(tab.id, tab);
        return { id: 50, tabs: [{ ...tab }] };
      },
      update: async (id, patch) => { calls.windowsUpdate.push([id, patch]); },
    },
  };
  groups.set(7, { id: 7, color: 'orange', title: 'AgentLimb' });
  return { tabs, groups, calls, messages };
}

const FAST_PAUSE = { limitMs: 400, sliceMs: 40 };

function makeRouter() {
  return createRouter({ humanPause: FAST_PAUSE, debugger: { status: () => ({}) }, ownership: createTabOwnership({ storage: null }) });
}

test('the user\'s own tab is never read, driven, closed or used as a fallback', async () => {
  const prev = globalThis.chrome;
  installChrome();
  try {
    const router = makeRouter();
    await assert.rejects(() => router.execute('read_page', { tabId: 1 }), /belongs to the user/);
    await assert.rejects(() => router.execute('tab_close', { tabId: 1 }), /belongs to the user/);
    await assert.rejects(() => router.execute('read_page', {}), /no AgentLimb tab yet/);
  } finally {
    globalThis.chrome = prev;
  }
});

test('tab_new opens a background tab injected before navigation; tabs_context hides user tabs', async () => {
  const prev = globalThis.chrome;
  const { calls } = installChrome();
  const order = [];
  try {
    const dbg = { status: () => ({}), addInitScript: async () => { order.push('inject'); } };
    const router = createRouter({ debugger: dbg, ownership: createTabOwnership({ storage: null }) });
    const origUpdate = chrome.tabs.update;
    chrome.tabs.update = async (id, patch) => { if (patch.url) order.push('navigate'); return origUpdate(id, patch); };
    const res = await router.execute('tab_new', { url: 'https://example.com', initScript: 'x' });
    assert.equal(calls.tabsCreate[0].url, 'about:blank');
    assert.equal(calls.tabsCreate[0].active, false, 'never steals focus');
    assert.deepEqual(order.slice(0, 2), ['inject', 'navigate']);
    assert.equal(calls.windowsCreate.length, 0);

    const ctx = await router.execute('tabs_context', {});
    assert.equal(ctx.userTabsHidden, 1);
    assert.ok(ctx.tabs.every((t) => t.id !== 1));
    assert.ok(ctx.tabs.some((t) => t.id === res.tab.id));
  } finally {
    globalThis.chrome = prev;
  }
});

test('a tab the user drags into the orange AgentLimb group becomes operable', async () => {
  const prev = globalThis.chrome;
  const { tabs } = installChrome();
  try {
    const router = makeRouter();
    tabs.get(1).groupId = 7;
    const res = await router.execute('read_page', { tabId: 1 });
    assert.equal(res.ok, true);
  } finally {
    globalThis.chrome = prev;
  }
});

test('the user\'s input on agent tabs is locked while it operates, and a takeover hands the tab to the human', async () => {
  const prev = globalThis.chrome;
  const { messages, tabs } = installChrome();
  try {
    const router = makeRouter();
    const { tab } = await router.execute('tab_new', { url: 'https://example.com' });
    messages.length = 0;

    await router.setOperating(true);
    const guardFor = (id) => messages.filter(([to, m]) => to === id && m.type === 'AGENTLIMB_GUARD').at(-1)?.[1];
    assert.equal(guardFor(tab.id)?.locked, true);
    assert.equal(guardFor(1), undefined, 'the user\'s own tab is never locked');

    await router.setHumanControl(tab.id, true);
    assert.deepEqual({ locked: guardFor(tab.id).locked, human: guardFor(tab.id).human }, { locked: false, human: true });
    await assert.rejects(() => router.execute('read_page', { tabId: tab.id }), /TAB_PAUSED_BY_USER/);

    await router.setHumanControl(tab.id, false);
    assert.equal(guardFor(tab.id).locked, true);
    await router.execute('read_page', { tabId: tab.id });

    await router.setOperating(false);
    assert.equal(guardFor(tab.id).locked, false);
    assert.ok(tabs.has(1));
  } finally {
    globalThis.chrome = prev;
  }
});

test('tab_new initScript is registered before the tab navigates to the target url', async () => {
  const prev = globalThis.chrome;
  installChrome();
  const order = [];
  try {
    const dbg = {
      status: () => ({}),
      addInitScript: async (_id, source) => { order.push(`init:${source}`); },
    };
    const router = createRouter({ debugger: dbg, ownership: createTabOwnership({ storage: null }) });
    const origUpdate = chrome.tabs.update;
    chrome.tabs.update = async (id, patch) => { if (patch.url) order.push('navigate'); return origUpdate(id, patch); };
    await router.execute('tab_new', { url: 'https://example.com', initScript: 'window.x=1' });
    assert.deepEqual(order.slice(0, 2), ['init:window.x=1', 'navigate']);
    await assert.rejects(() => router.execute('tab_new', { url: 'about:blank', initScript: 'x' }), /http\(s\)/);
    await assert.rejects(() => router.execute('tab_new', { url: 'https://example.com', initScript: 'x'.repeat(70000) }), /at most/);
  } finally {
    globalThis.chrome = prev;
  }
});

test('debugger.js really loads, and addInitScript registers a script exactly once on first attach', async () => {
  const { createDebuggerManager } = await import('../kernel/control/background/debugger.js');
  const prev = globalThis.chrome;
  const registered = [];
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: (_t, _v, cb) => cb(),
      detach: (_t, cb) => cb(),
      sendCommand: (_t, method, params, cb) => {
        if (method === 'Page.addScriptToEvaluateOnNewDocument') registered.push(params.source);
        cb({});
      },
      onDetach: { addListener() {} },
      onEvent: { addListener() {} },
    },
  };
  try {
    const dbg = createDebuggerManager();
    await dbg.addInitScript(5, 'window.once = 1');
    assert.deepEqual(registered, ['window.once = 1']);
    await dbg.detach(5);
    await dbg.attach(5);
    assert.deepEqual(registered, ['window.once = 1', 'window.once = 1'], 'replayed once after re-attach');
  } finally {
    globalThis.chrome = prev;
  }
});

test('a takeover survives a service-worker restart and also protects the tab from tab_close', async () => {
  const prev = globalThis.chrome;
  installChrome();
  const store = {};
  const storage = {
    get: async (key) => ({ [key]: store[key] }),
    set: async (obj) => { Object.assign(store, JSON.parse(JSON.stringify(obj))); },
  };
  try {
    const first = createTabOwnership({ storage });
    const router = createRouter({ debugger: { status: () => ({}) }, ownership: first });
    const { tab } = await router.execute('tab_new', { url: 'https://example.com' });
    await router.setHumanControl(tab.id, true);
    await first.loaded;
    await new Promise((r) => setTimeout(r, 0));

    const restarted = createTabOwnership({ storage });
    await restarted.loaded;
    assert.equal(restarted.isHuman(tab.id), true);
    const router2 = createRouter({ humanPause: FAST_PAUSE, debugger: { status: () => ({}) }, ownership: restarted });
    await assert.rejects(() => router2.execute('read_page', { tabId: tab.id }), /TAB_PAUSED_BY_USER/);
    await assert.rejects(() => router2.execute('tab_close', { tabId: tab.id }), /TAB_PAUSED_BY_USER/);
  } finally {
    globalThis.chrome = prev;
  }
});

test('dragging a tab out of the orange group revokes the agent\'s access immediately', async () => {
  const prev = globalThis.chrome;
  const { tabs } = installChrome();
  try {
    const router = makeRouter();
    tabs.get(1).groupId = 7;
    await router.execute('read_page', { tabId: 1 });
    tabs.get(1).groupId = -1;
    await assert.rejects(() => router.execute('read_page', { tabId: 1 }), /belongs to the user/);
  } finally {
    globalThis.chrome = prev;
  }
});

test('a hand-back sent during the service-worker cold start is not undone by the restored state', async () => {
  const prev = globalThis.chrome;
  installChrome();
  const saved = { 'agentlimb.tabOwnership': { tabs: [101], human: [101] } };
  const storage = {
    get: async (key) => { await new Promise((r) => setTimeout(r, 20)); return { [key]: saved[key] }; },
    set: async (obj) => { Object.assign(saved, JSON.parse(JSON.stringify(obj))); },
  };
  try {
    const ownership = createTabOwnership({ storage });
    await ownership.setHuman(101, false); // arrives before restore() finished
    assert.equal(ownership.isHuman(101), false);
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(saved['agentlimb.tabOwnership'].human, []);
  } finally {
    globalThis.chrome = prev;
  }
});

test('Cancel on Chrome\'s debugging infobar reclaims the tab from the agent instead of being silently re-attached', async () => {
  const { createDebuggerManager } = await import('../kernel/control/background/debugger.js');
  const prev = globalThis.chrome;
  const { messages } = installChrome();
  let detachListener;
  const baseChrome = globalThis.chrome;
  globalThis.chrome = {
    ...baseChrome,
    runtime: {},
    debugger: {
      attach: (_t, _v, cb) => cb(),
      detach: (_t, cb) => cb(),
      sendCommand: (_t, _m, _p, cb) => cb({}),
      onDetach: { addListener: (fn) => { detachListener = fn; } },
      onEvent: { addListener() {} },
    },
  };
  try {
    const dbg = createDebuggerManager();
    const router = createRouter({ debugger: dbg, ownership: createTabOwnership({ storage: null }) });
    const { tab } = await router.execute('tab_new', { url: 'https://example.com', initScript: 'x' });
    detachListener({ tabId: tab.id }, 'target_closed'); // other reasons are not a reclaim
    await new Promise((r) => setTimeout(r, 0));
    await router.execute('read_page', { tabId: tab.id });
    messages.length = 0;
    detachListener({ tabId: tab.id }, 'canceled_by_user');
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    await assert.rejects(() => router.execute('read_page', { tabId: tab.id }), /belongs to the user/);
    assert.ok(messages.some(([id, m]) => id === tab.id && m.type === 'AGENTLIMB_HIDE_INDICATOR'));
    assert.ok(messages.some(([id, m]) => id === tab.id && m.type === 'AGENTLIMB_GUARD' && !m.locked && !m.human));
  } finally {
    globalThis.chrome = prev;
  }
});

test('debugger replays focus emulation after a re-attach, and stops once turned off', async () => {
  const { createDebuggerManager } = await import('../kernel/control/background/debugger.js');
  const prev = globalThis.chrome;
  const focus = [];
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: (_t, _v, cb) => cb(),
      detach: (_t, cb) => cb(),
      sendCommand: (_t, method, params, cb) => {
        if (method === 'Emulation.setFocusEmulationEnabled') focus.push(params.enabled);
        cb({});
      },
      onDetach: { addListener() {} },
      onEvent: { addListener() {} },
    },
  };
  try {
    const dbg = createDebuggerManager();
    await dbg.setFocusEmulation(5, true);
    await dbg.detach(5);
    focus.length = 0;
    await dbg.attach(5);
    assert.deepEqual(focus, [true], 'replayed after re-attach');
    await dbg.setFocusEmulation(5, false);
    await dbg.detach(5);
    focus.length = 0;
    await dbg.attach(5);
    assert.deepEqual(focus, [], 'not replayed once disabled');
  } finally {
    globalThis.chrome = prev;
  }
});

test('tab_new leaves tabs untouched by default; keepRendering opt-in is released on takeover', async () => {
  const prev = globalThis.chrome;
  installChrome();
  const focus = [];
  const discardable = [];
  const origUpdate = chrome.tabs.update;
  chrome.tabs.update = async (id, patch) => { if ('autoDiscardable' in patch) discardable.push([id, patch.autoDiscardable]); return origUpdate(id, patch); };
  try {
    const dbg = { status: () => ({}), setFocusEmulation: async (id, on) => { focus.push([id, on]); } };
    const router = createRouter({ debugger: dbg, ownership: createTabOwnership({ storage: null }) });
    const plain = await router.execute('tab_new', { url: 'https://example.org' });
    assert.deepEqual(focus, []);
    assert.deepEqual(discardable, []);
    await router.setHumanControl(plain.tab.id, true);
    assert.deepEqual(focus, [[plain.tab.id, false]], 'only ever switched off, e.g. input prep may have enabled it');
    assert.deepEqual(discardable, []);
    focus.length = 0;

    const { tab } = await router.execute('tab_new', { url: 'https://example.com', keepRendering: true });
    assert.deepEqual(focus, [[tab.id, true]]);
    assert.deepEqual(discardable, [[tab.id, false]]);

    await router.setHumanControl(tab.id, true);
    await router.setHumanControl(tab.id, false);
    assert.deepEqual(focus.slice(1), [[tab.id, false], [tab.id, false], [tab.id, true]], 'the user gets a normal tab while in control');
    assert.deepEqual(discardable.slice(1), [[tab.id, true], [tab.id, false]]);
  } finally {
    globalThis.chrome = prev;
  }
});

test('turning focus emulation off on a detached tab does not re-attach the debugger', async () => {
  const { createDebuggerManager } = await import('../kernel/control/background/debugger.js');
  const prev = globalThis.chrome;
  let attaches = 0;
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: (_t, _v, cb) => { attaches++; cb(); },
      detach: (_t, cb) => cb(),
      sendCommand: (_t, _m, _p, cb) => cb({}),
      onDetach: { addListener() {} },
      onEvent: { addListener() {} },
    },
  };
  try {
    const dbg = createDebuggerManager();
    await dbg.setFocusEmulation(9, false);
    assert.equal(attaches, 0);
  } finally {
    globalThis.chrome = prev;
  }
});

test('a takeover pauses the agent and resumes on hand-back; it only fails after the limit', async () => {
  const prev = globalThis.chrome;
  installChrome();
  try {
    const router = createRouter({ humanPause: { limitMs: 300, sliceMs: 120 }, debugger: { status: () => ({}) }, ownership: createTabOwnership({ storage: null }) });
    const { tab } = await router.execute('tab_new', { url: 'https://example.com' });
    await router.setHumanControl(tab.id, true);

    const resumed = router.execute('read_page', { tabId: tab.id });
    setTimeout(() => void router.setHumanControl(tab.id, false), 40);
    await resumed;

    await router.setHumanControl(tab.id, true);
    await assert.rejects(() => router.execute('read_page', { tabId: tab.id }), /TAB_PAUSED_BY_USER.*min left/);
    await new Promise((r) => setTimeout(r, 320));
    await assert.rejects(() => router.execute('read_page', { tabId: tab.id }), /TAB_TAKEN_OVER.*more than 15 minutes/);

    await router.setHumanControl(tab.id, false);
    await router.setHumanControl(tab.id, true);
    const closing = router.execute('tab_close', { tabId: tab.id });
    setTimeout(() => void router.setHumanControl(tab.id, false), 20);
    assert.equal((await closing).closed, tab.id);
  } finally {
    globalThis.chrome = prev;
  }
});

test('Cancel while a call is paused ends the wait at once with the ownership error', async () => {
  const prev = globalThis.chrome;
  installChrome();
  let onCancel;
  try {
    const dbg = { status: () => ({}), onUserCancel: (handler) => { onCancel = handler; } };
    const router = createRouter({ humanPause: { limitMs: 60_000, sliceMs: 5_000 }, debugger: dbg, ownership: createTabOwnership({ storage: null }) });
    const { tab } = await router.execute('tab_new', { url: 'https://example.com' });
    await router.setHumanControl(tab.id, true);
    const startedAt = Date.now();
    const waiting = router.execute('read_page', { tabId: tab.id });
    setTimeout(() => onCancel(tab.id), 30);
    await assert.rejects(() => waiting, /belongs to the user/);
    assert.ok(Date.now() - startedAt < 1500, 'woken by the reclaim, not by the 5s slice');
  } finally {
    globalThis.chrome = prev;
  }
});

test('a quick hand-back then re-takeover does not extend one call past its wait budget', async () => {
  const prev = globalThis.chrome;
  installChrome();
  try {
    const router = createRouter({ humanPause: { limitMs: 60_000, sliceMs: 150 }, debugger: { status: () => ({}) }, ownership: createTabOwnership({ storage: null }) });
    const { tab } = await router.execute('tab_new', { url: 'https://example.com' });
    await router.setHumanControl(tab.id, true);
    const startedAt = Date.now();
    const waiting = router.execute('read_page', { tabId: tab.id });
    setTimeout(() => void router.setHumanControl(tab.id, false).then(() => router.setHumanControl(tab.id, true)), 40);
    await assert.rejects(() => waiting, /TAB_PAUSED_BY_USER/);
    assert.ok(Date.now() - startedAt < 280, `waited ${Date.now() - startedAt}ms`);
  } finally {
    globalThis.chrome = prev;
  }
});
