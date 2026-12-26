import { fileURLToPath } from 'node:url';
import { isCharacterId } from './character-selection.mjs';

export const characterAssetRoot = fileURLToPath(new URL('../assets', import.meta.url));

export const claudeCoreActions = Object.freeze([
  'idle', 'thinking', 'coding', 'reading', 'running', 'searching', 'done', 'error',
  'petting', 'sleeping', 'coffee', 'proud', 'low_quota', 'wave'
]);

export const gptCoreActions = Object.freeze([
  'idle', 'running', 'searching', 'wave', 'petting', 'error', 'waiting', 'coding', 'done'
]);

const claudeFallback = Object.freeze({
  reset_hype: 'done',
  sweat: 'running',
  music: 'idle',
  waiting: 'idle',
  magic: 'done',
  spin: 'wave',
  wrench: 'running',
  notes: 'thinking',
  brainstorm: 'thinking',
  dangling: 'idle',
  eat_tokens: 'coffee',
  edge_peek: 'wave',
  holo_desk: 'coding',
  holo_panels: 'searching',
  pout_turn: 'proud',
  morning_stretch: 'wave',
  noon_wrist_stretch: 'wave',
  evening_lamp: 'done',
  bedtime_blanket: 'sleeping',
  planet_flick: 'running',
  pet_nuzzle: 'petting',
  head_tilt_wait: 'idle',
  quota_half: 'idle'
});

const gptFallback = Object.freeze({
  thinking: 'coding',
  reading: 'waiting',
  sleeping: 'waiting',
  coffee: 'waiting',
  eat_tokens: 'waiting',
  evening_lamp: 'waiting',
  bedtime_blanket: 'waiting',
  head_tilt_wait: 'waiting',
  quota_half: 'waiting',
  proud: 'done',
  reset_hype: 'done',
  magic: 'done',
  low_quota: 'error',
  pout_turn: 'error',
  sweat: 'running',
  planet_flick: 'running',
  spin: 'wave',
  edge_peek: 'wave',
  morning_stretch: 'wave',
  noon_wrist_stretch: 'wave',
  pet_nuzzle: 'petting',
  wrench: 'coding',
  notes: 'coding',
  brainstorm: 'coding',
  holo_desk: 'coding',
  holo_panels: 'searching',
  music: 'idle',
  dangling: 'idle'
});

const claudeMedia = Object.freeze(Object.fromEntries(claudeCoreActions.map(id => [id, Object.freeze({
  frames: Object.freeze([id + '_01.png', id + '_02.png']),
  video: id + '.webm',
  frameMs: 450,
  playbackRate: 1
})])));

const gptMedia = Object.freeze(Object.fromEntries(gptCoreActions.map(id => [id, Object.freeze({
  frames: Object.freeze([id + '_01.png', id + '_02.png']),
  video: id + '.webm',
  frameMs: 450,
  playbackRate: 1
})])));

export const workVariants = Object.freeze({
  gemini: { thinking_chin: 'thinking', coding_laptop: 'coding',
    running_console: 'wrench', reading_scroll: 'reading' },
  claude: { thinking_chin: 'thinking', thinking_pace: 'thinking',
    coding_laptop: 'coding', coding_glasses: 'coding',
    running_progress: 'running', running_console: 'running',
    reading_scroll: 'reading', reading_notes: 'reading' },
  gpt: {}
});

function quotePaths(directory) {
  return Object.freeze(Object.fromEntries(['en', 'zh', 'zh-TW', 'ja', 'ko'].map(language => [
    language, fileURLToPath(new URL(directory + 'quotes' + (language === 'en' ? '' : '-' + language) + '.json', import.meta.url))
  ])));
}

const registry = Object.freeze({
  gemini: Object.freeze({
    id: 'gemini', name: 'Gemini-chan', skinKey: 'skin', assetSubdir: '',
    framesDir: 'states', videosDir: 'videos',
    theme: Object.freeze({ primary: '#6798EE', accent: '#9687E8' }),
    quotePaths: quotePaths('../sidecars/gemini_chan/'),
    media: null, actionFallback: Object.freeze({})
  }),
  claude: Object.freeze({
    id: 'claude', name: 'Claude-chan', skinKey: 'claudeSkin', assetSubdir: 'characters/claude',
    framesDir: 'states', videosDir: 'videos',
    theme: Object.freeze({ primary: '#D97757', accent: '#F3B64D' }),
    quotePaths: quotePaths('../assets/characters/claude/'),
    media: claudeMedia, actionFallback: claudeFallback
  }),
  gpt: Object.freeze({
    id: 'gpt', name: 'GPT-chan', skinKey: 'gptSkin', assetSubdir: 'characters/gpt',
    framesDir: 'states', videosDir: 'videos',
    theme: Object.freeze({ primary: '#10A37F', accent: '#94A3B8' }),
    quotePaths: quotePaths('../assets/characters/gpt/'),
    media: gptMedia, actionFallback: gptFallback
  })
});

export function getCharacter(id) {
  if (!isCharacterId(id)) throw new Error('Unknown character');
  return registry[id];
}

export function validateCharacterCatalog(catalog) {
  const ids = new Set(catalog.map(action => action.id));
  for (const characterId of ['claude', 'gpt']) {
    const { media, actionFallback } = getCharacter(characterId);
    const core = Object.keys(media);
    const extensions = Object.entries(actionFallback);
    if (ids.size !== catalog.length || ids.size !== core.length + extensions.length ||
        core.some(id => !ids.has(id)) ||
        extensions.some(([id, target]) => !ids.has(id) || Object.hasOwn(media, id) ||
          !Object.hasOwn(media, target))) {
      throw new Error((characterId === 'claude' ? 'Claude' : 'GPT-chan') +
        ' action mapping does not match the shipped catalog');
    }
  }
}

export function compileActions(catalog, character, log = () => {}) {
  const { media, actionFallback } = getCharacter(character.id);
  if (!media) return catalog.map(action => ({ ...action, mediaId: action.id }));
  const unknown = new Set();
  const plan = catalog.map(({ frames, video, spriteSheet, frameMs, playbackRate, ...action }) => {
    const { id } = action;
    let mediaId = id;
    if (Object.hasOwn(actionFallback, id)) mediaId = actionFallback[id];
    else if (!Object.hasOwn(media, id)) {
      mediaId = 'idle';
      unknown.add(id);
    }
    return { ...action, mediaId, ...media[mediaId] };
  });
  if (unknown.size) log('Unmapped Claude actions use Claude idle: ' + [...unknown].join(', '));
  return plan;
}
