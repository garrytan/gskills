# Connect your mail and calendar

The session-start briefs at levels 2 and 3 (who is waiting on you, what is on your calendar, which promises are coming due) read your mail and calendar from your brain. GBrain brings them in with its own Google connector, which reads Gmail, Calendar and Contacts with read-only access. gskills has no connector of its own and no service in between: you create the Google app in your own Google Cloud project, and the tokens stay on your machine.

GBrain does process what it imports. Its atom extraction, on by default, sends the text of each imported email thread and calendar event to the model GBrain uses for extraction. To turn that off:

```bash
gbrain config set cycle.extract_atoms.connector_pages false
```

Run:

```bash
gbrain google setup
```

It prints the Google Cloud steps, opens the consent page, runs a first sync and shows your first "who is waiting on you" list. Running it again is safe.

**Pick the right app type, or your access stops after 7 days.** Google expires the refresh tokens of an app whose user type is External and whose publishing status is Testing seven days after you consent. Use user type Internal for a Google Workspace account, or Google's Personal mode for a personal Gmail account, or publish the app. Then tell GBrain, so `gbrain doctor` doesn't warn you about an expiry that won't happen:

```bash
gbrain google setup --consent-state production
```

If you already connected, use `gbrain google connect --reauth <your email> --consent-state production` instead.

The README's section [Connect your own Gmail, Calendar and Contacts](../README.md#connect-your-own-gmail-calendar-and-contacts) explains each app type and Google's rules for your own app. GBrain's [Google connect guide](https://github.com/garrytan/gbrain/blob/master/docs/guides/google-connect.md) has every step, headless machines and more than one account.
