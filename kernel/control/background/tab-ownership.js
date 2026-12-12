/**
 * AgentLimb tab ownership
 *
 * The agent may only touch tabs it created (tab_new, popups opened by those tabs)
 * or tabs the user explicitly put into the orange "AgentLimb" tab group.
 * Everything else is the user's and is never read, listed or driven.
 * The agent's tabs open in the background of the user's window inside the orange group,
 * so the user can always see and click them.
 */

const STORAGE_KEY = 'agentlimb.tabOwnership';
const AGENT_GROUP_TITLE = /^(⏳ )?AgentLimb$/;

export function createTabOwnership({ enforce = true, storage = globalThis.chrome?.storage?.session } = {}) {
  const ownedTabIds = new Set();
  const humanTabIds = new Set();
  const released = new Set(); // closed during cold start, must not be resurrected by restore()
  const loaded = enforce ? restore() : Promise.resolve();

  async function restore() {
    try {
      const saved = (await storage?.get(STORAGE_KEY))?.[STORAGE_KEY];
      for (const id of saved?.tabs || []) if (!released.has(id)) ownedTabIds.add(id);
      for (const id of saved?.human || []) if (!released.has(id)) humanTabIds.add(id);
    } catch (_) { /* storage unavailable: in-memory only */ }
  }

  function persist() {
    void loaded.then(() => storage?.set({ [STORAGE_KEY]: { tabs: [...ownedTabIds], human: [...humanTabIds] } })).catch(() => {});
  }

  async function isInAgentGroup(tab) {
    if (tab.groupId == null || tab.groupId === -1) return false;
    try {
      const group = await chrome.tabGroups.get(tab.groupId);
      return group.color === 'orange' && AGENT_GROUP_TITLE.test(group.title || '');
    } catch (_) {
      return false;
    }
  }

  async function isOwned(tab) {
    if (!enforce) return true;
    await loaded;
    return ownedTabIds.has(tab.id) || (await isInAgentGroup(tab));
  }

  function adopt(tabId) {
    ownedTabIds.add(tabId);
    persist();
  }

  function release(tabId) {
    released.add(tabId);
    ownedTabIds.delete(tabId);
    humanTabIds.delete(tabId);
    persist();
  }

  /** Waits for the cold-start restore so a hand-back cannot be undone by stale saved state. */
  async function setHuman(tabId, on) {
    await loaded;
    if (on) humanTabIds.add(tabId);
    else humanTabIds.delete(tabId);
    persist();
  }

  function isHuman(tabId) {
    return humanTabIds.has(tabId);
  }

  async function assertOwned(tab) {
    if (await isOwned(tab)) return tab;
    throw new Error(
      `tab ${tab.id} belongs to the user, not the agent. AgentLimb only operates tabs it opened with tab_new `
      + 'or tabs the user dragged into the orange "AgentLimb" tab group.',
    );
  }

  return { enforce, isOwned, assertOwned, adopt, release, setHuman, isHuman, loaded };
}
