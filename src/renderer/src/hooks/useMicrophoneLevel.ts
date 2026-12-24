import { useEffect, useRef, useState } from 'react'

export type MicStatus = 'ok' | 'missing' | 'denied' | 'error'

/**
 * Watches the microphone level while active.
 *
 * Uses time-domain RMS (actual signal energy) instead of an average of
 * frequency bins, which is far less likely to spike on background noise.
 * Also reports whether a microphone device is actually available, so the UI
 * can tell "no mic connected" apart from "mic connected but silent".
 */
export function useMicrophoneLevel(
  isActive: boolean,
  deviceId?: string
): { level: number; micStatus: MicStatus } {
  const [level, setLevel] = useState(0)
  const [micStatus, setMicStatus] = useState<MicStatus>('ok')
  const animFrameRef = useRef<number | null>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null)
  const contextRef = useRef<AudioContext | null>(null)
  const streamRef = useRef<MediaStream | null>(null)

  useEffect(() => {
    if (!isActive) {
      setLevel(0)
      setMicStatus('ok')
      return
    }

    let cancelled = false

    async function setup() {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: deviceId && deviceId !== 'default' ? { deviceId: { exact: deviceId } } : true
        })
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop())
          return
        }

        streamRef.current = stream
        setMicStatus('ok')

        // The device can disappear while listening (unplugged, disabled).
        const track = stream.getAudioTracks()[0]
        if (track) {
          track.onended = () => {
            if (!cancelled) {
              setLevel(0)
              setMicStatus('missing')
            }
          }
        }

        const context = new AudioContext()
        contextRef.current = context
        const analyser = context.createAnalyser()
        analyser.fftSize = 512
        analyser.smoothingTimeConstant = 0.2
        analyserRef.current = analyser

        const source = context.createMediaStreamSource(stream)
        source.connect(analyser)
        sourceRef.current = source

        const dataArray = new Uint8Array(analyser.fftSize)

        const tick = () => {
          if (cancelled) return
          analyser.getByteTimeDomainData(dataArray)

          // Root-mean-square of the waveform: real signal energy.
          let sumSquares = 0
          for (let i = 0; i < dataArray.length; i++) {
            const v = (dataArray[i] - 128) / 128
            sumSquares += v * v
          }
          const rms = Math.sqrt(sumSquares / dataArray.length)
          setLevel(Math.min(100, rms * 300))

          animFrameRef.current = requestAnimationFrame(tick)
        }

        animFrameRef.current = requestAnimationFrame(tick)
      } catch (err: any) {
        if (cancelled) return
        setLevel(0)
        const name = err?.name || ''
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
          setMicStatus('denied')
        } else if (
          name === 'NotFoundError' ||
          name === 'DevicesNotFoundError' ||
          name === 'OverconstrainedError'
        ) {
          setMicStatus('missing')
        } else {
          setMicStatus('error')
        }
      }
    }

    setup()

    return () => {
      cancelled = true
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current)
      sourceRef.current?.disconnect()
      contextRef.current?.close()
      streamRef.current?.getTracks().forEach((t) => {
        t.onended = null
        t.stop()
      })
      setLevel(0)
      setMicStatus('ok')
    }
  }, [isActive, deviceId])

  return { level, micStatus }
}
