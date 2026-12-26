const contextCategories = [
  ['messages', 'Conversation Messages'],
  ['replies', 'Agent Replies'],
  ['tools', 'Tool Calls'],
  ['system', 'System & Extensions']
];

export function contextTokenCount(value, digits = 0) {
  if (!Number.isFinite(value)) return '—';
  if (value >= 1_000_000) return (value / 1_000_000).toFixed(digits || 1) + 'M';
  return value >= 1000 ? (value / 1000).toFixed(digits) + 'k' : String(value);
}

function formatCooldownAge(elapsedMs) {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000));
  if (seconds < 60) return seconds + 's';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + 'm';
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem ? `${hours}h ${rem}m` : `${hours}h`;
}

function formatColdStartUsd(costUsd) {
  if (!Number.isFinite(costUsd) || costUsd < 0) return null;
  if (costUsd > 0 && costUsd < 0.01) return '<$0.01';
  return '$' + costUsd.toFixed(2);
}

export function sessionCacheCooldown(context, now = Date.now()) {
  const lastTurnAt = context?.lastTurnAt;
  if (!Number.isFinite(lastTurnAt)) return null;
  const elapsedMs = Math.max(0, now - lastTurnAt);
  const tier = elapsedMs <= 300_000 ? 'green'
    : elapsedMs <= 900_000 ? 'orange'
      : elapsedMs <= 1_800_000 ? 'red' : 'cold';
  const warmPct = Math.max(0, Math.min(100, (1 - elapsedMs / 1_800_000) * 100));
  const age = formatCooldownAge(elapsedMs);
  const tokens = Number.isFinite(context?.coldStartTokens) && context.coldStartTokens > 0
    ? contextTokenCount(context.coldStartTokens, context.coldStartTokens < 100_000 ? 1 : 0)
    : context?.usedTokens > 0 ? contextTokenCount(context.usedTokens, context.usedTokens < 100_000 ? 1 : 0) : null;
  const cost = formatColdStartUsd(context?.coldStartCostUsd);
  const cold = tokens ? `cold ~${tokens}${cost ? ` (${cost})` : ''}` : null;
  const text = cold ? `Cache ${age} · ${cold}` : `Cache ${age}`;
  return { elapsedMs, tier, warmPct, age, tokens, cost, text };
}

export function contextReadouts(context) {
  const known = context && (context.available || context.isEmpty || context.usedTokens > 0);
  const usedPct = known ? (context.usedPct ?? 0) : null;
  return {
    usedPct,
    percent: known ? usedPct.toFixed(1) + '%' : '—',
    tokens: known ? contextTokenCount(context.usedTokens, 1) + ' / ' + contextTokenCount(context.contextLimit) : '—'
  };
}

export function renderContextBreakdown(doc, bar, grid, context, localize) {
  const segments = [];
  const cells = [];
  const limit = Math.max(context?.contextLimit || 0, context?.usedTokens || 0);
  for (const [key, name] of contextCategories) {
    const { tokens = 0, pct = 0 } = context?.buckets?.[key] ?? {};
    const caption = localize(name);
    const segment = doc.createElement('span');
    segment.dataset.bucket = key;
    segment.style.flexBasis = (limit ? 100 * tokens / limit : 0) + '%';
    segment.title = localize('{category}: {tokens} tokens ({percent}%)', {
      category: caption, tokens: tokens.toLocaleString(), percent: pct.toFixed(1)
    });
    const cell = doc.createElement('span');
    cell.className = 'context-category';
    cell.dataset.bucket = key;
    cell.title = segment.title;
    const title = doc.createElement('span');
    title.textContent = caption;
    const value = doc.createElement('strong');
    value.textContent = contextTokenCount(tokens, tokens < 100_000 ? 1 : 0);
    cell.append(title, value);
    segments.push(segment);
    cells.push(cell);
  }
  bar.replaceChildren(...segments);
  grid.replaceChildren(...cells);
}
