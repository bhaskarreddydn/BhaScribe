import initSqlJs, { Database } from 'sql.js'
import { app, dialog } from 'electron'
import fs from 'fs'
import path from 'path'
import { logger } from '../logger'
import type { DictationEntry, Snippet, WritingStyle } from '../../shared/types'

export class DatabaseService {
  private db!: Database
  private dbPath!: string
  private static instance: DatabaseService
  private initialized = false

  private constructor() {}

  static getInstance(): DatabaseService {
    if (!DatabaseService.instance) {
      DatabaseService.instance = new DatabaseService()
    }
    return DatabaseService.instance
  }

  async initialize(): Promise<void> {
    if (this.initialized) return

    this.dbPath = path.join(app.getPath('userData'), 'bhascribe.db')
    logger.info(`[DB] Initializing database at: ${this.dbPath}`)

    // Find the sql.js WASM file
    const wasmPath = path.join(
      path.dirname(require.resolve('sql.js')),
      '..',
      'dist',
      'sql-wasm.wasm'
    )

    const SQL = await initSqlJs({
      locateFile: () => wasmPath
    })

    // Load existing DB or create new
    let loadedSuccessfully = false
    if (fs.existsSync(this.dbPath)) {
      try {
        const fileBuffer = fs.readFileSync(this.dbPath)
        this.db = new SQL.Database(fileBuffer)
        // Execute a quick validation query to check database integrity.
        // If the database is corrupted (e.g. filled with null bytes), this will throw.
        this.db.run('PRAGMA user_version;')
        logger.info('[DB] Loaded and verified existing database')
        loadedSuccessfully = true
      } catch (err: any) {
        logger.error(`[DB] Database verification failed (file is likely corrupted): ${err.message}`)
      }
    }

    if (!loadedSuccessfully) {
      if (fs.existsSync(this.dbPath)) {
        dialog.showMessageBoxSync({
          type: 'warning',
          title: 'Database Corrupted',
          message: 'It looks like your local database is corrupted.',
          detail: 'BhaScribe will reset it and start with a fresh database so you can continue recording. Your corrupted database has been saved as bhascribe.db.corrupted.',
          buttons: ['OK']
        })

        try {
          const corruptedPath = this.dbPath + '.corrupted'
          if (fs.existsSync(corruptedPath)) {
            fs.unlinkSync(corruptedPath)
          }
          fs.renameSync(this.dbPath, corruptedPath)
          logger.info(`[DB] Renamed corrupted database to ${corruptedPath}`)
        } catch (renameErr: any) {
          logger.error(`[DB] Failed to rename corrupted database: ${renameErr.message}`)
        }
      }
      this.db = new SQL.Database()
      logger.info('[DB] Initialized fresh database')
    }

    try {
      this.migrate()
    } catch (err: any) {
      logger.error(`[DB] Migration failed: ${err.message}. Force resetting database to avoid stuck state.`)
      // Fallback: if migration fails on what we thought was a loaded DB, force reset it
      this.db = new SQL.Database()
      this.migrate()
    }

    this.initialized = true
    logger.info('[DB] Database ready')
  }

  private save(): void {
    const data = this.db.export()
    const buffer = Buffer.from(data)
    const tempPath = this.dbPath + '.tmp'
    fs.writeFileSync(tempPath, buffer)
    fs.renameSync(tempPath, this.dbPath)
  }

  private migrate(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS dictation_history (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp        DATETIME DEFAULT CURRENT_TIMESTAMP,
        duration_ms      INTEGER  DEFAULT 0,
        original_transcript TEXT NOT NULL,
        cleaned_transcript  TEXT,
        language_detected   TEXT,
        writing_style       TEXT,
        word_count          INTEGER DEFAULT 0,
        app_name            TEXT
      );

      CREATE TABLE IF NOT EXISTS snippets (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        trigger     TEXT NOT NULL UNIQUE,
        expansion   TEXT NOT NULL,
        created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS vocabulary (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        term       TEXT NOT NULL UNIQUE,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_history_timestamp
        ON dictation_history(timestamp DESC);
    `)

    // Columns added after the first release. ALTER TABLE keeps existing history.
    this.ensureColumn('dictation_history', 'status', "TEXT DEFAULT 'success'")
    this.ensureColumn('dictation_history', 'error_message', 'TEXT')
    this.ensureColumn('dictation_history', 'audio_path', 'TEXT')

    this.save()
    logger.info('[DB] Migrations complete')
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const stmt = this.db.prepare(`PRAGMA table_info(${table})`)
    const columns: string[] = []
    while (stmt.step()) {
      columns.push((stmt.getAsObject() as any).name as string)
    }
    stmt.free()
    if (!columns.includes(column)) {
      this.db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
      logger.info(`[DB] Added column ${table}.${column}`)
    }
  }

  // ─── Dictation History ───────────────────────────────────────────────────────

  insertHistory(entry: {
    durationMs: number
    originalTranscript: string
    cleanedTranscript?: string
    languageDetected?: string
    writingStyle?: WritingStyle
    wordCount?: number
    appName?: string
    status?: 'success' | 'error'
    errorMessage?: string
    audioPath?: string
  }): number {
    const wordCount = entry.wordCount ?? entry.originalTranscript.split(' ').filter(Boolean).length
    this.db.run(
      `INSERT INTO dictation_history
        (duration_ms, original_transcript, cleaned_transcript, language_detected, writing_style, word_count, app_name, status, error_message, audio_path)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.durationMs,
        entry.originalTranscript,
        entry.cleanedTranscript ?? null,
        entry.languageDetected ?? null,
        entry.writingStyle ?? null,
        wordCount,
        entry.appName ?? null,
        entry.status ?? 'success',
        entry.errorMessage ?? null,
        entry.audioPath ?? null
      ]
    )
    const idResult = this.db.exec('SELECT last_insert_rowid() AS id')
    this.save()
    return (idResult[0]?.values?.[0]?.[0] as number) ?? 0
  }

  /** Retained audio path for a history entry, if any. */
  getAudioPath(id: number): string | null {
    const stmt = this.db.prepare('SELECT audio_path FROM dictation_history WHERE id = ?')
    stmt.bind([id])
    let audioPath: string | null = null
    if (stmt.step()) {
      audioPath = ((stmt.getAsObject() as any).audio_path as string) || null
    }
    stmt.free()
    return audioPath
  }

  /** All retained audio paths, used when clearing history. */
  getAllAudioPaths(): string[] {
    const stmt = this.db.prepare('SELECT audio_path FROM dictation_history WHERE audio_path IS NOT NULL')
    const paths: string[] = []
    while (stmt.step()) {
      const value = (stmt.getAsObject() as any).audio_path as string
      if (value) paths.push(value)
    }
    stmt.free()
    return paths
  }

  getHistory(query?: string, limit = 100): DictationEntry[] {
    let stmt
    if (query) {
      stmt = this.db.prepare(
        `SELECT * FROM dictation_history
         WHERE original_transcript LIKE ? OR cleaned_transcript LIKE ?
         ORDER BY timestamp DESC LIMIT ?`
      )
      stmt.bind([`%${query}%`, `%${query}%`, limit])
    } else {
      stmt = this.db.prepare(
        `SELECT * FROM dictation_history ORDER BY timestamp DESC LIMIT ?`
      )
      stmt.bind([limit])
    }

    const rows: DictationEntry[] = []
    while (stmt.step()) {
      const row = stmt.getAsObject()
      rows.push(this.mapHistoryRow(row))
    }
    stmt.free()
    return rows
  }

  deleteHistory(id: number): void {
    this.db.run('DELETE FROM dictation_history WHERE id = ?', [id])
    this.save()
  }

  clearHistory(): void {
    this.db.run('DELETE FROM dictation_history')
    this.save()
  }

  pruneHistory(retentionDays: number): void {
    this.db.run(
      `DELETE FROM dictation_history
       WHERE timestamp < datetime('now', '-' || ? || ' days')`,
      [retentionDays]
    )
    this.save()
  }

  private mapHistoryRow(row: any): DictationEntry {
    return {
      id: row.id as number,
      timestamp: row.timestamp as string,
      durationMs: row.duration_ms as number,
      originalTranscript: row.original_transcript as string,
      cleanedTranscript: row.cleaned_transcript as string | null,
      languageDetected: row.language_detected as string | null,
      writingStyle: row.writing_style as WritingStyle | null,
      wordCount: row.word_count as number,
      appName: row.app_name as string | null,
      status: ((row.status as string) || 'success') as 'success' | 'error',
      errorMessage: (row.error_message as string | null) ?? null,
      audioPath: (row.audio_path as string | null) ?? null
    }
  }

  // ─── Snippets ────────────────────────────────────────────────────────────────

  getSnippets(): Snippet[] {
    const stmt = this.db.prepare('SELECT * FROM snippets ORDER BY trigger ASC')
    const rows: Snippet[] = []
    while (stmt.step()) {
      const row = stmt.getAsObject()
      rows.push({
        id: row.id as number,
        trigger: row.trigger as string,
        expansion: row.expansion as string,
        createdAt: row.created_at as string
      })
    }
    stmt.free()
    return rows
  }

  upsertSnippet(trigger: string, expansion: string): void {
    this.db.run(
      `INSERT INTO snippets (trigger, expansion) VALUES (?, ?)
       ON CONFLICT(trigger) DO UPDATE SET expansion = excluded.expansion`,
      [trigger.toLowerCase().trim(), expansion.trim()]
    )
    this.save()
  }

  deleteSnippet(id: number): void {
    this.db.run('DELETE FROM snippets WHERE id = ?', [id])
    this.save()
  }

  findSnippet(trigger: string): string | null {
    const stmt = this.db.prepare('SELECT expansion FROM snippets WHERE trigger = ?')
    stmt.bind([trigger.toLowerCase().trim()])
    if (stmt.step()) {
      const row = stmt.getAsObject()
      stmt.free()
      return row.expansion as string
    }
    stmt.free()
    return null
  }

  // ─── Vocabulary ──────────────────────────────────────────────────────────────

  getVocabulary(): string[] {
    const stmt = this.db.prepare('SELECT term FROM vocabulary ORDER BY term ASC')
    const terms: string[] = []
    while (stmt.step()) {
      const row = stmt.getAsObject()
      terms.push(row.term as string)
    }
    stmt.free()
    return terms
  }

  addVocabularyTerm(term: string): void {
    this.db.run(
      `INSERT INTO vocabulary (term) VALUES (?)
       ON CONFLICT(term) DO NOTHING`,
      [term.trim()]
    )
    this.save()
  }

  deleteVocabularyTerm(term: string): void {
    this.db.run('DELETE FROM vocabulary WHERE term = ?', [term.trim()])
    this.save()
  }

  close(): void {
    if (this.initialized) {
      this.save()
      this.db.close()
    }
  }
}
