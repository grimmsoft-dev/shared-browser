# Shared Browser

A tiny web browser that mirrors what you see, with sound, to other computers on your local network.

## Use it

1. Double-click **Start Shared Browser.bat** on the computer you browse on.
2. The toolbar shows an address such as `192.168.1.20:8477` (click it to copy).
3. On the other computer, open that address in any browser (Chrome, Edge, Firefox) and click **Click to watch with sound**.

The first time, Windows Firewall asks whether to allow the app: tick **Private networks** and allow it, or the other computer cannot connect.

- **Stop / Share** in the toolbar pauses and resumes sharing. The red dot means you are live; the count shows how many people are watching.
- A red dot on the viewer's screen follows your mouse pointer.
- Shortcuts: Ctrl+L address bar, Alt+Left / Alt+Right back and forward, F5 reload, F11 full screen, Ctrl +/- zoom.

## Good to know

- Viewers watch only; they cannot click or type.
- Anyone on your network who opens the address can watch while the dot is red. There is no password.
- The stream is up to 1080p at 30 frames per second with stereo sound, about a quarter of a second behind you.
- Protected video (Netflix and similar) will not show for viewers. YouTube works.
- If port 8477 is taken, the app uses the next free one; the toolbar always shows the right address.
