# Customers (CRM)

Admin → **Customers**. One record per person, across everything the shop
already holds, and the list of people waiting for an answer.

## What counts as one person

Accounts, enquiries (leads), WhatsApp chats, print quotes and orders are
joined when they share an account, a phone number or an email. The join is
transitive: an enquiry with a phone and an email joins the WhatsApp chat on
that phone and the account on that email.

- Phones are read the way the enquiry form reads them (`98765 43210`,
  `+91-98765-43210` and `098765 43210` are the same). A phone that does not
  parse links nothing.
- Admin accounts are left out, **and so are their phone numbers and emails**.
  Otherwise an owner who typed their own number on two customers' orders
  would merge those customers.
- The join is worked out on every request (`backend/src/services/crm.service.js`,
  `groupIdentities`). Nothing is copied, so a person's record cannot drift
  from their orders or chat.
- Known limits: the phone or email on an order's delivery address counts, so
  a gift order sent to someone else joins that person to the buyer. An
  enquiry's phone and email are typed by anyone and not verified, so an
  enquiry can join a stranger's record. The number replies go to is
  therefore the verified one first: the number that messaged on WhatsApp,
  then the account's, then an order's, and the enquiry's number only when
  there is no other.
- An email containing `? & % # , ; :` or quotes is not used for matching.
- When two people's records are joined, their notes are kept, the earlier
  follow-up wins, and the earlier Done time is used (nothing either of them
  sent is hidden).
- A record whose only phone or email belongs to an admin is not listed.

The record's key is `u:<account id>`, else `p:<phone>`, else `e:<email>`.

## Waiting on us

A person is waiting when any of these is true:

| Source | Waiting while |
| --- | --- |
| WhatsApp | their last message is newer than our last reply (automatic order/quote updates and failed sends are not replies) |
| Enquiry | status is New, or they sent the form again after the last Done |
| Print quote | status is pending (New) |
| Follow-up | its date has passed |

Order of the list:

1. **WhatsApp reply window closing within 6 hours.** WhatsApp allows free
   replies for 24 hours after the customer's last message; after that only
   paid templates, which this shop does not send.
2. **Hot**: lead score 60+ (docs/lead-intel.md), or cart plus unpriced quotes
   worth ₹20,000 or more.
3. Everyone else.

Within each group, the person who has waited longest comes first.

**Done** (button, or key `e`) means everything **shown on screen** is
answered: anything that arrived while the record was open stays waiting. It
also moves those New enquiries to Contacted and clears a due follow-up. Two
admins acting on the same person are applied one after the other, so a
follow-up set by one is not lost to the other's Done. A new
message, enquiry or quote puts them back on the list. The list refreshes
every minute.

## Replying

- **Send on WhatsApp** appears only when WhatsApp is on and the 24-hour
  window is open. It uses the existing support-reply path
  (`POST /api/whatsapp/admin/contacts/:id/reply`), which is free.
- Otherwise **Open in WhatsApp** opens the team's own WhatsApp with the text
  already filled in, and **Email** opens their mail app the same way. Press
  Done after sending.
- **Saved replies** fill in `{name}` (first name), `{product}` and `{price}`
  (today's price on the site, sale included) from what the person wants. A
  variable with no value stays in the text and blocks sending until someone
  types a value in.

## What the record shows (each fact once)

- Header: contact details, lead status (editable here), score, money paid,
  open quotes, cart, first channel.
- Interested in: products they have in their cart, enquired about, viewed
  (only if they allowed analytics) or asked an alert for, with live price
  and stock.
- History: orders, quotes, enquiries, WhatsApp messages and team notes,
  newest first. Items still waiting on us are highlighted.

## Keys

`j` / `k` next / previous · `e` Done · `r` reply · `/` search · `Ctrl+Enter`
sends the WhatsApp reply.

## Deploying

1. Apply `backend/migrations/026_crm.sql` in Neon (as `neondb_owner`)
   **before** deploying. Additive. Rollback:
   `DROP TABLE IF EXISTS crm_notes, crm_people_state, crm_replies;`
2. `sam build && sam deploy` for the API. Vercel deploys the admin.

## Data and limits

- Only the team's additions are stored: `crm_people_state` (follow-up, Done
  time), `crm_notes`, `crm_replies`. That is a few kilobytes per person, which
  is negligible against Neon's 0.5 GB.
- Deleting a lead does not delete notes kept under that person's phone or
  email. Delete those notes from the record by hand if someone asks to be
  forgotten.
- Each source is read up to 5,000 rows per request (`crm_source_truncated` is
  logged when a source reaches that). Past roughly that size, the grouping
  should be stored instead of worked out on every request.
- A person made of more than 60 records is logged as `crm_large_person`. That
  usually means a shared phone or email is joining strangers.
