# The table on a guest's Amelie invitation (prep, 2026-12-28)

The question: how does a guest find their table from the Amelie invitation they already have on their phone?
Amelie's folder was only read. No product code changed, nothing was sent or spent.

**Chosen: B** (Andreas, 2026-12-28): the button, and the link reaches Amelie by itself. The field to paste it stays,
for couples who have not connected the two.

## What is already true

- **You already chose A for Amelie, on 29/11** (Amelie's own decision on this): the invitation gets a button
  «Βρείτε το τραπέζι σας» that opens TakeaSeat's page. The couple pastes that page's link once on their Amelie
  page, and Amelie keeps only the link, no names and no tables. Amelie's status still lists handing the request to
  TakeaSeat as your step.
- **The page it asks for already exists here.** It is «Βρες το τραπέζι σου», built on 1 October (Amelie's note of
  16/11 says there is none). Since 28/12 the planner also offers it as a link to send, with a ready message.

| Amelie asked for | TakeaSeat today |
|---|---|
| A guests' page with its own link, never the edit link | Yes |
| Never the whole list: three letters, few names, limited tries; name and table only | Yes: three letters, at most five names, 1,500 searches a day per link; no notes, no answers, no other guests |
| The couple can make and cancel the link | Yes («Ενεργό», «Νέος κωδικός») |
| It stops by itself (suggested: noon the next day) | A small difference: it answers from 7 days before to 2 days after |
| Greek and English, chosen by the invitation | Half: it follows the phone's language; a link cannot choose it yet |
| The legal texts say names are shown this way | privacy §11 does; dpa.html says nothing about it |

## Two things to know about names

Amelie knows one name per household and how many are coming. The others reach the plan as «Μαρία Παπά
(συνοδός 1)». Tried with the server's own search code on made-up names:

1. Someone who types their own first name finds nothing, unless the couple writes that name in the plan. Later
   updates from Amelie keep the new name.
2. **A household of six or more cannot be found by its name** while its lines still read «(συνοδός …)»: the search
   matches more than five, so no names are shown. This is true of the link that is live today. A small fix: the
   search counts one household's «(συνοδός)» lines as one, with its table (or tables).

## The ways

**A. The button opens TakeaSeat's page; the couple pastes the link once** (what you chose on 29/11).
- Guests: from the morning of the wedding to noon the next day, the invitation shows «Βρείτε το τραπέζι σας».
  They tap, type a name and see the table. The search covers the whole plan, so people invited on paper are found
  too.
- Work: here, three small changes (the household fix, a link that chooses the language, a line about the page in
  dpa.html). On Amelie's side, one field on the couple's page and the button in its designs, in its own session.
- Risk and undo: nothing to run or pay; removing the button undoes it. If the couple presses «Νέος κωδικός», they
  paste the new link again.

**B. The same button, and the link reaches Amelie by itself** (chosen).
- Guests: the same as A. Couple: one tick in TakeaSeat instead of copy and paste; a new code follows by itself.
- Work: A, plus TakeaSeat sends the link over the connection it already uses to fetch Amelie's answers, Amelie
  learns to take it, both privacy texts get a line.
- Only helps couples who have connected the two. It can be added after A with nothing thrown away.

**C. The invitation itself says «Τραπέζι 7».**
- Guests: no second page.
- Work and cost: Amelie must get each guest's table from TakeaSeat, so tables live in both products (a change to
  Amelie's privacy text); it does not know who holds the phone (no personal link per guest); guests invited on
  paper are not there; a late change of seats must reach it in time. Several sessions in both projects.
- A halfway form, a search box inside the invitation that asks TakeaSeat, keeps tables out of Amelie's database
  but means more plumbing between the two sites and a box in every design. Not worth it to save one tap.

**D. Nothing on the invitation.** The couple posts TakeaSeat's ready message and prints the QR for the entrance.
Both work today. The household fix is still worth doing.

## Recommendation: A

It is what you already chose, TakeaSeat's page already exists, only a link passes between the two products, and the
table always comes from the plan itself, so a last-minute change is right at once. B can follow if couples find the
pasting a nuisance.

## Notes for the build

- The link goes from TakeaSeat's server, over the connection that fetches the answers (`rec.amelie`, HANDOFF §1g),
  inside the same call limits. A new code, switching off and disconnecting must reach Amelie too.
- It uses the key that reads the guest list to write one thing. Amelie must accept only a
  `takeaseat.gr/trapezi.html#…` link, and the security review looks at this.
- Show the tick only once Amelie answers that it can take the link, so TakeaSeat can go live first.

## Built (live since 2026-12-28, `0faac12`)

- **The call:** `POST https://amelie.gr/api/guests/table` with JSON `{token, link}`: `token` is the key of the answers
  list, `link` is `https://takeaseat.gr/trapezi.html#<code>`, or `""` to take the button down. Answers: `200 {ok:true}`,
  `400` (a link it does not accept), `404 {ok:false,error:"not_found"}`, `429` with `Retry-After`.
- **How Amelie says it can:** every answer of `/api/guests`, the `unchanged` one too, adds `table_link: true`. Without
  it there is no tick and nothing is sent.
- **The tick:** `PUT /plans/:id/amelie/table {on}`. GET and that answer give `amelie.canTable` and
  `amelie.table {on, state}`: off, removing, sent, pending (tried again by itself), refused, waiting (finder off). A pull
  answer gives `canTable`.
- **When Amelie is told:** tick and untick; finder on, off, new code; disconnect, another invitation, new keys, trash,
  restore, delete (the old key is sent `""`). A failed write goes again with the next pull or the hourly sweep; one whose
  answer was lost is not trusted either way, so the button is still taken down; a refused take-down is tried again an
  hour later; 20 writes an hour per plan. At the lock nothing is sent: Amelie hides the button at noon by itself.
- **Household search:** one line per household with «(συνοδός N)» lines (`tables` when more than one); the word
  «συνοδός» finds nobody; the list at the entrance still shows each person.
- **Stand-in:** `tools/amelie-mock.mjs` takes the link; `GET /mock` shows it, `POST /mock/old` behaves as today's Amelie.

- **The planner:** the tick sits under the link in «Βρες το τραπέζι σου», shown when the finder is on and Amelie is
  connected, not revoked and `canTable` (and stays while ticked, so it can be unticked); the line under it says what
  became of the link, with «Δοκιμή ξανά» when Amelie refused it.
- **The guest page:** `?lang=el|en|de` before the `#` picks the language; a household on two tables shows both.
- **Legal:** privacy.html (§2, §11 and the access-log row) and dpa.html (§2, §3), both dated 28/12/2026: with the tick,
  only the link goes to Amelie.

### Left to do

Amelie's half: a session in the Amelie project builds it from the note below (STATUS, «Waiting on Andreas»). That also
covers when the button shows: from 07:00 of the day to 12:00 of the next.

Greek for Andreas to read: the tick and its lines in the panel (`findAme*`), the access-log lines in the planner,
`venue.html` and `admin.html`, and the new privacy and dpa paragraphs (`GREEK-AMELIE.local.md`, on this PC).

## For an Amelie session (TakeaSeat's half is live since 2026-12-28)

> Από τον agent του TakeaSeat, 28/12/2026. Στο repo της Amelie δεν άλλαξα τίποτα.
>
> Η σελίδα που ζήτησες υπάρχει: «Βρες το τραπέζι σου». Το δικό μας μέρος είναι ήδη live (28/12): μόλις η Amelie
> απαντήσει με `table_link: true`, το τικ βγαίνει στο πλάνο.
>
> - **Μορφή συνδέσμου:** `https://takeaseat.gr/trapezi.html#<κωδικός>`, με 22 ως 64 λατινικά γράμματα και ψηφία
>   στον κωδικό (σήμερα 26). Να δέχεσαι μόνο αυτή τη μορφή.
> - **Αυτόματα, όταν το ζευγάρι έχει συνδέσει τα δύο** (επιλογή του Ανδρέα, 28/12): ο σύνδεσμος θα σου έρχεται από
>   το TakeaSeat, χωρίς αντιγραφή, με το κλειδί της λίστας απαντήσεων που ήδη έχουμε. Χρειάζεται από σένα μια κλήση
>   που τον δέχεται (ή κενό, για να σβήσει).
> - **Η κλήση:** `POST https://amelie.gr/api/guests/table`, σώμα JSON `{token, link}`. `token` = το κλειδί της λίστας
>   απαντήσεων, όπως στο `/api/guests`. `link` = ο σύνδεσμος παραπάνω, ή `""` για να κατέβει το κουμπί.
>   Απάντησε `200 {ok:true}` όταν το κράτησες, `400` για σύνδεσμο που δεν δέχεσαι,
>   `404 {ok:false,error:"not_found"}` για κλειδί που δεν ισχύει, `429` με `Retry-After` αν σε πιέζουμε. Χωρίς
>   ανακατευθύνσεις. Η ίδια κλήση μπορεί να ξαναέρθει (π.χ. αν χαθεί η απάντηση): να τη δέχεσαι κανονικά.
> - **Πώς καταλαβαίνουμε ότι το μπορείς:** κάθε απάντηση του `/api/guests`, και η `unchanged`, να έχει
>   `table_link: true`. Χωρίς αυτό το TakeaSeat δεν δείχνει το τικ και δεν στέλνει τίποτα.
> - **Πού τον βρίσκει το ζευγάρι** (όσοι δεν τα έχουν συνδέσει): στο πλάνο του TakeaSeat, ☁ → «Για τους
>   καλεσμένους» → «Μόνο το τραπέζι του» → «Βρες το τραπέζι σου…» (ή ⋯ → «Βρες το τραπέζι σου») → «Ενεργό» →
>   «Ο σύνδεσμος του καλεσμένου» → «Αντιγραφή». Χρειάζεται σχέδιο αποθηκευμένο online, με ημερομηνία, και ο
>   σύνδεσμος ενεργοποιείται το αργότερο την ημέρα της εκδήλωσης.
> - **Πότε απαντά:** από 7 ημέρες πριν ως 2 ημέρες μετά (ώρα Ελλάδας). Αν το ζευγάρι τον κλείσει ή πατήσει «Νέος
>   κωδικός», η σελίδα του παλιού συνδέσμου γράφει ότι δεν ισχύει πια.
> - **Γλώσσα:** η σελίδα ακολουθεί το κινητό (ελληνικά, αγγλικά, γερμανικά). Για να τη διαλέξεις εσύ, βάλε
>   `?lang=el`, `?lang=en` ή `?lang=de` πριν από το `#`, π.χ. `https://takeaseat.gr/trapezi.html?lang=en#<κωδικός>`.
>   Ο σύνδεσμος που σου στέλνουμε δεν έχει γλώσσα: τη βάζεις όταν δείχνεις το κουμπί, ανάλογα με την πρόσκληση.
>
> Στη δική σου πλευρά: το κουμπί από τις 07:00 της ημέρας ως τις 12:00 της επόμενης, όχι στους συνδέσμους «μόνο
> μυστήριο», και να μένει και όταν ο σύνδεσμος δείχνει το ευχαριστήριο.
