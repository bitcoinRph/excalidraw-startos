import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const packageVersion = '0.18.1:6'

export const current = VersionInfo.of({
  version: packageVersion,
  releaseNotes: {
    en_US:
      'Removes the Excalidraw+ promotions from the web app: the Excalidraw+ and Sign up links in the main menu and welcome screen, the trial banner, the Excalidraw+ tabs in the sidebar, and the export-to-Excalidraw+ options. Everything else is unchanged from 0.18.1:5.',
    es_ES:
      'Quita de la app web las promociones de Excalidraw+: los enlaces Excalidraw+ y Registrarse del menú principal y de la pantalla de bienvenida, el banner de prueba, las pestañas de Excalidraw+ en la barra lateral y las opciones de exportar a Excalidraw+. Todo lo demás es igual que en 0.18.1:5.',
    de_DE:
      'Entfernt die Excalidraw+-Werbung aus der Web-App: die Links Excalidraw+ und Registrieren im Hauptmenü und auf dem Startbildschirm, das Testversions-Banner, die Excalidraw+-Tabs in der Seitenleiste und die Optionen zum Export nach Excalidraw+. Alles andere ist wie in 0.18.1:5.',
    pl_PL:
      'Usuwa z aplikacji promocje Excalidraw+: linki Excalidraw+ i Zarejestruj się w menu głównym i na ekranie powitalnym, baner wersji próbnej, karty Excalidraw+ w panelu bocznym oraz opcje eksportu do Excalidraw+. Reszta bez zmian względem 0.18.1:5.',
    fr_FR:
      "Retire les promotions Excalidraw+ de l'application web : les liens Excalidraw+ et S'inscrire du menu principal et de l'écran d'accueil, la bannière d'essai, les onglets Excalidraw+ de la barre latérale et les options d'export vers Excalidraw+. Le reste est identique à 0.18.1:5.",
  },
  migrations: {
    up: async ({ effects }) => {},
    down: IMPOSSIBLE,
  },
})
