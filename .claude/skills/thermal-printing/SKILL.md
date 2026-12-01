---
name: thermal-printing
description: Use when touching ticket printing in Tijaru mobile — ESC/POS, BLE printer (WD8007), Arabic on receipts/bons, image vs text mode, long tickets, PrintSheet/Printable components, garbled or cut prints, "print doesn't work", or when asked to test-print from the Mac.
---

# Thermal printing (Tijaru mobile)

Read `backend/docs/04-printing.md` first — it holds the rules and the paper evidence behind each.

## Non-negotiables (all verified on paper, WD8007)

1. **Arabic = image mode.** No codepage / UTF-8 text mode prints readable Arabic. Do not retry text mode for Arabic.
2. **Image = `ESC * 33`, 24-dot stripes, each ended by `ESC J 24`.** Not `GS v 0` (broken), not `ESC 3 n` + LF (white lines).
3. **Every job starts with `escpos.reset()`** (1800 NUL + `ESC @`). Never send a bare `ESC @`.
4. **BLE: write-without-response, ≤150 B, 25 ms gap.** Acknowledged writes drop the link on images.
5. **Printables render inside `<PrintSheet>`**; every product line is a direct child (one block). No wrapper `View` with `gap` around the lines — it becomes one giant page and defeats chunked capture.
6. Width 576 dots. Pure black on white, no tints, no hairlines under 2 px.

## Where things are (`mobile/`)

| Concern | File |
|---|---|
| ESC/POS bytes (image, reset, cut, QR, `stackBitmaps`) | `src/services/printer/escpos.ts` |
| View → 1-bit bitmap, page by page | `src/services/printer/bitmap.ts` |
| BLE link, chunked write, persisted printer settings | `src/services/printer/ble-transport.ts` |
| Image-or-text decision for bons (`bonNeedsRaster`, `BonPrintMode`) | `src/services/printer/bon-ticket.ts`, `types.ts` |
| Print orchestration + typed errors | `src/hooks/usePrinter.ts` |
| Paged container / on-screen overlay | `src/components/PrintSheet.tsx`, `PrintPreview.tsx` |
| Layouts | `src/components/Printable{Bon,Receipt,PO}.tsx` |
| User setting (auto / image / text) | `app/settings/index.tsx` |
| Diagnostics screen | `app/settings/printer-debug.tsx` |
| Tests | `__tests__/{escpos,bon-ticket,text-ticket,arabic}.test.ts` |

## Verify on real paper from the Mac

Never claim a printing change works from unit tests alone — print it. The printer must be on and
**not connected to the phone** (it stops advertising while connected).

```bash
S=.claude/skills/thermal-printing/scripts; T=$(mktemp -d)
python3 -m venv $T/venv && $T/venv/bin/pip -q install bleak pillow
$T/venv/bin/python $S/render_ticket.py 30 $T/t.bin            # 30 products ≈ long ticket; also writes t.bin.png
node $S/build_payload.mjs "$PWD/mobile/src/services/printer/escpos.ts" $T/t.bin $T/t.payload   # app's own encoder
$T/venv/bin/python -u $S/ble_send.py $T/t.payload              # prints
```

- Look at `t.bin.png` before printing (Pillow needs raqm for Arabic shaping; check `PIL.features.check('raqm')`).
- You cannot see the paper: **ask the user for a photo** and read it. Label test variants on the ticket itself (A/B/C) so the photo is unambiguous.
- Do not use the macOS serial port `/dev/cu.CS3-D32E`: it accepts bytes and prints nothing.
- After an aborted send, the next print may start with garbage unless it begins with `escpos.reset()`.
- This covers encoder + transport + printer. It does **not** cover on-device capture (view-shot + Skia) — that needs the app on a phone.

## Verify the capture step on the simulator (no printer needed)

BLE does not exist on the simulator, so call the capture directly: temporarily render
`<PrintPreview><PrintableBon ref=… /></PrintPreview>` from `app/_layout.tsx` behind an env flag,
run `captureAndConvert(ref.current.chunks())` in an effect and `console.log` pages / rows / ink bytes.
Expect rows ≈ ticket height in points and ink > 0. Remove the probe afterwards.

- Do **not** start Metro with `CI=1`: it disables file watching and the app keeps running stale JS.
- Uninstall any old `com.souldev.tijaru` build from the simulator; it answers the `exp+tijaru://` dev link and lacks newer native modules.
- "captured image is blank (N page(s), 24–48 rows)" = pages collapsed to their padding → an ancestor is constraining the ticket's height (see docs, *Layout trap*).

## Checklist for a printing change

1. Root cause from paper/photo, not from guesses. One variable per test print.
2. Unit test the byte-level behaviour in `__tests__/escpos.test.ts` / `bon-ticket.test.ts`.
3. `npm test -- __tests__/escpos.test.ts __tests__/bon-ticket.test.ts __tests__/text-ticket.test.ts __tests__/arabic.test.ts`
4. `npx tsc --noEmit --ignoreDeprecations 6.0` (plain `tsc --noEmit` aborts on a tsconfig deprecation and reports nothing).
5. Print from the Mac with the app encoder; get the photo.
6. Print the same document from the app on a phone.
7. Update `backend/docs/04-printing.md` if a rule changed; log the step (`document-step`).
