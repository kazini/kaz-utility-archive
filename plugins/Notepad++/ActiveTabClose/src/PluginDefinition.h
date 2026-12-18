// ActiveTabClose plugin for Notepad++
// Shows a close button on one tab only (hovered tab / active tab when hovered / active tab).

#pragma once

#include "PluginInterface.h"

// ---------------------------------------------------------------------------
// Plugin identity
// ---------------------------------------------------------------------------
const TCHAR NPP_PLUGIN_NAME[] = TEXT("Active Tab Close Button");
const int nbFunc = 5;

// ---------------------------------------------------------------------------
// Required plugin interface functions
// ---------------------------------------------------------------------------
void pluginInit(HANDLE hModule);
void commandMenuInit();

// Helper used by commandMenuInit
bool setCommand(size_t index, const TCHAR *cmdName, PFUNCPLUGINCMD pFunc, ShortcutKey *sk = NULL, bool check0nInit = false);

// Our commands
void toggleFeature();
void modeHoverAny();      // button on any hovered tab
void modeHoverActive();   // button on the active tab, only while it is hovered
void modeActiveAlways();  // button always on the active tab
void toggleYield();       // step aside while Notepad++'s own close button is on
