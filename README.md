# Controlled Home

Controlled Home verbindet deine eigenen Computer (Windows, Linux, Odroid) mit einer Website. Auf der Website erstellst du einen Raum und fügst Computer mit einem **Pairing-Code** hinzu. Danach kannst du vom Browser oder direkt aus dem Agenten Shell-Befehle senden, Ordner ansehen und Dateien starten.

Die Website ist eine Next.js-App und spricht nur mit Supabase. Der Agent ist ein Python-Programm (Standardbibliothek, keine weiteren Pakete) mit Fenster oder Terminal-Modus. Es gibt keinen lokalen Webserver auf den Computern.

## Funktionen

- **Raum-Code**: verbindet nur Website und Programm (Agent). Er wird nicht im Agenten eingegeben.
- **Pairing-Code**: wird auf der Website unter **Gerät hinzufügen** erzeugt und beim Start des Agenten auf dem Computer eingegeben. Er gilt 15 Minuten und nur einmal.
- **Computer steuern**: CMD, PowerShell oder Bash (inkl. Arbeitsordner), Ordner auflisten, Dateien starten (`.exe`, `.bat`, `.cmd`, `.ps1`, `.py`, `.sh`).
- **Verlauf**: Ausgaben und Exit-Codes erscheinen auf der Website und im Agenten.
- **Geräte verwalten**: Computer umbenennen, Daten ändern und entfernen – auf der Website und im Agenten.
- **Zwei Dashboards**: Website (Kategorie **Funktionen** / **Geräte**) und Agent-Fenster (oder Terminal-Modus) zeigen denselben Raum.
- **Windows und Linux/ARM**: Windows-EXE oder Python-Skript, auch ohne Grafik im Terminal-Modus (`--console`).

## Voraussetzungen

| Was | Für | Benötigt |
| --- | --- | --- |
| Website | Entwicklung | [Node.js](https://nodejs.org/) 20 oder neuer, `pnpm` (Projekt nutzt `pnpm@12.3.4`) |
| Datenbank | Website und Agent | Kostenloses [Supabase](https://supabase.com/)-Projekt |
| Hosting | Website | Optional [Vercel](https://vercel.com/) oder v0 (die Website braucht nur Supabase) |
| Agent (Windows) | Computer verbinden | Windows 10/11. Die EXE braucht kein Python. Für den Start per Python: Python 3.9 oder neuer (getestet mit 3.12) |
| Agent (Linux/Odroid) | Computer verbinden | Linux mit Python 3.9 oder neuer (auf dem Odroid C4 ist Python vorinstalliert). Für das Fenster: `python3-tk` |

Der Agent braucht **keine** Python-Pakete per `pip`. Alles nutzt die Standardbibliothek.

## So funktioniert es

1. Website öffnen und anmelden. Links unter **Funktionen** auf **Neuen Raum erstellen** klicken. Du bekommst einen Raum-Code wie `ABCD-EFGH-JKLM`. Die Website bleibt mit diesem Raum verbunden.
2. Auf der Website unter **Geräte** (oder **Funktionen**) auf **Gerät hinzufügen** klicken. Die Website zeigt einen Pairing-Code wie `ABCD-EFGH`.
3. Den Agenten auf dem Computer starten. Im Agenten den Pairing-Code und einen Computernamen eingeben, **Computer verbinden** klicken.
4. Der Computer erscheint auf der Website als online. Der Dialog **Gerät hinzufügen** schließt sich automatisch.
5. Befehle senden, Ordner ansehen, Dateien starten – auf der Website oder im Agenten. Geräte kannst du auf beiden Seiten bearbeiten und entfernen.

Wird ein Computer auf der Website entfernt, während sein Agent läuft, trennt sich der Agent und fragt wieder nach einem Pairing-Code.

## 1. Datenbank einrichten (einmalig)

Im Supabase-Dashboard unter **SQL Editor → New query** die Migrationen in dieser Reihenfolge ausführen:

1. `supabase/migrations/202612150001_controlled_home.sql` (alte Geräteübersicht, optional)
2. `supabase/migrations/202612170001_device_pairing_heartbeat.sql` (altes Pairing, optional)
3. `supabase/migrations/202612210001_rooms_and_commands.sql` (**erforderlich** für Räume und Befehle)
4. `supabase/migrations/202612210002_room_device_manage.sql` (**erforderlich** für Pairing, Bearbeiten und Entfernen von Geräten)

Die Raum-Migrationen legen die Tabellen `rooms`, `room_devices`, `room_commands` und `room_pairing_codes` sowie alle Funktionen für Website und Agent an. Raum-Codes, Pairing-Codes und Geräte-Token werden nur als SHA-256-Hash gespeichert.

## 2. Website starten

### Umgebungsvariablen

Datei `.env.local` im Projektordner anlegen:

```env
NEXT_PUBLIC_SUPABASE_URL=https://DEIN-PROJEKT.supabase.co
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_...
```

Beide Werte findest du im Supabase-Dashboard unter **Project Settings → API**. Der Publishable Key ist kein Secret. Ein Secret Key oder Service-Role-Key darf nicht im Browser oder im Agenten verwendet werden.

### Lokal starten

```bash
pnpm install
pnpm dev
```

Dann `http://localhost:3000` im Browser öffnen.

### Auf Vercel hosten

1. Projekt in Vercel importieren.
2. `NEXT_PUBLIC_SUPABASE_URL` und `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` in den Vercel-Projekt-Einstellungen setzen.
3. Nach dem Deploy die Vercel-Adresse im Agenten unter **Website-Adresse** eintragen (nur für den Knopf **Website öffnen** nötig). Die Verbindung selbst läuft direkt über Supabase.

## 3. Agent auf Windows starten

**Fertig gebaut (kein Python nötig):** `dist/ControlledHomeAgent.exe` doppelklicken. Beim Start fragt der Agent nach dem Pairing-Code von der Website. Der Agent merkt sich den Geräte-Token unter `%APPDATA%\ControlledHome`.

**Mit Python:**

```bash
python agent/controlled_home_agent.py
python agent/controlled_home_agent.py --console
```

Nach dem Verbinden zeigt das Fenster (oder der Terminal-Modus) die Computer im Raum. Computer anklicken, Befehl eingeben, **Ausführen** klicken. Die Ausgabe erscheint direkt im Agenten.

**EXE neu bauen** (benötigt `pyinstaller`, installiert mit `pip install pyinstaller`):

```bash
python -m PyInstaller --noconfirm --clean --onefile --windowed --name ControlledHomeAgent agent/controlled_home_agent.py
```

Die fertige Datei liegt danach unter `dist/ControlledHomeAgent.exe`.

## 4. Agent auf Linux / Odroid starten (z. B. Odroid C4)

Die Windows-EXE läuft nicht auf ARM. Auf dem Odroid startest du den Agenten direkt als Python-Skript.

```bash
# 1. Website: Gerät hinzufügen -> Pairing-Code notieren (z. B. ABCD-EFGH)
# 2. Datei auf den Odroid kopieren (USB-Stick oder scp)
scp agent/controlled_home_agent.py odroid@ODROID-IP:/home/odroid/

# 3. Auf dem Odroid starten
python3 controlled_home_agent.py
```

Im Fenster (oder im Terminal-Modus) den Pairing-Code und einen Computernamen eingeben, **Computer verbinden** klicken. Die Einstellungen liegen unter `~/.controlled-home`.

**Fehler `ModuleNotFoundError: No module named 'tkinter'`:** Dann fehlt das Grafik-Paket. Entweder du installierst es für das Fenster:

```bash
sudo apt update
sudo apt install -y python3-tk
```

Oder du startest ohne Grafik im Terminal-Modus (der Agent fällt automatisch darauf zurück):

```bash
python3 controlled_home_agent.py --console
```

**Autostart nach der Desktop-Anmeldung:** Datei `~/.config/autostart/controlled-home-agent.desktop` anlegen:

```ini
[Desktop Entry]
Type=Application
Name=Controlled Home Agent
Exec=python3 /home/odroid/controlled_home_agent.py
X-GNOME-Autostart-enabled=true
```

Pfad in `Exec=` an den Speicherort der Datei anpassen. Der Agent unterstützt unter Linux Bash-Befehle, Ordner anzeigen und das Starten von `.sh`-, `.py`- und ausführbaren Dateien.

## Agent im Terminal-Modus

Start: `python agent/controlled_home_agent.py --console` (Windows) oder `python3 controlled_home_agent.py --console` (Linux).

Nach dem Verbinden: Nummer für einen Computer wählen und den Shell-Befehl tippen. Weitere Eingaben:

| Eingabe | Wirkung |
| --- | --- |
| `ordner [Pfad]` | Ordner auflisten |
| `verlauf` | Ausgaben anzeigen |
| `umbenennen <Name>` | Computer umbenennen |
| `entfernen` | Computer aus dem Raum entfernen |
| `website` | Website öffnen |
| `trennen` | Verbindung trennen |
| `beenden` | Agent beenden |

Weitere Startoptionen:

```bash
python agent/controlled_home_agent.py --selftest
python agent/controlled_home_agent.py --pair ABCD-EFGH --name MeinPC
python agent/controlled_home_agent.py --poll-once
python agent/controlled_home_agent.py --disconnect
```

## Agent-Einstellungen für ein anderes Supabase-Projekt

Der Agent hat die Supabase-URL und den Publishable Key dieses Projekts fest eingebaut. Für ein eigenes Supabase-Projekt setzt du diese Umgebungsvariablen (oder änderst die Werte oben in `agent/controlled_home_agent.py`):

| Variable | Bedeutung |
| --- | --- |
| `CONTROLLED_HOME_SUPABASE_URL` | URL deines Supabase-Projekts |
| `CONTROLLED_HOME_SUPABASE_KEY` | Publishable Key deines Supabase-Projekts |
| `CONTROLLED_HOME_WEBSITE_URL` | Website-Adresse für den Knopf **Website öffnen** |
| `CONTROLLED_HOME_CONFIG_DIR` | Ablage für Einstellungen und `agent.log` (Standard: `%APPDATA%\ControlledHome` bzw. `~/.controlled-home`) |

## Projektstruktur

```
app/                                   Website (Next.js, React)
  page.tsx                             Startseite mit Anmeldung und Dashboard
  device-manager.tsx                   Geräte verwalten
  room-console.tsx                     Raumsteuerung (Kategorie Funktionen)
  room-device-dialogs.tsx              Pairing-Code-Dialog und Bearbeiten-Dialog
  room-utils.ts                        Raum- und Pairing-Hilfsfunktionen
agent/controlled_home_agent.py         Desktop-Agent (Windows/Linux/Odroid)
dist/ControlledHomeAgent.exe           Fertige Windows-EXE
supabase/migrations/                   SQL-Migrationen für Supabase
docs/SETUP.md                          Einrichtung und Ablauf
docs/SECURITY.md                       Sicherheitsmodell
```

## Sicherheit

- Der **Raum-Code** ist der Zugangsschlüssel für den Raum. Wer den Code kennt, sieht die Computer und kann Befehle senden. Raum-Codes werden nur als SHA-256-Hash gespeichert.
- Der **Pairing-Code** gilt 15 Minuten, ist nur einmal verwendbar und wird nur als Hash gespeichert. Pro Raum ist immer nur der neueste Code gültig.
- Jeder Computer bekommt beim Verbinden einen eigenen zufälligen Geräte-Token (nur als Hash gespeichert). Ohne Token nimmt der Agent keine Befehle an.
- Der Agent führt Befehle mit den Rechten des angemeldeten Benutzers aus. Befehle werden nach 120 Sekunden beendet (maximal 600 Sekunden). Es gibt keinen Zugriffsschutz pro Benutzerkonto.
- Raum-Code und Pairing-Code sollten geheim bleiben. Bei Verdacht einen neuen Raum erstellen und die Agenten neu verbinden.

Mehr Details: [docs/SECURITY.md](docs/SECURITY.md)

## Fehlerbehebung

| Problem | Lösung |
| --- | --- |
| Meldung `PGRST202` oder Funktion nicht gefunden | Migrationen aus `supabase/migrations/` in Supabase ausführen (siehe Schritt 1) |
| „Der Pairing-Code ist ungültig oder abgelaufen“ | Auf der Website **Gerät hinzufügen** klicken und einen neuen Code erzeugen |
| `ModuleNotFoundError: No module named 'tkinter'` | `sudo apt install -y python3-tk` oder `--console` verwenden |
| Agent verbindet, aber die Website zeigt nichts | Raum-Code auf der Website prüfen und unter **Geräte** aktualisieren |
| Knopf **Website öffnen** führt zu falscher Adresse | Website-Adresse im Agenten eintragen (z. B. die Vercel-Adresse) |

## Dokumentation

- [docs/SETUP.md](docs/SETUP.md) – Einrichtung, Ablauf und alle Befehle
- [docs/SECURITY.md](docs/SECURITY.md) – Sicherheitsmodell und Grenzen
