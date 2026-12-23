# Controlled Home – aktueller Stand

Controlled Home verbindet Computer mit einer Website. Die Website kann überall gehostet werden (z. B. auf Vercel/v0), weil sie nur mit Supabase spricht. Der Desktop-Agent braucht keinen lokalen Webserver.

Der **Raum-Code** auf der Website verbindet nur Website und Programm (Agent). Einen Computer fügst du mit einem **Pairing-Code** hinzu: Die Website erzeugt den Code, du gibst ihn beim Start des Agenten auf dem Computer ein. Das geht unter Windows und unter Linux (Odroid), auch im Terminal-Modus ohne Grafik.

## So funktioniert es

1. Website öffnen und anmelden. Links in der Kategorie **Funktionen** auf **Neuen Raum erstellen** klicken. Du bekommst einen Raum-Code wie `ABCD-EFGH-JKLM`. Die Website bleibt mit diesem Raum verbunden.
2. Auf der Website unter **Geräte** (oder **Funktionen**) auf **Gerät hinzufügen** klicken. Die Website zeigt einen Pairing-Code wie `ABCD-EFGH`. Der Code gilt 15 Minuten und nur einmal.
3. Den Agenten auf dem Computer starten (`dist/ControlledHomeAgent.exe` unter Windows oder `python3 controlled_home_agent.py` unter Linux/Odroid). Im Agenten den Pairing-Code und einen Computernamen eingeben, **Computer verbinden** klicken.
4. Der Agent meldet sich alle 2,5 Sekunden beim Server. Der Computer erscheint auf der Website als online; der Dialog „Gerät hinzufügen“ schließt sich automatisch.
5. Danach hast du zwei Dashboards für denselben Raum:
   - **Website (Kategorie Funktionen / Geräte)**: Shell-Befehle senden, Ordner ansehen, Dateien starten, Verlauf mit Ausgaben, Geräte bearbeiten und entfernen.
   - **Agent auf dem Computer**: Nach dem Verbinden zeigt das Fenster (oder der Terminal-Modus) die Computer im Raum. Computer anklicken, Befehl eingeben und **Ausführen** klicken. Die Ausgabe erscheint direkt im Agenten – die Website braucht dafür nicht offen zu sein.
   - **Befehl ausführen**: CMD, PowerShell oder Bash (inkl. Arbeitsordner).
   - **Ordner & Dateien**: Ordner auflisten und Dateien (.exe, .bat, .cmd, .ps1, .py, .sh) starten.
   - Ausgaben und Exit-Codes erscheinen im Verlauf.

## Datenbank einrichten (einmalig)

Im Supabase-SQL-Editor ausführen (in dieser Reihenfolge, falls noch nicht geschehen):

1. `supabase/migrations/202612150001_controlled_home.sql` (alte Geräteübersicht, optional)
2. `supabase/migrations/202612170001_device_pairing_heartbeat.sql` (altes Pairing, optional)
3. `supabase/migrations/202612210001_rooms_and_commands.sql` (**erforderlich** für Räume und Befehle)
4. `supabase/migrations/202612210002_room_device_manage.sql` (**erforderlich** für Pairing, Bearbeiten und Entfernen von Geräten)

Die Raum-Migrationen legen die Tabellen `rooms`, `room_devices`, `room_commands` und `room_pairing_codes` sowie die Funktionen `create_room`, `room_list_devices`, `room_create_pairing_code`, `room_update_device`, `room_create_command`, `room_list_commands`, `room_delete_device`, `agent_claim_pairing_code`, `agent_list_room_devices`, `agent_list_room_commands`, `agent_create_room_command`, `agent_update_room_device`, `agent_delete_room_device`, `agent_poll`, `agent_complete` an. Raum-Codes, Pairing-Codes und Geräte-Token werden nur als SHA-256-Hash gespeichert.

## Geräte verwalten

- **Raum-Code**: verbindet nur Website und Programm. Du gibst ihn nicht im Agenten ein.
- **Pairing-Code**: wird auf der Website unter **Gerät hinzufügen** erzeugt und im Agenten eingegeben. Er gilt 15 Minuten und nur einmal. Mit **Neuer Code** erzeugst du einen neuen Code; der alte wird ungültig.
- **Bearbeiten** (Name, Hostname, Plattform) und **Entfernen** gehen auf der Website unter **Geräte** und **Funktionen** sowie im Agenten-Fenster und im Terminal-Modus (dort `umbenennen <Name>` und `entfernen`).
- Wird ein Computer auf der Website entfernt, während sein Agent läuft, trennt sich der Agent und fragt wieder nach einem Pairing-Code. Mit einem neuen Code auf der Website fügst du den Computer wieder hinzu.

## Umgebungsvariablen

Die Website braucht nur:

- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`

Der Publishable Key ist kein Secret. Ein Secret Key oder Service-Role-Key darf nicht im Browser oder im Agenten verwendet werden. Der Agent enthält die Supabase-URL und den Publishable Key dieses Projekts fest eingebaut; für ein anderes Supabase-Projekt können `CONTROLLED_HOME_SUPABASE_URL` und `CONTROLLED_HOME_SUPABASE_KEY` als Umgebungsvariablen gesetzt werden.

## Lokale Entwicklung

```bash
pnpm install
pnpm dev
```

## Hosting (Vercel/v0)

1. Projekt in Vercel importieren.
2. `NEXT_PUBLIC_SUPABASE_URL` und `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` in den Vercel-Projekt-Einstellungen setzen.
3. Nach dem Deploy die Vercel-Adresse im Agenten unter „Website-Adresse“ eintragen (nur für den Knopf „Website öffnen“ nötig). Die Verbindung selbst läuft direkt über Supabase und braucht die Website-Adresse nicht.

## Desktop-Agent (EXE)

`dist/ControlledHomeAgent.exe` (Quelle: `agent/controlled_home_agent.py`) ist ein Tkinter-Fenster, kein WebView. Es merkt sich den Geräte-Token unter `%APPDATA%\ControlledHome`. Beim Start fragt es nach dem Pairing-Code von der Website. Nach dem Verbinden zeigt dasselbe Fenster das Raum-Dashboard: Computer im Raum, Shell-Befehl senden, Ordner anzeigen und Ausgaben. Der Knopf **Website öffnen** öffnet die Website.

Neu bauen:

```bash
python -m PyInstaller --noconfirm --clean --onefile --windowed --name ControlledHomeAgent agent/controlled_home_agent.py
```

Testmodi ohne Fenster:

```bash
python agent/controlled_home_agent.py --selftest
python agent/controlled_home_agent.py --pair ABCD-EFGH --name MeinPC
python agent/controlled_home_agent.py --poll-once
python agent/controlled_home_agent.py --disconnect
```

## Linux / ARM (z. B. Odroid C4)

Die Windows-EXE läuft nicht auf ARM. Auf dem Odroid C4 startest du den Agenten direkt als Python-Skript. Er nutzt nur die Standardbibliothek.

**Fehler `ModuleNotFoundError: No module named 'tkinter'`:** Dann fehlt das Grafik-Paket. Entweder du installierst es (für das Fenster):

```bash
sudo apt update
sudo apt install -y python3-tk
```

Oder du startest ohne Grafik im Terminal-Modus – der Agent fällt automatisch darauf zurück, wenn `tkinter` fehlt:

```bash
python3 controlled_home_agent.py --console
```

Ablauf auf dem Odroid (gleich wie am Windows-PC):

1. Auf der Website unter **Geräte** auf **Gerät hinzufügen** klicken und den Pairing-Code notieren (z. B. `ABCD-EFGH`).
2. `agent/controlled_home_agent.py` auf den Odroid kopieren (z. B. per USB-Stick oder `scp`).
3. Agent starten (für das Fenster muss `python3-tk` installiert sein und eine grafische Anmeldung laufen):

```bash
python3 controlled_home_agent.py
```

4. Im Fenster (oder im Terminal-Modus mit `--console`) den **Pairing-Code** von der Website und einen Computernamen eingeben und **Computer verbinden** klicken. Optional die Website-Adresse (z. B. deine Vercel-Adresse) eintragen. Der Agent verbindet sich mit der Website und zeigt das Raum-Dashboard. Die Einstellungen liegen unter `~/.controlled-home`.

Im Terminal-Modus: Pairing-Code und Computernamen eingeben. Danach Nummer für einen Computer wählen und den Shell-Befehl tippen. Weitere Eingaben: `ordner [Pfad]`, `verlauf`, `umbenennen <Name>`, `entfernen`, `website`, `trennen`, `beenden`. Ohne angemeldetes Terminal (z. B. Autostart) läuft der Agent nur im Hintergrund und führt Befehle aus, wenn er schon einmal mit einem Pairing-Code verbunden wurde.

Autostart nach der Desktop-Anmeldung: Datei `~/.config/autostart/controlled-home-agent.desktop` anlegen:

```ini
[Desktop Entry]
Type=Application
Name=Controlled Home Agent
Exec=python3 /home/odroid/controlled_home_agent.py
X-GNOME-Autostart-enabled=true
```

Pfad in `Exec=` an den Speicherort der Datei anpassen. Der Agent unterstützt unter Linux Bash-Befehle, Ordner anzeigen und das Starten von `.sh`-, `.py`- und ausführbaren Dateien.

## Hinweis zu alten Funktionen

Die alte Migration für Pairing und Heartbeat wird nicht mehr benötigt. Die Kategorie **Funktionen** in der Navigation enthält die Raumsteuerung mit Shell-Befehlen; die Kategorie **Geräte** verwaltet die Computer im Raum. Computer werden mit dem Pairing-Code von der Website verbunden. Anmeldung und Geräteübersicht bleiben auf der Startseite erhalten.
