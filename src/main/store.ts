import Store from 'electron-store'
import { DEFAULT_SETTINGS } from '../shared/types'
import type { AppSettings } from '../shared/types'

let storeInstance: Store<AppSettings> | null = null

export function getSettingsStore(): Store<AppSettings> {
  if (!storeInstance) {
    storeInstance = new Store<AppSettings>({
      // Renamed from "voxscribe-settings" for the BhaScribe rebrand.
      // Existing data is migrated in main/index.ts (migrateUserData).
      name: 'bhascribe-settings',
      defaults: DEFAULT_SETTINGS
    })
  }
  return storeInstance
}
