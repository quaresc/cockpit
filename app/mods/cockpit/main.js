// cockpit in the Herdr app: one mod, one view per place it shows (`props.app`), so the views share the hub client
// (hub.js) and the design kit (ui.js). A view is a class with init(props, cx), render(cx), and optionally
// command(name, cx, key) for keys.json's `cockpit.<command>` (`key` names a person's pick, person.js) and close(cx);
// add it to views.js. A copy in a package (mod.js names its view) draws the install panel while cockpit is missing.

import { View, div } from "gpui-kit";
import { props, nextCommand } from "herdr";
import { askAfterUpdate } from "./update.js";
import { enter, leave, front } from "./front.js";
import { unkey, testKeys } from "./person.js";
import { VIEWS } from "./views.js";
import { APP } from "./mod.js";
import Placeholder from "./placeholder.js";
import * as hub from "./hub.js";
import { tokens, installPanel } from "./ui.js";

export default class Cockpit extends View {
  init(p, cx) {
    const given = p ?? props() ?? {};
    const app = given.app ?? props()?.app ?? "";
    const Impl = VIEWS[app] ?? (APP && VIEWS[APP]) ?? Placeholder;
    this.view = new Impl(app);
    this.view.init(given, cx);
    // A popup the mod opens says so with `popup: true`; `overlay` is the id Herdr gives any copy it opens over the window.
    this.copy = { app, overlay: Boolean(given.popup || given.overlay), scoped: Boolean(given.scope), keys: Boolean(this.view.key), at: Date.now(), beat: Date.now() };
    enter(this.copy);
    // After an update, the window's first copy asks about what it brought, once.
    if (!this.copy.overlay) askAfterUpdate(cx);
    // A package's copy reads the install itself: its view would only wait on a hub that never comes.
    if (APP) cx.timer.every(5000, (cx) => this.readInstall(cx));
    if (APP) this.readInstall(cx);
    // A copy beats while it lives, so one a layout switch dropped without closing it stops counting as in front. The
    // same timer is the copy's only clock: its view's `tick(cx, now)` runs on it each second.
    cx.timer.every(1000, (cx) => {
      this.copy.beat = Date.now();
      try {
        this.view.tick?.(cx, this.copy.beat);
      } catch {}
    });
    cx.spawn(async (cx) => {
      for (;;) {
        // A menu, the palette or a click sends its command with a one-time key (person.js): the view gets it apart, and
        // a command without one only navigates.
        const { command, key } = unkey(await nextCommand());
        // `cockpit.key:<keystroke>` presses a key in the view in front, for tests driving the window from a shell, and
        // only in a sandbox started with COCKPIT_TEST_KEYS=1 in its own environment: elsewhere a key from outside
        // answers and confirms nothing. It is marked as pressed from outside, and the chat's digits ignore it.
        if (command.startsWith("key:")) {
          if (!this.view.key || !front().includes(this.copy) || !(await testKeys())) continue;
          const keystroke = command.slice(4);
          this.view.key({ keystroke, key: keystroke.split("-").pop(), modifiers: {}, injected: true }, cx);
          cx.notify();
        } else if (command.startsWith("chat:") && !front().includes(this.copy)) continue;
        else this.view.command?.(command, cx, key);
      }
    });
  }

  /** Whether this Herdr home has cockpit.json; a change redraws. */
  readInstall(cx) {
    cx.spawn(async (cx) => {
      const missing = await hub.install().then(() => false, (e) => hub.isNotInstalled(e));
      if (missing === this.notInstalled) return;
      this.notInstalled = missing;
      cx.notify();
    });
  }

  render(cx) {
    if (this.notInstalled) {
      const k = tokens();
      return div().size_full().bg(k.background).child(installPanel(k, { what: "mod" }));
    }
    return this.view.render(cx);
  }

  async close(cx) {
    leave(this.copy);
    await this.view.close?.(cx);
  }
}
