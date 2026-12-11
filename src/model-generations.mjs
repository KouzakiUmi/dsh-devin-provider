// Publicly released generations as of 2026-12-12, independent of the Devin account catalog.
// A model is hidden only when it is a known older generation. Newer versions and
// unknown families stay visible so a stale release list cannot hide new models.
const currentFamilies = new Set([
  // Cognition: https://cognition.com/blog/swe-2-1
  // SWE-2 Flash remains a current cost-optimized branch in Devin's catalog.
  'swe-2-1', 'swe-2-flash',
  // Anthropic: https://www.anthropic.com/system-cards
  'claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-mythos-5-2',
  // OpenAI: https://openai.com/index/introducing-gpt-6-3-astra/
  'gpt-6-3-astra', 'gpt-6-2-astra', 'gpt-6-2-sol',
  // Google: https://blog.google/intl/en-in/products/introducing-gemini-4-neon/
  'gemini-4-argon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon',
  // Moonshot: https://forum.moonshot.ai/t/kimi-k3-1-pro-has-launched-start-exploring-now/629
  'kimi-k3-1-pro',
  // Z.ai: https://docs.z.ai/devpack/latest-model — GLM-5.4 is released; no GLM-5.4 Flash yet.
  'glm-5-4',
  // xAI: https://docs.x.ai/developers/models
  'grok-4-7',
  // Meta: https://openrouter.ai/meta/muse-wonder (Devin exposes the standard branch).
  'muse-wonder-1-0', 'muse-wonder-full-1-0',
  // NVIDIA: https://developer.nvidia.com/topics/ai/nemotron
  'nemotron-3-5-super', 'nemotron-3-5-super-vl', 'nemotron-3-5-lightning',
  // DeepSeek: https://api-docs.deepseek.com/quick_start/pricing/
  'deepseek-v4-1-flash', 'deepseek-v4-1-flash-1017', 'deepseek-v4-pro',
  // Amazon: https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html
  'ergo-1-0'
]);
const currentFamilyList = [...currentFamilies];

const claudeCurrent = {
  opus: [5, 5],
  sonnet: [5, 5],
  haiku: [5, 5],
  fable: [5, 2],
  mythos: [5, 2]
};

// Recognized vendors use a minimum current version. This keeps future releases
// visible even before this file is updated, while still hiding known old lines.
const versionRules = [
  { pattern: /^swe-(\d+)(?:-(\d+))?(?:-|$)/, current: [2, 1] },
  {
    pattern: /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?(?:-|$)/,
    current: (m) => claudeCurrent[m[1]],
    version: (m) => [Number(m[2]), Number(m[3] ?? 0)]
  },
  {
    pattern: /^claude-(\d+)-(fable|mythos)(?:-|$)/,
    current: (m) => claudeCurrent[m[2]],
    version: (m) => [Number(m[1]), 0]
  },
  { pattern: /^gpt-(\d+)(?:-(\d+))?(?:-|$)/, current: [6, 2] },
  { pattern: /^gemini-(\d+)(?:-|$)/, current: [4, 0] },
  { pattern: /^kimi-k(\d+)(?:-(\d+))?(?:-|$)/, current: [3, 1] },
  { pattern: /^glm-(\d+)(?:-(\d+))?(?:-|$)/, current: [5, 4] },
  { pattern: /^grok-(\d+)(?:-(\d+))?(?:-|$)/, current: [4, 7] },
  { pattern: /^muse-wonder(?:-full)?-(\d+)(?:-(\d+))?(?:-|$)/, current: [1, 0] },
  { pattern: /^nemotron-(\d+)(?:-(\d+))?(?:-|$)/, current: [3, 5] },
  { pattern: /^deepseek-v(\d+)(?:-(\d+))?(?:-|$)/, current: [4, 1] }
];

const olderThan = (version, current) => version[0] < current[0]
  || (version[0] === current[0] && version[1] < current[1]);

export const normalizeModelId = (id) => typeof id === 'string'
  ? id.toLowerCase().replace(/\.(?=\d)/g, '-')
  : '';

// Devin family IDs can contain dots; match the family, not a guessed model version.
export const isLegacyModelFamily = (id) => {
  if (typeof id !== 'string') return false;
  const family = normalizeModelId(id);
  if (currentFamilyList.some((current) => family === current || family.startsWith(current + '-'))) return false;
  for (const rule of versionRules) {
    const match = rule.pattern.exec(family);
    if (!match) continue;
    const version = rule.version ? rule.version(match) : [Number(match[1]), Number(match[2] ?? 0)];
    const current = typeof rule.current === 'function' ? rule.current(match) : rule.current;
    return olderThan(version, current);
  }
  return false;
};
