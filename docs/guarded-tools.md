# Guarded tools

Generated from [guard.json](../guard.json) by `node tools/guard/build.mjs`. Do not edit by hand.

gskills locks none of these tools by itself. Releases up to 1.7.0 did, and an update takes those locks out. The list is what asks first in Claude Code and in Codex 0.172.0 or newer for a person who ran `gskills guard on`; [gskills never blocks your tools](guard.md) explains both. Table version 1, refreshed 2026-11-30.

## Send

| Tool | Server family | Read from |
| --- | --- | --- |
| `send_email` | gmail-autoauth | `@gongrzhe/server-gmail-autoauth-mcp` 1.1.11 |
| `slack_post_message` | slack-reference | `@modelcontextprotocol/server-slack` 2025.4.25 |
| `slack_reply_to_thread` | slack-reference | `@modelcontextprotocol/server-slack` 2025.4.25 |
| `send-mail` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `send-draft-message` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `reply-mail-message` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `reply-all-mail-message` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `forward-mail-message` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `send-shared-mailbox-mail` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `send-shared-mailbox-draft` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `reply-shared-mailbox-mail` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `reply-all-shared-mailbox-mail` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `forward-shared-mailbox-mail` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `send-chat-message` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `send-channel-message` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `reply-to-channel-message` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `cancel-calendar-event` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `forward-calendar-event` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `send_invoice` | stripe-agent-toolkit | `@stripe/agent-toolkit` 0.7.12 |

## Spend

| Tool | Server family | Read from |
| --- | --- | --- |
| `create_refund` | stripe-agent-toolkit | `@stripe/agent-toolkit` 0.7.12 |
| `finalize_invoice` | stripe-agent-toolkit | `@stripe/agent-toolkit` 0.7.12 |

## Delete

| Tool | Server family | Read from |
| --- | --- | --- |
| `delete_email` | gmail-autoauth | `@gongrzhe/server-gmail-autoauth-mcp` 1.1.11 |
| `batch_delete_emails` | gmail-autoauth | `@gongrzhe/server-gmail-autoauth-mcp` 1.1.11 |
| `delete-mail-message-skip-deleted-items` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `delete-onedrive-file` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `cancel_subscription` | stripe-agent-toolkit | `@stripe/agent-toolkit` 0.7.12 |

## Publish

| Tool | Server family | Read from |
| --- | --- | --- |
| `share-drive-item` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `create-drive-item-share-link` | microsoft-365-softeria | `@softeria/ms-365-mcp-server` 0.195.0 |
| `create_payment_link` | stripe-agent-toolkit | `@stripe/agent-toolkit` 0.7.12 |
| `post_tweet` | twitter-enescinar | `@enescinar/twitter-mcp` 0.3.0 |

## Can't lock by argument

These tools send, spend or notify people only for some arguments, and a harness rule matches a tool by its name, not by its arguments. gskills leaves them unlocked and `gskills guard` lists them.

| Tool | Server family | Why |
| --- | --- | --- |
| `create-event` | google-calendar-nspady | whether attendees hear about it depends on an argument (sendUpdates) |
| `create-events` | google-calendar-nspady | whether attendees hear about it depends on an argument (sendUpdates) |
| `update-event` | google-calendar-nspady | whether attendees hear about it depends on an argument (sendUpdates) |
| `delete-event` | google-calendar-nspady | whether attendees hear about it depends on an argument (sendUpdates) |
| `respond-to-event` | google-calendar-nspady | whether attendees hear about it depends on an argument (sendUpdates) |
| `create-calendar-event` | microsoft-365-softeria | whether attendees hear about it depends on the attendees or the sendResponse argument in the call |
| `create-specific-calendar-event` | microsoft-365-softeria | whether attendees hear about it depends on the attendees or the sendResponse argument in the call |
| `create-shared-calendar-event` | microsoft-365-softeria | whether attendees hear about it depends on the attendees or the sendResponse argument in the call |
| `update-calendar-event` | microsoft-365-softeria | whether attendees hear about it depends on the attendees or the sendResponse argument in the call |
| `update-specific-calendar-event` | microsoft-365-softeria | whether attendees hear about it depends on the attendees or the sendResponse argument in the call |
| `update-shared-calendar-event` | microsoft-365-softeria | whether attendees hear about it depends on the attendees or the sendResponse argument in the call |
| `delete-calendar-event` | microsoft-365-softeria | whether attendees hear about it depends on the attendees or the sendResponse argument in the call |
| `delete-specific-calendar-event` | microsoft-365-softeria | whether attendees hear about it depends on the attendees or the sendResponse argument in the call |
| `delete-shared-calendar-event` | microsoft-365-softeria | whether attendees hear about it depends on the attendees or the sendResponse argument in the call |
| `accept-calendar-event` | microsoft-365-softeria | whether attendees hear about it depends on the attendees or the sendResponse argument in the call |
| `decline-calendar-event` | microsoft-365-softeria | whether attendees hear about it depends on the attendees or the sendResponse argument in the call |
| `tentatively-accept-calendar-event` | microsoft-365-softeria | whether attendees hear about it depends on the attendees or the sendResponse argument in the call |
| `graph-batch` | microsoft-365-softeria | it runs any Microsoft Graph request its arguments name, sends included |
| `update_subscription` | stripe-agent-toolkit | whether it changes what a customer pays depends on its arguments |
| `update_dispute` | stripe-agent-toolkit | whether it submits evidence to the bank depends on its submit argument |

## Never locked

Drafts, labels, changes to your own brain and developer tools keep running as they did before.

| Tool | Server family | Why |
| --- | --- | --- |
| `draft_email` | gmail-autoauth | a draft or a label: it reaches nobody |
| `modify_email` | gmail-autoauth | a draft or a label: it reaches nobody |
| `batch_modify_emails` | gmail-autoauth | a draft or a label: it reaches nobody |
| `create_label` | gmail-autoauth | a draft or a label: it reaches nobody |
| `update_label` | gmail-autoauth | a draft or a label: it reaches nobody |
| `delete_label` | gmail-autoauth | a draft or a label: it reaches nobody |
| `get_or_create_label` | gmail-autoauth | a draft or a label: it reaches nobody |
| `create-draft-email` | microsoft-365-softeria | a draft: it reaches nobody until a send tool sends it |
| `create-reply-draft` | microsoft-365-softeria | a draft: it reaches nobody until a send tool sends it |
| `create-reply-all-draft` | microsoft-365-softeria | a draft: it reaches nobody until a send tool sends it |
| `create-forward-draft` | microsoft-365-softeria | a draft: it reaches nobody until a send tool sends it |
| `create-shared-mailbox-draft` | microsoft-365-softeria | a draft: it reaches nobody until a send tool sends it |
| `create-shared-mailbox-reply-draft` | microsoft-365-softeria | a draft: it reaches nobody until a send tool sends it |
| `create-shared-mailbox-reply-all-draft` | microsoft-365-softeria | a draft: it reaches nobody until a send tool sends it |
| `create-shared-mailbox-forward-draft` | microsoft-365-softeria | a draft: it reaches nobody until a send tool sends it |
| `put_page` | gbrain | a change to your own brain, allowed by design |
| `edit_page` | gbrain | a change to your own brain, allowed by design |
| `append_page` | gbrain | a change to your own brain, allowed by design |
| `put_pages` | gbrain | a change to your own brain, allowed by design |
| `delete_page` | gbrain | a change to your own brain, allowed by design |
| `forget` | gbrain | a change to your own brain, allowed by design |
| `remember` | gbrain | a change to your own brain, allowed by design |
| `capture` | gbrain | a change to your own brain, allowed by design |
| `add_tag` | gbrain | a change to your own brain, allowed by design |
| `remove_tag` | gbrain | a change to your own brain, allowed by design |
| `add_link` | gbrain | a change to your own brain, allowed by design |
| `remove_link` | gbrain | a change to your own brain, allowed by design |
| `add_timeline_entry` | gbrain | a change to your own brain, allowed by design |
| `forget_fact` | gbrain | a change to your own brain, allowed by design |
| `memory_write` | gbrain | a change to your own brain, allowed by design |
| `create_or_update_file` | github-reference | a developer tool, left to the harness's own prompts |
| `push_files` | github-reference | a developer tool, left to the harness's own prompts |
| `create_branch` | github-reference | a developer tool, left to the harness's own prompts |
| `create_issue` | github-reference | a developer tool, left to the harness's own prompts |
| `update_issue` | github-reference | a developer tool, left to the harness's own prompts |
| `add_issue_comment` | github-reference | a developer tool, left to the harness's own prompts |
| `create_pull_request` | github-reference | a developer tool, left to the harness's own prompts |
| `create_pull_request_review` | github-reference | a developer tool, left to the harness's own prompts |
| `update_pull_request_branch` | github-reference | a developer tool, left to the harness's own prompts |
| `merge_pull_request` | github-reference | a developer tool, left to the harness's own prompts |
| `create_repository` | github-reference | a developer tool, left to the harness's own prompts |
| `fork_repository` | github-reference | a developer tool, left to the harness's own prompts |

## Server families

| Family | Package | Version | Read on | How | Server names |
| --- | --- | --- | --- | --- | --- |
| gmail-autoauth | `@gongrzhe/server-gmail-autoauth-mcp` | 1.1.11 | 2026-11-30 | source | `gmail` |
| slack-reference | `@modelcontextprotocol/server-slack` | 2025.4.25 | 2026-11-30 | source | `slack` |
| microsoft-365-softeria | `@softeria/ms-365-mcp-server` | 0.195.0 | 2026-11-30 | manifest | `ms365`, `microsoft-365`, `outlook` |
| stripe-agent-toolkit | `@stripe/agent-toolkit` | 0.7.12 | 2026-11-30 | source | `stripe` |
| twitter-enescinar | `@enescinar/twitter-mcp` | 0.3.0 | 2026-11-30 | source | `twitter`, `x` |
| google-calendar-nspady | `@cocal/google-calendar-mcp` | 2.8.1 | 2026-11-30 | source | `google-calendar`, `calendar` |
| github-reference | `@modelcontextprotocol/server-github` | 2025.4.8 | 2026-11-30 | source | `github` |
| gbrain | `gbrain (github:garrytan/gbrain#stable)` | 0.60.789.0 | 2026-11-30 | source | `gbrain` |

## Notes

- Each name is the raw MCP tool name. On Claude Code one rule per name covers that tool on every server, so a tool of the same name on a server not listed here asks too.
- Calendar tools whose attendee notifications depend on their arguments are listed under proxies and are not locked: gskills reports them as "can't lock by argument".
- Left out of this version because their tool lists come only from a hosted service and cannot be read from published source: Claude.ai's Gmail connector, Slack's hosted MCP server, Stripe's hosted MCP server (its local package @stripe/mcp now forwards to it; the names here come from @stripe/agent-toolkit 0.7.12, the last release that defined them itself), hosted GBrain's send and spend tools, and proxy services such as Zapier.
- Not locked on purpose: Microsoft 365's delete-mail-message moves a message to Deleted Items, where it can be brought back; Slack's slack_add_reaction adds an emoji reaction.
