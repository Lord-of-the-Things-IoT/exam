<p align="center"><img src="assets/logo.svg" alt="Atlas IDE logo" width="120"></p>

# Atlas IoT App IDE, group LOTT (Lord of the Things)

Group project of Programming the Internet of Things: an IDE that discovers the Atlas
things of a smart space and lets developers build, save and run IoT apps.

```
ide/        the IDE: Python server + web interface
iotddl/     Atlas_IoTDDL.xml, the IoT-DDL of our thing RPi_LOTT (SunSat), made with the Builder (https://www.cise.ufl.edu/~helal/Atlas-IoT-DDL-Builder.html)
```

## How it fits together

```
 Raspberry Pi (SunSat)                         Cloud + Edge
┌──────────────────────────┐   UDP multicast   ┌──────────────────────────────┐
│ Atlas Thing Middleware   │  232.1.1.1:1235   │ IDE server                   │
│  reads Atlas_IoTDDL.xml  │ ───── tweets ───► │  discovery: listens to tweets│
│                          │                   │  runtime:   runs the apps    │
│                          │ ◄─- Atlas calls ─ │  web dashboard               │
│  sensors, servo, LED...  │                   └──────────────┬───────────────┘
└──────────────────────────┘                                  │ HTTP
                                                      browser: http://<cloud-ip>:8000
```

The things announce themselves with **tweets** (UDP multicast). The IDE listens to them to learn
the space, then calls the services of a thing with **Atlas calls** (TCP port 6668).

## Requirements

- A Raspberry Pi with the Atlas Thing Middleware and the SunSat circuit (see the Lab 4 README).
- A computer **on the same network** as the Pi, with Python.

## 1. Start Atlas on the Raspberry Pi

The middleware lives in `~/Atlas-IoT_Thing` on the Pi. Copy the IoT-DDL there and start it from
that folder.

At start-up Atlas prints `built bundle <Service>` for each service (9 for SunSat) and then starts
tweeting.

## 2. Start the IDE server

```bash
python3 ide/server.py                    # then open http://localhost:8000
python3 ide/server.py --port 8080 --scan-timeout 300
python3 ide/server.py --thing-ip RPi_LOTT=192.168.8.135   # if the detected address is wrong
python3 ide/server.py --apps-dir ~/AtlasApps              # where the .iot apps are kept
```

The IDE starts with a **scan**: it listens to the tweets until every thing has repeated its tweet
cycle (about 80-90 s per cycle with the real Atlas, so the first scan takes around 3 minutes), then
opens by itself. **Scan again** repeats it; listening happens only during a scan.

## What the IDE does

- **Things:** identity, language and entities of each thing, as tweeted.
- **Services:** every service with its signature.
- **Relationships:** a graph of the relationships the things tweet (order-based and condition-based).
- **Apps:** a block editor (Start, Service, Condition, Wait) to build flowcharts, save them as
  `.iot` files, **Activate** them and watch them run in the status panel and the console.

## Project structure

```
README.md                    this file
.gitignore                   files git ignores (Python cache, virtual environment, local settings)
assets/                      photo of the setup and screenshots used in this README
iotddl/
  Atlas_IoTDDL.xml           IoT-DDL of the thing RPi_LOTT (SunSat), made with the Atlas Builder
ide/
  server.py                  entry point: HTTP server, JSON API, starts the scan, serves web/
  discovery.py               scan: listens to the tweets and builds the knowledge of the space
  atlas.py                   Atlas protocol: tweet parsing and service calls (TCP 6668)
  apps.py                    the .iot apps of the working directory: list, read, save, delete
  runtime.py                 runs the apps in threads (Activate, Stop) and parses conditions
  examples/
    FollowTheTorch.iot       example app: the panel follows the torch, alarm on eclipse
    ThermalControl.iot       example app: cooling fan on above 28 °C, off below
    SunSatAuto.iot           example app: the two above together, with the LED by priority
  web/                       the IDE in the browser
    index.html               page: tabs, scan screen, editor, dialogs
    style.css                look of the IDE (on top of Pico CSS)
    app.js                   tabs, scan screen, Things / Services / Relationships, console, status panel
    editor.js                Apps tab: block editor, check list, save, activate
    ICONS-LICENSE.txt        licence of the Lucide icons the buttons are drawn after
    fonts/                   JetBrains Mono (font file and its licence)
    vendor/                  third-party libraries, copied here to work offline
      pico.amber.min.css     Pico CSS: base styles and components
      motion.js              Motion: animations
      lucide.min.js          Lucide: icons
      dagre.min.js           dagre: layout of the relationships graph
      panzoom.min.js         Panzoom: pan and zoom
      interact.min.js        interact.js: dragging the blocks
      LICENSES.txt           name, version and licence of each library
```

The IDE is split by job. `discovery.py` and `atlas.py` talk to the things (tweets in, API calls
out), `apps.py` and `runtime.py` manage and run the apps, `server.py` joins them and exposes them to
the browser, which polls `/api/state` and `/api/events` once a second.

## Screenshots

**Scan.** The IDE listens to the tweets until every thing has repeated its cycle.

![Scan screen](assets/scan.webp)

**Things.** The identity of the thing, its entities and their services.

![Things tab](assets/things.webp)

**Services.** Every service with its signature. The **Try it** button calls it on the real thing.

![Services tab](assets/services.webp)

**Relationships.** The relationships of the thing as a graph and a table.

![Relationships tab](assets/relationships.webp)

**Apps.** The `.iot` apps of the working directory.

![Apps tab](assets/apps.webp)

**Editor.** A flowchart of Service, Condition and Wait blocks, running on the thing.

![App editor](assets/editor.webp)

## The tweets

Each tweet is a JSON-like text with a `"Tweet Type"`. A thing repeats its whole list forever.

| Tweet Type | What it says | Main fields |
|---|---|---|
| `Identity_Thing` | who the thing is | Name, Model, Vendor, Owner, Description, OS |
| `Identity_Language` | how to reach it | IP, Port, Network Name, Communication Language |
| `Identity_Entity` | one entity (a sensor, an actuator) | ID, Name, Type, Owner, Vendor, Description |
| `Service` | one service of an entity | Name, Entity ID, Type, API, Keywords, Description |
| `Relationship` | a link between two services | Name, Type, Category, FS name, SS name |

Notes learnt from the real Atlas:
- A Service tweet with inputs is not valid JSON (`"API" : "Set_Panel_Angle:["Angle_deg",int, NULL]:(NULL)"`),
  so the IDE reads tweets field by field.
- On a Pi on WiFi the language tweet says `IP: 0.0.0.0`; the IDE then uses the address the tweets
  come from. The address can also be set by hand from the UI.

## The API call

To run a service the IDE opens a TCP connection to the thing (port 6668) and sends:

```json
{ "Tweet Type": "Service call", "Thing ID": "RPi_LOTT", "Space ID": "Smart-trix",
  "Service Name": "Set_Panel_Angle", "Service Inputs": "(90)" }
```

Atlas replies with a `Status` (`Successful` or an error) and a `Service Result`. It serves one call
at a time, so the IDE sends one call at a time per thing.

## Our thing: SunSat

`RPi_LOTT` in the smart space `Smart-trix`: a small solar panel on a servo that follows the light,
with a thermistor, a cooling fan, a status LED and a buzzer. Seven entities, nine services.

| Entity | Service | Does |
|---|---|---|
| `Solar_Panel` | `Read_Sun` | panel voltage in mV (average of 8 readings) |
| `Sun_Sensor` | `Read_Sun_Offset` | left minus right light sensor |
| `Panel_Servo` | `Set_Panel_Angle`, `Nudge_Panel`, `Track_Sun` | move to an angle, turn by a step, sweep and park on the brightest angle |
| `Thermometer` | `Read_Temp` | temperature in degrees C |
| `Cooling_Fan` | `Set_Fan` | fan on (1) or off (0) |
| `Buzzer` | `Alarm` | 1 s beep |
| `Status_LED` | `Show_State` | LED off, green, red or blue |

The example apps in `ide/examples/` (`ThermalControl.iot`, `FollowTheTorch.iot`, `SunSatAuto.iot`) run on these services.

## The setup

![SunSat: solar panel on the servo, breadboard with the circuit and the Raspberry Pi](assets/setup.jpg)

## Components

| Component | Connection | Used by |
|---|---|---|
| Raspberry Pi, on WiFi | runs the Atlas Thing Middleware | the whole thing |
| MCP3008 ADC (8 channels, SPI0 CE0) | VDD and VREF on 3.3 V | all analog readings |
| Small solar panel with a load resistor | MCP3008 CH0 | `Read_Sun`, `Track_Sun` |
| 2 photoresistors (LDR) | MCP3008 CH2 (left), CH1 (right) | `Read_Sun_Offset` |
| NTC thermistor | MCP3008 CH3 | `Read_Temp` |
| SG90 servo | GPIO18 (hardware PWM) | `Set_Panel_Angle`, `Nudge_Panel`, `Track_Sun` |
| RGB LED | GPIO13 red, GPIO5 green, GPIO6 blue | `Show_State` |
| Passive buzzer | GPIO19 | `Alarm` |
| Cooling fan | GPIO17 | `Set_Fan` |

## Libraries and tools

The server uses only the Python standard library. The web interface uses these free libraries,
copied in `ide/web/vendor/` so that the IDE works offline (licences in `ide/web/vendor/LICENSES.txt`):

| Library | Version | Used for |
|---|---|---|
| [Pico CSS](https://picocss.com) (amber theme) | 2.0.6 | base styles and components |
| [Motion](https://motion.dev) | 11.11.13 | animations |
| [Lucide](https://lucide.dev) | 0.460.0 | icons |
| [dagre](https://github.com/dagrejs/dagre) | 0.8.5 | layout of the relationships graph |
| [@panzoom/panzoom](https://github.com/timmywil/panzoom) | 4.5.1 | pan and zoom of the graph and of the editor |
| [interact.js](https://interactjs.io) | 1.10.27 | dragging the blocks in the editor |

## Distribution of Effort

We developed the project as a team. All four of us worked together on the circuit, on the code of
the IDE and on the integration with Atlas, and we tested the whole system on the real thing.
Everyone contributed equally.

Share of the effort:

- Matteo Fontolan: 25%
- Alessandro Salomoni: 25%
- Lorenzo Vannicola: 25%
- Andrea Vitale: 25%