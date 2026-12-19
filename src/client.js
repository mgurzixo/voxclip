#!/usr/bin/env gjs
/*
 * voxclip client — sends one command to the resident app's unix socket.
 * Usage: voxclip [toggle|show|hide]   (default: toggle)
 * Bind it to a Cinnamon custom shortcut: `voxclip toggle`
 * GPL-3.0-or-later.
 */

const { Gio, GLib } = imports.gi;
const System = imports.system;

const cmd = ARGV[0] || 'toggle';
if (!['toggle', 'show', 'hide', 'clear', 'about', 'version'].includes(cmd)) {
  printerr(`voxclip: unknown command '${cmd}' (expected toggle|show|hide|clear|about|version)\n`);
  System.exit(2);
}

const sockPath = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'voxclip.sock']);
let conn;
try {
  const addr = Gio.UnixSocketAddress.new(sockPath);
  const client = new Gio.SocketClient();
  conn = client.connect(addr, null);
} catch (e) {
  printerr(`voxclip: cannot reach the resident app at ${sockPath} — is it running? (${e.message})\n`);
  System.exit(1);
}
conn.get_output_stream().write_all(new TextEncoder().encode(cmd + '\n'), null);
if (cmd === 'version') { // the only command with a reply
  const b = conn.get_input_stream().read_bytes(64, null);
  print(b.get_size() ? new TextDecoder().decode(b.get_data()).trim() : '(no reply)');
}
conn.close(null);
