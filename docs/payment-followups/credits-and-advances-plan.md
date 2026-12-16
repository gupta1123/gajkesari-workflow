# Payment Follow-ups — Credits and Advances implementation plan

**Goal.** Help the collections team see what a customer owes, identify payments and credits waiting for allocation, and verify the amount before sending a reminder.

## How it will work

1. **Read the customer's balance from Tally.** When the team refreshes Payment Follow-ups, the connector reads open invoices and any amounts still waiting to be applied. These can be advances, credit notes, or on-account payments, which are payments recorded without an invoice reference.
2. **Show what makes up the balance.** The app shows the invoice total and the available credits side by side. It checks that the resulting balance agrees with Tally. If something is missing or the numbers differ, the customer is marked **Needs review**.
3. **Check again before sending.** The app rechecks Tally when an operator tries to send a reminder. If a new payment or credit is waiting to be applied, the app holds that customer's reminder and shows why.
4. **Apply the amount in Tally and refresh.** The accounts team assigns the payment or credit to the right invoice in Tally. On refresh, the app picks up the updated invoice balance. Once the balance is verified, the operator can send a reminder for what remains.

For example, a customer has a ₹1,00,000 open invoice and pays ₹25,000 on account. The app shows the ₹25,000 payment and holds the reminder. After the accounts team applies the payment to that invoice in Tally, the app rechecks the balance and the operator can send a reminder for ₹75,000.

## What we have today

Connector **0.1.102** reads open bills, prepares customer dues locally, and already identifies some open advance references. Payment Follow-ups groups invoices by customer, tracks WhatsApp reminders, and rechecks open bills in Tally before an operator sends. The new work is to bring advances, unapplied credits, and on-account balances into that same review.

## Where it will appear

| Screen | Proposed change |
| --- | --- |
| **Collections → Payment Follow-ups → Unpaid invoices** | In the customer view, show open invoice total, available credits, verified net balance, and a **Review credits** action. Keep invoice amounts as recorded in Tally. |
| **Payment Follow-ups → Credits & Advances** | Add a tab beside **Unpaid invoices**. Show advances, credit notes, and on-account entries with customer, reference, date, and remaining amount. Include customers with credits and no open invoices. |
| **Customer balance panel** | Open from either tab. Show invoices and unapplied entries together, with voucher details, the last Tally check, and any balance difference that needs investigation. |
| **Review & send** | Explain why a reminder is held and link to the customer balance panel. In a bulk send, show which customers were held and why. |

## Implementation order

1. **Verify the Tally exports.** Compare real cases with Tally's Ledger Outstandings report for the same company and date. Check whether the current bill export includes on-account entries or whether the connector needs an additional report read.
2. **Extend the connector.** Preserve debit and credit direction and capture the remaining amount, source voucher, and allocation type. Distinguish actual advances from advance payment terms. Report on-account debits separately from available credits.
3. **Reconcile balances.** Count each open amount once and compare the calculated net balance with Tally for the same scope and date. Show **Unable to verify** when evidence is incomplete. Surface unexplained differences for review.
4. **Build the web UI.** Add the tab and panel, then connect them to the customer list and reminder review. Show the last check time and clearly flag connectors that lack the new balance data.
5. **Protect reminder sends.** Extend the existing server-side Tally check to cover individual, customer, bulk, and send-once reminders. Hold affected reminders when unallocated credits may change the amount requested or the balance cannot be verified. Allow the operator to recheck after reconciliation in Tally.

## Release checks

- Compare advances, partially applied credit notes, and on-account debits and credits with Tally. A fully applied credit appears through the updated invoice balance only.
- Check that credits covering the entire balance, excess credits, and unverifiable balances all hold the affected reminders.
- Verify that normal reminders still work for customers with verified balances and no unresolved credits. Check that switching company or financial year keeps balances and reminders in the correct scope.

The first release is read-only in Tally. Allocation suggestions and posting approved adjustments from the app can follow once the read and reconciliation checks are reliable.
