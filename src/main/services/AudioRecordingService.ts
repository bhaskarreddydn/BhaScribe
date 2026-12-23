import fs from 'fs'
import path from 'path'
import { app } from 'electron'
import { logger } from '../logger'

export class AudioRecordingService {
  private static readonly TEMP_DIR_NAME = 'audio-temp'
  private static readonly FAILED_DIR_NAME = 'failed-audio'
  private static readonly TEMP_RETENTION_MS = 60 * 60 * 1000 // 1 hour
  private static readonly FAILED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000 // 7 days
  private tempDir: string
  private failedDir: string

  constructor() {
    this.tempDir = path.join(app.getPath('userData'), AudioRecordingService.TEMP_DIR_NAME)
    this.failedDir = path.join(app.getPath('userData'), AudioRecordingService.FAILED_DIR_NAME)
    fs.mkdirSync(this.tempDir, { recursive: true })
    fs.mkdirSync(this.failedDir, { recursive: true })
    logger.info(`[Audio] Temp dir: ${this.tempDir}`)
  }

  /**
   * Save an audio blob (ArrayBuffer) to a file.
   * Returns the absolute path to the saved file.
   */
  async saveAudioBlob(arrayBuffer: ArrayBuffer, format: 'wav' | 'webm' | 'mp3' = 'webm'): Promise<string> {
    const filename = `recording_${Date.now()}.${format}`
    const filePath = path.join(this.tempDir, filename)

    const buffer = Buffer.from(arrayBuffer)
    fs.writeFileSync(filePath, buffer)

    const stats = fs.statSync(filePath)
    logger.info(`[Audio] Saved audio: ${filename} (${Math.round(stats.size / 1024)}KB)`)

    return filePath
  }

  /**
   * Copy a recording that failed to transcribe into the retained folder so the
   * user can still recover it after the temp file is cleaned up.
   * Returns the retained path, or null if it could not be kept.
   */
  retainFailedAudio(filePath: string): string | null {
    try {
      if (!fs.existsSync(filePath)) return null
      fs.mkdirSync(this.failedDir, { recursive: true })
      const extension = path.extname(filePath) || '.webm'
      const target = path.join(this.failedDir, `failed_${Date.now()}${extension}`)
      fs.copyFileSync(filePath, target)
      logger.info(`[Audio] Retained failed audio: ${path.basename(target)}`)
      return target
    } catch (err: any) {
      logger.warn(`[Audio] Failed to retain audio: ${err.message}`)
      return null
    }
  }

  /** True when the path is inside one of the folders this service manages. */
  isManagedPath(filePath: string): boolean {
    try {
      const resolved = path.resolve(filePath)
      return [this.tempDir, this.failedDir].some((dir) => {
        const base = path.resolve(dir)
        return resolved === base || resolved.startsWith(base + path.sep)
      })
    } catch {
      return false
    }
  }

  /**
   * Delete a temporary or retained audio file.
   */
  deleteAudioFile(filePath: string): void {
    try {
      if (!this.isManagedPath(filePath)) {
        logger.warn(`[Audio] Refusing to delete file outside managed folders: ${filePath}`)
        return
      }
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath)
        logger.info(`[Audio] Deleted audio file: ${path.basename(filePath)}`)
      }
    } catch (err: any) {
      logger.warn(`[Audio] Failed to delete file: ${err.message}`)
    }
  }

  /**
   * Clean up old temp files (1 hour) and retained failed recordings (7 days).
   */
  cleanup(): void {
    this.cleanupDir(this.tempDir, AudioRecordingService.TEMP_RETENTION_MS)
    this.cleanupDir(this.failedDir, AudioRecordingService.FAILED_RETENTION_MS)
  }

  private cleanupDir(dir: string, maxAgeMs: number): void {
    try {
      if (!fs.existsSync(dir)) return
      const cutoff = Date.now() - maxAgeMs
      for (const file of fs.readdirSync(dir)) {
        const filePath = path.join(dir, file)
        const stat = fs.statSync(filePath)
        if (stat.isFile() && stat.mtimeMs < cutoff) {
          fs.unlinkSync(filePath)
          logger.info(`[Audio] Cleaned up old file: ${file}`)
        }
      }
    } catch (err: any) {
      logger.warn(`[Audio] Cleanup error in ${dir}: ${err.message}`)
    }
  }
}
