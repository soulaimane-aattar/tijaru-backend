# Thermal printing (mobile)

> How Tijaru prints tickets on cheap 80 mm BLE ESC/POS printers, and why. Every rule here was
> verified **on paper** on a WD8007 (2026-11-21). Code: `mobile/src/services/printer/`,
> `mobile/src/hooks/usePrinter.ts`, `mobile/src/components/Print*.tsx`.
> Skill for working on this: `.claude/skills/thermal-printing`.

## Rules (do not break)

| Rule | Why (paper evidence) |
|---|---|
| **Arabic is printed as an image**, never as text | Printer has no usable Arabic font. Codepage sweep `ESC t 0–60, 255` with Windows-1256 bytes: only n=34 shows Arabic glyphs and a full ticket is still unreadable; UTF-8 prints garbage. |
| Image mode = **`ESC * 33`** in 24-dot stripes, each closed by **`ESC J 24`** | `GS v 0` (even in 64-row bands) prints squashed/broken. `ESC 3 24` + LF leaves a white line between stripes that slices the text. `ESC J 24` is gap-free. |
| Every job starts with **1800 NUL bytes + `ESC @`** (`escpos.reset()`) | A job aborted mid-stripe leaves the printer waiting for image bytes; it eats the next job's commands and prints "aaaa…". NULs finish the stripe as blank. |
| BLE writes are **without response**, ≤150 B, 25 ms apart | Acknowledged 150 B writes disconnect the link on a 38 KB image (3/3). Without-response sent 198 KB cleanly. |
| Chunk size is read from the MTU **at print time**, not at connect | iOS negotiates the MTU after `connectToDevice` resolves; read at connect it is 23 → 20-byte chunks, ~8× slower (phone slow, Mac fast, same job). |
| Blank paper is never sent: stripes are cut into inked runs placed with `ESC $`; blank stripes are feed only | BLE is ~6 KB/s and a full stripe is 1.7 KB. −56% bytes on a real ticket. ⚠️ `ESC $` not yet confirmed on paper. |
| Tickets are captured **page by page** (`PrintSheet`) and stitched | Screenshots are taken at device density (3× → 1728 px wide). One picture of a 100-line ticket ≈ 180 MB. |
| Print width is **576 dots** (80 mm) | `PRINT_WIDTH_DOTS`. A 58 mm printer needs 384. |

## What prints how

| Document | Path |
|---|---|
| POS receipt, purchase order | always image |
| Bon | Settings → Printer → *How bons are printed* (`bonPrintMode`, persisted): **Auto** (default) = image if the app language is Arabic or the business / party / any product name contains Arabic, else fast text ticket · **Always image** · **Always text** (Arabic transliterated to Latin, French labels) |

Decision function: `bonNeedsRaster()` in `bon-ticket.ts`.

## Pipeline (image mode)

1. `Printable{Bon,Receipt,PO}` renders inside `<PrintSheet>` (576 pt wide) shown by `<PrintPreview>`.
   The OS text engine shapes Arabic and handles RTL.
2. `PrintSheet` groups its **direct children** into pages of 10 blocks and exposes `chunks()`.
   Each direct child is an unbreakable block → put every product line as a direct child,
   use margins (not `gap` on a wrapper) for spacing.
3. `captureAndConvert(views)` (`bitmap.ts`): per page `captureRef` → Skia resize to 576 px →
   1-bit threshold (gray < 200 = ink, transparent = paper) → `stackBitmaps` into one bitmap.
4. `escpos.buildImage(bitmap, 'esc')` → stripes. Stripes are independent commands, so ticket
   length is unlimited on the printer side (verified: 30 products, 2702 rows, 198 KB, ~35 s, clean).
5. `writeChunked` (`ble-transport.ts`) streams the bytes.

Speed: ~6 KB/s at 150 B / 25 ms. With blank areas skipped a ticket is roughly half the bytes. Text tickets are instant.
Slow, stop-start printing also degrades quality (stripes misalign) — speed and sharpness are linked.

## Layout trap (cost a blank print)

`PrintPreview` shows the 576-pt ticket scaled down. The ticket wrapper **must stay out of flow**
(`position: 'absolute'`): the scroll content height is computed from the ticket's own measured
height, so an in-flow ticket is constrained by 0 on the first pass and collapses — capture fails
with "captured image is blank". Never give a printable an ancestor whose height depends on it.

## Hardware notes (WD8007)

- BLE name `WD8007`, service `18F0`, write characteristic `2AF1`, MTU 185.
- The same device also pairs over classic Bluetooth as `CS3-D32E` (serial port on macOS).
  That channel accepts bytes and **prints nothing** — do not use it.
- `DLE EOT` status queries get no reply.

## Testing without the phone

Scripts in `.claude/skills/thermal-printing/scripts/` drive the real printer from a Mac over BLE
using the **app's own encoder** (`escpos.ts`): render → build payload → send. See the skill.
What this does **not** cover: the on-device capture step (`react-native-view-shot` + Skia).

## Known gaps

- `CP1256` table in `arabic.ts` is wrong (e.g. ء → 0xA4, real 0xC1). Harmless: no Arabic reaches
  the text encoder any more. Arabic text-mode options in the printer debug screen are legacy.
- Chunked capture (`PrintSheet`) verified on the iOS simulator (4 and 60 lines, Arabic); not yet printed from a phone.
