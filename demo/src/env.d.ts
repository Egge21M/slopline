/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SLOPLINE_PUBLIC_KEY?: string
  readonly VITE_SLOPLINE_RELAYS?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
