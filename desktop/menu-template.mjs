// Shared platform-independent context/tray menu template for the Electron
// desktop runtime and the Rust/Tauri state worker.
import { actionLabel, languages, quotaName, t } from '../sidecars/gemini_chan/i18n.mjs';
import { quotaEntries } from '../sidecars/gemini_chan/quota.mjs';
import { desktopScales } from '../scripts/runtime-paths.mjs';

export const hideSettings = {
  character: ['Hide Gemini-chan', 'showPet'],
  quota: ['Hide Quota Ring', 'showQuotaRing'],
  context: ['Hide Context Ring', 'showContextRing']
};
export const ringDisplayModes = [['Always Show', 'always'], ['Click to Show', 'click'], ['Hide', 'hidden']];
export const menuSides = [['Left', 'left'], ['Right', 'right']];
export const menuSizeLabels = ['Small (60%)', 'Compact (80%)', 'Normal (100%)', 'Large (120%)', 'Extra Large (140%)'];
export const menuGroups = [['Work States', 'work'], ['Reactions & Specials', 'reaction'], ['Chill & Vibes', 'vibe']];

const checkboxItem = (id, label, checked) => ({
  id, label, type: 'checkbox', checked: Boolean(checked), enabled: true
});
const radioItem = (id, label, checked) => ({
  id, label, type: 'checkbox', radio: true, checked: Boolean(checked), enabled: true
});
const normalItem = (id, label, enabled = true, extra = {}) => ({
  id, label, type: 'normal', enabled, ...extra
});
const submenuItem = (id, label, items, enabled = true) => ({
  id, label, type: 'submenu', enabled, items
});

export function buildSharedMenuTemplate(options = {}) {
  const {
    kind,
    prefs = {},
    language = prefs.language,
    mac = process.platform === 'darwin',
    selected = null,
    lockAction = !prefs.autoMode,
    actions = [],
    availableSkins = [],
    followLabel = 'Auto',
    toyKind = null,
    overlayHidden = false,
    visibilityShortcut,
    characterId = 'gemini',
    characterName,
    skinKey = 'skin'
  } = options;
  const label = key => t(language, key);
  const selectedSkin = prefs[skinKey] === 'auto' || availableSkins.some(skin => skin.id === prefs[skinKey])
    ? prefs[skinKey] : 'default';
  const shared = (key, setting) => checkboxItem(`set-presentation|${setting}`, label(key), Boolean(prefs[setting]));
  const displayModeSubmenu = (id, key, setting, enabledSetting) => submenuItem(id, label(key),
    ringDisplayModes.map(([text, mode]) => radioItem(`set-presentation|${setting}|${mode}`, label(text),
      (enabledSetting && !prefs[enabledSetting] ? 'hidden' : prefs[setting]) === mode)));
  const items = [];
  if (kind && hideSettings[kind]) {
    const characterHideLabels = { claude: 'Hide Claude-chan', gpt: 'Hide GPT-chan' };
    const hideLabel = kind === 'character'
      ? characterHideLabels[characterId] ?? hideSettings[kind][0]
      : hideSettings[kind][0];
    items.push(
      normalItem(`hide-element|${kind}`, label(hideLabel)),
      { type: 'separator' }
    );
  }
  items.push(
    normalItem('open-hub', label('Live Conversations & Quick Chat')),
    { type: 'separator' },
    submenuItem('character', label('Character'), [
      ['Automatic', 'auto'], ['Gemini-chan', 'gemini'], ['Claude-chan', 'claude'], ['GPT-chan', 'gpt']
    ].map(([name, id]) => radioItem(`set-presentation|characterMode|${id}`,
      name === 'Automatic' ? label(name) : name, prefs.characterMode === id))),
    checkboxItem('select-action|auto', label(followLabel), selected === null),
    checkboxItem('lock-action', label('Lock Selected Action'), lockAction),
    ...(characterName ? [normalItem('character-name', characterName, false)] : []),
    ...menuGroups.map(([key, group]) => submenuItem(`action-group-${group}`, label(key),
      actions.filter(action => action.group === group &&
        (action.mediaId === undefined || action.id === action.mediaId)).map(action =>
        checkboxItem(`select-action|${action.id}`, actionLabel(language, action), selected === action.id)))),
    { type: 'separator' },
    normalItem('feed-tokens', label('Feed Tokens'), Boolean(prefs.showPet)),
    submenuItem('outfit', label('Outfit'), [
      { id: 'auto', name: label('Auto · Follow Routine') },
      ...availableSkins.map(skin => skin.id === 'default' ? { ...skin, name: label('Default') } : skin)
    ].map(({ id, name, names }) =>
      radioItem(`set-presentation|${skinKey}|${id}`, names?.[language] ?? name, selectedSkin === id))),
    shared('Show Pet', 'showPet'),
    displayModeSubmenu('quota-ring-display', 'Show Quota Ring', 'quotaRingDisplay', 'showQuotaRing'),
    displayModeSubmenu('context-ring-display', 'Show Context Ring', 'contextRingDisplay', 'showContextRing'),
    displayModeSubmenu('cache-ring-display', 'Show Cache Ring', 'cacheRingDisplay', 'showCacheRing'),
    displayModeSubmenu('hub-pill-display', 'Show Quick Chat Pill', 'hubPillDisplay'),
    shared('Quick Approve Tools', 'quickApproveEnabled'),
    shared(mac ? 'Show Dock Icon' : 'Show Taskbar Icon', 'showDockIcon'),
    shared('Auto-Start with Antigravity', 'autoStartDesktop'),
    submenuItem('desktop-runtime', label('Desktop Runtime'),
      [['Auto (Recommended)', 'auto'], ['Rust (Tauri)', 'rust'], ['Electron', 'electron']].map(([text, mode]) =>
        radioItem(`set-presentation|desktopRuntime|${mode}`, label(text), prefs.desktopRuntime === mode))),
    submenuItem('quota-ring', label('Quota Ring'),
      quotaEntries.map(({ id, name }) =>
        radioItem(`set-presentation|quotaSelection|${id}`, quotaName(language, name), prefs.quotaSelection === id))),
    submenuItem('context-ring-readout', label('Context Ring Readout'),
      [['Percentage', 'percent'], ['Tokens', 'tokens']].map(([key, mode]) =>
        radioItem(`set-presentation|contextRingMode|${mode}`, label(key), prefs.contextRingMode === mode))),
    shared('Always on Top', 'alwaysOnTop'),
    shared('Quiet Bubbles', 'quietBubbles'),
    submenuItem('play-toy', label('Play Toy'), [
      radioItem('select-toy|feather', label('Feather Wand'), toyKind === 'feather'),
      radioItem('select-toy|yarn', label('Yarn Ball'), toyKind === 'yarn'),
      { type: 'separator' },
      normalItem('select-toy|null', label('Put Away'), Boolean(toyKind))
    ], Boolean(prefs.showPet)),
    shared('Automatic Bubbles', 'showBubble'),
    shared('Sound Effects', 'sfxEnabled'),
    shared('Ignore Reduced Motion', 'ignoreReducedMotion'),
    submenuItem('language', label('Language'),
      Object.entries(languages).map(([id, name]) =>
        radioItem(`set-presentation|language|${id}`, name, id === language))),
    submenuItem('layout-side', label('Layout Side'),
      menuSides.map(([key, side]) =>
        radioItem(`set-presentation|side|${side}`, label(key), prefs.side === side))),
    submenuItem('size', label('Size'),
      desktopScales.map((scale, index) =>
        radioItem(`set-presentation|scale|${scale}`, label(menuSizeLabels[index]), prefs.scale === scale))),
    normalItem('reset-positions', label('Reset Desktop Positions')),
    normalItem('toggle-visibility', label(overlayHidden ? 'Show Desktop Window' : 'Hide Desktop Window'), true,
      visibilityShortcut ? { accelerator: visibilityShortcut } : {}),
    { type: 'separator' },
    normalItem('quit', label('Close All Desktop Windows'))
  );
  return items;
}

function resolveHandler(id, handlers) {
  if (!id) return undefined;
  if (Object.hasOwn(handlers, id) && handlers[id] !== undefined) return handlers[id];
  const bar = id.indexOf('|');
  if (bar < 0) return undefined;
  const action = id.slice(0, bar);
  return Object.hasOwn(handlers, action) ? handlers[action] : undefined;
}

export function toElectronMenuTemplate(items, handlers = {}) {
  return (items ?? []).map(item => {
    if (!item) return item;
    if (item.type === 'separator') return { type: 'separator' };
    const resolved = resolveHandler(item.id, handlers);
    const override = resolved && typeof resolved === 'object' ? resolved : undefined;
    const click = typeof resolved === 'function' ? resolved : override?.click;
    const parts = typeof item.id === 'string' ? item.id.split('|').slice(1) : [];
    const electron = {
      ...(item.id !== undefined ? { id: item.id } : {}),
      label: item.label
    };
    if (item.type === 'submenu') {
      electron.submenu = toElectronMenuTemplate(item.items ?? [], handlers);
    } else if (item.radio || item.type === 'radio') {
      electron.type = 'radio';
      electron.checked = Boolean(item.checked);
    } else if (item.type === 'checkbox') {
      electron.type = 'checkbox';
      electron.checked = Boolean(item.checked);
    }
    if (item.enabled !== undefined) electron.enabled = Boolean(item.enabled);
    if (item.accelerator) electron.accelerator = item.accelerator;
    if (override) {
      for (const [field, value] of Object.entries(override)) {
        if (field !== 'click') electron[field] = value;
      }
    }
    if (click) {
      electron.click = (menuItem, browserWindow, event) => click(menuItem, parts, browserWindow, event);
    }
    return electron;
  });
}
