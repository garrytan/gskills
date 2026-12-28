---
name: product-naming
version: 1.0.0
description: "Suggest names for an app, product or open source project, and check each one against the app stores, the web and public repositories, with trademark listings for the finalists, before recommending it, so a pick doesn't have to be undone."
triggers:
  - "what should we call this app"
  - "help me name this product"
  - "more name ideas for the project"
  - "is this product name taken"
  - "check if this name is free"
anti_triggers:
  - "suggest a clearer filename"
  - "suggest keyword ideas for a website"
tools:
  - exec
  - read
  - web_search
mutating: false
proactive: on-request
---

# Product naming

1. Settle what the name must cover: one version or the whole product, an app or an open source project. Take it from the
   conversation. Ask only if the answer would change the picks.
2. If the user already has a name to check, go to step 3. Otherwise draft about ten candidates. Mix the user's own references (books, films, history) with names that describe the job. The
   strongest ones have a story and also say what the thing does.
3. Check every candidate before recommending it. Run the checks side by side. An App Store or GitHub
   search counts only when it prints `HTTP 200` and a list of results, even an empty one. If a name has an apostrophe, write it as `'\''` inside the quotes.
   - **App Store:** the search returns unrelated apps when nothing matches, so read all the `trackName` values for near
     spellings, then keep those that contain the name, ignoring capitals, spaces and punctuation. Change `country` to the user's market.
     For a Mac app, search again with `entity=macSoftware`.

     ```bash
     curl -sSG -m 8 -w '\nHTTP %{http_code}\n' https://itunes.apple.com/search --data-urlencode 'term=NAME' -d entity=software -d country=us -d limit=50
     ```

   - **Google Play:** it has no open search, so search the web for `site:play.google.com/store/apps "NAME"`.
   - **Web:** search for `"NAME" CATEGORY app`. This finds web-only products the App Store search misses.
   - **Open source:** search GitHub as below, and look at the status of the account address, with the name as one word or with dashes. There,
     200 means taken and a 404
     suggests the account name is free; GitHub can still withhold it. Without a login GitHub allows about ten searches a minute, so
     wait when it answers 403 or 429. Check the package registry the project would publish to.

     ```bash
     curl -sSG -m 8 -w '\nHTTP %{http_code}\n' https://api.github.com/search/repositories --data-urlencode 'q="NAME" in:name' -d per_page=10
     curl -sS -m 8 -o /dev/null -w 'HTTP %{http_code}\n' https://github.com/NAME
     ```

   - **Finalists only:** search for `"NAME" trademark CATEGORY`, and for the rights holder if the name comes from a book or film.
     The free registers are USPTO (United States), EUIPO's TMview (Europe) and WIPO's Global Brand Database. If they won't open, say the
     trademark part wasn't checked.
     Say whether each listing is live or cancelled, and link it. Open the likely web addresses to see what is there; an address that doesn't open may still be owned.
4. Judge conflicts by category. The same name on the same kind of product rules it out. The same name elsewhere is a caveat
   to state. A failed or refused lookup means not checked, never free.
5. Answer with one pick first and why it fits, then a few alternatives grouped as no conflict found, usable with a caveat (say which), taken
   (with a link to what took it) and not checked. Say which checks you didn't do, stores, trademarks and domains included. None of this is legal clearance.
6. If the user prefers another name, run step 3 on it and give a fresh verdict, including how to use it: the store subtitle,
   the voice, and what not to borrow from its source.

Don't register, buy or reserve anything unless the user asks.

Not for: what the product should say about itself (`launch-positioning-coach`), people's names that were misheard
(`phonetic-name-guard`), or legal advice on a trademark.
