// The views this mod draws, by `props.app`: written by scripts/packages.mjs from app/mods/cockpit/views.js.

import Review from "./review.js";
import Code from "./code.js";
import Files from "./files.js";
import Status from "./status.js";
import Menu from "./menu.js";
import Update from "./update.js";
import Settings from "./doctor.js";
import Usage from "./usage.js";
import Start from "./start.js";
import Goto from "./goto.js";

export const VIEWS = { "review": Review, "code": Code, "files": Files, "status": Status, "menu": Menu, "update": Update, "settings": Settings, "diagnostics": Settings, "usage": Usage, "start": Start, "goto": Goto };
