"""Send an ESC/POS payload to the WD8007 over BLE (service 18F0 / char 2AF1) like the app does.

usage: ble_send.py <payload> [noack|ack] [gap_seconds]     (needs: pip install bleak)
Default = write-without-response, 150 B chunks, 25 ms gap — the app's settings.
`ack` (acknowledged writes) is known to drop the link on large image jobs; kept for diagnosis only.
"""
import asyncio, sys
from bleak import BleakScanner, BleakClient
SVC = "000018f0-0000-1000-8000-00805f9b34fb"; CH = "00002af1-0000-1000-8000-00805f9b34fb"
async def main():
    data = open(sys.argv[1], "rb").read()
    for attempt in range(2):
        d = await BleakScanner.find_device_by_filter(lambda dev, adv: SVC in adv.service_uuids or dev.name == "WD8007", timeout=12)
        if not d: print("not advertising"); continue
        try:
            async with BleakClient(d, services=[SVC], timeout=15) as c:
                ch = c.services.get_characteristic(CH)
                n = min(150, c.mtu_size - 3); resp = len(sys.argv) > 2 and sys.argv[2] == "ack"; gap = float(sys.argv[3]) if len(sys.argv) > 3 else 0.025
                print("connected mtu", c.mtu_size, "props", ch.properties, "chunk", n, flush=True)
                for i in range(0, len(data), n):
                    try:
                        await c.write_gatt_char(ch, data[i:i+n], response=resp)
                    except Exception:
                        print("died at byte", i, "of", len(data), flush=True); raise
                    await asyncio.sleep(gap)
                print("sent", len(data), flush=True); await asyncio.sleep(2); return
        except Exception as e:
            print("attempt", attempt, "failed:", repr(e), flush=True); await asyncio.sleep(2)
asyncio.run(main())
