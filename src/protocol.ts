import type { EditableSettingKey, StatusView } from './types'

export {}

declare module 'orca' {
  interface PluginRequests {
    'status.get': { input: Record<string, never> | undefined; output: StatusView }
    'quota.refresh': { input: { force?: boolean } | undefined; output: StatusView }
    'token.set': { input: { token: string }; output: StatusView }
    'token.clear': { input: Record<string, never> | undefined; output: StatusView }
    'settings.update': { input: { key: EditableSettingKey; value: number | string | boolean }; output: StatusView }
  }
  interface PluginPanelEvents {
    'status.changed': StatusView
  }
}
