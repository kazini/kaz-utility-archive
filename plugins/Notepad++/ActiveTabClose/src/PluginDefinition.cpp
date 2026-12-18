// ActiveTabClose plugin for Notepad++
//
// Draws a close button on one tab only, depending on the selected mode:
//   * any hovered tab        - the tab under the mouse pointer (default),
//   * active tab, if hovered - the active tab, but only while the mouse is on it,
//   * active tab, always     - the active tab.
// All other tabs show nothing.
//
// The plugin steps aside automatically while Notepad++'s own tab close button
// (Preferences > General > Tab Bar > "Show close button") is enabled, and takes
// over again as soon as that option is switched off.
//
// How it works
// ------------
// Notepad++ owns two owner-drawn SysTabControl32 windows (main / sub view). We
// subclass them (comctl32 SetWindowSubclass) and:
//   * track the hovered tab via WM_MOUSEMOVE / WM_MOUSELEAVE,
//   * after the control has painted itself, draw Notepad++'s own close icon
//     (taken from notepad++.exe resources) on the chosen tab,
//   * swallow clicks on that button and close that very tab by sending the same
//     TCN_TABDELETE notification Notepad++'s own close button sends.
//
// Because the button is drawn *by the tab control's own paint cycle* there is no
// overlay window to keep in sync: scrolling, resizing, dragging, DPI changes,
// dark mode and split view all "just work".

#include "PluginDefinition.h"
#include "menuCmdID.h"
#include <commctrl.h>
#include <cstdio>
#include <cwchar>
#include <string>

#pragma comment(lib, "comctl32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "user32.lib")

// ---------------------------------------------------------------------------
// Global data required by Notepad++
// ---------------------------------------------------------------------------
FuncItem funcItem[nbFunc];
NppData  nppData;

// ---------------------------------------------------------------------------
// Notepad++ internals we rely on (stable for many years, see TabBar.h / resource.h)
// ---------------------------------------------------------------------------
#ifndef TCN_TABDELETE
#define TCN_TABDELETE (TCN_FIRST - 12)           // TabBar.h
#endif

struct TBHDR_                                     // TBHDR in TabBar.h
{
    NMHDR _hdr;
    int   _tabOrigin;
};

// Close-tab icon resources in notepad++.exe (resource.h). Light set / dark set.
enum
{
    IDR_CLOSETAB          = 1530,   // normal (selected tab)
    IDR_CLOSETAB_HOVERIN  = 1533,   // mouse over the button
    IDR_CLOSETAB_HOVERTAB = 1534,   // mouse over the tab (not over the button)
    IDR_CLOSETAB_PUSH     = 1535,   // button pressed
    DARK_OFFSET           = 14      // IDR_CLOSETAB_DM = 1544 ...
};
static const int kBtnSizeLight = 11;   // g_TabCloseBtnSize
static const int kBtnSizeDark  = 16;   // g_TabCloseBtnSize_DM

// ---------------------------------------------------------------------------
// Plugin private state
// ---------------------------------------------------------------------------
static HINSTANCE g_hModule = NULL;
static bool      g_enabled   = true;
enum Mode { MODE_HOVER_ANY = 0, MODE_HOVER_ACTIVE = 1, MODE_ACTIVE_ALWAYS = 2 };
static int       g_mode      = MODE_HOVER_ACTIVE;   // shipped default

static bool      g_yield        = true;   // step aside while Notepad++'s own button is on
static bool      g_nativeClose  = true;   // Notepad++'s own close button is enabled (default in Notepad++)
static int       g_nativeButtons = -1;    // 0/1/2 buttons, derived from TCM_SETPADDING; -1 = not seen yet

// The plugin draws / handles clicks only while this is true.
static bool isActive()
{
    return g_enabled && !(g_yield && g_nativeClose);
}

static const UINT_PTR SUBCLASS_ID = 0x41544342;   // 'ATCB'
static const int      MAX_TABBARS = 4;

struct TabBarState
{
    HWND hwnd       = NULL;
    int  hotTab     = -1;      // tab under the mouse, -1 = none
    bool hotButton  = false;   // mouse is over the close button of hotTab
    bool pressed    = false;   // left button went down on the close button
    bool tracking   = false;   // TrackMouseEvent(TME_LEAVE) outstanding
};
static TabBarState g_bars[MAX_TABBARS];

// Icon cache (one icon per state for the current size/theme)
struct IconCache
{
    int   size = 0;
    bool  dark = false;
    HICON normal = NULL, hoverTab = NULL, hoverIn = NULL, push = NULL;
} g_icons;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
static bool isDarkMode()
{
    return nppData._nppHandle &&
           ::SendMessage(nppData._nppHandle, NPPM_ISDARKMODEENABLED, 0, 0) != 0;
}

static UINT getDpi(HWND hwnd)
{
    typedef UINT (WINAPI *PFN_GetDpiForWindow)(HWND);
    static PFN_GetDpiForWindow pfn = (PFN_GetDpiForWindow)
        ::GetProcAddress(::GetModuleHandle(TEXT("user32.dll")), "GetDpiForWindow");
    UINT dpi = pfn ? pfn(hwnd) : 0;
    if (!dpi)
    {
        HDC hdc = ::GetDC(NULL);
        dpi = (UINT)::GetDeviceCaps(hdc, LOGPIXELSX);
        ::ReleaseDC(NULL, hdc);
    }
    return dpi ? dpi : 96;
}

static void freeIcons()
{
    if (g_icons.normal)   ::DestroyIcon(g_icons.normal);
    if (g_icons.hoverTab) ::DestroyIcon(g_icons.hoverTab);
    if (g_icons.hoverIn)  ::DestroyIcon(g_icons.hoverIn);
    if (g_icons.push)     ::DestroyIcon(g_icons.push);
    g_icons = IconCache();
}

static HICON loadNppIcon(int id, int size)
{
    // notepad++.exe is the running process: no need to LoadLibrary it, and no
    // need to guess its file name or location.
    HMODULE hExe = ::GetModuleHandle(NULL);
    return (HICON)::LoadImage(hExe, MAKEINTRESOURCE(id), IMAGE_ICON, size, size, LR_DEFAULTCOLOR);
}

// (Re)load icons if size or theme changed. Returns the button edge length.
static int ensureIcons(HWND tab)
{
    const bool dark = isDarkMode();
    const int  base = dark ? kBtnSizeDark : kBtnSizeLight;
    const int  size = ::MulDiv(base, (int)getDpi(tab), 96);

    if (g_icons.normal && g_icons.size == size && g_icons.dark == dark)
        return size;

    freeIcons();
    const int off = dark ? DARK_OFFSET : 0;
    g_icons.size     = size;
    g_icons.dark     = dark;
    g_icons.normal   = loadNppIcon(IDR_CLOSETAB          + off, size);
    g_icons.hoverTab = loadNppIcon(IDR_CLOSETAB_HOVERTAB + off, size);
    g_icons.hoverIn  = loadNppIcon(IDR_CLOSETAB_HOVERIN  + off, size);
    g_icons.push     = loadNppIcon(IDR_CLOSETAB_PUSH     + off, size);
    return size;
}

static bool isVerticalTabBar(HWND tab)
{
    return (::GetWindowLongPtr(tab, GWL_STYLE) & TCS_VERTICAL) != 0;
}

// Same geometry as Notepad++'s TabButtonZone::getButtonRectFrom() for the
// first button slot.
static RECT buttonRectFor(HWND tab, const RECT& tabRect, int size)
{
    RECT r = {};
    if (isVerticalTabBar(tab))
    {
        int fromBorder = (tabRect.right - tabRect.left - size + 1) / 2;
        r.left = tabRect.left + fromBorder;
        r.top  = tabRect.top  + fromBorder;
    }
    else
    {
        int fromBorder = (tabRect.bottom - tabRect.top - size + 1) / 2;
        r.left = tabRect.right - fromBorder - size;
        r.top  = tabRect.top   + fromBorder;
    }
    r.right  = r.left + size;
    r.bottom = r.top  + size;
    return r;
}

static bool getTabRect(HWND tab, int idx, RECT* rc)
{
    return idx >= 0 && ::SendMessage(tab, TCM_GETITEMRECT, (WPARAM)idx, (LPARAM)rc) != 0;
}

static int hitTestTab(HWND tab, POINT pt)
{
    TCHITTESTINFO hti = {};
    hti.pt = pt;
    return (int)::SendMessage(tab, TCM_HITTEST, 0, (LPARAM)&hti);
}

static void invalidateAllBars();

// Index of the tab that should currently carry the close button (or -1).
static int buttonTab(const TabBarState& st)
{
    if (!isActive())
        return -1;
    if (g_mode == MODE_HOVER_ANY)
        return st.hotTab;

    const int active = (int)::SendMessage(st.hwnd, TCM_GETCURSEL, 0, 0);
    if (g_mode == MODE_HOVER_ACTIVE)
        return (st.hotTab == active) ? active : -1;
    return active;                                   // MODE_ACTIVE_ALWAYS
}

// Can tab 'idx' ever carry the button in the current mode? (used for hit-testing)
static bool canCarryButton(const TabBarState& st, int idx)
{
    if (!isActive() || idx < 0)
        return false;
    if (g_mode == MODE_HOVER_ANY)
        return true;
    return idx == (int)::SendMessage(st.hwnd, TCM_GETCURSEL, 0, 0);
}

static void invalidateTab(HWND tab, int idx)
{
    RECT rc;
    if (getTabRect(tab, idx, &rc))
    {
        ::InflateRect(&rc, 2, 2);
        ::InvalidateRect(tab, &rc, TRUE);
    }
}

// ---------------------------------------------------------------------------
// Hover handling
// ---------------------------------------------------------------------------
static void setHot(TabBarState& st, int newTab, bool newButton)
{
    if (st.hotTab == newTab && st.hotButton == newButton)
        return;

    const int oldTab = st.hotTab;
    st.hotTab    = newTab;
    st.hotButton = newButton;

    if (oldTab != newTab)
        invalidateTab(st.hwnd, oldTab);
    invalidateTab(st.hwnd, newTab);
}

static void updateHoverFromPoint(TabBarState& st, POINT pt)
{
    if (!isActive() || !::IsWindowVisible(st.hwnd))
    {
        setHot(st, -1, false);
        return;
    }

    int idx = hitTestTab(st.hwnd, pt);
    bool onButton = false;
    RECT tr;
    if (canCarryButton(st, idx) && getTabRect(st.hwnd, idx, &tr))
    {
        const int size = ensureIcons(st.hwnd);
        RECT br = buttonRectFor(st.hwnd, tr, size);
        onButton = ::PtInRect(&br, pt) != 0;
    }
    setHot(st, idx, onButton);
}

static void updateHoverFromCursor(TabBarState& st)
{
    POINT pt;
    ::GetCursorPos(&pt);
    ::ScreenToClient(st.hwnd, &pt);
    RECT cr;
    ::GetClientRect(st.hwnd, &cr);
    if (::PtInRect(&cr, pt))
        updateHoverFromPoint(st, pt);
    else
        setHot(st, -1, false);
}

// ---------------------------------------------------------------------------
// Painting
// ---------------------------------------------------------------------------
static void paintButton(TabBarState& st, HDC hdc, HRGN clip)
{
    const int tab = buttonTab(st);
    if (tab < 0 || !::IsWindowVisible(st.hwnd))
        return;

    RECT tr;
    if (!getTabRect(st.hwnd, tab, &tr))
        return;

    const int size = ensureIcons(st.hwnd);
    RECT br = buttonRectFor(st.hwnd, tr, size);

    HICON icon = g_icons.hoverTab;
    const bool selected = (int)::SendMessage(st.hwnd, TCM_GETCURSEL, 0, 0) == tab;
    if (selected)
        icon = g_icons.normal;
    if (st.hotButton && st.hotTab == tab)
        icon = st.pressed ? g_icons.push : g_icons.hoverIn;
    if (!icon)
        icon = g_icons.normal;

    int saved = ::SaveDC(hdc);
    if (clip)
        ::SelectClipRgn(hdc, clip);
    // The tab control has WS_CLIPCHILDREN, so a GetDC() DC already excludes its
    // scroll-arrow child window: the icon can never paint over the arrows.
    if (icon)
    {
        ::DrawIconEx(hdc, br.left, br.top, icon, size, size, 0, NULL, DI_NORMAL);
    }
    else
    {
        // Absolute fallback: simple X so the feature never silently disappears
        HPEN pen = ::CreatePen(PS_SOLID, 1, RGB(160, 160, 160));
        ::SelectObject(hdc, pen);
        ::MoveToEx(hdc, br.left + 2, br.top + 2, NULL);
        ::LineTo(hdc, br.right - 2, br.bottom - 2);
        ::MoveToEx(hdc, br.right - 3, br.top + 2, NULL);
        ::LineTo(hdc, br.left + 1, br.bottom - 2);
        ::SelectObject(hdc, ::GetStockObject(BLACK_PEN));
        ::DeleteObject(pen);
    }
    ::RestoreDC(hdc, saved);
}

// ---------------------------------------------------------------------------
// Close the tab the button belongs to - exactly what Notepad++'s own close
// button does (see TabBarPlus::notify / Notepad_plus::notify TCN_TABDELETE).
// ---------------------------------------------------------------------------
static void closeTab(HWND tab, int idx)
{
    TBHDR_ nm = {};
    nm._hdr.hwndFrom = tab;
    nm._hdr.idFrom   = (UINT_PTR)::GetDlgCtrlID(tab);
    nm._hdr.code     = (UINT)TCN_TABDELETE;
    nm._tabOrigin    = idx;
    ::SendMessage(nppData._nppHandle, WM_NOTIFY, 0, (LPARAM)&nm);
}

// ---------------------------------------------------------------------------
// Following Notepad++'s own "Show close button" option
//
// Notepad++ offers no plugin API for this option, so it is observed:
//   * at start-up it is read from config.xml (absent => Notepad++'s default: on),
//   * afterwards Notepad++ re-sends TCM_SETPADDING to its tab bars whenever the
//     close/pin button options change (padding 6 = no button, 10 = one, 16 = two).
//     If exactly one button is left, the Preferences dialog's own checkbox
//     (which is alive at that moment) says which one.
// ---------------------------------------------------------------------------
static const int IDC_NPP_CHECK_ENABLETABCLOSE = 6112;   // preference_rc.h
static const int IDC_NPP_CHECK_ENABLETABPIN   = 6115;

// Pure helper: value of closeButton in the TabBar element of a config.xml (default: on).
static bool parseCloseButton(const std::string& xml)
{
    size_t tag = xml.find("name=\"TabBar\"");
    if (tag == std::string::npos)
        return true;
    size_t end = xml.find('>', tag);
    size_t attr = xml.find("closeButton=\"", tag);
    if (attr == std::string::npos || (end != std::string::npos && attr > end))
        return true;                                    // attribute absent: default (on)
    attr += strlen("closeButton=\"");
    return !(xml.compare(attr, 2, "no") == 0);
}

// Pure helper: Notepad++ pads tabs by 6 / 10 / 16 (DPI-scaled) for 0 / 1 / 2 buttons.
static int buttonsFromPadding(int padScaled, int dpi)
{
    const int pad = ::MulDiv(padScaled, 96, dpi);
    return pad <= 8 ? 0 : (pad <= 13 ? 1 : 2);
}

static bool readNativeCloseFromConfig()
{
    wchar_t dir[MAX_PATH] = {};
    ::SendMessage(nppData._nppHandle, NPPM_GETPLUGINSCONFIGDIR, MAX_PATH, (LPARAM)dir);

    // <settings>\plugins\Config  ->  <settings>\config.xml
    for (int i = 0; i < 2; ++i)
    {
        wchar_t* slash = wcsrchr(dir, L'\\');
        if (!slash) return true;
        *slash = 0;
    }
    std::wstring path = std::wstring(dir) + L"\\config.xml";

    HANDLE h = ::CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                             NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE)
        return true;                                    // no config yet: Notepad++ default (on)

    std::string xml;
    char buf[16384];
    DWORD got = 0;
    while (xml.size() < (8u << 20) && ::ReadFile(h, buf, sizeof(buf), &got, NULL) && got)
        xml.append(buf, got);
    ::CloseHandle(h);

    return parseCloseButton(xml);
}

struct CheckboxSearch { HWND found = NULL; };

static BOOL CALLBACK enumPrefChild(HWND child, LPARAM lp)
{
    if (::GetDlgCtrlID(child) != IDC_NPP_CHECK_ENABLETABCLOSE)
        return TRUE;
    wchar_t cls[16] = {};
    ::GetClassNameW(child, cls, _countof(cls));
    if (_wcsicmp(cls, L"Button") != 0)
        return TRUE;
    // sanity: the sibling "pin" checkbox must exist too (avoids foreign dialogs)
    HWND parent = ::GetParent(child);
    if (!parent || !::GetDlgItem(parent, IDC_NPP_CHECK_ENABLETABPIN))
        return TRUE;
    ((CheckboxSearch*)lp)->found = child;
    return FALSE;
}

static BOOL CALLBACK enumPrefTop(HWND top, LPARAM lp)
{
    ::EnumChildWindows(top, enumPrefChild, lp);
    return ((CheckboxSearch*)lp)->found ? FALSE : TRUE;
}

// 1 = checked, 0 = unchecked, -1 = Preferences dialog / checkbox not found
static int readPreferencesCloseCheckbox()
{
    CheckboxSearch s;
    ::EnumThreadWindows(::GetCurrentThreadId(), enumPrefTop, (LPARAM)&s);
    if (!s.found)
        return -1;
    return ::SendMessage(s.found, BM_GETCHECK, 0, 0) == BST_CHECKED ? 1 : 0;
}

static void setNativeClose(bool on)
{
    if (g_nativeClose == on)
        return;
    g_nativeClose = on;
    invalidateAllBars();            // hide / show our button right away
}

// Called when Notepad++ sets the padding of one of its tab bars.
static void onNativePadding(HWND tab, int padScaled)
{
    const int buttons = buttonsFromPadding(padScaled, (int)getDpi(tab));
    if (buttons == g_nativeButtons)
        return;
    g_nativeButtons = buttons;

    if (buttons == 2)
        setNativeClose(true);
    else if (buttons == 0)
        setNativeClose(false);
    else
    {
        const int cb = readPreferencesCloseCheckbox();
        if (cb >= 0)
            setNativeClose(cb != 0);
        // else: cannot tell close from pin - keep the last known state
    }
}

// ---------------------------------------------------------------------------
// Subclass procedure for the tab controls
// ---------------------------------------------------------------------------
static LRESULT CALLBACK TabSubclassProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam,
                                        UINT_PTR /*id*/, DWORD_PTR refData)
{
    TabBarState& st = g_bars[(size_t)refData];

    switch (msg)
    {
    case WM_PAINT:
    case WM_PRINTCLIENT:
    {
        // Remember what is about to be repainted so the icon is only drawn onto
        // freshly painted pixels (otherwise its anti-aliased edges would be
        // blended onto the previous icon again and again).
        HRGN upd = NULL;
        if (msg == WM_PAINT)
        {
            upd = ::CreateRectRgn(0, 0, 0, 0);
            if (::GetUpdateRgn(hwnd, upd, FALSE) == NULLREGION)
            {
                ::DeleteObject(upd);
                upd = NULL;
            }
        }

        LRESULT res = ::DefSubclassProc(hwnd, msg, wParam, lParam);

        if (msg == WM_PRINTCLIENT)
        {
            paintButton(st, (HDC)wParam, NULL);
        }
        else if (upd)
        {
            HDC hdc = ::GetDC(hwnd);
            if (hdc)
            {
                paintButton(st, hdc, upd);
                ::ReleaseDC(hwnd, hdc);
            }
        }
        if (upd) ::DeleteObject(upd);
        return res;
    }

    case WM_MOUSEMOVE:
    {
        if (!st.tracking)
        {
            TRACKMOUSEEVENT tme = { sizeof(tme), TME_LEAVE, hwnd, 0 };
            if (::TrackMouseEvent(&tme))
                st.tracking = true;
        }
        POINT pt = { (short)LOWORD(lParam), (short)HIWORD(lParam) };
        updateHoverFromPoint(st, pt);
        break;
    }

    case WM_MOUSELEAVE:
        st.tracking = false;
        if (!st.pressed)
            setHot(st, -1, false);
        break;

    case WM_LBUTTONDOWN:
    case WM_LBUTTONDBLCLK:
    {
        if (!isActive()) break;
        POINT pt = { (short)LOWORD(lParam), (short)HIWORD(lParam) };
        updateHoverFromPoint(st, pt);
        if (st.hotTab >= 0 && st.hotButton)
        {
            if (msg == WM_LBUTTONDOWN)
            {
                st.pressed = true;
                ::SetCapture(hwnd);
                invalidateTab(hwnd, st.hotTab);
            }
            return 0;                       // don't let Notepad++ start a tab drag
        }
        break;
    }

    case WM_LBUTTONUP:
    {
        if (st.pressed)
        {
            st.pressed = false;
            if (::GetCapture() == hwnd)
                ::ReleaseCapture();

            POINT pt = { (short)LOWORD(lParam), (short)HIWORD(lParam) };
            const int tabBefore = st.hotTab;
            updateHoverFromPoint(st, pt);

            if (tabBefore >= 0 && st.hotTab == tabBefore && st.hotButton)
            {
                const int idx = tabBefore;
                setHot(st, -1, false);
                closeTab(hwnd, idx);
                // tabs have shifted: re-evaluate what is under the cursor now
                updateHoverFromCursor(st);
            }
            else
            {
                invalidateTab(hwnd, tabBefore);
            }
            return 0;
        }
        break;
    }

    case WM_CAPTURECHANGED:
        if (st.pressed)
        {
            st.pressed = false;
            invalidateTab(hwnd, st.hotTab);
        }
        break;

    case WM_MOUSEWHEEL:
    case WM_HSCROLL:
    case WM_VSCROLL:
    case WM_SIZE:
    case TCM_DELETEITEM:
    case TCM_INSERTITEM:
    case TCM_DELETEALLITEMS:
    {
        LRESULT res = ::DefSubclassProc(hwnd, msg, wParam, lParam);
        if (isActive() && st.hotTab >= 0)
            updateHoverFromCursor(st);      // tabs moved under a stationary mouse
        return res;
    }

    case TCM_SETPADDING:
    {
        LRESULT res = ::DefSubclassProc(hwnd, msg, wParam, lParam);
        onNativePadding(hwnd, (int)LOWORD(lParam));
        return res;
    }

    case WM_NCDESTROY:
        ::RemoveWindowSubclass(hwnd, TabSubclassProc, SUBCLASS_ID);
        st.hwnd = NULL;
        st.hotTab = -1;
        break;
    }

    return ::DefSubclassProc(hwnd, msg, wParam, lParam);
}

// ---------------------------------------------------------------------------
// Find and subclass Notepad++'s tab bars (main + sub view)
// ---------------------------------------------------------------------------
static void hookTabBars()
{
    HWND h = NULL;
    while ((h = ::FindWindowEx(nppData._nppHandle, h, WC_TABCONTROL, NULL)) != NULL)
    {
        // Only Notepad++'s document tab bars are owner-drawn (TabBarPlus)
        if (!(::GetWindowLongPtr(h, GWL_STYLE) & TCS_OWNERDRAWFIXED))
            continue;

        int slot = -1;
        for (int i = 0; i < MAX_TABBARS; ++i)
        {
            if (g_bars[i].hwnd == h) { slot = -2; break; }       // already hooked
            if (slot == -1 && g_bars[i].hwnd == NULL) slot = i;
        }
        if (slot < 0) continue;

        g_bars[slot] = TabBarState();
        g_bars[slot].hwnd = h;
        if (!::SetWindowSubclass(h, TabSubclassProc, SUBCLASS_ID, (DWORD_PTR)slot))
            g_bars[slot].hwnd = NULL;
    }
}

static void unhookTabBars()
{
    for (int i = 0; i < MAX_TABBARS; ++i)
    {
        if (g_bars[i].hwnd && ::IsWindow(g_bars[i].hwnd))
        {
            ::RemoveWindowSubclass(g_bars[i].hwnd, TabSubclassProc, SUBCLASS_ID);
            ::InvalidateRect(g_bars[i].hwnd, NULL, TRUE);
        }
        g_bars[i] = TabBarState();
    }
    freeIcons();
}

static void invalidateAllBars()
{
    for (int i = 0; i < MAX_TABBARS; ++i)
        if (g_bars[i].hwnd && ::IsWindow(g_bars[i].hwnd))
        {
            g_bars[i].hotTab = -1;
            g_bars[i].hotButton = false;
            ::InvalidateRect(g_bars[i].hwnd, NULL, TRUE);
        }
}

// ---------------------------------------------------------------------------
// Settings (persist the on/off toggle)
// ---------------------------------------------------------------------------
static void getIniPath(wchar_t* out, size_t cch)
{
    wchar_t dir[MAX_PATH] = {};
    ::SendMessage(nppData._nppHandle, NPPM_GETPLUGINSCONFIGDIR, MAX_PATH, (LPARAM)dir);
    _snwprintf(out, cch, L"%s\\ActiveTabClose.ini", dir);
    out[cch - 1] = 0;
}

static void loadSettings()
{
    wchar_t ini[MAX_PATH + 32];
    getIniPath(ini, _countof(ini));
    g_enabled = ::GetPrivateProfileIntW(L"Settings", L"Enabled", 1, ini) != 0;
    g_yield   = ::GetPrivateProfileIntW(L"Settings", L"YieldToNative", 1, ini) != 0;

    int mode = (int)::GetPrivateProfileIntW(L"Settings", L"Mode", -1, ini);
    if (mode < MODE_HOVER_ANY || mode > MODE_ACTIVE_ALWAYS)
    {
        // no (valid) Mode yet: migrate the v2 "HoverOnly" key if present, else use the shipped default
        const int legacy = (int)::GetPrivateProfileIntW(L"Settings", L"HoverOnly", -1, ini);
        mode = (legacy == 1) ? MODE_HOVER_ANY
             : (legacy == 0) ? MODE_ACTIVE_ALWAYS
             :                 MODE_HOVER_ACTIVE;
    }
    g_mode = mode;
}

static void saveSettings()
{
    wchar_t ini[MAX_PATH + 32];
    getIniPath(ini, _countof(ini));
    ::WritePrivateProfileStringW(L"Settings", L"Enabled",       g_enabled ? L"1" : L"0", ini);
    ::WritePrivateProfileStringW(L"Settings", L"YieldToNative", g_yield   ? L"1" : L"0", ini);
    wchar_t mode[8];
    _snwprintf(mode, _countof(mode), L"%d", g_mode);
    ::WritePrivateProfileStringW(L"Settings", L"Mode", mode, ini);
}

// One-time hint on first load: Notepad++ gives plugins no way to switch its own
// "Show close button" option off, so offer to open Preferences instead.
static void firstRunPrompt()
{
    wchar_t ini[MAX_PATH + 32];
    getIniPath(ini, _countof(ini));
    if (::GetPrivateProfileIntW(L"State", L"FirstRunDone", 0, ini) != 0)
        return;
    ::WritePrivateProfileStringW(L"State", L"FirstRunDone", L"1", ini);
    saveSettings();                       // writes the shipped defaults

    if (!g_nativeClose)
        return;                           // already off: nothing to ask

    const int r = ::MessageBoxW(nppData._nppHandle,
        L"Active Tab Close Button replaces Notepad++'s own tab close button.\n\n"
        L"While Notepad++'s own button is switched on, this plugin stays inactive. "
        L"Notepad++ does not let plugins change that option, so please switch it off yourself:\n\n"
        L"Settings > Preferences > General > Tab Bar > uncheck \"Show close button\".\n\n"
        L"The plugin switches itself on as soon as you do.\n\n"
        L"Open Preferences now?",
        NPP_PLUGIN_NAME, MB_YESNO | MB_ICONINFORMATION);
    if (r == IDYES)
        ::SendMessage(nppData._nppHandle, NPPM_MENUCOMMAND, 0, IDM_SETTING_PREFERENCE);
}

// ---------------------------------------------------------------------------
// Plugin interface
// ---------------------------------------------------------------------------
void pluginInit(HANDLE hModule)
{
    g_hModule = (HINSTANCE)hModule;
}

bool setCommand(size_t index, const TCHAR *cmdName, PFUNCPLUGINCMD pFunc, ShortcutKey *sk, bool check0nInit)
{
    if (index >= (size_t)nbFunc || !pFunc) return false;

    lstrcpyn(funcItem[index]._itemName, cmdName, menuItemSize);
    funcItem[index]._pFunc      = pFunc;
    funcItem[index]._init2Check = check0nInit;
    funcItem[index]._pShKey     = sk;
    return true;
}

void commandMenuInit()
{
    setCommand(0, TEXT("Enable close button"),                       toggleFeature,   NULL, g_enabled);
    setCommand(1, TEXT("Show on: any hovered tab"),            modeHoverAny,     NULL, g_mode == MODE_HOVER_ANY);
    setCommand(2, TEXT("Show on: active tab, when hovered"),   modeHoverActive,  NULL, g_mode == MODE_HOVER_ACTIVE);
    setCommand(3, TEXT("Show on: active tab, always"),         modeActiveAlways, NULL, g_mode == MODE_ACTIVE_ALWAYS);
    setCommand(4, TEXT("Auto-disable while Notepad++ close button is on"), toggleYield, NULL, g_yield);
}

void toggleFeature()
{
    g_enabled = !g_enabled;
    saveSettings();

    HMENU hMenu = (HMENU)::SendMessage(nppData._nppHandle, NPPM_GETMENUHANDLE, NPPPLUGINMENU, 0);
    if (hMenu)
        ::CheckMenuItem(hMenu, funcItem[0]._cmdID,
                        MF_BYCOMMAND | (g_enabled ? MF_CHECKED : MF_UNCHECKED));

    hookTabBars();
    invalidateAllBars();
}

static void setMode(int mode)
{
    g_mode = mode;
    saveSettings();

    // radio-style check marks on the three "Show on" items
    HMENU hMenu = (HMENU)::SendMessage(nppData._nppHandle, NPPM_GETMENUHANDLE, NPPPLUGINMENU, 0);
    if (hMenu)
        for (int i = 0; i < 3; ++i)
            ::CheckMenuItem(hMenu, funcItem[1 + i]._cmdID,
                            MF_BYCOMMAND | (g_mode == i ? MF_CHECKED : MF_UNCHECKED));

    hookTabBars();
    invalidateAllBars();
}

void toggleYield()
{
    g_yield = !g_yield;
    saveSettings();

    HMENU hMenu = (HMENU)::SendMessage(nppData._nppHandle, NPPM_GETMENUHANDLE, NPPPLUGINMENU, 0);
    if (hMenu)
        ::CheckMenuItem(hMenu, funcItem[4]._cmdID,
                        MF_BYCOMMAND | (g_yield ? MF_CHECKED : MF_UNCHECKED));

    hookTabBars();
    invalidateAllBars();
}

void modeHoverAny()      { setMode(MODE_HOVER_ANY); }
void modeHoverActive()   { setMode(MODE_HOVER_ACTIVE); }
void modeActiveAlways()  { setMode(MODE_ACTIVE_ALWAYS); }

// ---------------------------------------------------------------------------
// Exported functions
// ---------------------------------------------------------------------------
BOOL APIENTRY DllMain(HANDLE hModule, DWORD reasonForCall, LPVOID /*lpReserved*/)
{
    // Keep DllMain trivial: no window/GDI work under the loader lock.
    if (reasonForCall == DLL_PROCESS_ATTACH)
        pluginInit(hModule);
    return TRUE;
}

extern "C" __declspec(dllexport) void setInfo(NppData notpadPlusData)
{
    nppData = notpadPlusData;
    loadSettings();
    g_nativeClose = readNativeCloseFromConfig();
    commandMenuInit();
    hookTabBars();          // tab bars normally exist already; NPPN_READY re-checks
}

extern "C" __declspec(dllexport) const TCHAR * getName()
{
    return NPP_PLUGIN_NAME;
}

extern "C" __declspec(dllexport) FuncItem * getFuncsArray(int *nbF)
{
    *nbF = nbFunc;
    return funcItem;
}

extern "C" __declspec(dllexport) void beNotified(SCNotification *notifyCode)
{
    if (!notifyCode) return;

    switch (notifyCode->nmhdr.code)
    {
    case NPPN_READY:
        hookTabBars();
        invalidateAllBars();
        firstRunPrompt();
        break;

    case NPPN_DARKMODECHANGED:
        invalidateAllBars();            // icons are re-picked for the new theme
        break;

    case NPPN_SHUTDOWN:
        unhookTabBars();
        break;
    }
}

extern "C" __declspec(dllexport) LRESULT messageProc(UINT /*Message*/, WPARAM /*wParam*/, LPARAM /*lParam*/)
{
    return TRUE;
}

extern "C" __declspec(dllexport) BOOL isUnicode()
{
    return TRUE;
}
