# Personal table messages (prep, 2026-12-28)

The question: how does the couple tell each household its own table, from their own phone?
Mockup: open `docs/decisions/table-messages.html` (made-up names; it shows way B). No product code changed.

**Chosen: B** (Andreas, 2026-12-28): the text, a mark and a warning.

## What exists today

- One message for everybody: ⋯ → «Βρες το τραπέζι σου (QR)» gives a ready text with a link, and each guest types their name.
  It answers only from 7 days before the event.
- «Προσκλητήρια…» already lists every household with its people and their tables. Nothing there can be sent.
- The plan holds no phone numbers, so TakeaSeat cannot send anything to a guest. All three ways keep it so: the couple
  picks the person in their own Viber, WhatsApp or SMS.

## The ways

**A. Only the ready text.** Each invitation gets «Αποστολή…» and «Αντιγραφή μηνύματος». The app remembers nothing.
- For the couple: no typing, but they keep track themselves of who was told, and nobody warns them when a table changes.
- Size: small. Nothing new is stored. B can be added on top later.

**B. The text, a mark, and a warning (recommended).** As A, and the invitation is marked «Ενημερώθηκαν» with the tables
that were told. If a table changes afterwards, the invitation shows «Άλλαξε: Τραπέζι 7 → Τραπέζι 9» and offers a new,
shorter message. The list filters by «Απομένουν» and «Άλλαξαν».
- For the couple: with 60–70 invitations, sent over several evenings and by two people, this is the part they cannot do
  by memory. A guest who was told the wrong table is the mistake that hurts on the night.
- Risk: the mark means «we handed it to your phone's app», not «it was delivered». The phone never tells us that. So it
  can be set and cleared by hand, and the word is «Ενημερώθηκαν», never «Παραδόθηκε».
- Size: about one session. It adds a field to the plan (see below). Can be undone: the marks are simply ignored.

**C. A personal link for each household.** The message carries a link that always shows that household's current table.
- For the couple: a change needs no second message, if the guest opens the link again. Many will not, so the couple
  would still want to write.
- Risk: every link is a new key to guests' names on our server, to be made, cancelled and expired, with new sentences in
  privacy and dpa. A forwarded link shows the household to whoever holds it.
- Size: two sessions or more, plus the legal texts. Hard to take back once links are out.

Why B: it does what A does and also catches the wrong-table mistake, with no new link, no phone numbers and no cost. C
mostly repeats «Βρες το τραπέζι σου», which already shows the current table.

## Draft Greek (for Andreas to read)

It never calls the household by name: «Οικ. Παπαδόπουλου» does not work as a greeting. «σας» suits one person or many.

| When | Text |
|---|---|
| All at one table | Καλησπέρα! Το τραπέζι σας στον γάμο μας: Τραπέζι 7. Σας περιμένουμε με χαρά! |
| At more than one | Καλησπέρα! Τα τραπέζια σας στον γάμο μας: ⏎ Νίκος, Μαρία: Τραπέζι 4 ⏎ Ελένη, Πέτρος: Τραπέζι 6 ⏎ Σας περιμένουμε με χαρά! |
| Changed since | Καλησπέρα! Μια μικρή αλλαγή: στον γάμο μας το τραπέζι σας είναι πλέον το «Τραπέζι 9». Σας περιμένουμε με χαρά! |

Other events change only the place: «στη βάπτιση», «στη γιορτή μας», «στην εκδήλωσή μας» (the words of the message
for everybody). The couple can still change the text in Viber before pressing send.

## What the build should do (if B; the defaults I propose)

- A row in ⋯ and a button on each invitation open it. Guests without an invitation get a line of their own.
- «ακυρώθηκε» guests are left out. A household with somebody still unseated is not offered a message until they sit.
- For whoever edits the guests' names on the couple's side, and for a company on its own event. Not for a κτήμα or
  γραφείο: the text says «στον γάμο μας». Not after the event.
- A hint, not a lock: «Καλύτερα την τελευταία εβδομάδα, όταν τα τραπέζια έχουν οριστικοποιηθεί.»
- «Αποστολή…» shows only where the browser can share; elsewhere «Αντιγραφή μηνύματος» is the main button.

Found in the code, so the build does not trip on it:
- `sanitizePlan` rebuilds each invitation with `id` and `name` only, so a new field there is dropped unless it is added.
  A browser still running the old planner would drop the marks when it saves: decide in the build how to protect them.
- `designFrom` copies invitations whole when a company or a γραφείο starts from an old event: the marks must not travel.
  Check duplicate, file import and the Amelie update for the same thing.
- `seatsOnly` is a list of what a view link gets, so the marks stay out of it by themselves. Add a check anyway.
- Compare the table's name as it was told, not its id: a renamed table is also a change for the guest.
- A default table is named only «7»; `cardTableText` already turns that into «Τραπέζι 7» and leaves «Ελιά» as it is.
- Closing the phone's share list without choosing must not mark anybody.
- privacy.html's «Περιεχόμενο σχεδίου» and dpa.html's «Δεδομένα» need a few words: which households were told, and when.
- Evidence: the marks touch customer data, so server checks for copy and view link, plus the flow seen at phone size.
  The share list itself needs one try on a real phone.
