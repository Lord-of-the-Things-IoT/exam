# Atlas IoT App IDE, group LOTT (Lord of the Things)

Group project of B8019 Programming the Internet of Things: an IDE that discovers the Atlas
things of a smart space and lets developers build, save and run IoT apps on their services.

```
ide/        the IDE (Python server + web interface); how to run it: ide/README.md
iotddl/     Atlas_IoTDDL.xml, the IoT-DDL of our thing RPi_LOTT (SunSat), made with the Builder
```

Quick start, on a computer in the same network as the Raspberry Pi running Atlas:

```bash
python3 ide/server.py      # Python 3.9 or newer, no packages to install
# then open http://localhost:8000
```
