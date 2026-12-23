import type { BhaScribeAPI } from './index'

declare global {
  interface Window {
    bhaScribeAPI: BhaScribeAPI
  }
}
