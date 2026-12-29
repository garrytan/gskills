# House style

Swiss design with red accents and bold illustrations. The builder puts style/style.css and its fonts into the page wherever it finds <style data-house></style>. If the user or their client has a brand, use that instead and leave the tag out.

- **Grid:** everything lines up on the left. Thin black rules separate sections. No rounded cards, shadows or gradients.
- **Type:** very large, tight Inter Display for the title and the answer. Inter for controls, labels and notes.
- **Color:** ink #181917 on warm paper #fbfaf5. Red #e33b1b fills shapes; the darker #b12b16 is for red words, which need the contrast. Grays for the rest. Red marks what matters, so most of the page stays black.
- **Masthead:** a small red bar, the page's short name, then the subject or date on the right.
- **Illustration:** one big one near the top, edge to edge on a phone. Flat filled shapes in red, black and paper: circles, blocks, steps, a simple figure. No thin outline icons, clip art, emoji or faces of real people.
- **Make the picture mean something.** Draw this page's subject. Best of all, draw it from the page's own numbers so it changes with the answer, like the figure standing on the steps in the starter. If a shape could sit on any page, draw another.
- **Charts:** direct labels, black line for the plan, red when it goes wrong, grays for the other parts. Never rely on color alone: say it in words too.

Put the page's own rules inside the same style tag or in a second one. Useful classes: .mast, .hero, .lede, .plate (the illustration), .answer (the bar that stays in view), .cols, .sec, .s (one slider with its label and value), .row, .lg (legend), .tw around a long table, button.pri for the main button. Set --p on a slider from the script to fill the used part of its track.

The fonts are cut-down copies of Inter under the SIL Open Font License (style/LICENSE-Inter.txt), covering English and Western European letters. For another alphabet, add your own font as a data: address or use the system font.
