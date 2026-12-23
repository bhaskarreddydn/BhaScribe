// Pure helpers for deciding whether a transcript contains anything worth inserting.
// Kept free of Electron/Groq imports so they can be unit tested directly.

export interface TranscriptSegment {
  no_speech_prob?: number
  avg_logprob?: number
  compression_ratio?: number
  text?: string
}

// Phrases Whisper commonly hallucinates when it receives silence or noise.
// Includes a few non-English ones, since hallucinations often switch language.
const HALLUCINATION_PHRASES = new Set([
  'thank you',
  'thanks',
  'thanks for watching',
  'thank you for watching',
  'thank you so much',
  'thanks for listening',
  'please subscribe',
  'subtitles by',
  'subtitles by amara org',
  'transcription by',
  'music',
  'you',
  'bye',
  'bye bye',
  'gracias',
  'gracias por ver el video',
  'subtitulos realizados por la comunidad de amara org',
  '字幕由amara org社区提供',
  '请不吝点赞 订阅 转发 打赏支持明镜与点点栏目'
])

/** True when the text has at least one letter or number (not just punctuation). */
export function isMeaningfulText(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text)
}

// The app only supports these languages (as codes or Whisper's full names).
const SUPPORTED_LANGUAGES = new Set([
  'en',
  'hi',
  'kn',
  'ta',
  'te',
  'ml',
  'english',
  'hindi',
  'kannada',
  'tamil',
  'telugu',
  'malayalam'
])

export function isSupportedLanguage(language?: string): boolean {
  if (!language) return true
  return SUPPORTED_LANGUAGES.has(language.split(/[-_]/)[0].toLowerCase())
}

/** True when Whisper reported English (code or full name). */
export function isEnglishLanguage(language?: string): boolean {
  if (!language) return true
  const first = language.split(/[-_]/)[0].toLowerCase()
  return first === 'en' || first === 'english'
}

/**
 * Short output in a language the app does not support is almost always a
 * Whisper hallucination on noise ("Gracias", "Музыка", Korean subtitles...).
 * Longer output is left alone in case it is genuine foreign speech.
 */
export function isShortUnsupportedLanguage(text: string, language?: string): boolean {
  if (!language || isSupportedLanguage(language)) return false
  return text.trim().length < 80
}

// Words that carry no dictation content on their own. A transcript made only
// of these ("Oh", "so", "I'm going to go") is a hallucination, not speech.
const FILLER_WORDS = new Set([
  'a', 'about', 'ah', 'all', 'am', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'because',
  'been', 'but', 'by', 'can', 'could', 'did', 'do', 'does', 'er', 'err', 'for', 'from', 'get',
  'go', 'going', 'gonna', 'got', 'had', 'has', 'have', 'he', 'her', 'here', 'him', 'his', 'how',
  'hmm', 'i', 'im', 'in', 'is', 'it', 'its', 'just', 'let', 'lets', 'like', 'm', 'me', 'mm',
  'my', 'no', 'now', 'o', 'of', 'oh', 'ok', 'okay', 'on', 'or', 'our', 'out', 'right', 'she',
  'so', 'some', 'that', 'the', 'then', 'there', 'these', 'they', 'this', 'to', 'uh', 'um', 'up',
  'us', 'was', 'we', 'well', 'were', 'what', 'when', 'where', 'which', 'who', 'why', 'will',
  'with', 'would', 'yeah', 'yes', 'you', 'your'
])

/** True when a short transcript consists only of filler/stop words. */
export function isContentless(text: string): boolean {
  const words = normalizeForComparison(text).split(' ').filter(Boolean)
  if (words.length === 0 || words.length > 6) return false
  return words.every((w) => FILLER_WORDS.has(w))
}

/** Lowercase, strip punctuation/emoji and collapse whitespace for comparison. */
export function normalizeForComparison(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length
}

/**
 * Heuristic filter for Whisper hallucinations on silent/near-silent audio.
 * Uses the metadata Groq returns for verbose_json segments when present
 * (no_speech_prob, avg_logprob, compression_ratio).
 */
export function isLikelyHallucination(text: string, segments: TranscriptSegment[] = []): boolean {
  const trimmed = text.trim()
  if (!isMeaningfulText(trimmed)) return true

  const normalized = normalizeForComparison(trimmed)
  const words = normalized ? normalized.split(' ').length : 0
  const uniqueWords = new Set(normalized.split(' ').filter(Boolean)).size

  // Classic phantom phrases, but only when they are short.
  if (words <= 6 && HALLUCINATION_PHRASES.has(normalized)) return true

  // Repetitive loops such as "Thank you. Thank you. Thank you."
  if (words >= 6 && uniqueWords <= 3) return true

  // "Oh", "so", "I'm going to go" - no actual content.
  if (isContentless(trimmed)) return true

  const noSpeechProbs = segments
    .map((s) => s.no_speech_prob)
    .filter((v): v is number => typeof v === 'number')

  const logprobs = segments
    .map((s) => s.avg_logprob)
    .filter((v): v is number => typeof v === 'number')

  const compressions = segments
    .map((s) => s.compression_ratio)
    .filter((v): v is number => typeof v === 'number')

  // Very short output with low confidence is almost always invented.
  // (Groq currently reports no_speech_prob as 0, so avg_logprob is the
  // strongest signal we actually get.)
  if (words <= 4 && logprobs.length > 0 && mean(logprobs) < -0.9) return true

  // General confidence cutoff, aligned with Whisper's own default
  // logprob threshold (-1.0). Real speech is usually -0.1 to -0.6, but
  // accented or noisy speech can dip lower and must not be dropped.
  if (words <= 20 && logprobs.length > 0 && mean(logprobs) < -1.05) return true

  if (noSpeechProbs.length > 0) {
    const avgNoSpeech = mean(noSpeechProbs)
    const maxNoSpeech = Math.max(...noSpeechProbs)

    // Whisper's own silence logic: the model thinks there was no speech
    // and it is not confident about the text it produced.
    if (avgNoSpeech >= 0.6 && (logprobs.length === 0 || mean(logprobs) < -0.6)) return true

    // Very strong no-speech signal on at least one segment.
    if (maxNoSpeech >= 0.85 && avgNoSpeech >= 0.5) return true

    // Low-confidence output with high no-speech probability.
    if (avgNoSpeech >= 0.45 && logprobs.length > 0 && mean(logprobs) < -1.0) return true
  }

  // Highly repetitive text is a classic hallucination shape.
  if (compressions.length > 0 && mean(compressions) > 2.4 && words > 8) return true

  return false
}
