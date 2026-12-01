// Every view the mod draws, by the `props.app` a layout block or an overlay names: the layout's mod has them all, a
// package's (scripts/packages.mjs writes this file for it) only its own.

import Todo from "./todo.js";
import Inbox from "./inbox.js";
import Sidebar from "./sidebar.js";
import Palette from "./palette.js";
import Menu from "./menu.js";
import Kit from "./kit.js";
import Reader from "./reader.js";
import Code from "./code.js";
import PaneHeader from "./pane.js";
import Runbook from "./runbook.js";
import Meetings from "./meetings.js";
import Home from "./home.js";
import Status from "./status.js";
import Bell from "./bell.js";
import Activity from "./activity.js";
import AgentHead from "./agent-head.js";
import Queue from "./queue.js";
import Recap from "./recap.js";
import Show from "./show.js";
import Review from "./review.js";
import Files from "./files.js";
import Git from "./git.js";
import Monitor, { MonitorWindow } from "./monitor.js";
import Routines from "./routines.js";
import Mail from "./mail.js";
import Chat from "./chat.js";
import ChatTop from "./chat-top.js";
import SidePeek from "./side-peek.js";
import PanelPeek from "./panel-peek.js";
import Needs from "./needs.js";
import Start from "./start.js";
import Settings from "./doctor.js";
import Usage from "./usage.js";
import Web from "./web.js";
import Goto from "./goto.js";
import Search from "./search.js";
import Update from "./update.js";

export const VIEWS = { code: Code, reader: Reader, inbox: Inbox, monitor: Monitor, "monitor-window": MonitorWindow, routines: Routines, mail: Mail, show: Show, review: Review, files: Files, changes: Git, recap: Recap, home: Home, status: Status, bell: Bell, activity: Activity, "agent-head": AgentHead, queue: Queue, runbook: Runbook, meetings: Meetings, todo: Todo, sidebar: Sidebar, palette: Palette, menu: Menu, kit: Kit, pane: PaneHeader, update: Update, chat: Chat, "chat-top": ChatTop, "side-peek": SidePeek, "panel-peek": PanelPeek, needs: Needs, settings: Settings, diagnostics: Settings, usage: Usage, start: Start, web: Web, goto: Goto, search: Search };
