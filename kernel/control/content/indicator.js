/**
 * AgentLimb agent-indicator content script (top frame only)
 *
 * When an AI agent is driving this tab, the user sees a glow border and a
 * phantom cursor that tracks the agent's pointer. Nothing to click: the page
 * shows "it is working here", the side panel is where you talk to it.
 */
(function () {
  if (window.__agentlimbIndicator) return;

  const state = { active: false, tabId: null };
  window.__agentlimbIndicator = state;

  let root = null;
  let cursor = null;

  function ensureRoot() {
    if (root && root.isConnected) return root;
    root = document.createElement('div');
    root.id = 'agentlimb-indicator';
    root.setAttribute('aria-hidden', 'true');
    root.innerHTML = `
      <div class="agentlimb-glow"></div>
      <div class="agentlimb-cursor" hidden>
        <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
          <path d="M0 0 L0 18 L4.5 14 L7.5 21.5 L11 20 L8 13 L14 13 Z" transform="translate(1.5,0) scale(0.82)"
                fill="#D97757" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"/>
        </svg>
      </div>`;
    (document.body || document.documentElement).appendChild(root);
    cursor = root.querySelector('.agentlimb-cursor');
    return root;
  }

  function show(tabId) {
    state.active = true;
    state.tabId = tabId ?? null;
    ensureRoot().classList.add('agentlimb-active');
  }

  function hide() {
    state.active = false;
    if (root) root.classList.remove('agentlimb-active');
    if (cursor) cursor.hidden = true;
  }

  function moveCursor(x, y) {
    if (!state.active) return;
    ensureRoot();
    cursor.hidden = false;
    cursor.style.transform = `translate(${x}px, ${y}px)`;
  }

  // ── styles (injected once) ─────────────────────────────────────────────────
  if (!document.getElementById('agentlimb-indicator-style')) {
    const style = document.createElement('style');
    style.id = 'agentlimb-indicator-style';
    style.textContent = `
#agentlimb-indicator { position: fixed; inset: 0; pointer-events: none; z-index: 2147483646; display: none; }
#agentlimb-indicator.agentlimb-active { display: block; }
#agentlimb-indicator .agentlimb-glow {
  position: fixed; inset: 0; pointer-events: none;
  box-shadow: inset 0 0 0 2px rgba(217, 119, 87, 0.9), inset 0 0 18px rgba(217, 119, 87, 0.35);
  border-radius: 4px;
}
#agentlimb-indicator .agentlimb-cursor {
  position: fixed; left: 0; top: 0; pointer-events: none;
  transition: transform 60ms linear;
  filter: drop-shadow(0 1px 2px rgba(0,0,0,0.35));
}
@media (prefers-color-scheme: dark) {
  #agentlimb-indicator .agentlimb-glow {
    box-shadow: inset 0 0 0 2px rgba(217, 119, 87, 0.95), inset 0 0 22px rgba(217, 119, 87, 0.45);
  }
}`;
    (document.head || document.documentElement).appendChild(style);
  }


  // ── input guard: the user's own clicks/keys are blocked while the agent works, until they take over ──
  const guard = { locked: false, human: false, agentInputUntil: 0 };
  const GUARDED_EVENTS = [
    'keydown', 'keyup', 'keypress', 'paste', 'cut', 'drop',
    'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'pointerdown', 'pointerup',
  ];
  const AGENT_INPUT_MAX_MS = 5000;
  const AGENT_INPUT_GRACE_MS = 50;
  const TEXT = navigator.language.startsWith('zh')
    ? { locked: 'AgentLimb 正在操作此页，你的输入已暂停', take: '接管', human: '你已接管此页，AI 已暂停', give: '交还给 AI' }
    : { locked: 'AgentLimb is working on this page — your input is paused', take: 'Take over', human: 'You have control — the AI is paused', give: 'Hand back' };
  let guardHost = null;
  let guardLabel = null;
  let guardButton = null;

  function ensureGuardBanner() {
    if (guardHost && guardHost.isConnected) return guardHost;
    guardHost = document.createElement('div');
    guardHost.id = 'agentlimb-guard';
    const shadow = guardHost.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        .bar { position: fixed; top: 8px; left: 50%; transform: translateX(-50%); z-index: 2147483647;
          display: flex; gap: 10px; align-items: center; padding: 6px 8px 6px 14px; border-radius: 999px;
          font: 13px/1.2 system-ui, sans-serif; color: #fff; background: rgba(217, 119, 87, 0.96);
          box-shadow: 0 2px 10px rgba(0,0,0,0.3); }
        .bar.human { background: rgba(46, 125, 50, 0.96); }
        button { all: unset; cursor: pointer; padding: 4px 12px; border-radius: 999px; font-weight: 600;
          color: #333; background: #fff; }
      </style>
      <div class="bar"><span class="label"></span><button type="button"></button></div>`;
    guardLabel = shadow.querySelector('.label');
    guardButton = shadow.querySelector('button');
    guardButton.addEventListener('click', async () => {
      const wasHuman = guard.human;
      const reply = await chrome.runtime.sendMessage({ type: wasHuman ? 'AGENTLIMB_RELEASE' : 'AGENTLIMB_TAKEOVER' }).catch(() => null);
      if (reply?.ok) applyGuard({ locked: wasHuman, human: !wasHuman });
    });
    document.documentElement.appendChild(guardHost);
    return guardHost;
  }

  function applyGuard({ locked = false, human = false } = {}) {
    guard.locked = locked;
    guard.human = human;
    if (!locked && !human) {
      if (guardHost) guardHost.remove();
      return;
    }
    const host = ensureGuardBanner();
    if (!host.isConnected) document.documentElement.appendChild(host);
    guardLabel.textContent = human ? TEXT.human : TEXT.locked;
    guardButton.textContent = human ? TEXT.give : TEXT.take;
    host.shadowRoot.querySelector('.bar').classList.toggle('human', human);
  }

  // Fail open whenever the user could not reach the takeover button: banner gone, or a modal dialog makes it inert.
  function takeoverReachable() {
    if (document.querySelector('dialog:modal')) return false;
    if (guardHost && !guardHost.isConnected) document.documentElement.appendChild(guardHost);
    return Boolean(guardHost?.isConnected);
  }

  function blockUserInput(event) {
    if (!guard.locked || !event.isTrusted || Date.now() < guard.agentInputUntil) return;
    if (guardHost && event.composedPath().includes(guardHost)) return;
    if (!takeoverReachable()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  // IME composition cannot be cancelled by preventDefault: snapshot the field and roll the committed text back.
  let compositionRollback = null;

  function snapshotField(event) {
    if (!guard.locked || !event.isTrusted || Date.now() < guard.agentInputUntil) return;
    const field = event.target?.closest?.('input, textarea, [contenteditable]:not([contenteditable="false"])') || event.target;
    const isFormField = 'value' in field;
    compositionRollback = { field, isFormField, content: isFormField ? field.value : field.innerHTML };
  }

  // Chrome fires the IME's compositionend with isTrusted=false, so only the trusted compositionstart snapshot gates this.
  function rollbackField() {
    const saved = compositionRollback;
    compositionRollback = null;
    if (!saved) return;
    queueMicrotask(() => {
      if (saved.isFormField) saved.field.value = saved.content;
      else saved.field.innerHTML = saved.content;
      saved.field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function setAgentInput(open) {
    if (open) compositionRollback = null; // never roll back text the agent is writing
    guard.agentInputUntil = Date.now() + (open ? AGENT_INPUT_MAX_MS : AGENT_INPUT_GRACE_MS);
  }

  if (!window.__agentlimbGuardInstalled) {
    window.__agentlimbGuardInstalled = true;
    for (const name of GUARDED_EVENTS) window.addEventListener(name, blockUserInput, true);
    window.addEventListener('compositionstart', snapshotField, true);
    window.addEventListener('compositionend', rollbackField, true);
    chrome.runtime.sendMessage({ type: 'AGENTLIMB_GUARD_QUERY' }).then((state) => state?.ok && applyGuard(state)).catch(() => {});
  }

  // ── SW messages ────────────────────────────────────────────────────────────
  let handler = null;
  if (window.__agentlimbIndicatorHandler) {
    chrome.runtime.onMessage.removeListener(window.__agentlimbIndicatorHandler);
  }
  handler = function (message, _sender, sendResponse) {
    switch (message && message.type) {
      case 'AGENTLIMB_SHOW_INDICATOR':
        show(message.tabId);
        break;
      case 'AGENTLIMB_HIDE_INDICATOR':
        hide();
        break;
      case 'AGENTLIMB_MOVE_CURSOR':
        moveCursor(message.x, message.y);
        break;
      case 'AGENTLIMB_GUARD':
        applyGuard(message);
        break;
      case 'AGENTLIMB_AGENT_INPUT':
        setAgentInput(message.open === true);
        break;
      default:
        return undefined;
    }
    if (sendResponse) sendResponse({ ok: true });
    return undefined;
  };
  window.__agentlimbIndicatorHandler = handler;
  chrome.runtime.onMessage.addListener(handler);
})();
