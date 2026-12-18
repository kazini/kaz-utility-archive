================================================================================
OWB - TTIO / UTCM ICON COMPAT (override patch)
================================================================================
Author: Kazini
Version: 2.0
Built: 2026-12-16
Files: 9 override icons + 1 localisation file (plus this README and comparisons\)

This is a TRUE PATCH: it does not duplicate TTIO's art. It changes only the
files where a different version needs to win.

--------------------------------------------------------------------------------
HOW IT WORKS / WHAT IT NEEDS
--------------------------------------------------------------------------------
- TTIO Redux (3546597663) must be ENABLED and loaded immediately before this
  mod. It supplies all ~1,000 crisp icons and the 8 menu sounds.
- UTCM (3462816659) supplies the .gfx sprite definitions and the icons for the
  merged techs. It is enabled earlier in the load order.
- This mod is LAST, so its 9 icons and 1 localisation file override the earlier
  versions. TTIO and UTCM are REQUIRED, not optional: without TTIO, ~1,000
  icons have no provider and this patch is effectively non-functional; without
  UTCM, the .gfx sprite definitions for the merged techs are missing.
  List both in dependencies={} and, when publishing, add them as Required
  Items on the Workshop item so subscribers see the requirement. HOI4's own
  dependencies field only warns - the engine has no hard dependency flag.
- No game code, no .gfx remapping: TTIO Redux has no .gfx files. It places
  .dds files at the same paths OWB already references, so a "reference-only"
  patch cannot reproduce its art. The art must come from TTIO itself.

--------------------------------------------------------------------------------
RULES USED TO BUILD THE PATCH
--------------------------------------------------------------------------------
  1. UTCM identical to OWB -> TTIO's file wins (handled by TTIO itself).
  2. UTCM different from OWB -> keep OWB's file by default. This mod contains
     those OWB copies so they override both TTIO and UTCM.
  3. Localisation -> UTCM's version (854 keys vs OWB/TTIO's 836; adds names for
     the merged tech equipment and fixes an empty "Recon Aircraft" key).
  4. Sounds -> TTIO's, supplied by TTIO itself; this mod copies none of them.
     To revert to OWB's quieter encode, copy them from mod\oldworldblues\
     sound\menu\ into this mod's sound\menu\.

--------------------------------------------------------------------------------
RULES USED TO DECIDE THE CASE-BY-CASE FILES
--------------------------------------------------------------------------------
A. DEFAULT: follow rule 2 (keep OWB). UTCM's changes are not documented as
   visual improvements, so the burden of proof is on changing anything.
B. OVERRIDE ONLY FOR A CLEAR WIN. Switch away from OWB only when one version is
   obviously better by the criteria below - never for "different but equal".
C. CRITERIA, in priority order:
   1. Detail / resolution: crisper edges, more readable at small icon size.
   2. Subject fidelity: the icon must still depict the same thing. A version
      that changes the subject or loses detail is rejected.
   3. Fallout aesthetic: prefer Fallout 3 / New Vegas styling over Fallout 4 /
      76, and reject non-canon elements (TTIO's stated goal).
   4. Silhouette/clarity at ~64-128 px, since these are tech-tree icons.
   5. Consistency with the surrounding icon set (same style as neighbours).
   6. If OWB and UTCM are visually near-identical, keep OWB (no reason to move).
D. If TTIO has no file for that path, the choice is only OWB vs UTCM; keep OWB
   unless UTCM is clearly better.
E. User preference overrides all of the above (see the deathclaw, #7).

--------------------------------------------------------------------------------
HOW THE IMAGES WERE ANALYZED
--------------------------------------------------------------------------------
- Every .dds in OWB, UTCM and TTIO was inventoried by relative path.
- SHA-256 hashes and byte sizes identified which files were truly identical;
  this separated "UTCM == OWB" from the 9 genuine conflicts.
- The 9 conflicting .dds files were opened with Pillow, converted to RGBA,
  resized uniformly, and composited into labelled three-column sheets
  (OWB | UTCM | TTIO). The sheets are preserved in comparisons\.
- Sounds were inspected by parsing WAV headers (duration, channels, sample
  rate, bit depth, peak amplitude) - see comparisons\SOUND_INFO.txt.
- No files were taken from TTR / TTR-compat; they are for the old discontinued
  icon overhaul and are not enabled.

--------------------------------------------------------------------------------
THE 9 DECISIONS
--------------------------------------------------------------------------------
1. gfx\interface\buildings\building_icon_strip.dds
   CHOSEN: OWB. OWB 211,728 B | UTCM 347,152 B | TTIO: none.
   OWB's familiar strip; UTCM's larger strip looked mostly blank when scaled.
   Rule D - no clear improvement, keep OWB.

2. gfx\interface\equipment\cosmetic\warrior_equipment_icon_weapon_modifications.dds
   CHOSEN: OWB. OWB 14,528 B | UTCM 14,528 B | TTIO 16,512 B.
   OWB/UTCM are the same small gadget; TTIO's crisper scoped rifle is a
   different weapon, so criterion 2 blocked the switch. Reversible.

3. gfx\interface\equipment\cosmetic\pa\apa_armour_icon_bos.dds
   CHOSEN: OWB. All three 31,328 B.
   OWB is the most detailed gold/black suit; TTIO darker, UTCM a different suit.

4. gfx\interface\equipment\cosmetic\pa\apa_armour_icon_desert.dds
   CHOSEN: OWB. All three 31,328 B.
   OWB's bright, detailed armour beat UTCM's plain grey and TTIO's dark version.

5. gfx\interface\equipment\generic\basic_supply_transport_tech_icon.dds
   CHOSEN: OWB. All three 31,328 B.
   OWB's orange cart is the most readable; the others are just recolours.

6. gfx\interface\equipment\generic\chariot_icon.dds
   CHOSEN: OWB. OWB 29,388 B | UTCM 31,328 B | TTIO 29,388 B.
   OWB's detailed vehicle/creature beat TTIO's flat outline and UTCM's vehicle.

7. gfx\interface\equipment\generic\deathclaw_savage_equipment.dds
   CHOSEN: UTCM (changed by request). All three 31,328 B.
   OWB and UTCM are near-identical fiery deathclaw heads; TTIO's tiny black
   skeleton loses detail. Rule E overrode the "keep OWB" default.

8. gfx\interface\equipment\generic\t_60_icon.dds
   CHOSEN: OWB. OWB 15,484 B | UTCM 31,328 B | TTIO 31,328 B.
   OWB is small and low-res while the others are full-res; TTIO's green design
   is the most distinctive. Kept OWB by rule A - switch to TTIO if desired.

9. gfx\interface\technologies\shock_tactics.dds
   CHOSEN: OWB. OWB 14,528 B | UTCM 16,512 B | TTIO: none.
   OWB's "VII" boot icon vs UTCM's grey hand; neither is an improvement.

--------------------------------------------------------------------------------
HOW TO CHANGE A DECISION
--------------------------------------------------------------------------------
Copy the version you want INTO this mod, overwriting the existing file:

    mod\owb-improvements\owb-ttio-utcm-compat\<path>

Sources:
    OWB  : mod\oldworldblues\<path>
    UTCM : mod\owb-improvements\3462816659_ultimate_tech_compatibility_mod\<path>
    TTIO : mod\owb-improvements\3546597663_tech_tree_icon_overhaul\<path>
           (only for the 7 with a TTIO size listed above)

Close the game/launcher first. No dlc_load.json edit is needed - this mod is
last, so any file dropped into it wins.

When publishing, the local .mod file in \mod is NOT uploaded; only this folder
and descriptor.mod are. descriptor.mod has no path= entry (correct for upload),
and a thumbnail.png (<1 MB) must be added at the mod root before uploading.
================================================================================
