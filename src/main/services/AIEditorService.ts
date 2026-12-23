import Groq from 'groq-sdk'
import { logger } from '../logger'
import type { IAIEditor } from './interfaces'
import type { WritingStyle } from '../../shared/types'
import { getSettingsStore } from '../store'

// Style guidance is applied *while cleaning*, not as a full rewrite.
const STYLE_PROMPTS: Record<WritingStyle, string> = {
  casual: 'Tone: casual and conversational. Keep all content.',
  professional: 'Tone: professional and polished. Keep all content.',
  technical:
    'Tone: precise and technical. Keep all content, and preserve code, file names, commands, paths and identifiers verbatim.',
  executive:
    'Tone: concise and authoritative. Tighten wording only - never drop ideas, details or examples.',
  friendly: 'Tone: warm and friendly. Keep all content.'
}

const TECHNICAL_FIDELITY = `TECHNICAL TERM FIDELITY:
- Never "correct", rephrase, expand or split tokens that look like code or machine-readable text. Preserve them verbatim, including punctuation and casing.
- This includes: file names and extensions (component.ts, package.json), paths (src/main/index.ts), URLs and emails, CLI commands and flags (npm run build, --verbose), environment variables (GROQ_API_KEY), version numbers (v1.2.3), identifiers in camelCase / PascalCase / snake_case / kebab-case, acronyms (API, IPC, LLM, JSON), numbers, units and short code snippets.
- If the speaker clearly said a technical term but the transcript contains a phonetic misspelling ("component dot TS", "use state"), fix it to the correct technical form ("component.ts", "useState") instead of leaving the misspelling.
- Do not turn code into prose and do not add explanations around it.`

const COMMAND_PROMPTS: Record<string, (text: string, lang?: string) => string> = {
  rewrite_professionally: (t) =>
    `Rewrite the following text in a professional tone:\n\n${t}`,
  summarize: (t) =>
    `Summarize the following text concisely:\n\n${t}`,
  translate: (t, lang) =>
    `Translate the following text to ${lang || 'Hindi'}:\n\n${t}`,
  bullet_points: (t) =>
    `Convert the following text into clear bullet points:\n\n${t}`,
  make_shorter: (t) =>
    `Make the following text shorter while preserving the key information:\n\n${t}`,
  make_longer: (t) =>
    `Expand the following text with more detail and context:\n\n${t}`,
  fix_grammar: (t) =>
    `Fix the grammar, spelling, and punctuation in the following text. Return only the corrected text:\n\n${t}`,
  create_email: (t) =>
    `Write a professional email based on the following notes/points:\n\n${t}`,
  create_linkedin: (t) =>
    `Write an engaging LinkedIn post based on the following:\n\n${t}`
}

export class AIEditorService implements IAIEditor {
  private client: Groq
  private fastModel: string
  private accurateModel: string
  private useAccurateMode: boolean

  constructor(useAccurateMode = false) {
    const apiKey = getSettingsStore().get('groqApiKey') || process.env.GROQ_API_KEY
    if (!apiKey) {
      throw new Error('Groq API Key is not set in settings or environment')
    }
    this.client = new Groq({ apiKey })
    this.fastModel = process.env.GROQ_EDITOR_MODEL_FAST || 'openai/gpt-oss-20b'
    this.accurateModel =
      process.env.GROQ_EDITOR_MODEL_ACCURATE ||
      process.env.GROQ_EDITOR_MODEL ||
      'openai/gpt-oss-120b'
    this.useAccurateMode = useAccurateMode
    logger.info(`[AIEditor] Initialized. Fast=${this.fastModel}, Accurate=${this.accurateModel}`)
  }

  get currentModel(): string {
    return this.useAccurateMode ? this.accurateModel : this.fastModel
  }

  async cleanupTranscript(
    text: string,
    style: WritingStyle,
    vocabulary: string[]
  ): Promise<string> {
    if (!text.trim()) return text

    const vocabNote =
      vocabulary.length > 0
        ? `\n\nCUSTOM VOCABULARY (always spell these exactly like this): ${vocabulary.join(', ')}`
        : ''

    const systemPrompt = `You are a speech-to-text cleanup editor. Lightly edit the raw transcript. NEVER rewrite, condense or summarize it.

PRESERVATION RULES (highest priority):
1. Keep every idea, detail, example, number, name and sentence the speaker said, in the same order. Do NOT merge, split, reorder or delete sentences.
2. Do NOT add new information, opinions or commentary.

EDITING RULES:
3. Fix only transcription problems: homophones, misheard words, missing punctuation, capitalization, and the spelling of names and technical terms.
4. Remove filler sounds (uh, um, ah, hmm, er) and pure discourse fillers (you know, I mean) only when they carry no meaning. Never remove a word that has meaning. Remove "like", "right", "so" or "well" only when they are pure filler - never when they are part of the sentence (e.g. "like" meaning "such as").
5. Insert double quotation marks only around actual quotes or speech.
6. Always produce English output. If the transcript is already English, keep it English. If it is in another language, translate it faithfully into English without dropping details.
7. Return ONLY the cleaned text. No preamble, no explanation, no quotes around the whole output.

${TECHNICAL_FIDELITY}

STYLE (tone only - never remove content): ${STYLE_PROMPTS[style] || STYLE_PROMPTS.professional}${vocabNote}`

    const userPrompt = `Clean up this transcribed speech:\n\n${text}`

    try {
      const response = await this.client.chat.completions.create({
        model: this.currentModel,
        // gpt-oss models work best when all instructions are in the user message.
        messages: [{ role: 'user', content: `${systemPrompt}\n\n---\n\n${userPrompt}` }],
        temperature: 0.2,
        // Generous limit: long dictations must never be truncated.
        max_tokens: 8192,
        // gpt-oss models are reasoning models: keep reasoning short and hidden.
        reasoning_effort: 'low',
        reasoning_format: 'hidden'
      } as any)

      let cleaned = response.choices[0]?.message?.content?.trim() || text

      // Strip outer quotes if they were added by the model and were not in the original text
      if (cleaned.startsWith('"') && cleaned.endsWith('"') && !text.startsWith('"') && !text.endsWith('"')) {
        cleaned = cleaned.slice(1, -1).trim()
      }
      if (cleaned.startsWith('“') && cleaned.endsWith('”') && !text.startsWith('“') && !text.endsWith('”')) {
        cleaned = cleaned.slice(1, -1).trim()
      }

      // Safety net: if the model condensed an English transcript heavily, it
      // summarized instead of cleaning. Keep the original rather than lose context.
      const asciiRatio =
        (text.match(/[\x00-\x7F]/g)?.length ?? 0) / Math.max(1, text.length)
      const originalWords = text.trim().split(/\s+/).filter(Boolean).length
      const cleanedWords = cleaned.trim().split(/\s+/).filter(Boolean).length
      if (asciiRatio > 0.9 && originalWords >= 10 && cleanedWords < originalWords * 0.6) {
        logger.warn(
          `[AIEditor] Cleanup condensed ${originalWords} words to ${cleanedWords}; keeping original transcript`
        )
        return text
      }

      logger.info(`[AIEditor] Cleaned transcript: "${text.substring(0, 50)}..." → "${cleaned.substring(0, 50)}..."`)
      return cleaned
    } catch (err: any) {
      logger.error(`[AIEditor] Cleanup failed: ${err.message}`)
      return text // Return original on failure
    }
  }

  async executeCommand(command: string, selectedText: string): Promise<string> {
    const normalizedCommand = this.normalizeCommand(command)
    const promptFn = COMMAND_PROMPTS[normalizedCommand]

    let promptText: string
    if (promptFn) {
      const lang = this.extractLanguage(command)
      promptText = promptFn(selectedText, lang)
    } else {
      // Custom command
      promptText = `${command}:\n\n${selectedText}`
    }

    try {
      const response = await this.client.chat.completions.create({
        model: this.currentModel,
        messages: [
          {
            role: 'user',
            content: `You are a helpful writing assistant. Return ONLY the transformed text, no explanations.\n\n${promptText}`
          }
        ],
        temperature: 0.5,
        max_tokens: 4096,
        reasoning_effort: 'low',
        reasoning_format: 'hidden'
      } as any)

      return response.choices[0]?.message?.content?.trim() || selectedText
    } catch (err: any) {
      logger.error(`[AIEditor] Command execution failed: ${err.message}`)
      throw err
    }
  }

  async rewrite(text: string, instruction: string): Promise<string> {
    try {
      const response = await this.client.chat.completions.create({
        model: this.currentModel,
        messages: [
          {
            role: 'user',
            content: `You are a helpful writing assistant. Return ONLY the rewritten text, no explanations or commentary.\n\n${instruction}:\n\n${text}`
          }
        ],
        temperature: 0.5,
        max_tokens: 4096,
        reasoning_effort: 'low',
        reasoning_format: 'hidden'
      } as any)

      return response.choices[0]?.message?.content?.trim() || text
    } catch (err: any) {
      logger.error(`[AIEditor] Rewrite failed: ${err.message}`)
      throw err
    }
  }

  private normalizeCommand(command: string): string {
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

  private extractLanguage(command: string): string | undefined {
    const langMap: Record<string, string> = {
      hindi: 'Hindi',
      kannada: 'Kannada',
      tamil: 'Tamil',
      telugu: 'Telugu',
      malayalam: 'Malayalam',
      english: 'English'
    }
    const lower = command.toLowerCase()
    for (const [key, value] of Object.entries(langMap)) {
      if (lower.includes(key)) return value
    }
    return undefined
  }
}
