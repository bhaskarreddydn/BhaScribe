// Renderer-side audio analysis and speech extraction.
//
// The live level meter is only an estimate. After recording we decode the
// actual blob, measure real signal energy and cut away silence. Whisper
// hallucinates ("Thank you", "Oh", random languages) when it is fed silence,
// so the most reliable fix is to simply not send silence to it.

export interface AudioAnalysis {
  peak: number
  rms: number
  /** Milliseconds of audio at speech-level energy. */
  speechMs: number
  /** Longest continuous stretch of speech-level audio (clicks are short). */
  longestSpeechRunMs: number
  durationMs: number
  /** Where the kept speech starts/ends, in milliseconds. */
  speechStartMs: number
  speechEndMs: number
}

export interface SpeechExtraction {
  /** Mono 16-bit PCM WAV containing the speech region, or null if silent. */
  wav: ArrayBuffer | null
  analysis: AudioAnalysis
}

const FRAME_MS = 20
// ~ -38 dBFS. Sensitive enough for a mic across the desk; the transcript
// filters (confidence, content, language) handle any noise that gets through.
const SPEECH_RMS_THRESHOLD = 0.012
// At least this much speech-level audio is required to consider it speech.
export const MIN_SPEECH_MS = 180
// Speech is sustained; keyboard clicks and pops are not. Require one continuous run.
// Kept low so quiet speech is not discarded (clicks are typically 20-60ms).
export const MIN_SPEECH_RUN_MS = 120
// Lower threshold used only for trimming silence around real speech.
const TRIM_RMS_THRESHOLD = 0.004
const PADDING_MS = 250
const DECODE_SAMPLE_RATE = 16000

function createContext(): AudioContext {
  const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext
  try {
    // Force 16 kHz mono-friendly PCM: smaller payload, ideal for Whisper.
    return new AudioCtx({ sampleRate: DECODE_SAMPLE_RATE })
  } catch {
    return new AudioCtx()
  }
}

function encodeWav(samples: Float32Array, sampleRate: number): ArrayBuffer {  const bytesPerSample = 2
  const dataSize = samples.length * bytesPerSample
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i))
  }

  writeString(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeString(8, 'WAVE')
  writeString(12, 'fmt ')
  view.setUint32(16, 16, true) // fmt chunk size
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * bytesPerSample, true) // byte rate
  view.setUint16(32, bytesPerSample, true) // block align
  view.setUint16(34, 16, true) // bits per sample
  writeString(36, 'data')
  view.setUint32(40, dataSize, true)

  let offset = 44
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
    offset += 2
  }

  return buffer
}

/**
 * Condition speech before sending it to Whisper:
 * - first-order high-pass at 80 Hz removes rumble/wind/handling noise
 * - peak normalization lifts quiet recordings to a consistent level
 */
function conditionAudio(samples: Float32Array, sampleRate: number): Float32Array {
  const output = new Float32Array(samples.length)
  const rc = 1 / (2 * Math.PI * 80)
  const dt = 1 / sampleRate
  const alpha = rc / (rc + dt)

  let previousInput = 0
  let previousOutput = 0
  let peak = 0

  for (let i = 0; i < samples.length; i++) {
    const input = samples[i]
    previousOutput = alpha * (previousOutput + input - previousInput)
    previousInput = input
    output[i] = previousOutput
    const abs = Math.abs(previousOutput)
    if (abs > peak) peak = abs
  }

  if (peak > 0) {
    const gain = Math.min(4, 0.9 / peak)
    for (let i = 0; i < output.length; i++) output[i] *= gain
  }

  return output
}

export async function extractSpeech(arrayBuffer: ArrayBuffer): Promise<SpeechExtraction | null> {
  const context = createContext()
  try {
    // decodeAudioData detaches the buffer it receives, so decode a copy.
    const audioBuffer = await context.decodeAudioData(arrayBuffer.slice(0))
    const data = audioBuffer.getChannelData(0)
    const sampleRate = audioBuffer.sampleRate
    const frameSize = Math.max(1, Math.round(sampleRate * (FRAME_MS / 1000)))
    const frameCount = Math.ceil(data.length / frameSize)
    const frameRms = new Float32Array(frameCount)

    let peak = 0
    let totalSquares = 0

    for (let f = 0; f < frameCount; f++) {
      const start = f * frameSize
      const end = Math.min(data.length, start + frameSize)
      let sum = 0
      for (let i = start; i < end; i++) {
        const v = data[i]
        sum += v * v
        const abs = Math.abs(v)
        if (abs > peak) peak = abs
      }
      frameRms[f] = Math.sqrt(sum / Math.max(1, end - start))
      totalSquares += sum
    }

    const speechFrames = Array.from(frameRms).filter((r) => r > SPEECH_RMS_THRESHOLD).length
    const durationMs = (data.length / sampleRate) * 1000

    // Longest continuous run of speech-level frames.
    let currentRun = 0
    let longestRun = 0
    for (let f = 0; f < frameCount; f++) {
      if (frameRms[f] > SPEECH_RMS_THRESHOLD) {
        currentRun++
        if (currentRun > longestRun) longestRun = currentRun
      } else {
        currentRun = 0
      }
    }

    // Trim to the first/last frame that has any signal, with padding.
    let first = 0
    while (first < frameCount && frameRms[first] <= TRIM_RMS_THRESHOLD) first++
    let last = frameCount - 1
    while (last >= first && frameRms[last] <= TRIM_RMS_THRESHOLD) last--

    const padFrames = Math.round(PADDING_MS / FRAME_MS)
    const startFrame = Math.max(0, first - padFrames)
    const endFrame = Math.min(frameCount - 1, last + padFrames)
    const hasRegion = last >= first

    const analysis: AudioAnalysis = {
      peak,
      rms: Math.sqrt(totalSquares / Math.max(1, data.length)),
      speechMs: speechFrames * FRAME_MS,
      longestSpeechRunMs: longestRun * FRAME_MS,
      durationMs,
      speechStartMs: hasRegion ? startFrame * FRAME_MS : 0,
      speechEndMs: hasRegion ? (endFrame + 1) * FRAME_MS : 0
    }

    if (
      !hasRegion ||
      analysis.speechMs < MIN_SPEECH_MS ||
      analysis.longestSpeechRunMs < MIN_SPEECH_RUN_MS
    ) {
      return { wav: null, analysis }
    }

    const startSample = startFrame * frameSize
    const endSample = Math.min(data.length, (endFrame + 1) * frameSize)
    const wav = encodeWav(conditionAudio(data.subarray(startSample, endSample), sampleRate), sampleRate)

    return { wav, analysis }
  } finally {
    context.close()
  }
}
