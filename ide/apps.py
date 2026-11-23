"""Requirement 4 (part): the app store, i.e. the .iot files in the Atlas working directory.

An app is a JSON document (see APP_FORMAT) that describes a flowchart of service calls,
conditions and waits. The store lists the apps of the working directory, reads, saves and
deletes them, and applies the naming rules of the assignment:
  - the app name is short and has no special characters (NAME_RE);
  - a file name gets the ".iot" extension unless it already has it, so "name.ext" becomes
    "name.ext.iot";
  - the working directory is fixed but can be changed, and is kept in the settings file.
"""
import json
import os
import re
import time

APP_FORMAT = "atlas-iot-app"
APP_VERSION = 1
# App name: a letter first, then letters, digits, '_' or '-'; 32 characters at most.
NAME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,31}$")
FILE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
DEFAULT_WORKDIR = os.path.join(os.path.expanduser("~"), "AtlasApps")


class AppError(ValueError):
    """A request the store refuses, with a message for the developer."""


def iot_filename(name):
    """The file name an app is saved under: ".iot" is added unless it is already there."""
    name = (name or "").strip()
    if not name:
        raise AppError("Write a file name")
    if not FILE_RE.match(name) or ".." in name:
        raise AppError("File names can use letters, digits, '.', '_' and '-' (max 64)")
    return name if name.endswith(".iot") else name + ".iot"


def check_app(app):
    """Raises AppError if the document is not an app the IDE can open."""
    if not isinstance(app, dict) or app.get("format") != APP_FORMAT:
        raise AppError("Not an Atlas IoT app (no \"format\": \"atlas-iot-app\")")
    if not NAME_RE.match(str(app.get("name", ""))):
        raise AppError("App names start with a letter, then letters, digits, '_' or '-' (max 32)")
    if not isinstance(app.get("nodes"), list) or not isinstance(app.get("edges"), list):
        raise AppError("The app has no blocks or links")


class AppStore:
    def __init__(self, settings_file, workdir=None):
        self.settings_file = settings_file
        self.workdir = os.path.abspath(os.path.expanduser(workdir or self._settings().get("workdir") or DEFAULT_WORKDIR))
        os.makedirs(self.workdir, exist_ok=True)

    # ------------------------------------------------------------ settings

    def _settings(self):
        try:
            with open(self.settings_file) as f:
                return json.load(f)
        except (TypeError, OSError, ValueError):
            return {}

    def set_workdir(self, path):
        path = os.path.abspath(os.path.expanduser((path or "").strip()))
        if not path or path == os.path.abspath(os.sep):
            raise AppError("Choose a folder for the apps")
        try:
            os.makedirs(path, exist_ok=True)
        except OSError as e:
            raise AppError(f"Can't use {path} ({e.strerror})") from e
        self.workdir = path
        data = self._settings()
        data["workdir"] = path
        with open(self.settings_file, "w") as f:
            json.dump(data, f, indent=2)
        return path

    # ------------------------------------------------------------ files

    def _path(self, file):
        if not file or os.path.basename(file) != file or not file.endswith(".iot"):
            raise AppError("Unknown app file")
        return os.path.join(self.workdir, file)

    def list(self):
        """The .iot files of the working directory, newest first."""
        os.makedirs(self.workdir, exist_ok=True)
        apps = []
        for file in os.listdir(self.workdir):
            if not file.endswith(".iot"):
                continue
            path = os.path.join(self.workdir, file)
            try:
                modified = os.path.getmtime(path)
            except OSError:  # the file vanished
                continue
            entry = {"file": file, "modified": modified}
            try:
                with open(path) as f:
                    app = json.load(f)
                check_app(app)
                entry.update(name=app["name"], description=app.get("description", ""),
                             finalized=bool(app.get("finalized")), nodes=len(app["nodes"]))
            except (OSError, ValueError) as e:
                entry.update(name=file, error=str(e) if isinstance(e, AppError) else "Not a valid app file")
            apps.append(entry)
        apps.sort(key=lambda a: -a["modified"])
        return {"workdir": self.workdir, "apps": apps}

    def read(self, file):
        try:
            with open(self._path(file)) as f:
                app = json.load(f)
        except FileNotFoundError as e:
            raise AppError(f"{file} is no longer in the working folder") from e
        except ValueError as e:
            raise AppError(f"{file} is not valid JSON") from e
        check_app(app)
        return app

    def save(self, app, file=None, folder=None, overwrite=False):
        """Saves an app and returns (folder, file name).

        file is the name chosen by the developer (".iot" is added if missing) or the app's
        existing file. folder defaults to the working directory.
        """
        check_app(app)
        name = iot_filename(file or app["name"])
        folder = os.path.abspath(os.path.expanduser(folder)) if folder else self.workdir
        if not os.path.isdir(folder):
            raise AppError(f"Folder {folder} does not exist")
        path = os.path.join(folder, name)
        if os.path.exists(path) and not overwrite:
            raise AppError(f"{name} already exists in {folder}")
        app = dict(app, format=APP_FORMAT, version=APP_VERSION,
                   modified=time.strftime("%Y-%m-%dT%H:%M:%S"))
        app.setdefault("created", app["modified"])
        tmp = path + ".part"
        with open(tmp, "w") as f:
            json.dump(app, f, indent=2)
        os.replace(tmp, path)
        return folder, name

    def delete(self, file):
        try:
            os.remove(self._path(file))
        except FileNotFoundError as e:
            raise AppError(f"{file} is no longer in the working folder") from e
