import {
  DEFAULT_PALETTE_SLOT_CELLS,
  findDefaultSlotForOfficialIndex,
  findNearestOfficialPaletteCell,
  officialPaletteCellFromIndex,
} from "../config/officialPalette.js";
import {
  basicPaletteConfigCommand,
  colorCommand,
  paletteConfigCommand,
  type DrawCommand,
} from "../protocol/commands.js";
import type { ColorMode } from "../types.js";

export interface ScheduledColorEntry {
  colorIndex: number;
  colorHex: string;
  pixelCount: number;
  /** Layer rank for Painter's Algorithm overpainting (lower = painted earlier). */
  painterRank: number;
  /** Target right-side Switch palette slot (0..8). */
  slotIndex: number;
  /** Commands required to activate this color (empty if already active!). */
  activateCommands: DrawCommand[];
  /** Self-contained commands to re-activate this color from a fresh default canvas state (for recovery). */
  recoveryActivateCommands: DrawCommand[];
  /** Whether this entry relies on `BC` (official 7x12 picker) relative state. */
  usesBasicPalette: boolean;
  /** Official grid cell if using `BC` or default slot. */
  officialCell?: { row: number; col: number };
}

export interface FastPaletteSchedule {
  needsBasicPaletteReset: boolean;
  entries: ScheduledColorEntry[];
}

// Perceptual Oklab threshold (~Delta-E 1.2) below which a custom palette color
// is visually indistinguishable from a built-in 7x12 official swatch and can use
// fast `BC` (~1.8s) instead of slow HSV `PC` (~6-35s).
const CUSTOM_TO_OFFICIAL_OKLAB_THRESHOLD = 0.012;
const DYNAMIC_BC_SLOT = 8;
const DYNAMIC_PC_SLOT = 7;

interface RawColorSummary {
  colorIndex: number;
  colorHex: string;
  pixelCount: number;
}

function orderByGridTsp<T extends { row: number; col: number }>(
  items: readonly T[],
  startRow: number,
  startCol: number,
): T[] {
  if (items.length <= 1) {
    return [...items];
  }

  const remaining = [...items];
  const ordered: T[] = [];
  let curRow = startRow;
  let curCol = startCol;

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestDist = Number.POSITIVE_INFINITY;

    for (let i = 0; i < remaining.length; i += 1) {
      const item = remaining[i]!;
      const dist = Math.abs(item.row - curRow) + Math.abs(item.col - curCol);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
        if (dist === 0) {
          break;
        }
      }
    }

    const [picked] = remaining.splice(bestIdx, 1);
    if (!picked) {
      break;
    }
    ordered.push(picked);
    curRow = picked.row;
    curCol = picked.col;
  }

  return ordered;
}

export function buildFastPaletteSchedule(
  colors: readonly RawColorSummary[],
  colorMode: ColorMode,
  startColorIndex: number,
): FastPaletteSchedule {
  if (colors.length === 0) {
    return { needsBasicPaletteReset: false, entries: [] };
  }

  if (colorMode === "mono") {
    const primary = colors[0]!;
    const slotIndex = Math.max(0, Math.min(8, startColorIndex));
    const needsSelect = slotIndex !== 0;
    const activate = needsSelect ? [colorCommand(slotIndex)] : [];
    return {
      needsBasicPaletteReset: false,
      entries: [
        {
          colorIndex: primary.colorIndex,
          colorHex: primary.colorHex,
          pixelCount: primary.pixelCount,
          painterRank: 0,
          slotIndex,
          activateCommands: activate,
          recoveryActivateCommands: activate,
          usesBasicPalette: false,
        },
      ],
    };
  }

  // Classify colors into:
  // 1. Preloaded default slots (Slots 0..8 already loaded on entry!)
  // 2. Official 7x12 colors configured via `BC` on Slot 8 (0 DpadUp steps, no redundant `C`!)
  // 3. True custom HSV colors configured via `PC` on Slot 7 (keeps Slot 8's BC cursor untouched!)
  //
  // Painter's Algorithm priority:
  // Large dominant base colors (>15% of total painted pixels) go FIRST so they can
  // overpaint smaller foreground accents using 27x27 / 19x19 / 13x13 brushes!
  const totalPixels = colors.reduce((sum, c) => sum + c.pixelCount, 0);
  const largeThreshold = Math.max(256, Math.floor(totalPixels * 0.12));

  type Classified = RawColorSummary & {
    defaultSlot: number | null;
    officialCell: { row: number; col: number; index: number } | null;
    isLarge: boolean;
  };

  const classified: Classified[] = colors.map((c) => {
    const normalizedHex = c.colorHex.toLowerCase();
    let defaultSlot: number | null = null;
    let officialCell: { row: number; col: number; index: number } | null = null;

    if (colorMode === "official") {
      const cell = officialPaletteCellFromIndex(c.colorIndex);
      officialCell = { row: cell.row, col: cell.col, index: cell.index };
      defaultSlot = findDefaultSlotForOfficialIndex(cell.index);
    } else {
      // Custom palette mode: check exact/near-exact match against built-in 84 official colors!
      const nearestOfficial = findNearestOfficialPaletteCell(
        normalizedHex,
        CUSTOM_TO_OFFICIAL_OKLAB_THRESHOLD,
      );
      if (nearestOfficial) {
        officialCell = {
          row: nearestOfficial.row,
          col: nearestOfficial.col,
          index: nearestOfficial.index,
        };
        defaultSlot = findDefaultSlotForOfficialIndex(nearestOfficial.index);
      }
    }

    return {
      ...c,
      colorHex: normalizedHex,
      defaultSlot,
      officialCell,
      isLarge: c.pixelCount >= largeThreshold,
    };
  });

  // Partition into:
  // - largeBase: large regions sorted descending by area (for max overpainting compression!)
  // - smallDefault: small colors already sitting in untouched default slots
  // - smallOfficial: small colors using BC on Slot 8 (ordered by 7x12 grid TSP!)
  // - smallCustom: small true custom HSV colors using PC on Slot 7
  const largeBase = classified
    .filter((c) => c.isLarge)
    .sort((a, b) => b.pixelCount - a.pixelCount || a.colorIndex - b.colorIndex);
  const smallRest = classified.filter((c) => !c.isLarge);

  // Determine if Slot 7 or Slot 8 default color is in smallRest — draw them BEFORE
  // any dynamic reconfiguration overwrites Slot 7 or Slot 8!
  const smallDefault = smallRest
    .filter((c) => c.defaultSlot !== null)
    .sort((a, b) => {
      // Prioritize default Slot 0 (already active!) and Slots 7/8 before they could be overwritten,
      // then descending pixel count for Painter's Algorithm.
      const aPri = a.defaultSlot === 0 ? -2 : a.defaultSlot === DYNAMIC_BC_SLOT || a.defaultSlot === DYNAMIC_PC_SLOT ? -1 : 0;
      const bPri = b.defaultSlot === 0 ? -2 : b.defaultSlot === DYNAMIC_BC_SLOT || b.defaultSlot === DYNAMIC_PC_SLOT ? -1 : 0;
      return aPri - bPri || b.pixelCount - a.pixelCount || a.colorIndex - b.colorIndex;
    });

  const smallOfficialRaw = smallRest
    .filter((c) => c.defaultSlot === null && c.officialCell !== null)
    .map((c) => ({
      ...c,
      row: c.officialCell!.row,
      col: c.officialCell!.col,
    }));

  const smallCustom = smallRest
    .filter((c) => c.defaultSlot === null && c.officialCell === null)
    .sort((a, b) => b.pixelCount - a.pixelCount || a.colorIndex - b.colorIndex);

  // Track slot ownership dynamically so we never assume a default slot is intact
  // after it has been overwritten!
  const defaultSlotIntact = new Array<boolean>(9).fill(true);
  let slot8Row = DEFAULT_PALETTE_SLOT_CELLS[DYNAMIC_BC_SLOT]!.row;
  let slot8Col = DEFAULT_PALETTE_SLOT_CELLS[DYNAMIC_BC_SLOT]!.col;
  let activeSlot = 0; // Canvas enters with Slot 0 (#000000) active!
  let needsBasicPaletteReset = false;

  const orderedClassified: Classified[] = [];

  // Put largeBase first (if any largeBase uses default Slot 0, even better!),
  // then intact default slots (so Slot 7/8 defaults are drawn before overwrite),
  // then 7x12 TSP-ordered official colors, then custom PC colors.
  // Check if a largeBase color would overwrite Slot 7/8 while smallDefault needs it —
  // only matters if largeBase has a non-default color. Still fine because if overwritten,
  // our state machine detects `!defaultSlotIntact[slot]` and cleanly uses BC 8!
  orderedClassified.push(...largeBase);

  // Advance virtual slot8Row/slot8Col for largeBase BC items to seed TSP cleanly.
  let tspSeedRow = slot8Row;
  let tspSeedCol = slot8Col;
  for (const c of largeBase) {
    if (c.defaultSlot === null && c.officialCell !== null) {
      tspSeedRow = c.officialCell.row;
      tspSeedCol = c.officialCell.col;
    }
  }

  const smallOfficial = orderByGridTsp(smallOfficialRaw, tspSeedRow, tspSeedCol);
  orderedClassified.push(...smallDefault, ...smallOfficial, ...smallCustom);

  const entries: ScheduledColorEntry[] = [];

  for (let rank = 0; rank < orderedClassified.length; rank += 1) {
    const item = orderedClassified[rank]!;

    // Case 1: Color is still intact in its preloaded default slot!
    if (item.defaultSlot !== null && defaultSlotIntact[item.defaultSlot]) {
      const slot = item.defaultSlot;
      const activateCommands = activeSlot === slot ? [] : [colorCommand(slot)];
      const recoveryActivateCommands = slot === 0 ? [] : [colorCommand(slot)];
      activeSlot = slot;
      entries.push({
        colorIndex: item.colorIndex,
        colorHex: item.colorHex,
        pixelCount: item.pixelCount,
        painterRank: rank,
        slotIndex: slot,
        activateCommands,
        recoveryActivateCommands,
        usesBasicPalette: false,
        ...(item.officialCell ? { officialCell: { row: item.officialCell.row, col: item.officialCell.col } } : {}),
      });
      continue;
    }

    // Case 2: Official 7x12 swatch (or custom color matching an official swatch) ->
    // reconfigure Slot 8 directly via `BC 8 row col` (0 DpadUp, no redundant `C`!).
    if (item.officialCell !== null) {
      needsBasicPaletteReset = true;
      const cmd = basicPaletteConfigCommand(DYNAMIC_BC_SLOT, item.officialCell.row, item.officialCell.col);
      defaultSlotIntact[DYNAMIC_BC_SLOT] = false;
      slot8Row = item.officialCell.row;
      slot8Col = item.officialCell.col;
      activeSlot = DYNAMIC_BC_SLOT;
      entries.push({
        colorIndex: item.colorIndex,
        colorHex: item.colorHex,
        pixelCount: item.pixelCount,
        painterRank: rank,
        slotIndex: DYNAMIC_BC_SLOT,
        activateCommands: [cmd],
        recoveryActivateCommands: [cmd],
        usesBasicPalette: true,
        officialCell: { row: item.officialCell.row, col: item.officialCell.col },
      });
      continue;
    }

    // Case 3: True custom HSV color -> reconfigure Slot 7 directly via `PC 7 #RRGGBB`
    // (no redundant `C`, preserves Slot 8's BC relative tracking!).
    const cmd = paletteConfigCommand(DYNAMIC_PC_SLOT, item.colorHex);
    defaultSlotIntact[DYNAMIC_PC_SLOT] = false;
    activeSlot = DYNAMIC_PC_SLOT;
    entries.push({
      colorIndex: item.colorIndex,
      colorHex: item.colorHex,
      pixelCount: item.pixelCount,
      painterRank: rank,
      slotIndex: DYNAMIC_PC_SLOT,
      activateCommands: [cmd],
      recoveryActivateCommands: [cmd],
      usesBasicPalette: false,
    });
  }

  // Keep unused variables referenced cleanly for clarity.
  void slot8Row;
  void slot8Col;

  return {
    needsBasicPaletteReset,
    entries,
  };
}
