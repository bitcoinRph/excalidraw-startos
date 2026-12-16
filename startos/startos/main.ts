import { storeJson } from './fileModels/store.json'
import { i18n } from './i18n'
import { sdk } from './sdk'
import { apiPort, uiPort } from './utils'
import { packageVersion } from './versions/current'

export const main = sdk.setupMain(async ({ effects }) => {
  /**
   * ======================== Setup ========================
   */
  console.info(i18n('Starting Excalidraw!'))

  // restarts the engine whenever the token is rotated or AI is reconfigured
  const apiToken = await storeJson.read((s) => s.apiToken).const(effects)
  const ai = await storeJson.read((s) => s.ai).const(effects)

  /**
   * ======================== Daemons ========================
   *
   * nginx serves the Excalidraw web app. The engine (startos/engine) is one
   * Node process for everything server-side: the scenes API, the diagram
   * compiler and renderer, the MCP endpoint for AI agents, collaboration
   * rooms and share links (end-to-end encrypted), and the local AI bridge.
   * Both daemons share one subcontainer, so nginx reaches the engine on
   * localhost; the engine is also exposed directly as the Scenes API
   * interface.
   */
  const container = sdk.SubContainer.of(
    effects,
    { imageId: 'excalidraw' },
    sdk.Mounts.of().mountVolume({
      volumeId: 'main',
      subpath: null,
      mountpoint: '/data',
      readonly: false,
    }),
    'excalidraw-sub',
  )

  return sdk.Daemons.of(effects)
    .addDaemon('api', {
      subcontainer: container,
      exec: {
        command: ['node', '/usr/lib/excalidraw-engine/main.mjs'],
        env: {
          EXCALIDRAW_VERSION: packageVersion,
          EXCALIDRAW_API_TOKEN: apiToken ?? '',
          EXCALIDRAW_API_PORT: String(apiPort),
          EXCALIDRAW_API_DATA: '/data/scenes',
          EXCALIDRAW_SHARED_DATA: '/data/shared',
          EXCALIDRAW_WEB_ROOT: '/usr/share/nginx/html',
          ...(ai
            ? {
                EXCALIDRAW_AI_BASE_URL: ai.baseUrl,
                EXCALIDRAW_AI_MODEL: ai.model,
                ...(ai.visionModel
                  ? { EXCALIDRAW_AI_VISION_MODEL: ai.visionModel }
                  : {}),
                ...(ai.apiKey ? { EXCALIDRAW_AI_API_KEY: ai.apiKey } : {}),
              }
            : {}),
        },
      },
      ready: {
        display: i18n('Scenes API'),
        fn: () =>
          sdk.healthCheck.checkPortListening(effects, apiPort, {
            successMessage: i18n('The scenes API is ready'),
            errorMessage: i18n('The scenes API is not ready'),
          }),
      },
      requires: [],
    })
    .addDaemon('primary', {
      subcontainer: container,
      exec: { command: ['nginx', '-g', 'daemon off;'] },
      ready: {
        display: i18n('Web Interface'),
        fn: () =>
          sdk.healthCheck.checkPortListening(effects, uiPort, {
            successMessage: i18n('The web interface is ready'),
            errorMessage: i18n('The web interface is not ready'),
          }),
      },
      requires: ['api'],
    })
})
