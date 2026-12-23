import type { BhascribeAPI } from './index'

declare global {
  interface Window {
    bhascribeAPI: BhascribeAPI
  }
}
