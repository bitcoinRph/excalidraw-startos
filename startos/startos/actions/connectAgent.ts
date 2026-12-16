import { storeJson } from '../fileModels/store.json'
import { i18n } from '../i18n'
import { sdk } from '../sdk'

export const connectAgent = sdk.Action.withoutInput(
  'connect-agent',
  async () => ({
    name: i18n('Connect an AI Agent (MCP)'),
    description: i18n(
      'Show how to connect Claude Code or another MCP client, so an agent can create, edit, render and check diagrams on this server.',
    ),
    warning: null,
    allowedStatuses: 'any',
    group: null,
    visibility: 'enabled',
  }),
  async ({ effects }) => {
    const apiToken = await storeJson.read((s) => s.apiToken).once()

    return {
      version: '1',
      title: i18n('Connect an AI Agent (MCP)'),
      message: i18n(
        'The MCP endpoint is the Scenes API address followed by /mcp (the Web UI address also works). Replace <address> with the Scenes API address from this service\'s Interfaces page, then run the command below. Other MCP clients: use Streamable HTTP with the header "Authorization: Bearer <token>".',
      ),
      result: {
        type: 'single',
        name: i18n('Claude Code command'),
        description: null,
        value: `claude mcp add --transport http excalidraw <address>/mcp --header "Authorization: Bearer ${apiToken ?? ''}"`,
        masked: true,
        copyable: true,
        qr: false,
      },
    }
  },
)
