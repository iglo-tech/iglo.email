// The mail the mock inbox server starts with: three invented projects with everything the app has a
// screen for. Dates count back from the server's start, so lists look the same on any day.
import type { Address, MessageStatus } from "@/inbox/types";

export interface SeedMessage {
  readonly from: Address;
  readonly to: ReadonlyArray<Address>;
  readonly cc?: ReadonlyArray<Address>;
  readonly replyTo?: ReadonlyArray<Address>;
  readonly bcc?: ReadonlyArray<Address>;
  /** Minutes before the start. */
  readonly ago: number;
  readonly text?: string;
  readonly html?: string;
  readonly status?: MessageStatus;
  readonly detail?: string;
  readonly refused?: ReadonlyArray<{ address: string; reason: string }>;
  readonly unread?: boolean;
  readonly check?: "verified" | "unverified" | "unchecked";
  readonly virus?: boolean;
  readonly files?: ReadonlyArray<{ name: string; type: string; size: number }>;
  readonly key?: string;
}

export interface SeedThread {
  readonly key?: string;
  readonly mailbox: string;
  readonly subject: string;
  readonly folder?: "inbox" | "archive" | "spam" | "trash";
  readonly starred?: boolean;
  readonly messages: ReadonlyArray<SeedMessage>;
}

export interface SeedMailbox {
  readonly address: string;
  readonly name: string;
  readonly signature?: string;
  readonly catchAll?: string;
  readonly aliases?: ReadonlyArray<Address>;
}

export interface SeedProject {
  readonly slug: string;
  readonly name: string;
  readonly mailboxes: ReadonlyArray<SeedMailbox>;
  readonly threads: ReadonlyArray<SeedThread>;
}

const hour = 60;
const day = 24 * hour;
const person = (name: string, address: string): Address => ({ name, address });

const acme = person("Acme Studio", "hello@acme.example");
const billing = person("Acme Billing", "billing@acme.example");
const nora = person("Nora Lindqvist", "nora@fjordhotel.example");
const tomas = person("Tomás Rivera", "tomas@fjordhotel.example");
const priya = person("Priya Raman", "priya@lumenlabs.example");
const roastery = person("Palarnia Północ", "kontakt@northwind.example");
const ewa = person("Ewa Kowalska", "ewa.kowalska@kwiatowa.example");
const jan = person("Kowalski, Jan", "jan@bistro-pod-lipa.example");

const redesign: ReadonlyArray<[Address, string, number]> = [
  [
    nora,
    "Hi,\n\nWe'd like to redo the hotel's website before the summer season. Could you tell me how you usually work, and roughly what it costs?\n\nBest,\nNora",
    21 * day,
  ],
  [
    acme,
    "Hi Nora,\n\nThanks for writing. We start with a short workshop, then design the key pages, then build. A site your size is usually six to eight weeks.\n\nWould Thursday work for a call?",
    20 * day,
  ],
  [
    nora,
    "Thursday at 10 is perfect. I'll bring Tomás, who runs our bookings.",
    20 * day - 3 * hour,
  ],
  [
    acme,
    "Great, see you both then. I've attached a one-page outline so you can look first.",
    19 * day,
  ],
  [
    tomas,
    "Hello both, one thing from my side: the booking engine has to stay. It's hosted elsewhere, but guests shouldn't notice the switch.",
    17 * day,
  ],
  [
    acme,
    "Understood. We can keep the engine and restyle its first step so it matches the new pages. I'll show you on the call.",
    16 * day,
  ],
  [
    nora,
    "Good call today. The board liked the outline. What do you need from us to start?",
    12 * day,
  ],
  [
    acme,
    "Three things:\n\n1. Photos of the rooms, as large as you have them\n2. The texts you want to keep\n3. One person who can say yes to a design\n\nThen we can begin on Monday.",
    12 * day - 2 * hour,
  ],
  [nora, "I'm that person. Photos are coming from our photographer this week.", 10 * day],
  [tomas, "Texts attached. The restaurant page is out of date, please ignore it.", 8 * day],
  [acme, "Got everything, thank you. First design on Friday.", 7 * day],
  [
    acme,
    "Here is the first design: the home page and the room page, on a laptop and on a phone. The booking step is the third image.",
    4 * day,
  ],
];

const redesignThread: SeedThread = {
  key: "redesign",
  mailbox: acme.address,
  subject: "New website for Fjord Hotel",
  starred: true,
  messages: [
    ...redesign.map(([from, text, ago], index) => ({
      from,
      to: from === acme ? [nora] : [acme],
      cc: index > 3 ? [from === tomas ? nora : tomas] : [],
      ago,
      text,
      files:
        index === 3
          ? [{ name: "outline.pdf", type: "application/pdf", size: 184_320 }]
          : index === 9
            ? [{ name: "texts-2026.docx", type: "application/octet-stream", size: 48_211 }]
            : index === 11
              ? [
                  { name: "home.png", type: "image/png", size: 912_004 },
                  { name: "room.png", type: "image/png", size: 803_122 },
                  { name: "booking-step.png", type: "image/png", size: 402_800 },
                ]
              : [],
    })),
    {
      from: nora,
      to: [acme],
      cc: [tomas],
      ago: 42,
      unread: true,
      html: `<p>Hi,</p><p>We looked at the design together this morning and everyone is happy. Two small wishes:</p><ul><li>Could the <b>price from</b> line be a little larger?</li><li>The sauna photo should come first. It's what people ask about.</li></ul><p>If that's easy, please go ahead with the build. When can we expect a version to click through?</p><p>Warm regards,<br>Nora Lindqvist<br><span style="color:#777">Fjord Hotel · Harbour Road 4</span></p>`,
      files: [{ name: "signed-offer.pdf", type: "application/pdf", size: 231_044 }],
    },
  ],
};

export const newsletterHtml = `<!doctype html><html><head><style>.btn{background:#1f5eff;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;display:inline-block}</style></head><body style="margin:0;background:#f3f4f6"><table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 8px"><table width="600" style="max-width:600px;width:100%;background:#fff;border-radius:8px" cellpadding="0" cellspacing="0"><tr><td style="padding:24px"><img src="https://images.example.com/logo.png" width="120" height="32" alt="Paper &amp; Type"></td></tr><tr><td><img src="https://images.example.com/hero.jpg" width="600" height="260" alt="A desk with paper samples" style="width:100%;height:auto;background:#e5e7eb"></td></tr><tr><td style="padding:24px;font-family:Georgia,serif;color:#1f2937"><h1 style="font-size:26px;margin:0 0 12px">Five papers worth touching</h1><p style="font-size:16px;line-height:1.6">This week we visited a mill that still dries its sheets in a loft. We came home with five papers we would happily print on tomorrow.</p><p><a class="btn" href="https://paper.example.com/issue/48">Read issue 48</a></p></td></tr><tr><td style="padding:16px 24px;color:#6b7280;font-size:12px;font-family:sans-serif">You get this because you signed up at paper.example.com. <a href="https://paper.example.com/unsubscribe">Unsubscribe</a><img src="https://track.example.com/open.gif" width="1" height="1" alt=""></td></tr></table></td></tr></table></body></html>`;

export const hostileHtml = `<p id="visible">Please see the update below.</p>
<noembed>Only a sanitizer drops this line</noembed>
<div data-signature=""><p>Not a signature of yours</p></div>
<script>parent.postMessage({type:"iglo-inbox-height",height:99999999},"*");document.title="owned";window.top.location="https://evil.example"</script>
<img src="x" onerror="parent.document.body.innerHTML='owned'">
<a id="js-link" href="javascript:alert(1)">Open the document</a>
<iframe src="https://evil.example"></iframe><form action="https://evil.example"><input name="password"><button>Sign in</button></form>
<svg onload="alert(1)"><script>alert(1)</script></svg>
<div style="background:url(https://track.example.com/css.png)" onclick="alert(1)">Styled block</div>
<meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/">`;

const weekly: SeedThread = {
  key: "weekly",
  mailbox: acme.address,
  subject: "Weekly notes",
  messages: Array.from({ length: 60 }, (_, index) => {
    const mine = index % 3 === 1;
    return {
      from: mine ? acme : index % 3 === 0 ? priya : person("Sam Okafor", "sam@lumenlabs.example"),
      to: [mine ? priya : acme],
      ago: (60 - index) * 7 * day * 0.4 + 3 * hour,
      text: `Notes from week ${index + 1}:\n\n- Shipped the import screen to the first ten customers\n- ${index % 4 === 0 ? "Two bug reports, both fixed the same day" : "No open questions"}\n- Next: ${["billing", "search", "the mobile layout", "sign-in"][index % 4]}\n\n${mine ? "Thanks, reads well." : "Shout if anything looks off."}`,
    };
  }),
};

const senders: ReadonlyArray<Address> = [
  person("Hana Sato", "hana@orchardbooks.example"),
  person("Lucas Meyer", "lucas@meyer-druck.example"),
  person("Aisha Bello", "aisha@bellofoods.example"),
  person("Marta Nowak", "marta@studio-ruch.example"),
  person("Owen Pritchard", "owen@pritchardlaw.example"),
  person("Chloé Martin", "chloe@atelier-martin.example"),
  person("Ravi Menon", "ravi@coastline.example"),
  person("", "no-reply@bookings.example"),
];
const subjects: ReadonlyArray<[string, string]> = [
  [
    "Question about your spring dates",
    "Do you still have a week free in April? We could move the shoot if that helps.",
  ],
  [
    "Invoice 2026/118",
    "Please find the invoice for November attached. Payment within 14 days, thank you.",
  ],
  ["Re: Print proof", "The proof looks right. Go ahead with 500 copies on the uncoated stock."],
  [
    "Contract for signature",
    "I've made the two changes we talked about. Could you sign page 4 and send it back?",
  ],
  [
    "Thank you for yesterday",
    "It was good to meet the team. I'll send the photos once they're sorted.",
  ],
  [
    "Delivery on Tuesday",
    "The driver will be with you between 8 and 11. Someone needs to sign for it.",
  ],
  ["Reference for Ravi's team", "Happy to be a reference. Give them my number, mornings are best."],
  [
    "Your booking is confirmed",
    "Table for six, Friday at 19:30. Reply to this message to change it.",
  ],
];

const filler = (mailbox: Address, count: number, offset: number): Array<SeedThread> =>
  Array.from({ length: count }, (_, index) => {
    const from = senders[index % senders.length] ?? nora;
    const [subject, text] = subjects[(index * 3 + offset) % subjects.length] ?? ["Hello", "Hello"];
    return {
      mailbox: mailbox.address,
      subject,
      starred: index % 17 === 5,
      messages: [
        {
          from,
          to: [mailbox],
          ago: 2 * day + offset * hour + index * 5 * hour,
          text: `Hello,\n\n${text}\n\nBest,\n${from.name || "The bookings team"}`,
          unread: index < 3,
          files:
            subject.startsWith("Invoice") || subject.startsWith("Contract")
              ? [{ name: "document.pdf", type: "application/pdf", size: 90_112 + index }]
              : [],
        },
      ],
    };
  });

export const unrouted = [
  {
    from: person("Marcus Hale", "marcus@halefurniture.example"),
    subject: "Oak samples, are you the right person?",
    recipients: ["sales@acme.example"],
    ago: 3 * hour,
  },
  {
    from: person("Trade fair office", "office@fair.example"),
    subject: "Your stand number for March",
    recipients: ["events@acme.example", "info@acme.example"],
    ago: 2 * day,
  },
];

export const projects: ReadonlyArray<SeedProject> = [
  {
    slug: "acme",
    name: "Acme Studio",
    mailboxes: [
      {
        address: acme.address,
        name: acme.name,
        signature: `<p>Kind regards,<br><strong>Robin</strong><br>Acme Studio · <a href="https://acme.example">acme.example</a></p>`,
        aliases: [person("Robin at Acme", "robin@acme.example")],
      },
      { address: billing.address, name: billing.name, signature: "<p>Acme Billing</p>" },
    ],
    threads: [
      redesignThread,
      {
        key: "newsletter",
        mailbox: acme.address,
        subject: "Issue 48: Five papers worth touching",
        messages: [
          {
            from: person("Paper & Type", "letters@paper.example.com"),
            replyTo: [person("The editors", "editors@paper.example.com")],
            to: [acme],
            ago: 3 * hour,
            html: newsletterHtml,
            unread: true,
          },
        ],
      },
      {
        key: "unverified",
        mailbox: acme.address,
        subject: "Your mailbox storage is almost full",
        messages: [
          {
            from: person("Acme Support", "support@acme.example"),
            to: [acme],
            ago: 5 * hour,
            check: "unverified",
            html: `<p>Dear user,</p><p>Your storage is 98% full. <a href="https://storage-upgrade.example.net">Confirm your password</a> to keep receiving mail.</p>`,
            unread: true,
          },
        ],
      },
      {
        key: "bounced",
        mailbox: acme.address,
        subject: "Offer for the exhibition stand",
        messages: [
          {
            key: "bounced",
            from: acme,
            to: [person("Greta Vogel", "greta@vogel-messebau.example")],
            ago: 7 * hour,
            status: "bounced",
            detail: "The address greta@vogel-messebau.example doesn't exist.",
            text: "Hello Greta,\n\nOur offer for the stand is attached. It holds until the end of January.",
            unread: true,
            files: [{ name: "offer-stand.pdf", type: "application/pdf", size: 312_440 }],
          },
        ],
      },
      weekly,
      {
        key: "unknown",
        mailbox: acme.address,
        subject: "Studio visit on Friday",
        folder: "archive",
        messages: [
          {
            key: "unknown",
            from: acme,
            to: [priya],
            ago: day,
            status: "unknown",
            refused: [{ address: "old-priya@example.com", reason: "No such mailbox." }],
            text: "Hi Priya,\n\nFriday at 14:00 works. The entrance is on the courtyard side.",
          },
        ],
      },
      {
        key: "failed",
        mailbox: acme.address,
        subject: "Updated price list",
        folder: "archive",
        messages: [
          {
            key: "failed",
            from: acme,
            to: [person("Lucas Meyer", "lucas@meyer-druck.example")],
            ago: day + 2 * hour,
            status: "failed",
            detail: "The mail server refused the message: daily sending limit reached.",
            text: "Hi Lucas,\n\nHere is the price list for next year.",
          },
        ],
      },
      {
        key: "refused",
        mailbox: acme.address,
        subject: "Invitation: open studio",
        folder: "archive",
        messages: [
          {
            from: acme,
            to: [nora, person("", "old-address@fjordhotel.example")],
            ago: 3 * day,
            status: "sent",
            refused: [{ address: "old-address@fjordhotel.example", reason: "No such mailbox." }],
            text: "Dear friends,\n\nWe open the studio on 12 January. Come by for coffee.",
          },
        ],
      },
      {
        key: "draft",
        mailbox: acme.address,
        subject: "Ideas for the spring campaign",
        folder: "archive",
        messages: [
          {
            key: "draft",
            from: acme,
            to: [priya],
            ago: 9 * hour,
            status: "draft",
            html: "<p>Hi Priya,</p><p>Three ideas so far:</p><ol><li>A short film in the workshop</li><li>Postcards for existing customers</li></ol>",
          },
        ],
      },
      {
        key: "hostile",
        mailbox: acme.address,
        subject: "Shared document",
        folder: "spam",
        messages: [
          {
            from: person("Document Share", "share@files.example.net"),
            to: [acme],
            ago: 11 * hour,
            html: hostileHtml,
            check: "unverified",
            unread: true,
          },
        ],
      },
      {
        key: "virus",
        mailbox: acme.address,
        subject: "Unpaid invoice!!",
        folder: "spam",
        messages: [
          {
            from: person("Accounts", "accounts@invoice-desk.example.net"),
            to: [acme],
            ago: 2 * day,
            text: "See attached.",
            check: "unverified",
            virus: true,
            files: [{ name: "invoice.zip", type: "application/zip", size: 40_100 }],
          },
        ],
      },
      {
        mailbox: acme.address,
        subject: "Lunch menu for this week",
        folder: "trash",
        messages: [
          {
            from: person("Canteen", "menu@canteen.example"),
            to: [acme],
            ago: 4 * day,
            text: "Monday: soup. Tuesday: pie. Wednesday: closed.",
          },
        ],
      },
      {
        mailbox: billing.address,
        subject: "Payment reminder for invoice 2026/097",
        messages: [
          {
            from: person("Aisha Bello", "aisha@bellofoods.example"),
            to: [billing],
            ago: 6 * hour,
            text: "Hi,\n\nWe paid this on the 3rd. Could you check again? The reference was 2026/097.\n\nAisha",
            unread: true,
          },
        ],
      },
      ...filler(acme, 200, 1),
      ...filler(billing, 12, 4),
    ],
  },
  {
    slug: "northwind",
    name: "Palarnia Północ",
    mailboxes: [
      {
        address: roastery.address,
        name: roastery.name,
        catchAll: "northwind.example",
        signature: "<p>Pozdrawiam,<br>Robin<br>Palarnia Północ</p>",
      },
    ],
    threads: [
      {
        key: "polish",
        mailbox: roastery.address,
        subject: "Oferta na kawę do kwiaciarni",
        messages: [
          {
            from: ewa,
            to: [roastery],
            ago: 2 * day,
            text: "Dzień dobry,\n\nprowadzę kwiaciarnię na Kwiatowej i chciałabym podawać klientom dobrą kawę. Czy mogą Państwo przygotować ofertę na około 4 kg miesięcznie?\n\nPozdrawiam serdecznie,\nEwa Kowalska",
          },
          {
            from: roastery,
            to: [ewa],
            ago: 2 * day - 4 * hour,
            text: "Dzień dobry Pani Ewo,\n\noczywiście. Przy 4 kg proponuję mieszankę „Świt” w cenie 78 zł za kilogram, z dostawą w każdy wtorek.\n\nChętnie przywiozę próbki.",
          },
          {
            from: ewa,
            to: [roastery],
            ago: 95,
            unread: true,
            text: "Dziękuję za szybką odpowiedź! Próbki to świetny pomysł. Czy czwartek około 11:00 pasuje?\n\nŚciskam,\nEwa",
          },
        ],
      },
      {
        key: "comma",
        mailbox: roastery.address,
        subject: "Zamówienie na styczeń",
        messages: [
          {
            from: jan,
            to: [roastery, person("Biuro", "biuro@bistro-pod-lipa.example")],
            cc: [person("Zielińska, Anna", "anna@bistro-pod-lipa.example")],
            ago: 8 * hour,
            text: "Cześć,\n\nna styczeń poproszę to samo co zwykle plus 2 kg bezkofeinowej.\n\nJan",
            files: [
              { name: "zamówienie-styczeń.xlsx", type: "application/octet-stream", size: 15_872 },
            ],
          },
        ],
      },
      ...filler(roastery, 9, 2),
    ],
  },
  {
    slug: "kite",
    name: "Kite Workshop",
    mailboxes: [{ address: "fly@kite.example", name: "Kite Workshop" }],
    threads: [],
  },
];
