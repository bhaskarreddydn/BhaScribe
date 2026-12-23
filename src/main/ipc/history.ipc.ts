import { ipcMain } from 'electron'
import { IPC } from '../../shared/types'
import { DatabaseService } from '../services/DatabaseService'
import { AudioRecordingService } from '../services/AudioRecordingService'
import { getSettingsStore } from '../store'
import { logger } from '../logger'

const getDb = () => DatabaseService.getInstance()

let audioService: AudioRecordingService | null = null
const getAudio = () => {
  if (!audioService) audioService = new AudioRecordingService()
  return audioService
}

export function registerHistoryIPC(): void {
  ipcMain.handle(IPC.HISTORY_GET, (_, query?: string) => {
    return getDb().getHistory(query)
  })

  ipcMain.handle(IPC.HISTORY_DELETE, (_, id: number) => {
    const audioPath = getDb().getAudioPath(id)
    getDb().deleteHistory(id)
    if (audioPath) getAudio().deleteAudioFile(audioPath)
    logger.info(`[IPC:history] Deleted entry ${id}`)
    return true
  })

  ipcMain.handle(IPC.HISTORY_CLEAR, () => {
    const audioPaths = getDb().getAllAudioPaths()
    getDb().clearHistory()
    audioPaths.forEach((audioPath) => getAudio().deleteAudioFile(audioPath))
    logger.info('[IPC:history] Cleared all history')
    return true
  })
}

// Scheduled pruning — call this on app start
export function pruneOldHistory(): void {
  const store = getSettingsStore()
  const retentionDays = store.get('historyRetentionDays') || 30
  getDb().pruneHistory(retentionDays)
  logger.info(`[History] Pruned entries older than ${retentionDays} days`)
}
