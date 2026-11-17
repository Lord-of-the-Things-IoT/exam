# Atlas IoT App IDE (group LOTT)

A web IDE to discover the Atlas things of a smart space and to build and manage IoT apps
on their services. Python 3 (standard library only) on the server, plain HTML/CSS/JS in
the browser: no installation, no internet needed.

```
ide/
  server.py      IDE server: discovery thread, JSON API, web pages      (run this)
  discovery.py   Requirement 1: listens to the Atlas tweets and builds the knowledge of the space
  apps.py        Requirement 4: the .iot apps of the Atlas working directory (list, read, save, delete)
  runtime.py     Requirement 4: runs apps in threads (Activate, Stop, status of each run)
  examples/      ThermalControl.iot and FollowTheTorch.iot (the Lab 4 demo rebuilt in the IDE)
  atlas.py       Atlas protocol: tweet parsing, service calls (TCP 6668)
  web/           the IDE in the browser: app.js (tabs, scan, console), editor.js (Apps tab)
```

## Run

On a machine in the same network as the things (the IDE joins the Atlas multicast group
`232.1.1.1:1235`):

```bash
python3 ide/server.py              # then open http://localhost:8000
python3 ide/server.py --port 8080 --scan-timeout 300
python3 ide/server.py --thing-ip RPi_LOTT=192.168.8.135   # force the address of a thing
python3 ide/server.py --apps-dir ~/AtlasApps               # Atlas working directory (default: last used, or ~/AtlasApps)
```

## What it does so far

- **Startup scan (freeze).** The IDE is locked behind a scanning screen until it knows the
  space. An Atlas thing repeats the same list of tweets forever, but multicast over WiFi can
  lose a tweet, so after the last new tweet from a thing the IDE collects the tweets that come
  round again, and the thing counts as known when one of them comes round a second time: a
  whole cycle has passed with nothing new, even if some tweets (the reference one included) were
  lost on the way. A repeat right after itself (a datagram duplicated by the network) does not
  count, at least half a cycle must be seen, and nothing the thing tweeted may point to a tweet
  not heard yet (its identity and language, the entity of every service, the services of every
  relationship). Over 2000 simulated scans: 2 cycles with no loss, 2.4 with 4 % lost, 3.4 with
  20 % lost; a tweet lost twice in a row can still arrive after the scan, and is then added and
  reported in the console. A collapsible **Last tweet received** panel shows the latest tweet
  exactly as it arrived, with its type, sender and age (tweets that are not valid JSON are shown
  one field per line).
  The ring on the scanning screen shows each tweet heard, coloured by type, and fills in as
  the second pass confirms it; a note on the screen explains why two cycles are needed.
  With the real Atlas a cycle takes about 80-90 s, so the full check takes about 3 minutes,
  and the IDE opens by itself when it is done. After `--scan-timeout` seconds (300 by default)
  it stops waiting, says what is missing and offers **Open the IDE** or **Scan again**.
  A scan started with **Scan again** from the running IDE can be cancelled: the IDE goes back
  to what it knew before. The first scan at startup cannot be cancelled.
- **Tweet Types as Atlas names them.** The scanning screen counts the distinct tweets heard per
  `"Tweet Type"`, labelled with the exact value Atlas sends (`Identity_Thing`, `Identity_Language`,
  `Identity_Entity`, `Service`, `Relationship`); the counters add up to the tweets in the ring.
  No mapping is needed to show a type: a Tweet Type the IDE has never seen is counted, drawn in the
  ring with a fallback colour, reported in the console, and shown in the Things tab with its fields
  as received. Only the five known types get a dedicated view.
- **Everything shown comes from the tweets.** Names, descriptions, types and addresses are the
  ones the things tweet; services are grouped by the `Type` field of their Service tweet
  (Report, Action, Condition), and every input is an integer field, as the tweets only say `int`.
- **Addresses.** Atlas puts in its language tweet the IP of the network interface `eth0` when the
  IoT-DDL network module is Ethernet, and of `tap0` otherwise (`Identity_Parser.cpp`). On a Pi on
  WiFi the interface is `wlan0`, so the lookup fails and the tweet says `0.0.0.0`. The IDE then
  uses the source address of the tweets. **Change** (on the scanning screen and in the Things tab)
  sets the address by hand ("set by hand" is shown next to it); it is kept in `ide/ide_settings.json`.
- **Space meta information:** the IDE's network address, the smart space, the address of the
  thing (labelled with its tweeted name) and the scan state, always visible in the top bar.
- **Things:** one sheet per thing with its identity and language tweets (address, network,
  protocol, owner, OS) and a table of its entities (alphabetical), each with its services.
- **Services:** the services of each thing in alphabetical order, grouped by their tweeted type,
  with signature, entity and description. **Try it** calls a service on the real thing and shows
  the result.
- **Relationships:** a graph of every relationship heard (order-based = `drive`,
  condition-based = `control`) and a table. The second service of a relationship can be an
  *unbounded service* of the IoT-DDL: the IDE resolves it by name among the tweeted services.
- **Status panel and console** at the bottom: running apps (next step) and a log of discovery
  events and service calls.

## Apps tab: editor and app manager

**The list.** The Apps tab lists the `.iot` files of the Atlas working directory (shown at the
top, **Change** picks another folder, kept in `ide_settings.json`). Double-click an app, or
**Open**, to edit it; **Export** downloads it; **Delete** removes the file after a confirmation.
**New app** starts an empty app, **Open an .iot file** imports one from this computer.

**The editor** is a flowchart on a canvas, with the blocks on the left and the properties of the
selected block on the right.

| Block | What it does |
|---|---|
| Start | where the app begins, exactly one |
| Service | calls a service of a thing with its inputs (whole numbers); dragged from the list of discovered services, grouped by tweeted `Type` |
| Condition | tests service results: `Read_Temp() > 28`, `Read_Sun() < 60 AND NOT Read_Temp() >= 35`; operators `< <= > >= == !=`, `AND OR NOT` (or `&& \|\| !`) and parentheses; the services are called when the block is reached |
| Wait | pauses for some seconds |

A link from the dot at the bottom of a block to another block means "then": after a Service the
link is followed only if the call succeeds (order-based relationship, Type 2), a Condition has a
**true** and a **false** output (condition-based relationship, Type 3), a chain of blocks is a
sequence (Type 1), and a link back to an earlier block is a loop. A relationship dropped from the
list becomes two linked blocks: a `drive` relationship two Service blocks, a `control` one a
Condition on the first service (with `N` to replace by a threshold) whose true output calls the
second. Drag to move blocks and the background to move the view, wheel to zoom, Delete removes the
selection, Ctrl+S saves.

The **Check** list under the properties shows what is missing (a service not in the space, an
input without a value, a condition that does not parse, blocks not reached from Start); click an
item to select its block. **Save** writes the app to its file, or asks for a folder and a file name
the first time (`.iot` is added unless the name already ends with it, so `name.ext` becomes
`name.ext.iot`); **Save as** writes a copy; **Clear** empties the canvas; **Finalize** checks the
app, saves it and marks it as finalized in the list.

An app file is JSON: `{"format": "atlas-iot-app", "version": 1, "name", "description", "space",
"finalized", "nodes": [{"id", "type", "x", "y", ...}], "edges": [{"from", "port", "to"}]}`.

**Running apps.** **Activate** (in the list, or in the editor for the app being edited, saved
or not) starts the app in a thread of the IDE server, which follows the flowchart: a Service block
calls the service and follows its link only if the call succeeds (otherwise the app ends as
*Failed*); a Condition calls the services it names and follows *true* or *false*; a Wait waits;
a block without the link to follow ends the app as *Completed* (it ended by itself and cannot be
stopped). **Stop** (in the status panel, the list or the editor) ends an *Active* app before its
next block, and interrupts a Wait at once: the app shows *Stopped*. The **Running apps** panel at the
bottom shows every run since the IDE started (name, start time, status, last step); it is empty
when the IDE starts. While an app runs, the editor highlights the block being run and shows the
last result of every block, and each step is written to the console (source "app").

## Notes on Atlas that shaped the code

- On the Raspberry Pi, WiFi power saving makes the Wi-Fi chip miss and drop multicast traffic.
  We measured up to 20 % of the tweets lost with it on. Turn it off on the Pi with
  `sudo /sbin/iw dev wlan0 set power_save off` (it comes back on after a reboot).

- Tweets are built by string concatenation, so a Service tweet with inputs is not valid JSON
  (`"API" : "Set_Panel_Angle:["Angle_deg",int, NULL]:(NULL)"`): `atlas.parse_tweet` reads such
  tweets field by field.
- The middleware tweets relationships only from the first entities that have some
  (`parse_ThingRelationships` stops at the first entity without relationships): in our IoT-DDL
  the four entities with relationships come first.
- Atlas serves one service call at a time, so the IDE sends one call at a time per thing.

## Third-party material

- The look follows the **unslop** method by Damir Sokolovsky (https://github.com/heydamir/unslop,
  CC BY 4.0): neutral graphite surfaces, one accent, weights 400 to 600, a 4px spacing grid.
  Only its written guidance was used, none of its code.

- **Lucide** icons (https://lucide.dev, ISC License): the button icons in `web/app.js` are drawn
  after them; licence in `web/ICONS-LICENSE.txt`.
- **Archivo** (Omnibus-Type) and **JetBrains Mono** (JetBrains) fonts, SIL Open Font License 1.1,
  in `web/fonts/` with their licence files. They are bundled, not loaded from the web, so the
  IDE looks the same offline. No other library is used.
