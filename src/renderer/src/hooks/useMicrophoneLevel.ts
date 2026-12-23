import { useEffect, useRef, useState } from 'react'

/**
 * Watches the microphone level while active.
 *
 * Uses time-domain RMS (actual signal energy) instead of an average of
 * frequency bins, which is far less likely to spike on background noise.
 * Returns a 0-100 level.
 */
export function useMicrophoneLevel(isActive: boolean, deviceId?: string): number {
  const [level, setLevel] = useState(0)
  const animFrameRef = useRef<number | null>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null)
  const contextRef = useRef<AudioContext | null>(null)
  const streamRef = useRef<MediaStream | null>(null)

  useEffect(() => {
    if (!isActive) {
      setLevel(0)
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
      } catch {
        setLevel(0)
      }
    }

    setup()

    return () => {
      cancelled = true
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current)
      sourceRef.current?.disconnect()
      contextRef.current?.close()
      streamRef.current?.getTracks().forEach((t) => t.stop())
      setLevel(0)
    }
  }, [isActive, deviceId])

  return level
}
