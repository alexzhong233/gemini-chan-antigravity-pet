export const characterIds = Object.freeze(['gemini', 'claude', 'gpt']);
export const isCharacterId = value => characterIds.includes(value);
export const isCharacterMode = value => value === 'auto' || isCharacterId(value);
const gptModelPattern = /^(?:gpt|codex)(?:-.+)?$|^chatgpt-.+$|^o[134](?:-.+)?$/;

// The caller supplies a normalized observation already scoped to the current conversation.
export function resolveCharacter(config, observation) {
  if (isCharacterId(config.characterMode)) return { id: config.characterMode, reason: 'fixed' };
  if (observation?.status === 'value' && typeof observation.slug === 'string') {
    const { slug, source } = observation;
    const id = characterIds.find(id => slug.startsWith(id + '-') &&
      slug.length > id.length + 1);
    if (id) return { id, reason: source };
    if (gptModelPattern.test(slug)) return { id: 'gpt', reason: source };
  }
  return { id: isCharacterId(config.defaultCharacter) ? config.defaultCharacter : 'gemini', reason: 'fallback' };
}

export function normalizeCharacterModel(value) {
  if (typeof value !== 'string') return;
  const slug = value.trim().toLowerCase().replace(/^models\//, '').replaceAll(/\s+/g, '-');
  if (/^[a-z][a-z0-9._-]{1,127}$/.test(slug)) return slug;
}

export function characterForConversation(config, context, hook, conversationId) {
  const observations = [
    [hook?.conversationId, hook?.modelSlug, 'hook'],
    [context?.conversationId, context?.model, 'conversation']
  ];
  for (const [id, value, source] of observations) {
    if (!conversationId || id !== conversationId) continue;
    const slug = normalizeCharacterModel(value);
    if (slug) {
      const selected = resolveCharacter(config, { status: 'value', slug, source });
      return selected.reason === 'fallback' ? { ...selected, reason: 'other-model' } : selected;
    }
  }
  return resolveCharacter(config);
}
