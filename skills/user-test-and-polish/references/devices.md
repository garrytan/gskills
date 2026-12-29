# Screens to cover

Sizes are points as the browser sees them. Both scripts know these names.

| Name | Size | Stands for | Tends to break |
|---|---|---|---|
| phone | 393 x 852 | current iPhone | the normal case; judge design here first |
| small | 320 x 568 | smallest phone, or large text | cut titles, buttons in two lines, rows that run off |
| land | 852 x 393 | phone sideways | bars eat the height, forms hidden by the keyboard |
| duoshut | 375 x 740 | foldable, shut | short height |
| duoopen | 744 x 1040 | foldable, open | layouts between phone and tablet |
| duowide | 1040 x 744 | foldable, open, sideways | side pane too narrow, bar titles cut |
| padsplit | 507 x 1194 | tablet sharing the screen | phone layout on a tall page |
| pad | 834 x 1194 | tablet upright | stretched single column, stranded content |
| padland | 1194 x 834 | tablet sideways | second pane blank or out of step |
| pad13 | 1376 x 1032 | large tablet | lines of text too long |
| desk | 1440 x 900 | laptop with a mouse | no hover state, tap-only gestures with no button |
| wide | 1920 x 1080 | large monitor | content adrift in the middle |

Test 10 points on each side of every width where the layout changes. Most faults sit there.

## What only the real app shows
- Status bar and notch over the page, home bar over the bottom buttons.
- Keyboard covering the field being typed in.
- Edge swipe fighting the page's own swipe.
- Permission questions: allowed, refused, asked twice.
- Links from messages and notifications, with the app closed and with it open.
- Folding, unfolding and turning with something half done.
- Sleep for ten minutes, then wake.

A simulator is good evidence for layout and flow. It proves nothing about notifications in the wild, sunlight, speed, heat or the feel of a swipe, so say "simulator only" until a real device has run it.

## Traps in the test itself
- A welcome screen that needs several taps: the walk photographs it on every screen and reports success.
- The picture is taken before the page settles. Wait longer once before calling something blank; if it stays blank, it is real.
- An outside server is missing from `allowOrigins`, so the map has no streets and the fonts differ.
- Repeated runs from one address get refused by free services. Tell that apart from a fault by asking for the file once by hand.
- Headless browsers refuse notifications, so the refused state is the only one shown. Force the others.
- A script taps the first match, which may be a hidden or different button. Require it to be visible and check the picture.
- Test data that is all in the future or all in the past. Include today.

## Before trusting a native rerun
- Restart the test copy from the current source, then confirm the served file contains the change. A run against an old copy exits 0 and shows the old screen.
- A run that exits 0 only means the steps finished. Look at every picture, including the status bar and safe areas in sideways views, because browser tests do not show them.
- Map streets can take a few seconds. Wait before calling a blank map broken.
