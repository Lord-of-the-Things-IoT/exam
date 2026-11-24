"""
Atlas protocol helpers: tweet parsing and service calls.
Atlas things multicast tweets on 232.1.1.1:1235 and answer service calls on TCP port 6668.
"""
import json
import re
import socket

MULTICAST_GROUP = "232.1.1.1"
MULTICAST_PORT = 1235
API_PORT = 6668
CALL_TIMEOUT_S = 30

'''
One "key" : "value" pair of a tweet, used by parse_tweet when json.loads fails
(a Service tweet with inputs has unescaped quotes in its API field).
'''
_FIELD_RE = re.compile(r'"([^"]+)"\s*:\s*"(.*?)"\s*(?=,\s*"[^"]+"\s*:|\s*}\s*$)', re.S)


def parse_tweet(text):
    """Parses one tweet (or a service call reply) into a dict of strings.

    The IoT-DDL Builder stores input names with quotes ("Angle_deg"), so the API
    field of a Service tweet becomes  "API" : "Set_Panel_Angle:["Angle_deg",int, NULL]:(NULL)"
    and json.loads fails. The fallback regex accepts a quote inside a value as long
    as it is not followed by a comma and the next key.
    """
    text = text.strip().rstrip("\x00")
    try:
        data = json.loads(text)
        if isinstance(data, dict):
            return {str(k): v for k, v in data.items()}
    except ValueError:
        pass
    return {m.group(1): m.group(2) for m in _FIELD_RE.finditer(text)}


def parse_api(api):
    """Splits an Atlas API string into inputs and output.

    "Nudge_Panel:[Step_deg,int, NULL]:(value,int, NULL)" -> ([("Step_deg", "int")], "int")
    "Alarm:[NULL]:(NULL)"                                -> ([], "void")
    Several inputs are separated by "|" (Knowledge_Tweeting_Manager.cpp).
    """
    m = re.match(r"^[^:]*:\[(.*)\]:\((.*)\)$", (api or "").strip())
    if not m:
        return [], "void"
    inputs = []
    if m.group(1).strip() != "NULL":
        for item in m.group(1).split("|"):
            parts = [p.strip().strip('"') for p in item.split(",")]
            inputs.append((parts[0], parts[1] if len(parts) > 1 else "int"))
    out = m.group(2).strip()
    parts = [p.strip() for p in out.split(",")]
    output = "void" if out == "NULL" else (parts[1] if len(parts) > 1 else "int")
    return inputs, output


class AtlasCallError(RuntimeError):
    """The thing could not be reached or answered with an error."""


def call_service(ip, thing_id, space_id, service, args, timeout=CALL_TIMEOUT_S):
    """Sends one Atlas API call over TCP and returns (result, raw_reply).

    Raises AtlasCallError when the thing is unreachable or the call is unsuccessful.
    """
    request = {
        "Tweet Type": "Service call",
        "Thing ID": thing_id,
        "Space ID": space_id,
        "Service Name": service,
        "Service Inputs": "(" + ",".join(str(a) for a in args) + ")",
    }
    try:
        with socket.create_connection((ip, API_PORT), timeout=timeout) as s:
            s.sendall(json.dumps(request).encode())
            chunks = []
            while True:  # Atlas closes the connection after the reply
                chunk = s.recv(4096)
                if not chunk:
                    break
                chunks.append(chunk)
    except OSError as e:
        raise AtlasCallError(f"Can't reach {thing_id} at {ip}:{API_PORT} ({e})") from e
    raw = b"".join(chunks).decode(errors="replace").strip()
    if not raw:
        raise AtlasCallError(f"No reply from {thing_id} ({ip}:{API_PORT})")
    reply = parse_tweet(raw)
    if reply.get("Status") != "Successful":
        raise AtlasCallError(reply.get("Status Description") or reply.get("Status") or raw)
    result = reply.get("Service Result", "No Output")
    if result in ("No Output", "", None):
        return None, raw
    for conv in (int, float):
        try:
            return conv(result), raw
        except (TypeError, ValueError):
            pass
    return result, raw
