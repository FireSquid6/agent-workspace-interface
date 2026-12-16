import sys
from pathlib import Path

import gi

gi.require_version("Gtk", "4.0")
from gi.repository import Gtk

output = Path(sys.argv[1])
app = Gtk.Application(application_id="org.example.AdmAXProbe")


def show(application):
    window = Gtk.ApplicationWindow(application=application, title="ADM accessibility probe")
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
    entry = Gtk.Entry()
    entry.update_property([Gtk.AccessibleProperty.LABEL], ["Probe entry"])
    button = Gtk.Button(label="Commit probe")
    button.connect("clicked", lambda _button: output.write_text(entry.get_text(), encoding="utf-8"))
    box.append(entry)
    box.append(button)
    window.set_child(box)
    window.present()


app.connect("activate", show)
app.run([])
