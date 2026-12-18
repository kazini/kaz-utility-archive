# Active Tab Close Button

Minimal Notepad++ plugin that shows a close button on **one tab only**. You choose which one.

## What it does
Notepad++'s own close icon (light/dark set, hover and pressed states, DPI-scaled) is drawn on a single
tab, according to the selected mode:

| Mode | Button shown on |
|------|-----------------|
| **Any hovered tab** | whichever tab the mouse is over, active or not |
| **Active tab, when hovered** (default) | the active tab, but only while the mouse is on it |
| **Active tab, always** | the active tab, permanently |

All other tabs show nothing. Clicking the button closes **that** tab, exactly like the native button
(including the "save changes?" prompt). Works in both views of split-view.

## Notepad++'s own close button
This plugin replaces Notepad++'s tab close button, so the native one should be off:
**Settings → Preferences → General → Tab Bar → uncheck "Show close button"**.

- The plugin **follows that option on its own**: while Notepad++'s button is on, the plugin stays inactive
  (no double drawing); the moment you switch it off, the plugin takes over - no restart needed.
- **First load:** Notepad++ gives plugins no way to change that option (it is not exposed, and `config.xml`
  is integrity-protected and rewritten on exit), so the plugin cannot switch it off for you. Instead it shows a
  one-time message with a button that opens Preferences for you.
- How it knows: it reads `config.xml` at start-up, then watches the tab-bar padding Notepad++ re-applies when the
  option changes (and reads the Preferences checkbox if needed to tell the close button from the pin button).

## Menu
**Plugins → Active Tab Close Button**
- **Enable close button** - turns the plugin's button on/off.
- **Show on: any hovered tab** / **active tab, when hovered** (default) / **active tab, always** - pick one.
- **Auto-disable while Notepad++ close button is on** (default on) - the follow-the-native-option behaviour above.
  Untick it to force the plugin on regardless.

Choices are remembered in `plugins\Config\ActiveTabClose.ini` (`Enabled=`, `Mode=0|1|2`, `YieldToNative=`).
An older `HoverOnly=` setting from a previous version is migrated automatically.

## Install
Copy `ActiveTabClose.dll` to `<Notepad++>\plugins\ActiveTabClose\ActiveTabClose.dll`
(folder name and DLL name must match) and restart Notepad++. Use the DLL that matches your
Notepad++ (x64 / x86 / ARM64).

## How it works
This plugin subclasses Notepad++'s tab controls: it tracks the hovered tab,
draws the icon right after the tab control paints itself, and handles the click itself.
Icons come from `notepad++.exe`'s resources (IDs 1530-1535 light, 1544-1549 dark).
Closing sends the same `TCN_TABDELETE` notification Notepad++'s own button sends.

## Limitations
- With Notepad++'s native button off, tabs are not made wider for the icon, so on tabs with a
  long title the icon can sit over the last character(s) of the title while hovering.
- Detecting Notepad++'s own option relies on how its tab bar and Preferences dialog currently work
  (tab padding 6/10/16, checkbox control ID 6112). If a future version changes that, the worst case is that the
  plugin keeps its last known state; the "Auto-disable ..." menu item lets you override it.
- Relies on Notepad++'s tab bar being its standard owner-drawn tab control and on the internal
  `TCN_TABDELETE` notification; a future Notepad++ redesign of the tab bar could require an update.

## License
Same as the official Notepad++ plugin template (GPL).