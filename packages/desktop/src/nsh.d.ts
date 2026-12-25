/**
 * Ambient TypeScript declarations for `longbridge/nsh` (`nsh`, `nsh/base`, `nsh/desktop`).
 *
 * When running `nsh run` / `nsh package`, NSH generates `.nsh/types/` from the local
 * engine version; these declarations mirror the exact upstream NSH API so `pnpm typecheck`
 * validates every component, signal, menu, and tray binding in CI without requiring
 * the native `nsh` binary to be installed.
 */
declare module 'nsh/jsx-runtime' {
  export namespace JSX {
    type Element = unknown
    interface IntrinsicElements {
      [elemName: string]: Record<string, unknown>
    }
  }
  export function jsx(type: unknown, props: Record<string, unknown>, key?: unknown): unknown
  export function jsxs(type: unknown, props: Record<string, unknown>, key?: unknown): unknown
  export const Fragment: unique symbol
}

declare module 'nsh' {
  export interface Signal<T> {
    (): T
    set(value: T): void
    update(fn: (prev: T) => T): void
  }

  export type Computed<T> = () => T

  export interface StyleProp {
    flex?: number
    flexDirection?: 'row' | 'column'
    alignItems?: 'flex-start' | 'center' | 'flex-end' | 'stretch'
    justifyContent?: 'flex-start' | 'center' | 'flex-end' | 'space-between'
    gap?: number
    padding?: number
    paddingHorizontal?: number
    paddingVertical?: number
    paddingLeft?: number
    paddingRight?: number
    paddingTop?: number
    paddingBottom?: number
    margin?: number
    marginTop?: number
    marginBottom?: number
    marginLeft?: number
    marginRight?: number
    width?: number | string
    minWidth?: number
    maxWidth?: number
    height?: number | string
    minHeight?: number
    maxHeight?: number
    borderRadius?: number
    borderWidth?: number
    borderColor?: string
    backgroundColor?: string
    color?: string
    fontSize?: number
    fontWeight?: 'normal' | 'bold' | '400' | '500' | '600' | '700'
    opacity?: number
  }

  export interface LayoutEvent {
    bounds: { origin: { x: number; y: number }; size: { width: number; height: number } }
  }

  export interface DesktopProps {
    windowDrag?: boolean
  }

  export function signal<T>(initial: T): Signal<T>
  export function computed<T>(fn: () => T): Computed<T>
  export function effect(fn: () => void): void
  export function cleanup(fn: () => void): void
  export function mount(root: () => unknown): void
  export function colorScheme(): 'light' | 'dark'
  export function openUrl(url: string): Promise<{ opened: boolean }>
  export const platform: {
    os: 'macos' | 'windows' | 'linux' | 'ios' | 'android' | 'web'
  }

  export function View(props: {
    style?: StyleProp
    class?: string
    desktop?: DesktopProps
    role?: string
    accessibilityLabel?: string
    onPress?: () => void
    onLayout?: (e: LayoutEvent) => void
    children?: unknown
  }): unknown

  export function Scroll(props: { style?: StyleProp; class?: string; children?: unknown }): unknown

  export function Text(props: { style?: StyleProp; class?: string; children?: unknown }): unknown
}

declare function If(props: { when: boolean; else?: unknown; children?: unknown }): unknown

declare function Each<T>(props: {
  of: readonly T[]
  children: (item: () => T, index: () => number) => unknown
}): unknown

declare module 'nsh/base' {
  import type { StyleProp } from 'nsh'

  export function Button(props: {
    disabled?: boolean
    style?: StyleProp
    class?: string
    onPress?: () => void
    children?: unknown
  }): unknown

  export function Input(props: {
    value?: string
    placeholder?: string
    masked?: boolean
    multiline?: boolean
    style?: StyleProp
    class?: string
    onChange?: (e: { value: string }) => void
    onSubmit?: () => void
  }): unknown
}

declare module 'nsh/desktop' {
  export type MenuItem =
    | { type: 'separator' }
    | {
        role:
          | 'about'
          | 'hide'
          | 'hideOthers'
          | 'showAll'
          | 'quit'
          | 'undo'
          | 'redo'
          | 'cut'
          | 'copy'
          | 'paste'
          | 'selectAll'
          | 'toggleFullScreen'
          | 'minimize'
          | 'zoom'
          | 'close'
        label?: string
      }
    | {
        label: string
        shortcut?: string
        checked?: boolean
        disabled?: boolean
        onSelect?: () => void
        submenu?: MenuItem[]
      }

  export interface WindowHandle {
    set(opts: { title?: string; titleBar?: { style: 'default' | 'hidden'; height?: number } }): void
    on(event: 'closePress', cb: () => void): void
    hide(): void
    focus(): void
    state(): { visible: boolean } | null
  }

  export function Window(props: { id: string; children: () => unknown }): unknown
  export function currentWindow(): WindowHandle
  export function titleBar(): { height: number; left: number; right: number }

  export const Menu: {
    setApplicationMenu(items: Array<MenuItem | false | null | undefined>): void
    popup(items: MenuItem[], anchor?: { x: number; y: number }): void
  }

  export const Tray: {
    set(
      config: {
        icon: string
        tooltip?: string
        onClick?: () => void
        menu?: MenuItem[]
      } | null,
    ): void
  }

  export const Application: {
    launchAtLogin(): Promise<boolean>
    setLaunchAtLogin(enabled: boolean): Promise<void>
  }
}

declare module '*.svg' {
  const src: string
  export default src
}
