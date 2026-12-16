#!/usr/bin/env python3
import base64
import json
import os
import re
import sys

import dbus

ACCESSIBLE = "org.a11y.atspi.Accessible"
ROOT = "/org/a11y/atspi/accessible/root"
REGISTRY = "org.a11y.atspi.Registry"
MAX_NODES = 256
MAX_DEPTH = 12
CALL_TIMEOUT = 1.0


def interface(bus, name, path, api):
    return dbus.Interface(bus.get_object(name, path, introspect=False), api)


def private_bus():
    address = os.environ.get("DBUS_SESSION_BUS_ADDRESS", "")
    runtime = os.environ.get("XDG_RUNTIME_DIR", "")
    if not runtime or address != "unix:path=" + os.path.join(runtime, "bus"):
        raise ValueError("No private session D-Bus address")
    session = dbus.bus.BusConnection(address)
    service = interface(session, "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus")
    a11y_address = service.GetAddress(timeout=4.0)
    if not a11y_address.startswith("unix:path=" + os.path.join(runtime, "at-spi") + "/") or ";" in a11y_address:
        raise ValueError("Expected an AT-SPI D-Bus socket inside the session runtime directory")
    return dbus.bus.BusConnection(a11y_address)


def reference(bus_id, pair):
    data = json.dumps([bus_id, *pair], ensure_ascii=True).encode()
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def resolve(bus_id, ref):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,4096}", ref):
        raise ValueError("Invalid accessibility reference")
    identity, name, path = json.loads(base64.urlsafe_b64decode(ref + "=" * (-len(ref) % 4)))
    if identity != bus_id or not re.fullmatch(r":[0-9]+\.[0-9]+", name) or not re.fullmatch(r"(/[A-Za-z0-9_]+)+", path):
        raise ValueError("Stale or invalid accessibility reference")
    return name, path


def describe(bus, bus_id, pair):
    props = interface(bus, *pair, dbus.PROPERTIES_IFACE)
    accessible = interface(bus, *pair, ACCESSIBLE)
    name = props.Get(ACCESSIBLE, "Name", timeout=CALL_TIMEOUT)
    role = accessible.GetRoleName(timeout=CALL_TIMEOUT)
    # Use the neutral role name; localized names vary with the guest locale.
    available = accessible.GetInterfaces(timeout=CALL_TIMEOUT)
    return {"ref": reference(bus_id, pair), "name": str(name)[:2048], "role": str(role),
            "clickable": "org.a11y.atspi.Action" in available,
            "editable": "org.a11y.atspi.EditableText" in available and role != "password text"}


def snapshot(bus, bus_id):
    desktop = interface(bus, REGISTRY, ROOT, ACCESSIBLE)
    roots = desktop.GetChildren(timeout=CALL_TIMEOUT)
    remaining = MAX_NODES
    truncated = False

    def visit(pair, depth):
        nonlocal remaining, truncated
        if remaining <= 0 or depth > MAX_DEPTH:
            truncated = True
            return None
        remaining -= 1
        try:
            node = describe(bus, bus_id, pair)
            children = interface(bus, *pair, ACCESSIBLE).GetChildren(timeout=CALL_TIMEOUT)
        except dbus.DBusException as error:
            # A window can disappear at any point in the tree scan.
            if error.get_dbus_name() not in {
                "org.freedesktop.DBus.Error.UnknownObject", "org.freedesktop.DBus.Error.ServiceUnknown",
                "org.freedesktop.DBus.Error.NameHasNoOwner", "org.freedesktop.DBus.Error.UnknownMethod",
            }:
                raise
            return None
        node["children"] = collection(children, depth + 1)
        return node

    def collection(children, depth):
        result = []
        for pair in children:
            node = visit(pair, depth)
            if node is not None:
                result.append(node)
            if remaining <= 0:
                truncated = True
                break
        return result

    nodes = collection(roots, 0)
    return {"nodes": nodes, "truncated": truncated}


def click(bus, pair):
    action = interface(bus, *pair, "org.a11y.atspi.Action")
    actions = action.GetActions(timeout=CALL_TIMEOUT)
    for index, _ in enumerate(actions):
        name = action.GetName(index, timeout=CALL_TIMEOUT)
        if name in {"click", "press", "activate"} or len(actions) == 1:
            return bool(action.DoAction(index, timeout=CALL_TIMEOUT))
    raise ValueError("Element has no unambiguous click action")


def main():
    action = sys.argv[1]
    bus = private_bus()
    daemon = interface(bus, "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus")
    identity = str(daemon.GetId(timeout=CALL_TIMEOUT))
    if action == "snapshot":
        return snapshot(bus, identity)
    pair = resolve(identity, sys.argv[2])
    node = describe(bus, identity, pair)
    if action == "inspect":
        return node
    if action == "click" and node["clickable"]:
        success = click(bus, pair)
    elif action == "fill" and node["editable"]:
        editable = interface(bus, *pair, "org.a11y.atspi.EditableText")
        success = editable.SetTextContents(sys.stdin.read(262145), timeout=CALL_TIMEOUT)
    else:
        raise ValueError("Action not supported by this accessible element")
    if not success:
        raise ValueError("Accessible element rejected the action")
    return {"ok": True}


if __name__ == "__main__":
    try:
        print(json.dumps(main(), ensure_ascii=True))
    except (ValueError, dbus.DBusException) as error:
        sys.exit(str(error))
