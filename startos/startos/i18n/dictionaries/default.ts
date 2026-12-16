export const DEFAULT_LANG = 'en_US'

const dict = {
  // main.ts
  'Starting Excalidraw!': 0,
  'Web Interface': 1,
  'The web interface is ready': 2,
  'The web interface is not ready': 3,

  // interfaces.ts
  'Web UI': 4,
  'The web interface of Excalidraw': 5,

  // main.ts (scenes API daemon)
  'Scenes API': 6,
  'The scenes API is ready': 7,
  'The scenes API is not ready': 8,

  // interfaces.ts (scenes API interface)
  'REST API for saving and loading .excalidraw scenes. Requires the bearer token from the Show API Token action.': 9,

  // actions/showApiToken.ts
  'Show API Token': 10,
  'Display the bearer token required by the Scenes API interface.': 11,
  'Scenes API Credentials': 12,
  'Send this token as "Authorization: Bearer ***" on every API request. Use the Scenes API interface address for CLI/script access; the Web UI also proxies the API at /api.': 13,
  'API Token': 14,
  'Not generated yet — restart the service': 15,

  // actions/rotateApiToken.ts
  'Rotate API Token': 16,
  'Generate a new bearer token for the scenes API.': 17,
  'The current token stops working immediately. The API restarts to pick up the new token.': 18,
  'New Scenes API Token': 19,
  'Send this token as "Authorization: Bearer <token>" on every API request. The previous token is no longer valid.': 20,

  // actions/configureAi.ts, actions/connectAgent.ts
  'AI server URL': 21,
  'Base URL of an OpenAI-compatible API, ending in /v1 (Ollama: http://<host>:11434/v1). Leave empty to turn AI off.': 22,
  'Must start with http:// or https://': 23,
  Model: 24,
  'Model for Text to diagram, as the server names it (for example qwen2.5-coder:14b or llama3.1:8b).': 25,
  'Vision model (optional)': 26,
  'Model that reads images, for Wireframe to code (for example llama3.2-vision). Defaults to the model above.': 27,
  'API key (optional)': 28,
  'Only if the AI server requires one. Ollama does not.': 29,
  'Configure AI Model': 30,
  "Connect the editor's Text to diagram and Wireframe to code features to an AI model you run yourself, such as Ollama. Prompts and drawings stay on your server.": 31,
  'AI turned off': 32,
  'Set both the AI server URL and the model to turn AI on.': 33,
  'Connect an AI Agent (MCP)': 34,
  'Show how to connect Claude Code or another MCP client, so an agent can create, edit, render and check diagrams on this server.': 35,
  'The MCP endpoint is the Scenes API address followed by /mcp (the Web UI address also works). Replace <address> with the Scenes API address from this service\'s Interfaces page, then run the command below. Other MCP clients: use Streamable HTTP with the header "Authorization: Bearer <token>".': 36,
  'Claude Code command': 37,
} as const

/**
 * Plumbing. DO NOT EDIT.
 */
export type I18nKey = keyof typeof dict
export type LangDict = Record<(typeof dict)[I18nKey], string>
export default dict
