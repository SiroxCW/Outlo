<div align="center">

# :incoming_envelope: Outlo Mail

[![GitHub Release](https://img.shields.io/github/v/release/SiroxCW/Outlo?style=for-the-badge)](https://github.com/SiroxCW/Outlo/releases)
[![Tests](https://img.shields.io/github/actions/workflow/status/SiroxCW/Outlo/ci.yml?style=for-the-badge&label=tests)](https://github.com/SiroxCW/Outlo/actions/workflows/ci.yml)
[![GitHub License](https://img.shields.io/github/license/SiroxCW/Outlo?style=for-the-badge)](https://github.com/SiroxCW/Outlo/blob/main/LICENSE)

### **An open source Outlook-like mail client for Linux**

_Outlo Mail works with Microsoft accounts and with mailboxes at other providers over IMAP and SMTP. A sign-in with Google is planned._

![Outlo Mail](.github/screenshots/preview_main.png)

</div>

|                      Light Mode                      |                       Drafts                       |
| :--------------------------------------------------: | :------------------------------------------------: |
| ![Light Mode](.github/screenshots/preview_light.png) | ![Drafts](.github/screenshots/preview_compose.png) |

## Features

- **Work and school accounts**: Supports personal Microsoft accounts as well as Microsoft 365 work and school accounts, either with native Microsoft Graph sync or in an isolated web mode.
- **Multiple accounts and inboxes in one place**: Run several personal and work/school accounts side by side in one window, including multiple web-mode accounts with separate sessions so sign-ins never overwrite each other. A unified inbox across accounts is next.
- **Other mail providers**: Any mailbox on a mail server with IMAP and SMTP, such as GMX, WEB.DE, Fastmail, iCloud or Gmail with an app password. The app finds the server settings from the address.
- **A real desktop client, not a web wrapper**: Native accounts keep mail in a local SQLite database for offline use, instant local search, background sync of changes, and no ads.
- **More to come**: A sign-in with Google, native Calendar and People views, and more Linux desktop integration (tray, `mailto:` links) are on the way.

**Layout and reading**

- App bar, Home and View ribbon, folder pane, Focused/Other message list, and reading pane, with resizable panels and a custom or system title bar.
- Conversation view groups threads into a single row in the list and stacks the full conversation in the reading pane.
- Light and dark themes follow your system or switch manually, including dark-mode color adjustment for HTML mail and a toggle to view a message on a white background.

**Mail and search**

- Write new drafts, reply, reply all, and forward with rich-text formatting.
- Mark read/unread, flag, move, archive, delete, and mark junk. Changes apply locally right away and queue to sync with the server, including after being offline.
- Local full-text search across headers and stored message bodies, plus filters (unread, flagged, to me, has files) and five sort orders.

**Privacy and security**

- HTML mail is sanitized and rendered in a sandboxed frame without scripts, and remote images are blocked by default.
- Talks directly to your mail provider, stores sign-in tokens in your desktop keyring (GNOME Keyring or KWallet), and has no ads or telemetry.
- Demo mode fills a separate database with generated mail so you can try the app without adding an account.
- **Delete all local data** in the settings menu removes your accounts, sign-ins, stored mail, and settings from this computer in one step.

## Installing

Outlo Mail needs a 64-bit Linux desktop, on x86_64 or ARM64. Its packages are signed. Installed from the repositories below, it gets its updates together with the rest of your system.

**Ubuntu, Debian, Linux Mint**

```sh
sudo install -d /etc/apt/keyrings
wget -qO- https://outlo.sirox.dev/outlo-packages.asc | sudo tee /etc/apt/keyrings/outlo.asc >/dev/null
wget -qO- https://outlo.sirox.dev/outlo.sources | sudo tee /etc/apt/sources.list.d/outlo.sources >/dev/null
sudo apt update && sudo apt install outlo
```

**Fedora**

```sh
sudo curl -fsSLo /etc/yum.repos.d/outlo.repo https://outlo.sirox.dev/outlo.repo
sudo dnf install outlo
```

dnf asks once to import the key "Outlo Mail packages". Its fingerprint is `1EF3 4541 70AD DCF0 7BEF  8F43 0689 6FA0 2AB0 8E9C`.

**Other distributions**: the `.AppImage` from the [latest release](https://github.com/SiroxCW/Outlo/releases/latest). Make it executable and start it. It does not update itself. On Ubuntu 24.04 and newer, use the repository above instead: there an AppImage cannot use the sandbox that Electron apps rely on.

Each release also has the `.deb` and `.rpm` files to install by hand, and `SHA256SUMS` with the checksums of its files.

## Planned

- A sign-in with Google, and a unified inbox.
- System tray and `mailto:` handling.
- Native Calendar and People views (currently available in web mode).
- An AUR package for Arch Linux.

## Running from source

Requires a Linux desktop and **Node.js 22.12** or newer.

```sh
git clone https://github.com/SiroxCW/Outlo.git
cd Outlo
npm install
npm run dev
```

To start directly with sample data instead of signing in:

```sh
npm run dev:demo
```

You can also click **Open the demo** on the welcome screen. Development builds store their data in `~/.config/outlo-dev`; delete that folder to start fresh.

### Packaging

```sh
npm run package
```

Builds AppImage, `.deb`, `.rpm`, and `.tar.gz` packages into `dist/`. On Fedora, building `.deb` and `.rpm` packages requires `libxcrypt-compat`. A Flatpak manifest for building it yourself is in `packaging/flatpak/`.

Releases are built by the Release workflow (`.github/workflows/release.yml`) when a version tag such as `v1.0.0` is pushed. What is new in a release is written on its page on GitHub.

### Website

The pages in `website/` are put together with the screenshots, the icon and the package repository by `scripts/build-site.sh`, which the Website workflow runs. To look at them on your own computer:

```sh
PAGES_ONLY=1 scripts/build-site.sh _site
python3 -m http.server -d _site
```

## Logs

You can open the log folder from the settings menu (stored under `~/.config/outlo/logs`, or `~/.config/outlo-dev/logs` for development builds). Logs do not contain email addresses, names, or message contents. Start the app with `OUTLO_LOG_LEVEL=debug` for more detailed output when reporting a bug.

## Uninstalling

1. In Outlo Mail, open the settings menu and choose **Delete all local data**. This removes your accounts and their sign-ins, all stored mail, signatures, settings, and logs from this computer. Your mail at Microsoft is not touched.
2. Remove the app: `sudo apt remove outlo` or `sudo dnf remove outlo`, delete the AppImage, or run `flatpak uninstall --delete-data io.github.siroxcw.outlo`. To also remove the repository: `sudo rm /etc/apt/sources.list.d/outlo.sources /etc/apt/keyrings/outlo.asc`, or `sudo rm /etc/yum.repos.d/outlo.repo`.
3. Delete the folder that remains: `~/.config/outlo` (`~/.var/app/io.github.siroxcw.outlo` for the Flatpak, `~/.config/outlo-dev` for development builds).
4. To also withdraw the app's access to your mailbox, remove Outlo Mail under [App access](https://account.microsoft.com/privacy/app-access) for a personal Microsoft account, or in [My Apps](https://myapps.microsoft.com) for a work or school account. If your administrator approved the app for everyone, only they can remove it.

Your desktop keyring keeps a key named "Outlo Mail Safe Storage", which encrypted the sign-ins. It holds no mail or password. You can delete it in KWalletManager or in Passwords and Keys (Seahorse).

## Contributors

Thank you to everyone who reports issues, shares ideas, and contributes code.

<a href="https://github.com/SiroxCW/Outlo/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=SiroxCW/Outlo" alt="Outlo Mail contributors" />
</a>

## License

Outlo Mail is licensed under the [GNU General Public License v3.0](LICENSE).

Credits: [SiroxCW](https://github.com/SiroxCW), [phimaster0303](https://github.com/phimaster0303)

The app includes Microsoft's Selawik font under the SIL Open Font License (see `src/renderer/public/fonts/LICENSE.txt`). The website also uses the fonts Besley and DM Mono under the same license (see `website/fonts/`).

The app icon incorporates the Linux mascot [Tux](https://commons.wikimedia.org/wiki/File:Tux.png) by Larry Ewing (`lewing@isc.tamu.edu`) and The GIMP.

Outlo Mail is an independent project and is not affiliated with, endorsed by, or sponsored by Microsoft. Outlook and Microsoft are trademarks of the Microsoft group of companies.
