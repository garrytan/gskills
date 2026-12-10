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

Pick one of these consent-screen setups to avoid 7-day expiry ([Google's audience settings](https://support.google.com/cloud/answer/15549945)):

- **Google Workspace account:** user type Internal. Tokens do not expire weekly and the app needs no verification.
- **Personal Gmail account (used only by you):** Google's Personal mode ([setup page](https://console.cloud.google.com/auth/overview/personal)). It works only for the account that created it, shows no "unverified app" screen, and has no 7-day expiry. You must choose it when creating the app; an existing app cannot be switched to it.
- **Personal Gmail account (user type External):** add yourself as a test user, then click **Publish app** on the Audience page (click Advanced -> Continue on the unverified-app prompt for your own app).

**Google's rules for your own app.** Google's [API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy) covers every app that reads Google user data, including one only you use: request only the three read-only scopes, keep the client file private, do not let other people connect their accounts, and do not pass imported data on. GBrain's [Google connect guide](https://github.com/garrytan/gbrain/blob/master/docs/guides/google-connect.md) has every step, headless machines and more than one account.
