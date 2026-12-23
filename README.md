# Tiling Assistant

Tiling Assistant is a GNOME Shell extension which adds a Windows-like snap assist to the GNOME desktop. It expands GNOME's 2 column tiling layout and adds many more features.

## About this branch

This branch adds one feature to version 56: windows stay with their monitor when it is turned off or unplugged and comes back.

- When a monitor goes away, its windows move to the primary one. Tiled windows stay tiled in the same place, floating windows keep their size and relative position.
- When it comes back, they return to where they were, tiled ones pixel by pixel. Their workspace, the stacking and the order in the window switcher stay as they were, and the focus stays where it is.
- Windows that you used, moved or resized in the meantime stay on the monitor you used them on.
- It works for any number of monitors, in any order, also if all of them go away, while the session is locked, or if only the resolution or the scale changes.

There is nothing to set up. Good to know:

- It needs GNOME 50 or 51. With older versions the rest of the extension works as before. For GNOME 50, use 50.6 or later if you can: earlier releases have bugs in Mutter that affect windows when monitors change.
- Mutter waits about 3 seconds after a monitor is gone before it does anything. An extension can't change that.
- Monitors are told apart by their connector and model. Windows don't move back if you plug the monitor in elsewhere, or another model into the same connector.
- Nothing is kept when you log out.
- If workspaces are only on the primary monitor, windows from another monitor are only visible on one workspace while they are on the primary one.

It was tested in headless sessions with virtual monitors, with Wayland and X11 windows, on GNOME 50.1 and 51.2.

To install it, clone this branch and run the build script. It needs `gettext`, `zip` and `glib-compile-schemas`:

```sh
git clone --branch monitor-hotplug-restore-no-pr https://github.com/yx64/Tiling-Assistant.git
cd Tiling-Assistant
scripts/build.sh -i
```

Then log out and in again, and enable the extension:

```sh
gnome-extensions enable tiling-assistant@leleat-on-github
```

On Ubuntu, first disable the copy that comes with the system. Only one of them can be enabled:

```sh
gnome-extensions disable tiling-assistant@ubuntu.com
```

To go back, uninstall it with `gnome-extensions uninstall tiling-assistant@leleat-on-github` and log out and in again. Then install the released version, or enable the one from Ubuntu again.

## Features

Please visit the [wiki](https://github.com/ubuntu/Tiling-Assistant/wiki) for a list of all features. You'll also find videos and explanations for each of them there.

## Supported GNOME Versions

The [metadata](https://github.com/ubuntu/Tiling-Assistant/blob/main/tiling-assistant%40leleat-on-github/metadata.json#L4) file lists all currently supported GNOME Shell versions. Generally, only the most recent GNOME Shell is supported. That means older releases may not include all features and bug fixes. You can look at the revisions of the wiki articles to find out when a feature was added, changed, or improved. The [changelog](https://github.com/ubuntu/Tiling-Assistant/blob/main/CHANGELOG.md) will show all changes in chronological order.

Here is a table showing the GNOME Shell releases and the latest extension version supporting them.

| GNOME Shell | Tiling Assistant |
|:-------------:|:-----------:|
| 45 | 44 |
| 44 | 43 |
| 43 | 43 |
| 42 | 36 |
| 41 | 32 |
| 40 | 32 |
| 3.38 | 23 |
| 3.36 | 23 |

## Installation

You can install it via https://extensions.gnome.org/extension/3733/tiling-assistant/. Alternatively, or if you want an up-to-date version, download / clone the repository and run the `scripts/build.sh` script with the `-i` flag. Make sure to have `gettext` installed. If you've manually installed the extension, you need to reload GNOME Shell afterwards (e.g. by logging out). It's also on the AUR but that repository is maintained by a 3rd party.

## Translation

Translations are welcome! If you are already familiar with how it works, feel free to directly open a pull request with a `YOUR_LANG.po` file at `translations/`. Don't worry, in case you don't know how to create a `.po` file. Just open an issue and I'll set everything up. You'll only need a text editor and your language skills 🙂.

## License

This extension is distributed under the terms of the GNU General Public License, version 2 or later. See the license file for details.
