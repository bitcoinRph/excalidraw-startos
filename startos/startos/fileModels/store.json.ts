import { FileHelper, z } from '@start9labs/start-sdk'
import { sdk } from '../sdk'

const shape = z.looseObject({
  apiToken: z.string().optional().catch(undefined),
  // local AI model for the editor's AI dialogs (configureAi action)
  ai: z
    .object({
      baseUrl: z.string(),
      model: z.string(),
      visionModel: z.string().nullable().optional(),
      apiKey: z.string().nullable().optional(),
    })
    .nullable()
    .optional()
    .catch(undefined),
})

export const storeJson = FileHelper.json(
  { base: sdk.volumes.startos, subpath: 'store.json' },
  shape,
)
