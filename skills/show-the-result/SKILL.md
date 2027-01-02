---
name: show-the-result
version: 1.0.0
description: "Make every 'done' message show what was done: name the items, link each one, and open the exact result in one tap. For app notices, notifications, job reports and the agent's own replies."
triggers:
  - "stop making me hunt for it"
  - "this notification is useless"
  - "message should link to the items"
  - "show the items, not a count"
  - "success message should say what changed"
tools:
  - exec
  - read
  - edit
mutating: true
proactive: on-request
---

# Show the result

**A message that says something happened must contain the thing, or open it in one tap.** A count is not a result. "Found 7 new
places" with only an OK button leaves the reader to go and look for them.

Use this when you build or review anything that reports finished work. Once the user asks for it, apply it to your own replies too.

## The rules

1. **Name the items.** List what was found, made or changed, with the one detail that helps someone choose: price, distance, time, what it is. Up to about ten, show them all if they fit. Beyond that, show the most useful few and link to all of them.
2. **Link each item to itself:** that file, record or message, not the home screen.
3. **Give several items one link to exactly that set.** "See all 7" opens those 7, not a list of 300 with 7 somewhere in it. Save which items they were, so the link doesn't change when new ones arrive. If no such page exists, and adding one is within what you were asked to do, add it. Otherwise say it's missing.
4. **Put it where the person is looking.** Show it on the screen they asked from. If they left, the notification names the items and opens the result.
5. **Save first, then announce.** The result must open when the message arrives. If it's still loading, say so and update the screen when it's ready.
6. **For an edit, show the change.** Say what it was and what it is now, and link to the spot. Offer Undo only if you've checked that it works. For passwords, keys, tokens, and card, bank or ID numbers, say only that it changed.
7. **When nothing was found, or it failed, say which.** Offer the next step right there, such as trying again with the words already filled in.
8. **Don't make dismissing the only button,** unless the message already shows everything.

## By channel

- **Box or card in an app:** the items as rows you can tap, then "See all", then OK.
- **Toast (a short bar that disappears):** a few words and "See it". Leave enough time to reach it, and keep the result findable after it's gone.
- **Push notification:** what was asked in the title, names in the body. It can show on a locked phone, so if either is private, use a neutral line such as "Your results are ready". One result opens that item; several open the set.
- **Email:** the items in the email itself, each linked. If they're sensitive, such as health or money, say what's ready and link to it.
- **Chat reply or job report:** the answer or the items first, each linked. Don't write "I've updated the doc" without the link and what changed. If there's no link, give the full path or quote the changed part.
- **Anywhere others can see,** such as a lock screen or a group chat: leave out private names and details, and link to a place only the right person can open. This comes before the rules above.

## Check it

Do the action for real on test data, in a test copy that can't change live records, and look at what appears, at phone and laptop size. Send test emails, notifications and chat
messages only to a test account or the user. If you can't run it, read the text and links the code produces, and say that's all you checked.

- Can you see what you got without tapping, or in one tap for a toast or a private notice?
- Does each link open the right thing? Does the notification, when the app was closed?
- Does "See all 7" still open those 7 after new items are added?
- What shows before the data arrives? With one result, with none, after an error, and from an old link?
- Search the code for other messages of the same kind. Fix them if that's in scope; otherwise list them.

Say which of these you couldn't try. If the reader would still ask "which ones?" or "where?", it isn't done.

## Example

**Before:** "Import finished. 3 contacts need attention. OK"

**After:** "Imported 212 contacts. 3 need a look:
Ana Ruiz: no email address. Ben Cho: already in your list. Dee Park: the phone number is too short.
See these 3 · See all 212"

Each name opens that contact, and "See these 3" opens only those.

Not for: a full review of a page's look (`ui-craft`), or trying a whole app the way its users would (`user-test-and-polish`).
