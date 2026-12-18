// SNIPPET: One button that doubles as the status (icon, flash on inner span only, yellow resume)
// Extracted from sample/steam-workshop-mirror-downloader.user.js (lines 2432-2476 when written; search for the function names if they moved).
// Uses helpers defined elsewhere in the sample (el, makeError, hostOf, gmRequest, CONFIG, ...).
// paintState (search it) maps item state -> icon/tooltip; CSS keyframes 'mirror-flash' are injected near the notice code.

    function rowDownloadButton() {
        const btn = el('button',
            'color:#fff;border:none;padding:0 7px;height:18px;font-size:11px;border-radius:2px;cursor:pointer;line-height:18px;flex:none;visibility:hidden;',
            '⬇');
        let mode = 'normal';
        let shown = null; // an emoji showing the download's status instead of the arrow
        let shownFlash = false;
        const SHOWN_BG = 'rgba(255,255,255,0.08)', SHOWN_HOVER = 'rgba(255,255,255,0.18)';
        btn.setMode = (m) => {
            mode = m;
            if (shown) return;
            btn.style.background = DL_PALETTE[mode][0];
            btn.title = mode === 'resume' ? 'Resume the stored partial download' : 'Download this mod';
        };
        // setShown('💾', tip) shows a status; setShown(null) goes back to the arrow
        btn.setShown = (icon, tip, flash) => {
            shown = icon || null;
            btn.textContent = '';
            if (shown) {
                if (flash) {
                    // downloading: yellow like the percentage, and only the symbol flashes
                    const sym = el('span', '', shown);
                    sym.className = 'mirror-flash';
                    btn.appendChild(sym);
                    btn.style.background = DL_PALETTE.resume[0];
                    btn.style.color = '#fff';
                } else {
                    btn.textContent = shown;
                    btn.style.background = SHOWN_BG;
                    btn.style.color = '#c7d5e0';
                }
                btn.title = tip || '';
            } else {
                btn.textContent = '⬇';
                btn.style.color = '#fff';
                btn.setMode(mode);
                if (tip) btn.title += '\n' + tip;
            }
            shownFlash = !!(shown && flash);
        };
        btn.onmouseover = () => { if (!btn.disabled && !shownFlash) btn.style.background = shown ? SHOWN_HOVER : DL_PALETTE[mode][1]; };
        btn.onmouseout = () => { if (!shownFlash) btn.style.background = shown ? SHOWN_BG : DL_PALETTE[mode][0]; };
        btn.setMode('normal');
        return btn;
    }
