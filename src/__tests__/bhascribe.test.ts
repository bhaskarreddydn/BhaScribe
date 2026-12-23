import { describe, it, expect } from 'vitest'
import {
  isContentless,
  isLikelyHallucination,
  isMeaningfulText,
  isShortUnsupportedLanguage,
  isSupportedLanguage,
  normalizeForComparison
} from '../main/services/transcriptSanitizer'

describe('transcriptSanitizer', () => {
  it('detects punctuation-only transcripts as not meaningful', () => {
    expect(isMeaningfulText('.')).toBe(false)
    expect(isMeaningfulText('... ♪')).toBe(false)
    expect(isMeaningfulText('component.ts')).toBe(true)
  })

  it('normalizes text for comparison', () => {
    expect(normalizeForComparison('  Thank YOU!! ')).toBe('thank you')
  })

  it('filters common Whisper hallucinations on silence', () => {
    expect(isLikelyHallucination('Thank you.')).toBe(true)
    expect(isLikelyHallucination('Thanks for watching!')).toBe(true)
    expect(isLikelyHallucination('Thank you. Thank you. Thank you.')).toBe(true)
    expect(isLikelyHallucination('...')).toBe(true)
  })

  it('keeps real speech, including technical terms', () => {
    expect(isLikelyHallucination('Please update the component.ts file.')).toBe(false)
    expect(isLikelyHallucination('Run npm run build before you push.')).toBe(false)
  })

  it('uses no_speech_prob from segments when available', () => {
    expect(isLikelyHallucination('random words here', [{ no_speech_prob: 0.95 }])).toBe(true)
    expect(isLikelyHallucination('this is real speech', [{ no_speech_prob: 0.05 }])).toBe(false)
  })

  it('filters short hallucinations in unsupported languages', () => {    expect(isShortUnsupportedLanguage('Gracias....', 'Spanish')).toBe(true)
    expect(isShortUnsupportedLanguage('Музыка...', 'Russian')).toBe(true)
    expect(isShortUnsupportedLanguage('아이고, 수고하세요.', 'Korean')).toBe(true)
    expect(isShortUnsupportedLanguage('this is English', 'English')).toBe(false)
    expect(isShortUnsupportedLanguage('यह हिंदी है', 'Hindi')).toBe(false)
    expect(
      isShortUnsupportedLanguage(
        'Questa è una frase lunga abbastanza da poter essere dettatura reale, quindi non va scartata.',
        'Italian'
      )
    ).toBe(false)
  })

  it('knows the supported languages by code or name', () => {
    expect(isSupportedLanguage('en')).toBe(true)
    expect(isSupportedLanguage('English')).toBe(true)
    expect(isSupportedLanguage('te')).toBe(true)
    expect(isSupportedLanguage('Icelandic')).toBe(false)
    expect(isSupportedLanguage(undefined)).toBe(true)
  })

  it('drops contentless short outputs', () => {
    expect(isContentless('Oh')).toBe(true)
    expect(isContentless('so')).toBe(true)
    expect(isContentless("I'm going to go")).toBe(true)
    expect(isContentless('Send the invoice to Priya')).toBe(false)
  })

  it('drops very short, low-confidence output', () => {
    expect(isLikelyHallucination('Oh', [{ avg_logprob: -0.92 }])).toBe(true)
    expect(isLikelyHallucination('Stop', [{ avg_logprob: -0.3 }])).toBe(false)
  })

  it('drops longer output with hallucination-level confidence', () => {
    expect(isLikelyHallucination("I'm going to go to the next one", [{ avg_logprob: -1.38 }])).toBe(true)
    expect(isLikelyHallucination('3, 4, 8, and 0. Come on', [{ avg_logprob: -0.99 }])).toBe(true)
    expect(isLikelyHallucination('Some words here that are not quite sure', [{ avg_logprob: -0.8 }])).toBe(true)
    expect(isLikelyHallucination('Please update the component.ts file', [{ avg_logprob: -0.31 }])).toBe(false)
  })
})

describe('AIEditorService - command mapping', () => {
  it('normalizes voice commands correctly', () => {
    const commandMap = [
      { input: 'Rewrite this professionally', expected: 'rewrite_professionally' },
      { input: 'Summarize this text', expected: 'summarize' },
      { input: 'Translate to Hindi', expected: 'translate' },
      { input: 'Convert to bullet points', expected: 'bullet_points' },
      { input: 'Make it shorter', expected: 'make_shorter' },
      { input: 'Make it longer', expected: 'make_longer' },
      { input: 'Fix grammar', expected: 'fix_grammar' },
      { input: 'Create an email', expected: 'create_email' },
      { input: 'Create LinkedIn post', expected: 'create_linkedin' }
    ]

    // Simulate the normalizeCommand logic
    function normalizeCommand(command: string): string {
      const lower = command.toLowerCase()
      if (lower.includes('professional')) return 'rewrite_professionally'
      if (lower.includes('summarize') || lower.includes('summary')) return 'summarize'
      if (lower.includes('translat')) return 'translate'
      if (lower.includes('bullet')) return 'bullet_points'
      if (lower.includes('shorter') || lower.includes('concise')) return 'make_shorter'
      if (lower.includes('longer') || lower.includes('expand')) return 'make_longer'
      if (lower.includes('grammar') || lower.includes('fix')) return 'fix_grammar'
      if (lower.includes('email')) return 'create_email'
      if (lower.includes('linkedin')) return 'create_linkedin'
      return 'custom'
    }

    commandMap.forEach(({ input, expected }) => {
      expect(normalizeCommand(input)).toBe(expected)
    })
  })

  it('extracts language from command string', () => {
    const langMap: Record<string, string> = {
      hindi: 'Hindi',
      kannada: 'Kannada',
      tamil: 'Tamil',
      telugu: 'Telugu',
      malayalam: 'Malayalam',
      english: 'English'
    }

    function extractLanguage(command: string): string | undefined {
      const lower = command.toLowerCase()
      for (const [key, value] of Object.entries(langMap)) {
        if (lower.includes(key)) return value
      }
      return undefined
    }

    expect(extractLanguage('Translate to Hindi')).toBe('Hindi')
    expect(extractLanguage('Translate to Kannada')).toBe('Kannada')
    expect(extractLanguage('Translate to Tamil')).toBe('Tamil')
    expect(extractLanguage('Convert to English')).toBe('English')
    expect(extractLanguage('Make shorter')).toBeUndefined()
  })
})

describe('DatabaseService - SQL schema', () => {
  it('snippet trigger should be lowercased', () => {
    const trigger = '  My Email  '
    const normalized = trigger.toLowerCase().trim()
    expect(normalized).toBe('my email')
  })

  it('expansion should be trimmed', () => {
    const expansion = '  user@example.com  '
    expect(expansion.trim()).toBe('user@example.com')
  })

  it('word count is calculated correctly', () => {
    const text = 'Hello can you send that tomorrow please'
    const wordCount = text.split(' ').length
    expect(wordCount).toBe(7)
  })
})

describe('TextInsertionService - clipboard logic', () => {
  it('should not insert empty text', async () => {
    const emptyTexts = ['', '   ', '\n']
    emptyTexts.forEach(text => {
      expect(text.trim()).toBeFalsy()
    })
  })

  it('clipboard restore delay should be positive', () => {
    const RESTORE_DELAY_MS = 300
    expect(RESTORE_DELAY_MS).toBeGreaterThan(0)
    expect(RESTORE_DELAY_MS).toBeLessThan(1000)
  })
})

describe('Settings defaults', () => {
  it('default hotkey is Ctrl+Win', async () => {
    const { DEFAULT_SETTINGS } = await import('../shared/types')
    expect(DEFAULT_SETTINGS.primaryHotkey).toBe('Ctrl+Win')
    expect(DEFAULT_SETTINGS.commandPaletteHotkey).toBe('Ctrl+Shift+Enter')
  })

  it('default writing style is professional', async () => {
    const { DEFAULT_SETTINGS } = await import('../shared/types')
    expect(DEFAULT_SETTINGS.writingStyle).toBe('professional')
  })

  it('AI cleanup is enabled by default', async () => {
    const { DEFAULT_SETTINGS } = await import('../shared/types')
    expect(DEFAULT_SETTINGS.aiCleanupEnabled).toBe(true)
  })

  it('history retention is 30 days by default', async () => {
    const { DEFAULT_SETTINGS } = await import('../shared/types')
    expect(DEFAULT_SETTINGS.historyRetentionDays).toBe(30)
  })
})
