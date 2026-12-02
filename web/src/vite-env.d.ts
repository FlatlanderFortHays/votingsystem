/// <reference types="vite/client" />

// Build-time variables the site reads (hosting spec 5.1). Set only in the Pages project settings,
// production environment; never committed.
interface ImportMetaEnv {
  /** The hosted demo's API origin, e.g. https://api.example.test. Unset: tiers not deployed. */
  readonly VITE_VS_API_ORIGIN?: string;
}
