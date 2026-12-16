from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]


def read(rel: str) -> str:
    return (ROOT / rel).read_text()


class StartosApiContractTest(unittest.TestCase):
    def test_current_package_version_is_the_engine_release(self):
        current = read('startos/startos/versions/current.ts')
        self.assertIn("packageVersion = '0.18.1:6'", current)
        self.assertIn('version: packageVersion', current)

    def test_api_has_separate_startos_binding_for_cli_discovery(self):
        interfaces = read('startos/startos/interfaces.ts')
        self.assertIn("const apiMulti = sdk.MultiHost.of(effects, 'api-multi')", interfaces)
        self.assertIn('const apiMultiOrigin = await apiMulti.bindPort(apiPort', interfaces)
        self.assertIn("const apiReceipt = await apiMultiOrigin.export([api])", interfaces)
        self.assertRegex(interfaces, r'return \[uiReceipt, apiReceipt\]')

    def test_cli_api_interface_is_visible_and_root_path_on_own_port(self):
        interfaces = read('startos/startos/interfaces.ts')
        api_block = interfaces.split('const api = sdk.createInterface', 1)[1]
        self.assertIn("type: 'api'", api_block)
        self.assertIn('masked: false', api_block)
        self.assertIn("path: ''", api_block)
        self.assertNotIn("path: '/api'", api_block)

    def test_nginx_still_proxies_api_for_same_origin_browser_use(self):
        nginx = read('startos/api/nginx-default.conf')
        self.assertIn('location /api/', nginx)
        self.assertIn('location = /mcp', nginx)
        self.assertIn('location /socket.io/', nginx)
        self.assertIn('proxy_pass http://127.0.0.1:3040;', nginx)

    def test_engine_listens_on_all_container_interfaces(self):
        engine = read('startos/engine/src/main.ts')
        self.assertIn('process.env.EXCALIDRAW_API_HOST || "0.0.0.0"', engine)
        self.assertIn('server.listen(PORT, HOST', engine)
        main = read('startos/startos/main.ts')
        self.assertIn("'/usr/lib/excalidraw-engine/main.mjs'", main)
        self.assertNotIn('EXCALIDRAW_API_HOST', main)

    def test_web_ui_exposes_server_scene_browser_in_main_menu(self):
        menu = read('excalidraw-app/components/AppMainMenu.tsx')
        self.assertIn('Open from server', menu)
        self.assertIn('Save to server', menu)
        self.assertIn('serverScenesAvailable', menu)

    def test_web_ui_supports_deep_links_to_server_scenes(self):
        app = read('excalidraw-app/App.tsx')
        client = read('excalidraw-app/data/serverScenes.ts')
        self.assertIn('getRequestedServerSceneName', app)
        self.assertIn('loadServerScene(sceneName)', app)
        self.assertIn('serverSceneURLParam = "serverScene"', client)

    def test_server_scene_deep_links_are_confirmation_safe(self):
        app = read('excalidraw-app/App.tsx')
        self.assertIn('openConfirmModal(shareableLinkConfirmDialog)', app)
        self.assertIn('clearServerSceneURLParam()', app)
        self.assertIn('...(sceneName ? { name: sceneName } : {})', app)
        self.assertIn('applyScene: (blob: Blob, sceneName?: string) => Promise<boolean | void>', read('excalidraw-app/components/ServerScenesDialog.tsx'))

    def test_server_scene_links_do_not_preserve_share_or_collab_state(self):
        client = read('excalidraw-app/data/serverScenes.ts')
        app = read('excalidraw-app/App.tsx')
        self.assertIn('url.search = ', client)
        self.assertIn('url.hash = ', client)
        self.assertIn('url.hash = ', app)


if __name__ == '__main__':
    unittest.main()
