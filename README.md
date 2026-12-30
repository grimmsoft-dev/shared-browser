# Shared Browser

A tiny web browser that mirrors what you see, with sound, to other computers on your network.

## Use it

Run **Start Shared Browser.bat** on both computers. The first run downloads the browser engine (about 160 MB); nothing else needs installing. Run it again after updating these files, so the engine is updated too.

1. On the computer you browse on, click **Share**.
2. On the other computer, click **Connect**. It finds the sharing computer by itself and starts playing.

Before the first use, run **Allow Through Firewall.bat** once on each computer and accept the administrator prompt. Without it Windows Firewall blocks the other computer. It only opens the app on networks marked Private, so your home network must be set to Private in Windows on both computers.

### If Connect finds no one

This happens when the two computers are on different wifi networks. The address bar then asks for a code:

1. On the sharing computer, click the red **watching** indicator. It shows a code such as `ABCD-1234` for a few seconds.
2. Type that code on the other computer and press Enter.

If the code cannot connect either, the two wifi networks are kept apart by the router (guest networks usually are), and no app can cross that.

### Watching without the app

Clicking the **watching** indicator also copies a link. Send it to the other person; it opens in any ordinary browser.

## Sharing what OBS shows

**Share OBS** sends OBS's finished picture instead of the browser page, with only the audio sources you pick.

1. Install the OBS plugin once: run `obs-lil-share\build.ps1 -Install` with OBS closed.
2. In OBS, open **Tools > Share to LilBrowser** and add the audio sources the other person should hear. Leave their own voice out so they do not hear themselves.
3. In this app, click **Share OBS**. The other computer clicks **Connect** as usual.

OBS only encodes while someone is watching. While they watch, the audio track chosen in the plugin (6 unless changed) holds only the picked sources; it is put back afterwards.

## Good to know

- Your network address is never shown on screen, so it is safe to have the window on a stream.
- Full screen (F11, or a video's own full screen button) hides the toolbar. Esc or F11 leaves it.
- A red dot on the viewer's screen follows your mouse pointer.
- Viewers watch only; they cannot click or type.
- Anyone on your network can connect while you are sharing. There is no password.
- The stream is up to 1080p at 30 frames per second with stereo sound.
- Protected video (Netflix and similar) will not show for viewers. YouTube works.
- Shortcuts: Ctrl+L address bar, Alt+Left / Alt+Right back and forward, F5 reload, Ctrl +/- zoom.
