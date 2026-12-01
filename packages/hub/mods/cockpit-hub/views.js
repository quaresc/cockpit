// The views this mod draws, by `props.app`: written by scripts/packages.mjs from app/mods/cockpit/views.js.

import Inbox from "./inbox.js";
import Monitor, { MonitorWindow } from "./monitor.js";
import Runbook from "./runbook.js";
import Routines from "./routines.js";
import Todo from "./todo.js";
import Mail from "./mail.js";
import Meetings from "./meetings.js";

export const VIEWS = { "inbox": Inbox, "monitor": Monitor, "runbook": Runbook, "routines": Routines, "todo": Todo, "mail": Mail, "meetings": Meetings };
