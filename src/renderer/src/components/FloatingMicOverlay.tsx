import React, { useEffect, useCallback, useState } from 'react'
import { useRecordingStore } from '../store/recordingStore'
import { useAudioRecorder } from '../hooks/useAudioRecorder'
import { useMicrophoneLevel } from '../hooks/useMicrophoneLevel'
import { useSettingsStore } from '../store/settingsStore'
import { extractSpeech } from '../lib/audioAnalysis'


const STATE_CONFIG = {
  idle: { label: 'Ready', color: '#7c6ff7', bg: 'rgba(124, 111, 247, 0.1)' },
  listening: { label: 'Listening...', color: '#f74f6e', bg: 'rgba(247, 79, 110, 0.15)' },
  processing: { label: 'Processing...', color: '#f5a623', bg: 'rgba(245, 166, 35, 0.12)' },
  inserting: { label: 'Inserting...', color: '#4cd964', bg: 'rgba(76, 217, 100, 0.12)' },
  error: { label: 'Error', color: '#ff3b30', bg: 'rgba(255, 59, 48, 0.12)' }
}

export function FloatingMicOverlay() {
  const { recordingState, setRecordingState, setLastError, lastError } = useRecordingStore()
  const { startRecording, stopRecording, cancelRecording } = useAudioRecorder()
  const { settings, loadSettings } = useSettingsStore()
  const isListening = recordingState === 'listening'
  const { level, micStatus } = useMicrophoneLevel(isListening, settings.microphoneDeviceId)
  const [visible, setVisible] = useState(true)
  const [isHovered, setIsHovered] = useState(false)
  const [noSignal, setNoSignal] = useState(false)
  const hasAudioInputRef = React.useRef(false)
  const speechFramesRef = React.useRef(0)
  const leaveTimeoutRef = React.useRef<NodeJS.Timeout | null>(null)

  const config = STATE_CONFIG[recordingState]
  const isIdle = recordingState === 'idle'
  const isProcessing = recordingState === 'processing'
  const isInserting = recordingState === 'inserting'
  const isError = recordingState === 'error'

  // While listening, warn if the mic delivers no signal at all.
  const lastLoudAtRef = React.useRef(0)

  // A missing/denied microphone is an error, not "no audio".
  const micError =
    isListening && micStatus !== 'ok'
      ? micStatus === 'denied'
        ? 'Microphone access denied. Please allow microphone access.'
        : micStatus === 'missing'
          ? 'No microphone detected. Please connect a microphone.'
          : 'Microphone unavailable. Check your microphone.'
      : null

  useEffect(() => {
    if (recordingState !== 'listening' || micStatus !== 'ok') {
      setNoSignal(false)
      return
    }
    if (level > 2.5) {
      lastLoudAtRef.current = Date.now()
    }
  }, [level, recordingState, micStatus])

  // Check on a timer instead of resetting on every tiny level change: in a
  // quiet room the level fluctuates constantly and would postpone the warning
  // forever.
  useEffect(() => {
    if (recordingState !== 'listening' || micStatus !== 'ok') return
    lastLoudAtRef.current = Date.now()
    const timer = setInterval(() => {
      setNoSignal(Date.now() - lastLoudAtRef.current > 2000)
    }, 250)
    return () => clearInterval(timer)
  }, [recordingState, micStatus])

  // Amber when recording but hearing nothing; red for a missing microphone.
  const visual = micError
    ? STATE_CONFIG.error
    : isListening && noSignal
      ? { color: '#f5a623', bg: 'rgba(245, 166, 35, 0.12)' }
      : config

  const size = isIdle ? 8 : 44

  useEffect(() => {
    loadSettings()
    
    const unsub = window.bhaScribeAPI.onSettingsChanged(() => {
      loadSettings()
    })

    return () => {
      unsub()
      if (leaveTimeoutRef.current) {
        clearTimeout(leaveTimeoutRef.current)
      }
    }
  }, [])

  // Force click-through and close hovers if interactable option is turned off
  useEffect(() => {
    if (!settings.overlayInteractable) {
      setIsHovered(false)
      window.bhaScribeAPI.setIgnoreMouseEvents(true)
      if (leaveTimeoutRef.current) {
        clearTimeout(leaveTimeoutRef.current)
        leaveTimeoutRef.current = null
      }
    }
  }, [settings.overlayInteractable])

  // Reset audio input tracker on state transition to listening
  useEffect(() => {
    if (recordingState === 'listening') {
      hasAudioInputRef.current = false
      speechFramesRef.current = 0
    }
  }, [recordingState])

  // Track whether a human actually spoke while listening. A single noisy
  // frame is not enough: we need several frames of sustained signal.
  useEffect(() => {
    if (recordingState !== 'listening') return
    if (level > 4) {
      speechFramesRef.current += 1
      if (speechFramesRef.current >= 3) {
        hasAudioInputRef.current = true
      }
    }
  }, [level, recordingState])

  const showStatusMessage = isError || !!micError
  const statusMessage = micError || lastError || 'Microphone error. Check settings.'

  // Hover handlers
  const handleMouseEnter = () => {
    if (settings.overlayInteractable) {
      if (leaveTimeoutRef.current) {
        clearTimeout(leaveTimeoutRef.current)
        leaveTimeoutRef.current = null
      }
      setIsHovered(true)
      window.bhaScribeAPI.setIgnoreMouseEvents(false)
    }
  }

  const handleMouseLeave = () => {
    if (settings.overlayInteractable) {
      if (leaveTimeoutRef.current) {
        clearTimeout(leaveTimeoutRef.current)
      }
      leaveTimeoutRef.current = setTimeout(() => {
        setIsHovered(false)
        window.bhaScribeAPI.setIgnoreMouseEvents(true)
        leaveTimeoutRef.current = null
      }, 300)
    }
  }

  // Interactive menu actions
  const handleStartRecording = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (leaveTimeoutRef.current) {
      clearTimeout(leaveTimeoutRef.current)
      leaveTimeoutRef.current = null
    }
    setIsHovered(false)
    window.bhaScribeAPI.setIgnoreMouseEvents(true)
    await window.bhaScribeAPI.startRecordingFromOverlay()
  }

  const handleDoneRecording = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (leaveTimeoutRef.current) {
      clearTimeout(leaveTimeoutRef.current)
      leaveTimeoutRef.current = null
    }
    setIsHovered(false)
    window.bhaScribeAPI.setIgnoreMouseEvents(true)
    await window.bhaScribeAPI.stopRecordingFromOverlay()
  }

  const handleCancelRecording = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (leaveTimeoutRef.current) {
      clearTimeout(leaveTimeoutRef.current)
      leaveTimeoutRef.current = null
    }
    setIsHovered(false)
    window.bhaScribeAPI.setIgnoreMouseEvents(true)
    cancelRecording()
    await window.bhaScribeAPI.cancelRecordingFromOverlay()
    setRecordingState('idle')
  }

  // Listen for IPC events from main process
  useEffect(() => {
    const unsubShow = window.bhaScribeAPI.onOverlayShow(() => setVisible(true))
    const unsubHide = window.bhaScribeAPI.onOverlayHide(() => {
      setTimeout(() => setVisible(false), 350)
    })

    const unsubRecording = window.bhaScribeAPI.onRecordingStateChange(async (state) => {
      if (state === 'listening') {
        hasAudioInputRef.current = false
        setRecordingState('listening')
        await startRecording()
      }
    })

    const unsubStop = window.bhaScribeAPI.onStopRecording(async () => {
      setRecordingState('processing')
      const result = await stopRecording()

      if (!result) {
        setRecordingState('idle')
        return
      }

      try {
        const arrayBuffer = await result.blob.arrayBuffer()

        // Decide from the actual recorded audio whether a human spoke, and
        // trim silence so Whisper has nothing to hallucinate on.
        // Falls back to the live level meter if decoding fails.
        let isSilent = !hasAudioInputRef.current
        let audioToSend = arrayBuffer
        let formatToSend = result.format
        let audioStats: { rms: number; peak: number; speechMs: number; longestRunMs: number; durationMs: number } | undefined

        try {
          const extraction = await extractSpeech(arrayBuffer)
          if (extraction) {
            isSilent = extraction.wav === null
            audioStats = {
              rms: extraction.analysis.rms,
              peak: extraction.analysis.peak,
              speechMs: extraction.analysis.speechMs,
              longestRunMs: extraction.analysis.longestSpeechRunMs,
              durationMs: extraction.analysis.durationMs
            }
            if (extraction.wav) {
              audioToSend = extraction.wav
              formatToSend = 'wav'
            }

            // The mic captured essentially no signal: tell the user instead of
            // silently doing nothing.
            if (
              isSilent &&
              extraction.analysis.durationMs > 1000 &&
              extraction.analysis.peak < 0.08 &&
              extraction.analysis.rms < 0.008
            ) {
              setLastError(
                micStatus === 'missing'
                  ? 'No microphone detected. Please connect a microphone.'
                  : micStatus === 'denied'
                    ? 'Microphone access denied. Please allow microphone access.'
                    : 'No audio was captured. Check your microphone and try again.'
              )
              setRecordingState('error')
              setTimeout(() => setRecordingState('idle'), 8000)
              return
            }
          }
        } catch (err) {
          console.warn('[Overlay] Audio analysis failed, using live level:', err)
        }

        const transcriptionResult = await window.bhaScribeAPI.transcribeAudio(
          audioToSend,
          formatToSend,
          isSilent,
          result.durationMs,
          audioStats
        )

        if (transcriptionResult.success) {
          // Nothing meaningful was said - return to idle without any message.
          if (transcriptionResult.skipped) {
            setRecordingState('idle')
            return
          }
          setRecordingState('inserting')
          setTimeout(() => setRecordingState('idle'), 800)
        } else {
          setLastError(transcriptionResult.error || 'Transcription failed')
          setRecordingState('error')
          // Keep the error visible long enough to read (rate limits etc.).
          setTimeout(() => setRecordingState('idle'), 8000)
        }
      } catch (err: any) {
        setLastError(err.message)
        setRecordingState('error')
        setTimeout(() => setRecordingState('idle'), 8000)
      }
    })

    return () => {
      unsubShow()
      unsubHide()
      unsubRecording()
      unsubStop()
    }
  }, [setRecordingState, setLastError])

  if (!visible) return null

  return (
    <div
      className="fixed inset-0 flex flex-col items-center justify-center animate-fade-in"
      style={{
        fontFamily: "'Inter', sans-serif",
        WebkitFontSmoothing: 'antialiased',
        pointerEvents: 'none',
        gap: '12px'
      }}
    >
      {/* Tooltip / Popup Message */}
      {showStatusMessage && (
        <div
          className="glass animate-slide-up"
          style={{
            padding: '8px 16px',
            borderRadius: '20px',
            fontSize: '13px',
            fontWeight: 500,
            color: '#ff4d4d',
            border: '1px solid rgba(255, 77, 77, 0.3)',
            background: 'rgba(28, 28, 40, 0.95)',
            boxShadow: '0 4px 16px rgba(255, 77, 77, 0.25), 0 0 12px rgba(255, 77, 77, 0.1)',
            textAlign: 'center',
            maxWidth: '340px',
            whiteSpace: 'normal',
            wordBreak: 'break-word',
            zIndex: 10,
            pointerEvents: 'none',
            display: 'flex',
            alignItems: 'center',
            gap: '8px'
          }}
        >
          <span style={{ fontSize: '14px' }}>⚠️</span>
          <span>{statusMessage}</span>
        </div>
      )}

      {/* Interactive Wrapper */}
      <div
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        style={{
          position: 'relative',
          width: '56px',
          height: '56px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          pointerEvents: settings.overlayInteractable ? 'auto' : 'none',
          cursor: settings.overlayInteractable ? 'pointer' : 'default',
        }}
      >
        {/* Circle / Dot Widget Container */}
        <div
          style={{
            width: size,
            height: size,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            position: 'relative',
            pointerEvents: 'none',
            transform: 'translateZ(0)',
            backfaceVisibility: 'hidden'
          }}
        >
          {/* Hover Popup Menu */}
          {settings.overlayInteractable && isHovered && (isIdle || isListening) && (
            <div
              style={{
                position: 'absolute',
                bottom: '100%',
                paddingBottom: '4px',
                pointerEvents: 'auto',
                zIndex: 100
              }}
            >
              <div
                className="glass animate-slide-up"
                style={{
                  padding: '6px',
                  borderRadius: '12px',
                  border: '1px solid rgba(255, 255, 255, 0.08)',
                  background: 'rgba(15, 15, 20, 0.92)',
                  backdropFilter: 'blur(12px)',
                  boxShadow: '0 8px 32px rgba(0, 0, 0, 0.5), 0 0 1px rgba(255, 255, 255, 0.1)',
                  display: 'flex',
                  gap: '6px',
                  whiteSpace: 'nowrap'
                }}
              >
                {isIdle && (
                  <button
                    onClick={handleStartRecording}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      padding: '6px 12px',
                      borderRadius: '8px',
                      border: 'none',
                      background: '#7c6ff7',
                      color: '#ffffff',
                      fontSize: '12px',
                      fontWeight: 600,
                      cursor: 'pointer',
                      transition: 'transform 0.15s ease, background 0.15s ease'
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = '#6b5ce6'
                      e.currentTarget.style.transform = 'scale(1.03)'
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = '#7c6ff7'
                      e.currentTarget.style.transform = 'scale(1)'
                    }}
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                      <polygon points="5 3 19 12 5 21 5 3" fill="currentColor"/>
                    </svg>
                    Start Recording
                  </button>
                )}

                {isListening && (
                  <>
                    <button
                      onClick={handleDoneRecording}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        padding: '6px 12px',
                        borderRadius: '8px',
                        border: 'none',
                        background: '#4cd964',
                        color: '#ffffff',
                        fontSize: '12px',
                        fontWeight: 600,
                        cursor: 'pointer',
                        transition: 'transform 0.15s ease, background 0.15s ease'
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.background = '#3dbd53'
                        e.currentTarget.style.transform = 'scale(1.03)'
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.background = '#4cd964'
                        e.currentTarget.style.transform = 'scale(1)'
                      }}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                      Done
                    </button>
                    <button
                      onClick={handleCancelRecording}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        padding: '6px 12px',
                        borderRadius: '8px',
                        border: 'none',
                        background: '#ff3b30',
                        color: '#ffffff',
                        fontSize: '12px',
                        fontWeight: 600,
                        cursor: 'pointer',
                        transition: 'transform 0.15s ease, background 0.15s ease'
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.background = '#e03026'
                        e.currentTarget.style.transform = 'scale(1.03)'
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.background = '#ff3b30'
                        e.currentTarget.style.transform = 'scale(1)'
                      }}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                        <line x1="18" y1="6" x2="6" y2="18"></line>
                        <line x1="6" y1="6" x2="18" y2="18"></line>
                      </svg>
                      Cancel
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
          {/* Idle Dot */}
          {isIdle && (
            <>
              <style>{`
                @keyframes idle-pulse {
                  0%, 100% {
                    transform: scale(1);
                    opacity: 0.5;
                  }
                  50% {
                    transform: scale(1.3);
                    opacity: 0.9;
                  }
                }
              `}</style>
              <div
                style={{
                  width: '8px',
                  height: '8px',
                  borderRadius: '50%',
                  background: '#7c6ff7',
                  boxShadow: '0 0 8px rgba(124, 111, 247, 0.6)',
                  animation: 'idle-pulse 2.5s ease-in-out infinite',
                  pointerEvents: 'none'
                }}
              />
            </>
          )}

          {/* Pulsing Background Circle for active states */}
          {!isIdle && (
            <div
              style={{
                position: 'absolute',
                width: '100%',
                height: '100%',
                borderRadius: '50%',
                background: visual.bg,
                border: `2px solid ${visual.color}`,
                boxShadow: `0 4px 12px rgba(0,0,0,0.3), 0 0 8px ${visual.color}25`,
                pointerEvents: 'none',
                zIndex: 0
              }}
            />
          )}

          {/* Ripple rings pulsing outwards behind/around the circle */}
          {isListening && (
            <>
              <style>{`
                @keyframes ripple-pulse {
                  0% {
                    transform: scale(1);
                    opacity: 0.5;
                  }
                  100% {
                    transform: scale(1.4);
                    opacity: 0;
                  }
                }
              `}</style>
              <div
                style={{
                  position: 'absolute',
                  width: '100%',
                  height: '100%',
                  borderRadius: '50%',
                  border: `2px solid ${visual.color}`,
                  animation: 'ripple-pulse 1.8s cubic-bezier(0.215, 0.610, 0.355, 1) infinite',
                  pointerEvents: 'none',
                  opacity: 0,
                  zIndex: 1
                }}
              />
              <div
                style={{
                  position: 'absolute',
                  width: '100%',
                  height: '100%',
                  borderRadius: '50%',
                  border: `2px solid ${visual.color}`,
                  animation: 'ripple-pulse 1.8s cubic-bezier(0.215, 0.610, 0.355, 1) infinite',
                  animationDelay: '0.6s',
                  pointerEvents: 'none',
                  opacity: 0,
                  zIndex: 1
                }}
              />
            </>
          )}

          {/* Static Inner Icons in Foreground */}
          <div style={{
            position: 'relative',
            zIndex: 2,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            transform: 'translateZ(0)',
            backfaceVisibility: 'hidden'
          }}>
            {isListening && <MicIcon color={visual.color} isActive={true} />}
            {isProcessing && <ProcessingSpinner color={visual.color} />}
            {isInserting && <CheckIcon color={visual.color} />}
            {isError && <ErrorIcon />}
          </div>
        </div>
      </div>

      {isListening && noSignal && micStatus === 'ok' && (
        <div
          className="animate-fade-in"
          style={{
            fontSize: 11,
            fontWeight: 600,
            color: '#f5a623',
            background: 'rgba(15, 15, 20, 0.88)',
            padding: '3px 10px',
            borderRadius: 10,
            border: '1px solid rgba(245, 166, 35, 0.25)',
            pointerEvents: 'none'
          }}
        >
          No audio detected - move closer or check your mic
        </div>
      )}
    </div>
  )
}

function MicIcon({ color, isActive }: { color: string; isActive: boolean }) {
  return (
    <svg width="30" height="30" viewBox="0 0 30 30" fill="none" style={{ shapeRendering: 'geometricPrecision', transform: 'translateZ(0)' }}>
      <rect x="11" y="3" width="8" height="14" rx="4" fill={color} opacity={isActive ? 1 : 0.7} />
      <path
        d="M6 15c0 5 4 9 9 9s9-4 9-9"
        stroke={color}
        strokeWidth="2.5"
        strokeLinecap="round"
        opacity={isActive ? 1 : 0.7}
      />
      <line x1="15" y1="24" x2="15" y2="28" stroke={color} strokeWidth="2.5" strokeLinecap="round" opacity={isActive ? 1 : 0.7} />
      <line x1="9" y1="28" x2="21" y2="28" stroke={color} strokeWidth="2.5" strokeLinecap="round" opacity={isActive ? 1 : 0.7} />
    </svg>
  )
}

function ProcessingSpinner({ color }: { color: string }) {
  return (
    <svg width="30" height="30" viewBox="0 0 30 30" fill="none" style={{ shapeRendering: 'geometricPrecision', transform: 'translateZ(0)' }}>
      <circle cx="15" cy="15" r="10" stroke={color} strokeWidth="2.5" strokeOpacity="0.25" />
      <path
        d="M15 5a10 10 0 0 1 10 10"
        stroke={color}
        strokeWidth="2.5"
        strokeLinecap="round"
        style={{ animation: 'spin 0.8s linear infinite', transformOrigin: '15px 15px' }}
      />
      <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
    </svg>
  )
}

// Success checkmark icon (30x30)
function CheckIcon({ color }: { color: string }) {
  return (
    <svg width="30" height="30" viewBox="0 0 30 30" fill="none" style={{ shapeRendering: 'geometricPrecision', transform: 'translateZ(0)' }}>
      <polyline points="7 15 12 20 23 9" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// Error warning icon (30x30)
function ErrorIcon() {
  return (
    <svg width="30" height="30" viewBox="0 0 30 30" fill="none" style={{ shapeRendering: 'geometricPrecision', transform: 'translateZ(0)' }}>
      <circle cx="15" cy="15" r="10" stroke="#ff3b30" strokeWidth="2.5" />
      <line x1="15" y1="9" x2="15" y2="17" stroke="#ff3b30" strokeWidth="2.5" strokeLinecap="round" />
      <circle cx="15" cy="21" r="1.5" fill="#ff3b30" />
    </svg>
  )
}

