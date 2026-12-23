# Universal Servo Programmer for macOS

*Formerly Axon Servo Programmer (repo `axon-servo-programmer-mac`; old links redirect here).* An unofficial Mac app for programming **Axon servos** and **AGFRC servos** with the Axon (or AGFRC) USB programmer.

> **Pre-release.** This is early software. It has been checked on real Axon MINI (AAS), Axon MAX (UPL) and AGFRC A81BHMW (AGF) servos, but not on every model or firmware. Please read the [disclaimer](#disclaimer) before using it.

Axon servos are popular in FIRST Tech Challenge (FTC) because they are strong, programmable and report their position through a fourth feedback wire. The catch is that Axon's programming software only runs on Windows, so teams working on MacBooks end up borrowing a school laptop or a teammate's PC just to change a range or flip a servo's direction before a match. This app lets FTC teams (and anyone else using Axon servos) do all of that on a Mac: plug in the programmer, adjust settings like Range, Sensitivity and Inversion, and write them in seconds. The setting names match the Windows software, so existing team guides and tutorials still make sense.

> Not affiliated with or endorsed by Axon, AGFRC or *FIRST*. Written from scratch by studying how the official Windows tools (Axon v1.0.5 and AGFRC AllInV2 3.76) talk to the programmer.

## What you need
- **An Axon or AGFRC servo programmer** (the USB box the servo plugs into, USB ID `0471:13AA`). This app talks to the programmer, not directly to the servo, so it does nothing without one.
- A **data** USB cable. A USB-A → USB-C adapter or hub is fine; the Mac sees the programmer the same way.
- A Mac with **Apple Silicon** (M1 or newer) running macOS 11 or later.

## Compatibility
- Works with the original Axon Servo Programmer (USB ID `0471:13AA`), the one used with Axon's Windows software v1.0.5, and the servos that software can program (it detects them as **AAS** or **UPL** types). Tested against the Windows software with an original Axon MINI, which reads as AAS with the full settings page, and an original Axon MAX, which reads as UPL with only Inversion, PWM Power and ProPTL. Both apps show the same settings and values.
- **AGFRC servos** (identify type `0x33`, shown as **AGF**), for example ones that read as **A81BHMW**. AGFRC's Windows software is a newer build of Axon's: same programmer, same packets, plus this extra servo type with a 43-byte settings block. Axon's software doesn't know the type, which is why these servos do nothing there. The AGF page shows the same settings as AGFRC's software (Travel Range L/R, Servo Neutral, Sensitivity, PWM Power, Damping, Soft Start level, Lose PPM Protection, Over Load Protection, OTP/OCP on firmware that has them, and the FUTABA SR / SANWA SR / FUTABA UR signal modes). Reading and writing are confirmed working on a real AGFRC A81BHMW (firmware `V320102`). OTP/OCP has only been tested against the simulated servo so far, because that firmware doesn't have them.
- **Axon MK2** (the newer MK2 programmer and MINI/MAX MK2 servos) uses Axon's separate "Software MK2". It hasn't been tested with this app. If an MK2 programmer has a different USB ID, the app simply won't see it and won't touch it.
- **Switch Mode (CR / Servo)** switches an original Axon MINI (`SA33`) or MAX (`SA81BHMW`) between Servo Mode and continuous-rotation (CR) Mode, like the **Mode** button in Axon's Windows software. Pick the servo's mode from the built-in list and the app downloads Axon's official `.sfw` file from Axon's own link, checks it against the file's known SHA-256 and keeps a verified copy for offline use (the files aren't shipped with the app). You can also choose a `.sfw` file from your Mac; it gets the same checks, plus a warning if it isn't one of Axon's official files. The list also has **AGFRC's official Regular (servo) and Winch (CR) files** for SA33, SA18, SA30BHM, SA53BLWP, SA66BVMW, SA73BLWP, SA75BHLW and SA81FHMW/FHSW/FHXW, downloaded from agfrc.com and checked the same way. AGFRC's Regular SA33 file is byte-for-byte the same as Axon's MINI Servo Mode file. Axon MK2 servos (they need the Programmer MK2), the Axon MICRO+ (no files published), AGFRC models whose files aren't in the list, and other generic servos are listed but can't be flashed. **Not yet tested on a real servo**: it was rebuilt from the Windows software and checked against a simulated boot loader with all four of Axon's files. Keep Axon's Windows software as a backup until it has been confirmed on hardware. AGF servos (AGFRC's own type) can only be switched with AGFRC's official file for their exact model from the built-in list, never with a file from your Mac. AGFRC's own software allows the same. Flashing AGFRC's older files can change how the servo reports itself (an AGF SA33 reads as AAS after the Regular file).

## Safety
The app is built so it can't brick a servo:
- Firmware commands are blocked at the lowest level; only read, write-settings, identify and factory-default commands can be sent, except by **Switch Mode**, which is the only code that can send the firmware commands and only while it runs.
- **Switch Mode** checks everything before erasing: the file must be an Axon `.sfw` whose model matches the servo (an `SA33` file only goes on an `SA33` servo), it must be the servo you read, the servo's boot loader must match the file (the Windows "Error 1030" check), and the file may not touch the boot loader area or write anywhere it didn't erase first. Every erase and write must be confirmed by the servo, or the flash stops. If a flash stops part way, the servo keeps its boot loader, and **Switch Mode** offers to flash it again.
- A write only changes the same bytes the Windows software changes. Calibration and identity bytes are always copied back unchanged.
- Writes are refused if a different servo was plugged in since it was read, or if the servo's data looks blank or corrupted.
- **Default (Factory)** only works on AAS servos. The Windows software greys it out for UPL and AGF servos, so this app does too.
- AGF servos: only the settings area at the start of the block is ever sent (24 bytes, or 28 with OTP/OCP), exactly like AGFRC's software. Name, date and unknown bytes are never sent.
- Every write is read back and verified, and a backup is saved every time a servo is read.

## Features
- Every setting from the Windows tool, using the same names (see table below)
- Detects the programmer and servo being plugged in or out, and reads the servo automatically, like the Windows tool
- Shows exactly what will change before writing, then reads the servo back to verify
- Automatic backup every time a servo is read, with one-click restore
- Save and load profiles to set up a whole robot the same way
- Activity log in the sidebar, kept until you clear it (⌘L to show/hide)
- Settings (⌘,): themes (System, Light, Dark, Midnight, Aurora, Sunset, Liquid Glass), log history options, cache and backup management
- Built-in updates from GitHub Releases (automatic check, download and install)
- Confirmations for anything that discards or overwrites
- Demo mode to try it without hardware

## Setting names (Windows → Mac)
| Windows | Mac app | Notes |
|---|---|---|
| Range / Servo Angle | Range | 1–255 |
| Middle Position / Servo Neutral | Middle Position | −127…127 |
| Sensitivity (Deadband) | Sensitivity | Ultra High / High / Medium / Low |
| Max Power / PWM Power % | Max Power | 100–255, shown as % |
| Damping Factor | Damping Factor | 50–600 |
| PPM Range | PPM Range | 500~2500 / 900~2100 / 1100~1900 µs, under *Advanced signal settings* |
| Lose PPM Protection | Lose PPM Protection | Release / Keep Position / Go Neutral Position |
| Narrow Band, SANWA SSR | Narrow Band, SANWA SSR | Rescale Range when toggled, like Windows; under *Advanced signal settings* |
| Inversion, Soft Start | Inversion, Soft Start | |
| Over Load Protection, Level 1–3 | Over Load Protection | PWM % and time per level (0.1 s, like Windows) |
| ProPTL (UPL servos) | ProPTL | 0–255, shown in seconds (30 = 3.0 s) |
| Default | Default (Factory) | |

Firmware updates other than Axon's Servo/CR Mode files are **not** included.

## Install
1. Download the `.dmg` from [Releases](../../releases) (Apple Silicon).
2. Drag the app into **Applications**.
3. The app isn't notarised by Apple, so the first time run this in Terminal:
   ```
   xattr -cr "/Applications/Universal Servo Programmer.app" && codesign --force --deep --sign - "/Applications/Universal Servo Programmer.app"
   ```
4. Coming from **Axon Servo Programmer** (0.1.x, previously numbered 1.x)? Install this app the same way and delete the old one. Your settings, backups and activity log are copied across the first time you open it. The old app can't update itself to this one because the name changed.

## Disclaimer
This software is provided **"as is", without warranty of any kind**. It is an independent, unofficial project and is not made, supported or endorsed by Axon or AGFRC. It was built by reverse engineering the official Windows tools and may contain mistakes, may not support every servo or programmer version, and may stop working if Axon or AGFRC change their hardware or firmware.

By using it you accept that **you do so at your own risk**. The author and contributors are not responsible for any damage to servos, programmers, robots or other equipment, for lost settings, or for any other loss, including problems at competitions. Before relying on it:

- Check the values after every write (the app reads them back for you, but look before you compete).
- Keep the official Windows software available as a backup.
- Use **Restore Backup** or **Default (Factory)** if a servo behaves strangely.

If something doesn't work, please [open an issue](../../issues) rather than assuming it will be fixed.

## Releasing
Bump `version` in `package.json` (and add `release-notes/vX.Y.Z.md`), then push to `main`. GitHub Actions builds and signs the app on a Mac runner and publishes a pre-release with the DMG attached. The in-app updater picks it up from there.

## Build from source
```bash
npm install
npm start          # run the app
npm test           # protocol tests
npx @electron/packager . "Universal Servo Programmer" --platform=darwin --arch=arm64 \
  --icon=build/icon.icns --asar --out=dist --extend-info=build/extra.plist
```

## How it works
The programmer is a USB HID device (VID `0x0471`, PID `0x13AA`). Each exchange is a 64-byte report:

```
out: [0x04, cmd, addrHi, addrLo, len (<=59), data...]
in : [id, status, error, -, -, data...]
```

| Cmd | Meaning |
|-----|---------|
| `0x91` / `0x90` | Programmer status / init |
| `0x8A` | Identify servo (type + firmware) |
| `0xCD` | Read the parameter block (95 bytes; 43 for AGF) |
| `0xCB` | Write the parameter block |
| `0x5A` | Factory default |
| `0x80`–`0x83` | Firmware (Mode button only): enter boot loader, key exchange, erase/write step, leave boot loader. See [`src/protocol.js`](src/protocol.js) `flashFirmware` and [`src/firmware.js`](src/firmware.js) for the `.sfw` format. |

Identify returns 4 bytes: type, then three firmware bytes (`V320102` = `32 01 02`). Types: `03` AAS, `04` UPL, `02` ANS, `33` AGF.

AGF block (43 bytes): `01` damping, `02` sensitivity, `06` PWM power, `08`/`09` travel range L/R, `0A` soft start level (11 = `FF`), `0C–0E` overload PWM (×100/255 %), `0F–11` overload time (×0.077 s), `12` signal mode byte, `14` flags (bit 0 inversion, 3 go-neutral, 4 FUTABA SR, 6 lose-PPM protection, 7 SANWA SR / FUTABA UR), `16–17` neutral (int16 little endian), `18` OTP °C, `19` OCP ×0.1 A, `1F–21` manufacture day/month/year, `22–29` name.

The byte layouts are documented in [`src/protocol.js`](src/protocol.js).

## Project layout
- `src/protocol.js` – protocol + parameter encoding, with a simulated servo for tests and demo mode
- `src/firmware.js` – reads and checks Axon `.sfw` Mode firmware files
- `src/hid.js` – WebHID transport
- `src/app.js`, `src/index.html`, `src/styles.css` – interface
- `main.js`, `preload.js` – Electron main process
- `test/` – `node --test` suite
- `scripts/mkudzo.py` – builds a compressed `.dmg` on Linux (`zlib` or `bzip2`)

## Changelog
Versions before 0.2.0 were released as "Axon Servo Programmer" and originally numbered 1.x (1.4.3 is now 0.1.43, 1.4.0 is 0.1.40, and so on).

**0.2.2** – Help menu, About and update checks now point at the renamed repo (`universal-servo-programmer-mac`) directly instead of relying on GitHub's redirect. README updated: AGFRC support is confirmed on a real A81BHMW.

**0.2.1** – Fixed a false "didn't verify" warning after writing AGFRC servos (the servo updates one of its own bytes after a write). Verification now checks the settings that were written, and the log names any byte that differs.

**0.2.0** – AGFRC servo support (AGF type, e.g. A81BHMW): full settings page matching AGFRC's software, with the same write safety rules. Demo mode can simulate an Axon or AGFRC servo.

**0.1.42** – Fixed in-app updates failing with `ENOTEMPTY` when the update download started while the launch tidy-up was still deleting the previous update's files. Download errors are now labelled as download errors instead of "Couldn’t check".

**0.1.41** – Factory reset disabled for UPL servos (as in Windows), ProPTL shown in seconds, overload times rounded to 0.1 s like Windows, Lose PPM Protection moved to Power and the settings Windows doesn't show moved into a collapsed *Advanced signal settings* section.

**0.1.40** – Update check on every launch plus periodic re-checks, confirm-and-result feedback for Clear Cache/Log/Backups, automatic cleanup of update leftovers and large caches, press ⌘Q twice to quit, no white flash on launch, new scrollbar, centred overload values.

**0.1.30** – Big CPU/GPU/memory reduction (static theme backgrounds, no live blur, Chromium features trimmed), background polling backoff, snappier UI, button wrapping fix, releases now built and published automatically by GitHub Actions.

**0.1.20** – Update checker and installer, new themes (Midnight, Aurora, Sunset, Liquid Glass), one-screen first-launch setup, extra write safety checks, log opens on a new session with history above and retention options, cache size in Settings, demo button toggle, exit to start screen, confirmations for Discard and quitting with unsaved changes, ⌘W no longer closes the app, Write button shows a change count.

**0.1.10** – Windows setting names, Sensitivity labels, servo plug/unplug detection with auto-read, Narrow Band/SSR range rescaling, sidebar activity log that persists, Settings window (⌘,), new icon, button hover/press states, smaller DMG.

**0.1.0** – First version.
