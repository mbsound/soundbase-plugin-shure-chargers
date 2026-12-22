# Shure Battery Chargers for SoundBase

A [SoundBase](https://soundbase.app) plugin that puts Shure's networked battery
chargers into device monitoring, with no Wireless Workbench in between. Each
charger is one card with a row for each bay: a dot for how full its battery is,
the charge, and how long it has to go.

> **Status:** version 0.1.0 has been tested against its own simulator only, not
> yet on a charger. [First run with a charger](#first-run-with-a-charger) lists
> what to check first.

## Chargers

| Charger | Bays | What each bay reports |
|---|---|---|
| SBRC | 8 | everything below, and the module it is in |
| AXT900 | 8 | the battery's readings, and the kind of module it is in |
| SBC220, SBC240 | 8 (up to four linked chargers of two bays) | the battery's readings; bays of chargers that are not linked read "Not Connected" |
| SBC441 | 4 | the battery's readings |
| SBC840, SBC840M | 8 | the battery's readings |
| MXCWNCS | 10 | the battery's readings |
| SBC250, SBC450, SBC850 | 2, 4, 8 | the docked transmitter: its name, model and battery |
| MXWNCS2, MXWNCS4, MXWNCS8 | 2, 4, 8 | the docked microphone: its name, model and battery |
| MXWNDX2, MXWNDX4, MXWNDX4G, MXWNDX8, MXWNDX8G | 2, 4, 4, 8, 8 | the docked microphone, and the one linked to the bay |
| MXWAPXD2 (access point with charging bays) | 2 | the docked microphone |

**SBRC modules.** The SBRC takes four modules of two bays each, in any mix, and
the device settings name the one in each slot. Bays 1 and 2 are the leftmost module.

| Module | Batteries |
|---|---|
| SBC-AX | SB900 series |
| SBM910 | SB910 |
| SBM910M | SB910M |
| SBM920 | SB920 series |

A module can be swapped while SoundBase is running. An empty slot reads "No
Module".

**Docking chargers.** The SBC250/450/850 and the Microflex chargers do not
measure the batteries: the transmitter in the bay does, and reports it itself.
The plugin finds that transmitter on the network by the identity the charger
gives. One that cannot be found reads "Docked" with no figures.

## What is shown

A charger's card has one row per bay, in bay order: a dot, the battery's charge,
and the time left to full in hours and minutes.

| Dot | Meaning |
|---|---|
| Red | under 50 % |
| Red, flashing | 50 to 89 % |
| Green, flashing | 90 to 99 % |
| Green | 100 %, or the charger says it is full |
| Yellow | a fault, or a battery too hot or cold to charge |
| Unlit, no figures | no battery |
| Unlit, with dashes | a docked transmitter that cannot be reached |

The Microflex docks do not report a time, so their rows show the charge only. A
SoundBase card has eight rows, so bays 9 and 10 of the MXCWNCS share the line
under them, without the percent sign. The card is made for the grid view: the
list view's row is too short for a charger with many bays.

Everything else is in the device settings:

| Section | What it lists |
|---|---|
| Dot Colors | what each dot and figure on the card means |
| Modules (SBRC, AXT900) | what is fitted in each slot |
| Linked Chargers (SBC220, SBC240) | each one's model, serial number and temperature |
| Bay 1, Bay 2… | module or docked device, state, charge, time left, health, cycles, temperature, capacity, battery type, error |
| Network | the IP mode, address, subnet mask and gateway in use, and a change to them |
| Status | charger temperature, serial number, firmware |

A flat battery in a charger is where it should be, so the plugin never raises a
low-battery alert.

## What can be changed

| Setting | Chargers |
|---|---|
| Name | all |
| Identify | all |
| IP mode, IP address, subnet mask, gateway | all |
| Storage mode | those that measure batteries themselves |
| Fan | SBRC, AXT900 |
| Display brightness, inverted display | SBRC, AXT900 |
| Panel lock | AXT900 |
| Disable the storage button | MXCWNCS |
| Power mode | MXWNCS2, MXWNCS4, MXWNCS8 |

Every write is read back, and one the charger did not take is reported as such.

### Changing a charger's IP address

Open **Network** in the device settings, choose the new IP mode and, for a
manual one, the address, subnet mask and gateway. Nothing is sent until **Apply
New Settings** is switched on, and SoundBase asks first. The settings are then
sent together. The **Change** row says what is wrong with a change that cannot
work, and warns when this computer has no address in the new subnet.

A charger that takes a new address drops its connection. SoundBase keeps the old
address for it, so remove the charger there and add it again. The MXWAPXD2's
audio network has addresses of its own, which are not changed here.

## Alerts

| Alert | On by default |
|---|---|
| Charger over temperature | yes |
| Battery fault in a bay | yes |
| Charging module not recognized | yes |
| Charger fault: power, fans, too many linked chargers | yes |
| Battery too hot or cold to charge | no |
| Battery full, or ready to store | no |

## Requirements

- SoundBase Desktop on macOS or Windows.
- The charger on the same network as this computer. Discovery uses multicast,
  which does not cross a router; a charger on another subnet can be added by its
  IP address if UDP port 8427 reaches it.
- Node 20 or newer, to run from source.

## Installing

Download `shure-battery-<version>.zip` from the
[latest release](https://github.com/mbsound/soundbase-plugin-shure-chargers/releases/latest),
not GitHub's source zip, which lacks the packages the plugin needs. Unzip it into
SoundBase's plugins folder and restart SoundBase. On macOS the folder is
`~/Library/Application Support/SoundBase Desktop/plugins`.

## First run with a charger

```sh
npm install
npm run charger -- discover       # does it answer?
npm run charger -- status <ip>    # what does it report?
```

`status` prints every reading beside its meaning, and lists anything the plugin
asked for that the charger does not have. Compare the bays with the charger's
own display, then add it in SoundBase.

To try the plugin with nothing attached, choose a model under **Simulate a
charger** in the plugin's settings.

## Development

```sh
npm run doctor           # is the plugin well-formed?
npm test                 # the wire, the readings, and the adapter through the shell
npm run manifest         # does the manifest validate?
npm run smoke            # boots it as SoundBase does
npm run build:manifest   # after changing a model or the card
npm run pack:release     # the zip for a release
```

[CLAUDE.md](CLAUDE.md) describes how the code is laid out.

## License

MIT. Not affiliated with or endorsed by Shure Incorporated. Shure, Axient,
ULX-D and Microflex are trademarks of Shure Incorporated.
