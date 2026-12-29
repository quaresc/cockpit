// The views this mod draws, by `props.app`: written by scripts/packages.mjs from app/mods/cockpit/views.js.

import Inbox from "./inbox.js";
import Monitor, { MonitorWindow } from "./monitor.js";
import Runbook from "./runbook.js";
import Routines from "./routines.js";
import Todo from "./todo.js";
import Mail from "./mail.js";
import Meetings from "./meetings.js";
import Reader from "./reader.js";
import Menu from "./menu.js";
import Update from "./update.js";
import Start from "./start.js";

export const VIEWS = { "inbox": Inbox, "monitor": Monitor, "runbook": Runbook, "routines": Routines, "todo": Todo, "mail": Mail, "meetings": Meetings, "reader": Reader, "monitor-window": MonitorWindow, "menu": Menu, "update": Update, "start": Start };
