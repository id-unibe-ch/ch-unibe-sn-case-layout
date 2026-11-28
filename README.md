# SN Case Layout (IDCI)

A Chrome extension for the University of Bern ServiceNow **Service Operations Workspace**
(`serviceportal.unibe.ch`). It gives tickets a cleaner layout, adds a ticket board and a few
time-saving helpers, and its own Catppuccin colour themes (light and dark).

**Install:** [SN Case Layout (IDCI) in the Chrome Web Store](https://chromewebstore.google.com/detail/sn-case-layout-idci/hapjgjpceoadbbjcjojdlifecmekhnig)

## Getting started

1. Install the extension from the Chrome Web Store link above.
2. Pin it: click the puzzle icon in the Chrome toolbar and pin **SN Case Layout**.
3. Open the Service Operations Workspace on `serviceportal.unibe.ch`.
4. On the first load, the extension may adjust a few of your ServiceNow preferences (see
   [Workspace preferences](#workspace-preferences)). A notice appears in the bottom right corner –
   click **Reload** to apply them.
5. Optional: open the extension's settings (click its icon) and import the predefined lists
   (see [My lists](#my-lists)).

All settings are saved automatically and follow your Chrome profile (Chrome sync).

## What it does

### Tickets (Incident, UniBe Case, ID Task, …)

- **Customer request in the activity stream** – the original description is shown as an entry at
  the bottom (or top, see settings) of the activity stream instead of a form field.
- **Tidy form** – "Additional comments" and "Work notes" are removed from the left form; you write
  them in the centre.
- **Compose tabs in the same order everywhere** – *Work notes*, *Reply to customer*, *Email*,
  followed by ticket-specific tabs such as *Resolution* (Incident, ID Task) or *Closure*
  (UniBe Case). Fields of those sections are moved from the left form into these tabs.
- **"Reply to customer"** – the tab ServiceNow calls "Additional comments". Everything you post
  there is visible to the customer; *Work notes* stay internal.
- **Start tab** – every ticket opens in the same tab (Work notes or Reply to customer, see settings).
- **Mandatory fields** – if a moved field becomes mandatory and is still empty, its tab is marked
  with a red `*` and selected automatically.
- **Reminder** – the clock button at the start of the badge (Incident, UniBe Case, ID Task) puts the
  ticket on hold until a date and time, shows the reminder once set (*Reminder due* when reached) and
  lets you change or clear it. Same dialog and behaviour as on the [ticket board](#ticket-board).
- **Assigned-to badge** – next to the form tabs you see who the ticket is assigned to and in which
  group. **Assign to me** opens a list of your assignment groups:
  - pick the current group (marked *current*) to assign the ticket to yourself, or
  - pick another group to move the ticket and assign it to yourself in one step. The work note
    `[moved to <group>]` is added automatically.

### Lists

- **Customer replies at a glance** – rows of tickets where the caller acted last get a green
  background. The bar on the left shows how long the caller has been waiting (age of *Updated*):
  - 🟢 green: up to 2 days
  - 🟡 yellow: 3–10 days
  - 🔴 red: more than 10 days
- **Wrapped column text** – long values (e.g. short description) wrap to at most 2 lines.
- **Grouped lists open expanded** – when a list is grouped (e.g. by assignment group), all groups
  are expanded the first time you open it. You can still collapse them.
- **ServiceNow highlights as plain text** – coloured boxes ServiceNow puts into list cells (e.g. red
  short descriptions) are shown as normal text, so they don't clash with the theme and the
  customer-reply colours. Can be turned off in the settings (reload the page afterwards).

### My lists

The settings contain a set of predefined lists. Click **Add selected to My lists** to create them
under *Lists → My lists → Created by me*. They are named `SN: …` and shown under three headings:

| Heading | Lists |
|---|---|
| **My work** | All tickets assigned to me; Incidents, UniBe Cases and ID Tasks – *Assigned to me* / *Unassigned* |
| **My groups work** | Incidents, UniBe Cases and ID Tasks – *Open in my groups* / *Closed in my groups* |
| **Other** | Problems, Changes, Approvals, KB Articles |

- The filters use "Me" and "One of my groups", so they work for everyone.
- **Group lists** – lists are grouped by assignment group ("All tickets" by ticket type). Turn the
  switch off before importing to get them without grouping.
- Importing again is safe: existing lists are skipped, only their grouping and position are
  updated. The ServiceNow page reloads automatically afterwards.
- **Remove SN: lists** deletes all of your lists whose name starts with `SN: ` (click twice to
  confirm). Your own lists are not touched.

- **New tickets** – while a ticket has not been saved yet, the layout is not applied, so all fields
  (description, comments, work notes, …) stay in the form. After saving, the ticket gets the layout.

### New ticket

The **+** icon in the workspace's navigation bar (below the board icon) and **New ticket** in the
board's header open a menu: **Incident**, **UniBe Case**, **ID Task**, and below a divider
**Problem**, **Change** (ServiceNow's change wizard) and **Demand** (a UniBe Case with the category
*Idea / Demand* already set). The new record opens in the
workspace as usual – no need to go to the list of that type first.

### Ticket board

A Kanban board with your tickets (Incidents, UniBe Cases, ID Tasks). Open it with the board icon
in the workspace's navigation bar on the left (below the other icons), **Alt+Shift+K** or
**Open board** in the extension's settings.

| Column | Shows | Dropping a card here … |
|---|---|---|
| **Backlog** | Unassigned tickets in your groups | unassigns the ticket |
| **To-Do** | Assigned to you, not answered by you yet (whatever its state – the service desk often sets *In Progress* when forwarding) | asks for the queue (assignment group) and assigns it to you – another group moves the ticket there (work note `[moved to …]` added); the state is not set back |
| **In Progress** | Assigned to you and answered by you (a reply to the customer) – or moved here | assigns it to you and sets the state to *In Progress* |
| **Waiting** | Assigned to you, on hold / awaiting | asks for the state, the on hold reason, an optional reminder and an optional reply to the customer |
| **Done** | Assigned to you, resolved or closed in the last 1, 3, 7 or 14 days (choose in the column, default 7) | asks for the state, resolution code and resolution notes |

- A card moved to To-Do or In Progress stays there until you reply to the customer afterwards (then it
  moves to In Progress). This is remembered in this browser.
- Assignment and state changes are saved one after the other. If ServiceNow refuses a state change
  (e.g. a business rule), the ticket stays assigned and you can open it from the message.
- **Reminders** – *Set reminder* in the preview (or the reminder field when dropping a card on
  Waiting) puts the ticket on hold until a date and time – calendar starting on Monday, 24-hour time
  in 15-minute steps, quick picks: tomorrow 08:00, in 3 days, next Monday, in a week. The date is stored in the ticket's *Follow up* field, with a work note.
  While a workspace tab is open, the extension checks every 10 minutes: your tickets on hold whose
  reminder is due go back to *In Progress* (work note added) and you get a notice. If no workspace is
  open at that time, this happens the next time you open it. Reminders due for more than 30 days
  are not reopened automatically.
  Cards show the reminder with a clock instead of their age; a due reminder is marked *Due* until you
  reply to the customer or clear it (*Clear* in the preview).
- The coloured bubbles show the ticket type; click them in the header to hide or show a type.
  The group selection next to them shows only the tickets of one assignment group (with the number
  of tickets per group).
  The filter field searches number, title, caller and group.
- Green cards: the caller acted last – the bar shows how long they have been waiting (same colours
  as in the lists).
- **Click** a card for a preview with the latest message – reply from the caller, reply to the
  customer or work note; without messages yet (new tickets) the customer's request. HTML emails are
  shown as plain text (formatting and Outlook style definitions removed, quoted earlier messages cut
  off); **double-click** (or *Open ticket*) to open it, **Ctrl/Cmd+click** or
  middle click for a new tab.
- **Pin** a card (pin icon on the card or in the preview) to keep it at the top of its column.
  Pins are saved in this browser and released once the ticket is done (or no longer on the board).
- The board refreshes every minute while it is open. Changes go through your own ServiceNow
  session – if ServiceNow refuses one (e.g. a business rule), you get a message and the card stays.

### Themes

The workspace uses the [Catppuccin](https://catppuccin.com) colours: **Macchiato** (dark, default)
or **Latte** (light), or *Follow system* – Macchiato when the operating system is in dark mode, Latte
otherwise, switching along with it. *ServiceNow default* keeps ServiceNow's own colours; the ticket board then
uses Latte. Classic UI pages (`/now/nav/ui/classic/…`) always keep ServiceNow's own theme, because
they don't render correctly otherwise.

**Modern layout** (on by default, with a Catppuccin theme) goes beyond the colours:

- rounder buttons, fields (8 px) and cards (12 px) throughout the workspace
- tickets: chips for type, state and priority next to the number (**Demand** for UniBe Cases with the
  category *Idea / Demand*; a new one's workspace tab is called *New Demand*); the fields in thematic
  cards – *Caller* (initials, name, email and phone on top), *Request*, *Status*, *Service*,
  *Assignment*, *Watchers* – other fields stay in their sections; the compose area as a card with the
  tabs as a segmented control; activity entries as coloured cards with profile circles – caller
  green, replies to the customer blue, work notes yellow (the caller is recognised by name). After
  turning the modern layout off, reload the page to put the fields back.
- lists: priority as coloured chips, state as a pill, initials before people, shaded group rows,
  row hover; *My lists* entries rounded with the selected list highlighted

## Settings

Click the extension icon to open the settings.

| Setting | Default | Description |
|---|---|---|
| Theme | Catppuccin Macchiato | Colours of the workspace: Macchiato (dark), Latte (light), Follow system or ServiceNow default. |
| Modern layout | on | Cards, segmented tabs, coloured activity and list chips (see [Themes](#themes)). |
| Board button in the navigation bar | on | Board icon in the navigation bar on the left (the board also opens with Alt+Shift+K). |
| Plain text instead of ServiceNow highlights | on | Shows ServiceNow's coloured boxes in list cells as normal text (see [Lists](#lists)). |
| Customer request at bottom | on | Position of the original request in the activity stream (off = top). |
| Show Email tab | off | Shows the email composer next to Work notes / Reply to customer. |
| Start in tab | Work notes | Tab selected when a ticket opens. |
| Highlight customer replies | on | Colours list rows where the caller acted last (see [Lists](#lists)). |
| Left pane – Initial width | 360 px | Width of the left form when a ticket opens; you can still drag the divider. `0` = ServiceNow default. |
| Activity filter – Preset post types | on | Post types pre-selected in the activity stream filter when a ticket opens. |
| Keep recommended settings | on | Keeps the workspace preferences the layout needs (see below). |
| English ServiceNow language | on | The layout relies on English labels. |
| Group lists | on | Grouping of the imported lists (see [My lists](#my-lists)). |

**Reset to defaults** at the bottom restores all settings.

### Workspace preferences

With **Keep recommended settings** on, the extension checks these ServiceNow preferences when
the workspace loads and corrects them if needed (your own preferences only):

- Show the ribbon: on
- Show the sidebar: off
- Expand activity stream items: on
- Lazy load workspace pages: off
- Wrap column text in lists: on
- Theme: Coral (default variant)

With **English ServiceNow language** on, your ServiceNow language is set to English.
After a change you'll see a notice – click **Reload**.

## Troubleshooting

- **The layout doesn't change** – reload the ServiceNow page. Make sure the theme is *Coral* and
  the language is *English* (or turn on the two options under *Workspace preferences*).
- **"Please open a ServiceNow workspace tab…" when importing lists** – the import runs in the
  active tab. Switch to a `serviceportal.unibe.ch` tab and open the settings again.
- **A field is missing on a new ticket** – the layout is only applied once a ticket is saved; reload
  the page if a new ticket still misses fields.
- **The board says "Could not load: …"** – you have no read access to that ticket type; the other
  types are still shown.
- **A classic UI page looks wrong** – classic pages always use ServiceNow's own theme; reload the page if
  it was opened before the extension was updated.

## Privacy

The extension only runs on `https://serviceportal.unibe.ch/now/*`. It talks to ServiceNow with your
own session (to read ticket flags, set your preferences, create your lists, assign tickets and to
show and update your tickets on the board) and stores your settings in Chrome sync storage. No data
is sent anywhere else.
