# Android: tapping an element hidden behind another screen reports ok and taps whatever is on top

### Component

Other / not sure

### What happened

I asked Lusor to tap **Search**, which was hidden behind the open player. It tapped **Share** instead, because Share sits in the same spot, and still reported `ok: true` for Search.

This is AntennaPod with the full player open over the Queue page. `state` lists the elements of both, and nothing marks the Queue page's Search button as covered:

```
e16 Button share_item     "Share"   848,152,127,126   (visible)
e53 Button action_search  "Search"  848,152,127,126   (hidden behind the player)

tap {"res":"action_search"} -> {"type":"tap","ok":true,"x":912,"y":215,"ref":"e53"}
```

| 1. Queue page: Search | 2. Player open: Share covers Search | 3. Asked for Search, got Share |
| --- | --- | --- |
| <img src="https://raw.githubusercontent.com/kaustumbh7/lusor/issue-covered-tap/1-queue.png" width="250" alt="Queue page with the Search button outlined"> | <img src="https://raw.githubusercontent.com/kaustumbh7/lusor/issue-covered-tap/2-player.png" width="250" alt="Full player with the Share button outlined in the same place"> | <img src="https://raw.githubusercontent.com/kaustumbh7/lusor/issue-covered-tap/3-after-tap.png" width="250" alt="Share sheet open after the tap"> |

I added the red outline, which marks the same bounds in all three. Screenshot 1 is from an earlier run, so the episodes differ.

### What you expected

The tap to be refused, with a message that Search is covered by Share.

### Steps to reproduce

1. In AntennaPod, stream an episode so the mini player appears, then open Queue.
2. Tap the mini player to open the full player.
3. `npx lusor-ai interact --direct '[{"type":"state"},{"type":"tap","res":"action_search"}]'`

### Version or commit

lusor-ai 0.2.5

### Environment

Node 22.23.2, macOS, Android Emulator (Pixel 8 profile, Android 16), AntennaPod 3.13.0

### Cause

`visibleTapPoint` in `apps/agent-service` can already detect this, but two things stop it:

1. `parseUiautomatorXml` never reads `drawing-order`, although Android 16's dump includes it. `drawing_order` is therefore always missing with the adb driver, so `paintedAbove` and `paintedUnder` have nothing to compare.
2. The guard is only called when typing into an element. Direct taps in `interact-engine.ts` go to the element's centre without it.

Fixing only the first part does not change the result. I built the CLI with it and the tap still opened Share.

### What I tried

I ran `visibleTapPoint` offline on real dumps with `drawing-order` restored:

- On the player screen, it refuses the hidden Search ("covered by Share") and the hidden More options. It refused none without the order.
- On 13 other screens (164 targets, including Settings, Contacts, Clock, Phone, Files, Messages and the launcher), it refused nothing.

It is not a complete fix. Seven targets on the player screen, including a hidden Download button, were given another tap point instead of being refused, because the area over them has nothing tappable.

### Question

Would you want direct and `--code` taps to go through this guard, and to refuse or to warn? I have the parser change ready with a test, and I'm happy to send a pull request for both parts.
