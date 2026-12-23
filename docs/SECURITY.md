# Sicherheitsmodell

Controlled Home ist eine Raumsteuerung für eigene Computer. Der Agent kann auf Befehl der Website oder des Raum-Dashboards im Agenten Shell-Befehle ausführen, Ordner auflisten und Dateien starten. Beide Dashboards nutzen denselben Raum.

## Zugang

- Der **Raum-Code** (12 Zeichen, z. B. `ABCD-EFGH-JKLM`) verbindet Website und Programm und ist der Zugangsschlüssel für den Raum. Wer den Code kennt, sieht die Computer im Raum und kann Befehle an sie senden.
- Raum-Codes werden nur als SHA-256-Hash gespeichert. Der Klartext-Code erscheint nur einmal beim Erstellen.
- Der **Pairing-Code** (8 Zeichen, z. B. `ABCD-EFGH`) wird auf der Website für den aktuellen Raum erzeugt und beim Start des Agenten eingegeben. Nur mit diesem Code wird ein Computer dem Raum hinzugefügt. Er gilt 15 Minuten, ist nur einmal verwendbar und wird nur als SHA-256-Hash gespeichert. Pro Raum ist immer nur der neueste Code gültig.
- Jeder Computer bekommt beim Verbinden einen eigenen zufälligen Geräte-Token (nur als Hash gespeichert). Ohne diesen Token nimmt der Agent keine Befehle an und sieht keine Computer im Raum.
- Die Tabellen `rooms`, `room_devices`, `room_commands` und `room_pairing_codes` sind für Browserrollen gesperrt (RLS, keine Grants). Der Zugriff läuft ausschließlich über `SECURITY DEFINER`-Funktionen, die den Raum-Code beziehungsweise den Geräte-Token prüfen.
- Befehle sind maximal 5 Minuten gültig, solange sie nicht abgeholt wurden. Offene Befehle sind pro Gerät auf 40 begrenzt. Ausgaben werden auf 60.000 Zeichen gekürzt.

## Ausführung auf dem Computer

- Der Agent führt Befehle mit den Rechten des angemeldeten Benutzers aus (Windows oder Linux).
- Unterstützte Befehle: Shell (CMD, PowerShell, Bash), Ordner auflisten, Datei starten (.exe, .bat, .cmd, .ps1, .py, .sh).
- Der Agent startet Prozesse ohne sichtbares Konsolenfenster und beendet Befehle nach 120 Sekunden (maximal 600 Sekunden).
- Es gibt keine Authentifizierung pro Person. Der Raum-Code und der Pairing-Code sollten deshalb geheim bleiben. Bei Verdacht auf einen neuen Raum erstellen und die Agenten mit neuen Pairing-Codes verbinden.

## Grenzen

- Wer den Raum-Code oder Zugriff auf die Supabase-Projektwerte hat, kann Computer im Raum steuern. Ein Zugriffsschutz pro Benutzerkonto ist nicht eingebaut.
- Alte Räume werden nicht automatisch gelöscht. Computer können auf der Website über „Entfernen“ aus dem Raum gelöscht werden; ein weiterlaufender Agent trennt sich danach und fragt nach einem neuen Pairing-Code.
