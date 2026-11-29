# Which payment provider for phase 7? (prep, 2026-11-28)

**Decided 2026-11-29: B, Everypay for cards and IRIS** (Andreas: «go with B»). The reason is that Greek buyers
pay mostly by IRIS. With A, every IRIS sale stays manual, about 5 minutes each, and the buyer waits. With B, the
whole sale needs no work from Andreas, for about 4 € more a month at 20 sales. Payments stay by hand until about
30 sales a month or the first foreign buyers. **At phase 7, ask Everypay:**
- its rate for ordinary personal cards
- when payouts reach the bank
- the refund fee
- the papers needed to open an account
- whether one login can hold an account per business (for the other projects)

If foreign card buyers become many, adding Stripe for cards only stays possible. The rest of this page is the
comparison as it was written.

Phase 7 of `OPERATIONS-PLAN.md` lets buyers pay online: couples, free-plan unlocks and a company's "+1 event" pay
25 € by card, and κτήματα pay their 349 € + ΦΠΑ season through a payment link. Each payment then lands in «Πληρωμές»
by itself. Phase 7 is not scheduled. It waits on the company, the accountant and the lawyer. This page settles the
provider in advance, so the answer is one letter. **Recheck the fees when phase 7 starts**, because they change.
Nothing was signed up for, sent or spent. The research came from the providers' own pages (sources at the end).

**True of every option:**
- **You still issue every receipt** in Λογιστής. No provider sends myDATA receipts for an online-only shop.
- **The withdrawal button is ours to build** (ν. 5317/2026, art. 3ζα of ν. 2251/1994). It is a «Πατήστε εδώ για
  υπαναχώρηση» button on our site, with no login, a confirm step and an automatic receipt with date and time. No
  provider supplies it.
- **IRIS must stay available.** Greek businesses must accept it, and we already take it by hand today.
- **No monthly fee** for A, B or C.

## Fees on our two prices (from published rates)

| | 25 € Greek card | 432.76 € Greek card | Foreign card (25 / 432.76) | IRIS (25 / 432.76) |
|---|---|---|---|---|
| **A. Stripe** | 0.63 € | 6.74 € | UK 0.88 / 11.07 €; outside Europe 1.04 / 13.88 € | not built in; stays by hand (free) |
| **B. Everypay** | about 0.94 € * | about 12.36 € * | EU 1.17 / 16.25 €; outside EU 1.28 / 18.20 € | 0.15 / 2.39 € |
| **C. Viva** | not published clearly | not published clearly | +0.40 % outside Europe | up to 0.50 € for a sole trader |

\* These are Everypay's rates for business cards at under 100,000 € a year. Its rate for ordinary personal cards
was not clear on the page and may be lower.

At 20 sales of 25 € a month, A costs about 12.60 € a month and B about 18.80 €. The difference is small. What
matters more is how easy each one is to run and to connect to «Πληρωμές».

## A. Stripe for cards, IRIS stays by hand (recommended)

- **What the customer sees:** a clean card page with Apple Pay and Google Pay. Κτήματα get a payment link. IRIS
  stays exactly as today: the ready reply gives the IRIS details and you record the payment.
- **Good:** the lowest card fees for 25 €, with clear published prices. The best tools for connecting our server, so
  each card payment records itself in «Πληρωμές». Refunds come from the same screen. Opening an account is online
  and fast.
- **Weak:** no IRIS. Stripe can only label a payment as IRIS, and then we would have to report each one to AADE
  ourselves, so IRIS stays by hand. A disputed payment costs 20 €. Refunds are free, but Stripe keeps its original
  fee.
- **Undo:** easy. Adding Everypay for IRIS later changes nothing for card buyers.

## B. Everypay for cards and IRIS in one

- **What the customer sees:** one Greek payment page with card and IRIS together.
- **Good:** a Greek company with Greek support, and IRIS built in at 0.55 % + 0.01 €, so IRIS payments also record
  themselves.
- **Weak:** card fees are about 1.5 times Stripe's on the published rates. When the money reaches the bank, the
  refund fee and the papers needed to open an account are not published. A disputed payment costs 25 €.
- **Undo:** easy, but it is the one to choose only if many customers want IRIS.

## C. Viva (ask for a quote first)

- **Good:** Greek, widely used, has IRIS, and its "Viva Fiscal" is certified for myDATA.
- **Weak:** the online card rate is unclear ("0 % fees" in one place, an acceptance fee plus 0.30 € in another).
  Viva Fiscal is meant for shop tills, and nothing shows it works for an online shop. Merchants' reviews are poor
  (2/5), with reports of payouts suspended and money held. For a small new seller, a frozen payout is the worst
  case.
- **Undo:** possible, but only after a contract and a quote.

Dropped: the banks (Eurobank, Piraeus, NBG, Alpha) and Nexi/Cardlink. They work by quote and contract only, and
Cardlink cannot refund IRIS through its system.

## Recommendation: A

Most sales will be 25 €, Stripe is the cheapest for that, and its tools make "the payment records itself" the
easiest to build. IRIS buyers lose nothing: they pay by hand as today. If many ask for IRIS online, add B for IRIS
only.

## Built to be copied to Andreas's other projects (Andreas, 2026-11-29)

Other projects (the education site, wedding invitations and others) may take payments later. Build phase 7 so they
can copy it, not share it:

- **One provider login, one account per business.** Each account gets its own name on the card statement, its
  own payout account and its own sales list. No project uses another project's account.
- **No shared payment service** on the shared server. If it broke, every project would stop taking money, and
  each change would touch all of them. Each app gets its own small connection.
- **Keep the general part apart from the TakeaSeat part.** In one place, with no TakeaSeat words, put:
  - starting a payment
  - checking the provider's signature on its notice
  - ignoring a repeated notice
  - turning the notice into "customer X paid Y €"
  
  What that payment then does, such as recording it in the ledger and unlocking a plan, goes in a separate
  TakeaSeat part. The general part must not read the ledger or plans directly.
- **Write a short how-to beside the code** (`docs/payments-howto.md`): which keys go in `.env`, how to set up the
  provider's notice address, how to test with the provider's test cards, and what an app must supply.
- **Copying it into another project** is a task of its own in that project's folder, with Andreas's OK.

Open: if the projects sell under different businesses (TakeaSeat as a company, others under Andreas's own ΑΦΜ),
each needs its own provider account and its own receipts. This question is now on the accountant's list.

## Questions that stay open (for the accountant and the lawyer, already on their lists)

- Accountant: what myDATA needs for card and IRIS payments, and whether the IRIS rule applies below the VAT
  threshold.
- Lawyer: when the withdrawal button takes effect, whether a digital service with «Άμεση έναρξη» is exempt, and
  the fines.
- At phase 7: Everypay's personal-card rate and payout time, Viva's real quote, and whether Stripe charges a
  conversion fee on a euro payment from a foreign card.

Sources: [Stripe pricing](https://stripe.com/en-gr/pricing) ·
[Stripe on IRIS](https://support.stripe.com/questions/support-for-iris-instant-payments-in-greece) ·
[Everypay pricing](https://www.everypay.gr/en/pricing) · [Everypay IRIS](https://docs.everypay.gr/other-payment-methods/iris/) ·
[Viva pricing](https://www.viva.com/el-gr/pricing) · [Viva Fiscal](https://viva.com/el-gr/product/viva-fiscal) ·
[Cardlink IRIS](https://developer.cardlink.gr/documentation_categories/iris-nexi) ·
[EY on ν. 5317/2026](https://www.ey.com/el_gr/technical/tax/tax-alerts/n5317-2026-ypoxrewsi-gia-ilektroniko-koumpi-ypanaxwrisis-stis-symvaseis-apo-apostasi) ·
[taxheaven, art. 69](https://www.taxheaven.gr/law/5317/2026/arthro/69)
