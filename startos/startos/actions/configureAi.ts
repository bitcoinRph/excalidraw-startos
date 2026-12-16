import { storeJson } from '../fileModels/store.json'
import { i18n } from '../i18n'
import { sdk } from '../sdk'

const { InputSpec, Value } = sdk

const inputSpec = InputSpec.of({
  baseUrl: Value.text({
    name: i18n('AI server URL'),
    description: i18n(
      'Base URL of an OpenAI-compatible API, ending in /v1 (Ollama: http://<host>:11434/v1). Leave empty to turn AI off.',
    ),
    required: false,
    default: null,
    placeholder: 'http://192.168.1.10:11434/v1',
    patterns: [
      {
        regex: '^https?://.+',
        description: i18n('Must start with http:// or https://'),
      },
    ],
  }),
  model: Value.text({
    name: i18n('Model'),
    description: i18n(
      'Model for Text to diagram, as the server names it (for example qwen2.5-coder:14b or llama3.1:8b).',
    ),
    required: false,
    default: null,
    placeholder: 'qwen2.5-coder:14b',
  }),
  visionModel: Value.text({
    name: i18n('Vision model (optional)'),
    description: i18n(
      'Model that reads images, for Wireframe to code (for example llama3.2-vision). Defaults to the model above.',
    ),
    required: false,
    default: null,
  }),
  apiKey: Value.text({
    name: i18n('API key (optional)'),
    description: i18n('Only if the AI server requires one. Ollama does not.'),
    required: false,
    default: null,
    masked: true,
  }),
})

export const configureAi = sdk.Action.withInput(
  'configure-ai',
  async () => ({
    name: i18n('Configure AI Model'),
    description: i18n(
      "Connect the editor's Text to diagram and Wireframe to code features to an AI model you run yourself, such as Ollama. Prompts and drawings stay on your server.",
    ),
    warning: null,
    allowedStatuses: 'any',
    group: null,
    visibility: 'enabled',
  }),
  inputSpec,
  async ({ effects }) => {
    const ai = await storeJson.read((s) => s.ai).once()
    return {
      baseUrl: ai?.baseUrl ?? null,
      model: ai?.model ?? null,
      visionModel: ai?.visionModel ?? null,
      apiKey: ai?.apiKey ?? null,
    }
  },
  async ({ effects, input }) => {
    const baseUrl = input.baseUrl?.trim()
    const model = input.model?.trim()
    if (!baseUrl || !model) {
      await storeJson.merge(effects, { ai: null })
      return {
        version: '1',
        title: i18n('AI turned off'),
        message: i18n(
          'Set both the AI server URL and the model to turn AI on.',
        ),
        result: null,
      }
    }
    await storeJson.merge(effects, {
      ai: {
        baseUrl,
        model,
        visionModel: input.visionModel?.trim() || null,
        apiKey: input.apiKey?.trim() || null,
      },
    })
    return null
  },
)
