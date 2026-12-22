import { MODELS, DEFAULT_CHAT_MODEL, TITLE_MODEL, MEMORY_EXTRACTION_MODEL, getCapabilities, resolveModelId, currentModelId, supportedEffort } from '../../src/config/models'

test('MODELS list is non-empty and has required fields', () => {
  expect(MODELS.length).toBeGreaterThan(0)
  for (const m of MODELS) {
    expect(typeof m.id).toBe('string')
    expect(typeof m.name).toBe('string')
  }
})

test('DEFAULT_CHAT_MODEL is in MODELS list', () => {
  expect(MODELS.find(m => m.id === DEFAULT_CHAT_MODEL)).toBeTruthy()
})

test('TITLE_MODEL is a non-empty string', () => {
  expect(typeof TITLE_MODEL).toBe('string')
  expect(TITLE_MODEL.length).toBeGreaterThan(0)
})

test('all current models have attachments capability', () => {
  for (const m of MODELS) {
    expect(m.capabilities.attachments).toBe(true)
  }
})

test('getCapabilities fallback has attachments true', () => {
  expect(getCapabilities('unknown-model').attachments).toBe(true)
})

test('MEMORY_EXTRACTION_MODEL is a non-empty string', () => {
  expect(typeof MEMORY_EXTRACTION_MODEL).toBe('string')
  expect(MEMORY_EXTRACTION_MODEL.length).toBeGreaterThan(0)
})

test('MEMORY_EXTRACTION_MODEL matches one of the known model IDs', () => {
  expect(MODELS.find(m => m.id === MEMORY_EXTRACTION_MODEL)).toBeTruthy()
})

// ── Retired models hand off to a successor (docs/adr/0050-retired-models-hand-off-to-a-successor.md)

test('resolveModelId keeps a live model id unchanged', () => {
  expect(resolveModelId(DEFAULT_CHAT_MODEL)).toEqual({ model: DEFAULT_CHAT_MODEL })
})

test('resolveModelId hands a retired id to the model that replaces it', () => {
  expect(resolveModelId('global.anthropic.claude-opus-5')).toEqual({
    model: 'global.anthropic.claude-opus-5-6', migratedFrom: 'global.anthropic.claude-opus-5',
  })
  expect(resolveModelId('global.openai.gpt-5.6-sol').model).toBe('global.openai.gpt-6.1-sol')
  expect(resolveModelId('global.openai.gpt-6-sol').model).toBe('global.openai.gpt-6.1-sol')
  expect(resolveModelId('global.xai.grok-4.6').model).toBe('global.xai.grok-4.7')
  expect(resolveModelId('global.anthropic.claude-fable-5-1').model).toBe('global.anthropic.claude-fable-5-2')
  expect(resolveModelId('global.anthropic.claude-fable-5').model).toBe('global.anthropic.claude-fable-5-2')
  expect(resolveModelId('global.anthropic.claude-sonnet-5-6').model).toBe('global.anthropic.claude-sonnet-5-6')
  expect(resolveModelId('global.openai.gpt-5.6-luna').model).toBe('global.openai.gpt-6-luna')
  expect(resolveModelId('global.openai.gpt-5.6-terra').model).toBe('global.openai.gpt-6.1-terra')
  expect(resolveModelId('global.openai.gpt-6.2-astra').model).toBe('global.openai.gpt-6.3-astra')
  expect(resolveModelId('global.openai.gpt-6-astra').model).toBe('global.openai.gpt-6.3-astra')
  expect(resolveModelId('global.anthropic.claude-opus-5-5').model).toBe('global.anthropic.claude-opus-5-6')
  expect(resolveModelId('global.anthropic.claude-sonnet-5-5').model).toBe('global.anthropic.claude-sonnet-5-6')
})

test('resolveModelId falls back to DEFAULT_CHAT_MODEL for an id nothing replaces', () => {
  expect(resolveModelId('no.such.model')).toEqual({ model: DEFAULT_CHAT_MODEL, migratedFrom: 'no.such.model' })
})

test('currentModelId returns a live id or its successor, never the default', () => {
  expect(currentModelId(DEFAULT_CHAT_MODEL)).toBe(DEFAULT_CHAT_MODEL)
  expect(currentModelId('global.anthropic.claude-opus-5')).toBe('global.anthropic.claude-opus-5-6')
  expect(currentModelId('no.such.model')).toBeUndefined()
})

test('no replaces entry is a live model id', () => {
  const live = new Set(MODELS.map(m => m.id))
  for (const m of MODELS) for (const old of m.replaces ?? []) expect(live.has(old)).toBe(false)
})

test('no retired id is replaced by two models', () => {
  const all = MODELS.flatMap(m => m.replaces ?? [])
  expect(new Set(all).size).toBe(all.length)
})

describe('supportedEffort', () => {
  const gpt = getCapabilities('global.openai.gpt-6.1-sol')

  test('passes through a level the model offers', () => {
    expect(supportedEffort(gpt, 'high')).toBe('high')
  })

  test('falls back to the model default for a level it does not offer', () => {
    expect(supportedEffort(gpt, 'off')).toBe('low')
  })

  test('leaves an unset effort unset', () => {
    expect(supportedEffort(gpt, undefined)).toBeUndefined()
  })

  test('Kimi K3 offers off', () => {
    expect(supportedEffort(getCapabilities('global.moonshotai.kimi-k3'), 'off')).toBe('off')
  })

  test('every thinking model lists its levels explicitly', () => {
    for (const m of MODELS.filter(m => m.capabilities.thinking === 'effort')) {
      expect(m.capabilities.thinkingLevels).toBeDefined()
    }
  })
})
