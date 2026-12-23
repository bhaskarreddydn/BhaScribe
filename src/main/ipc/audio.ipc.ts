import { ipcMain, shell } from 'electron'
import fs from 'fs'
import { IPC } from '../../shared/types'
import { GroqSpeechService } from '../services/GroqSpeechService'
import { AIEditorService } from '../services/AIEditorService'
import { AudioRecordingService } from '../services/AudioRecordingService'
import { TextInsertionService } from '../services/TextInsertionService'
import { DatabaseService } from '../services/DatabaseService'
import { getSettingsStore } from '../store'
import { ensureValidApiKey, isAuthError } from '../services/ApiKeyService'
import { logger } from '../logger'

let groqService: GroqSpeechService | null = null
let aiEditor: AIEditorService | null = null
let audioService: AudioRecordingService | null = null

function getDb() {
  return DatabaseService.getInstance()
}

function getAudioService(): AudioRecordingService {
  if (!audioService) audioService = new AudioRecordingService()
  return audioService
}

function getGroqService(): GroqSpeechService {
  if (!groqService) {
    const settings = getSettingsStore()
    groqService = new GroqSpeechService(settings.get('transcriptionMode') === 'accurate')
  }
  return groqService
}

function getAIEditor(): AIEditorService {
  if (!aiEditor) {
    const settings = getSettingsStore()
    aiEditor = new AIEditorService(settings.get('aiCleanupMode') === 'accurate')
  }
  return aiEditor
}

export function resetGroqServices(): void {
  groqService = null
  aiEditor = null
}

/** Turn raw provider errors into something a user can act on. */
function friendlyError(message: string): string {
  const lower = message.toLowerCase()
  if (message.includes('429') || lower.includes('rate limit')) {
    return 'Groq free-tier limit reached. Wait a few minutes, then try again. The audio was kept in History.'
  }
  if (
    message.includes('401') ||
    message.includes('403') ||
    lower.includes('api key') ||
    lower.includes('apikey') ||
    lower.includes('unauthorized')
  ) {
    return 'Your Groq API key is invalid or expired. Please update it in Settings.'
  }
  return message
}

export function registerAudioIPC(): void {
  // Remove stale temp files and expired retained recordings on startup.
  getAudioService().cleanup()

  // Receive audio blob from renderer, run full pipeline
  ipcMain.handle(IPC.AUDIO_TRANSCRIBE, async (_, payload: {
    buffer: ArrayBuffer
    format: string
    isSilent?: boolean
    durationMs?: number
    audioStats?: { rms: number; peak: number; speechMs: number; longestRunMs: number; durationMs: number }
  }) => {
    const startTime = Date.now()
    const stats = payload.audioStats
    logger.info(
      `[IPC:audio] Transcription pipeline started (${payload.durationMs ?? '?'}ms, ${payload.buffer?.byteLength ?? 0} bytes` +
        (stats
          ? `, audio rms=${stats.rms.toFixed(3)} peak=${stats.peak.toFixed(3)} speech=${Math.round(stats.speechMs)}ms run=${Math.round(stats.longestRunMs)}ms/${Math.round(stats.durationMs)}ms`
          : '') +
        ')'
    )

    // Nothing worth sending to the API: no speech-level audio, a clip that is
    // too short, or an essentially empty payload.
    const tooShort = payload.durationMs !== undefined && payload.durationMs < 500
    const tooSmall = !payload.buffer || payload.buffer.byteLength < 1024

    if (payload.isSilent || tooShort || tooSmall) {
      logger.info(
        `[IPC:audio] Skipping transcription silently (silent=${!!payload.isSilent}, tooShort=${tooShort}, tooSmall=${tooSmall})`
      )
      return {
        success: true,
        skipped: true,
        originalTranscript: '',
        cleanedTranscript: '',
        languageDetected: '',
        durationMs: Date.now() - startTime
      }
    }

    let audioPath: string | null = null

    // Record a failure in history and keep a copy of the audio so nothing is lost.
    const recordFailure = (message: string): string => {
      const friendly = friendlyError(message)
      try {
        const retained = audioPath ? getAudioService().retainFailedAudio(audioPath) : null
        getDb().insertHistory({
          durationMs: Date.now() - startTime,
          originalTranscript: '',
          status: 'error',
          errorMessage: friendly,
          audioPath: retained ?? undefined
        })
        logger.info(`[IPC:audio] Recorded failure in history: ${friendly}`)
      } catch (err: any) {
        logger.warn(`[IPC:audio] Failed to record error in history: ${err.message}`)
      }
      return friendly
    }

    try {
      const settings = getSettingsStore()
      const writingStyle = settings.get('writingStyle')
      const selectedLanguage = settings.get('language')
      // English is the default and means "let Whisper detect the spoken
      // language" - forcing English garbles Kannada/Telugu/Hindi speech.
      // Picking any other language forces that language.
      const language =
        selectedLanguage === 'auto' || selectedLanguage === 'en' ? undefined : selectedLanguage
      const aiCleanupEnabled = settings.get('aiCleanupEnabled')
      const vocabulary = getDb().getVocabulary()

      // 1. Save audio to temp file
      audioPath = await getAudioService().saveAudioBlob(
        payload.buffer,
        (payload.format || 'webm') as any
      )

      // 2. Transcribe with Groq Whisper
      // Vocabulary terms are passed as a prompt hint so the speech model spells them correctly.
      const promptHint = vocabulary.length > 0 ? `Vocabulary: ${vocabulary.join(', ')}` : undefined

      let speech = getGroqService()

      let result = await speech.transcribeAudio(
        audioPath!,
        language,
        promptHint
      )

      if (!result.success && result.error && (result.error.includes('401') || result.error.includes('403') || result.error.toLowerCase().includes('api key') || result.error.toLowerCase().includes('apikey') || result.error.toLowerCase().includes('unauthorized'))) {
        logger.warn('[IPC:audio] API key exception detected during transcription. Prompting user...')
        await ensureValidApiKey(true, 'Your Groq API key is invalid or expired. Please update it.')
        resetGroqServices()
        speech = getGroqService()
        result = await speech.transcribeAudio(
          audioPath!,
          language,
          promptHint
        )
      }

      if (!result.success) {
        const message = recordFailure(result.error || 'Transcription failed')
        return { success: false, error: message }
      }

      // Nothing meaningful was said (silence, noise or a hallucination) - do nothing.
      if (result.skipped || !result.originalTranscript.trim()) {
        // If there was substantial audio energy but no text, keep the audio so
        // the user can review what the app actually heard instead of losing it.
        const speechMs = payload.audioStats?.speechMs ?? 0
        if (speechMs >= 800) {
          try {
            const retained = getAudioService().retainFailedAudio(audioPath)
            getDb().insertHistory({
              durationMs: Date.now() - startTime,
              originalTranscript: '',
              status: 'error',
              errorMessage: 'No speech recognized. Audio kept for review.',
              audioPath: retained ?? undefined
            })
            logger.info('[IPC:audio] Kept unrecognized audio for review')
          } catch (err: any) {
            logger.warn(`[IPC:audio] Failed to keep unrecognized audio: ${err.message}`)
          }
        }
        logger.info('[IPC:audio] Empty transcription. Nothing to insert.')
        return {
          success: true,
          skipped: true,
          originalTranscript: '',
          cleanedTranscript: '',
          languageDetected: result.languageDetected || '',
          durationMs: Date.now() - startTime
        }
      }

      // 3. Check for snippet expansion
      const snippetExpansion = getDb().findSnippet(result.originalTranscript.trim())
      let finalText = snippetExpansion || result.originalTranscript

      // 4. AI Cleanup (if enabled and no snippet match)
      if (aiCleanupEnabled && !snippetExpansion) {
        try {
          let editor = getAIEditor()
          try {
            finalText = await editor.cleanupTranscript(result.originalTranscript, writingStyle, vocabulary)
          } catch (err: any) {
            if (isAuthError(err)) {
              logger.warn('[IPC:audio] API key exception detected during AI cleanup. Prompting user...')
              await ensureValidApiKey(true, 'Your Groq API key is invalid or expired. Please update it.')
              resetGroqServices()
              editor = getAIEditor()
              finalText = await editor.cleanupTranscript(result.originalTranscript, writingStyle, vocabulary)
            } else {
              throw err
            }
          }
        } catch (err: any) {
          logger.warn(`[IPC:audio] AI cleanup failed, using raw transcript: ${err.message}`)
          finalText = result.originalTranscript
        }
      }

      // 5. Insert text into active window
      if (!finalText.trim()) {
        logger.info('[IPC:audio] Cleanup produced empty text. Nothing to insert.')
        return {
          success: true,
          skipped: true,
          originalTranscript: result.originalTranscript,
          cleanedTranscript: '',
          languageDetected: result.languageDetected,
          durationMs: Date.now() - startTime
        }
      }
      await TextInsertionService.insertText(finalText)

      // 6. Save to history
      const totalDuration = Date.now() - startTime
      getDb().insertHistory({
        durationMs: totalDuration,
        originalTranscript: result.originalTranscript,
        cleanedTranscript: finalText,
        languageDetected: result.languageDetected,
        writingStyle,
        appName: undefined
      })

      logger.info(`[IPC:audio] Pipeline complete in ${totalDuration}ms`)

      return {
        success: true,
        originalTranscript: result.originalTranscript,
        cleanedTranscript: finalText,
        languageDetected: result.languageDetected,
        durationMs: totalDuration
      }
    } catch (err: any) {
      logger.error(`[IPC:audio] Pipeline error: ${err.message}`)
      const message = recordFailure(err.message)
      return { success: false, error: message }
    } finally {
      // Always clean up temp audio file
      if (audioPath) {
        getAudioService().deleteAudioFile(audioPath)
      }
    }
  })

  // Reveal a retained recording in Explorer (Show in Folder button)
  ipcMain.handle(IPC.AUDIO_SHOW_IN_FOLDER, (_, filePath: string) => {
    try {
      const audio = getAudioService()
      if (!filePath || !audio.isManagedPath(filePath) || !fs.existsSync(filePath)) {
        logger.warn(`[IPC:audio] Cannot reveal file: ${filePath}`)
        return false
      }
      shell.showItemInFolder(filePath)
      return true
    } catch (err: any) {
      logger.warn(`[IPC:audio] Show in folder failed: ${err.message}`)
      return false
    }
  })

  // AI Command execution (for command palette / inline editing)
  ipcMain.handle(IPC.AI_COMMAND_EXECUTE, async (_, payload: { command: string; selectedText: string }) => {
    try {
      let editor = getAIEditor()
      let result: string
      try {
        result = await editor.executeCommand(payload.command, payload.selectedText)
      } catch (err: any) {
        if (isAuthError(err)) {
          logger.warn('[IPC:ai] API key exception detected during command execution. Prompting user...')
          await ensureValidApiKey(true, 'Your Groq API key is invalid or expired. Please update it.')
          resetGroqServices()
          editor = getAIEditor()
          result = await editor.executeCommand(payload.command, payload.selectedText)
        } else {
          throw err
        }
      }

      if (payload.selectedText) {
        await TextInsertionService.insertText(result)
      }

      return { success: true, result }
    } catch (err: any) {
      logger.error(`[IPC:ai] Command failed: ${err.message}`)
      return { success: false, error: err.message }
    }
  })
}
