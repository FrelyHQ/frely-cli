/** Frely's reviewed app-scoped subset, independent of the upstream tool list and schema. */
type Field = { type: "string" | "number" | "integer"; values?: readonly string[]; min?: number; textLimit?: true; description?: string; default?: string };
type Tool = { required: readonly string[]; fields: Record<string, Field>; description: string };
const app = { type: "string", description: "App name or bundle identifier" } as const;
const string = { type: "string" } as const;
const number = { type: "number" } as const;
const positiveInteger = { type: "integer", min: 1 } as const;

const reviewed: Record<string, Tool> = {
  list_apps: { required: [], fields: {}, description: "List apps that are available to the computer tool." },
  list_windows: {
    required: ["app"], fields: { app },
    description: "List the named app's windows with their window_id, without launching, activating or raising it. Call this first, then pass a window_id to get_app_state so reading and acting stay in the background and do not steal focus.",
  },
  get_app_state: {
    required: ["app"], fields: { app, window_id: { type: "integer", min: 1, description: "Window from list_windows; read and act on it without activating or raising it" }, max_tree_depth: positiveInteger, max_tree_nodes: positiveInteger, text_limit: { type: "integer", textLimit: true, min: 1 } },
    description: "Read the accessibility tree and screenshot of the named app. Prefer passing window_id from list_windows: that reads in the background without activating the app. Without window_id, a missing or uncapturable window may be recovered by activating the app, which steals focus.",
  },
  click: {
    required: ["app"], fields: { app, element_index: string, x: number, y: number, click_count: positiveInteger,
      mouse_button: { type: "string", values: ["left", "right", "middle"] },
      click_method: { type: "string", values: ["auto", "accessibility", "app_post", "sky_click"], description: "Defaults to sky_click for coordinate clicks and auto for element clicks; sky_click/accessibility/app_post stay in the background, auto may fall back within the app" } },
    description: "Click an accessibility element or a point in the named app's screenshot, without global pointer fallback and without stealing focus by default (coordinate clicks default to sky_click). Pass click_method auto explicitly for the previous fallback behaviour.",
  },
  perform_secondary_action: {
    required: ["app", "element_index", "action"], fields: { app, element_index: string, action: string },
    description: "Perform a secondary accessibility action on an element of the named app.",
  },
  scroll: {
    required: ["app", "element_index", "direction"], fields: { app, element_index: string, direction: { type: "string", values: ["up", "down", "left", "right"] }, pages: number },
    description: "Scroll an accessibility element of the named app.",
  },
  drag: {
    required: ["app", "from_x", "from_y", "to_x", "to_y"], fields: { app, from_x: number, from_y: number, to_x: number, to_y: number },
    description: "Drag between points in the named app's screenshot.",
  },
  type_text: {
    required: ["app", "text"], fields: { app, text: string, key_method: { type: "string", values: ["auto", "sky_key"], default: "sky_key", description: "Defaults to sky_key: background delivery to the current target window without changing foreground focus; requires a prior get_app_state. Pass auto for the previous behaviour." } },
    description: "Type literal text in the named app, in the background by default (key_method sky_key after get_app_state, ideally window_id-bound).",
  },
  press_key: {
    required: ["app", "key"], fields: { app, key: string, key_method: { type: "string", values: ["auto", "sky_key"], default: "sky_key", description: "Defaults to sky_key: background delivery to the current target window without changing foreground focus; requires a prior get_app_state. Pass auto for the previous behaviour." } },
    description: "Press a key combination in the named app, in the background by default (key_method sky_key after get_app_state, ideally window_id-bound).",
  },
  set_value: {
    required: ["app", "element_index", "value"], fields: { app, element_index: string, value: string },
    description: "Set an accessibility element's value in the named app.",
  },
};

export function computerToolContract(name: string) {
  if (!Object.hasOwn(reviewed, name)) return undefined;
  const tool = reviewed[name]!;
  const properties = Object.fromEntries(Object.entries(tool.fields).map(([key, field]) => [
    key, field.textLimit ? { anyOf: [{ type: "integer", minimum: 1 }, { type: "string", enum: ["max"] }] } : {
      type: field.type, ...(field.values ? { enum: [...field.values] } : {}), ...(field.min === undefined ? {} : { minimum: field.min }),
      ...(field.description ? { description: field.description } : {}), ...(field.default ? { default: field.default } : {}),
    },
  ]));
  return { name, description: tool.description + " Controls the user's real desktop on this device.", inputSchema: {
    type: "object" as const, properties, required: [...tool.required], additionalProperties: false,
  } };
}

export function checkedComputerArguments(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(reviewed, name) || !args || typeof args !== "object" || Array.isArray(args)) throw new Error("Invalid computer arguments.");
  const tool = reviewed[name]!;
  if (tool.required.some((key) => !Object.hasOwn(args, key))) throw new Error("A required app-scoped argument is missing.");
  const checked = Object.entries(args).map(([key, value]) => {
    if (!Object.hasOwn(tool.fields, key)) throw new Error("An argument is outside Frely's reviewed app-scoped computer contract.");
    const field = tool.fields[key]!;
    const valid = (field.textLimit && value === "max") || (field.type === "string"
      ? typeof value === "string" && (!field.values || field.values.includes(value))
      : typeof value === "number" && Number.isFinite(value) && (field.type !== "integer" || Number.isInteger(value))
        && (field.min === undefined || value >= field.min));
    if (!valid) throw new Error("An argument is invalid for the app-scoped computer tool.");
    return [key, value];
  });
  const out = Object.fromEntries(checked);
  // Background by default: keyboard goes through SkyLight unless the caller
  // explicitly asked for auto; coordinate clicks use sky_click (left button,
  // single/double click only upstream), element clicks keep auto's AX-first
  // in-app fallback. Explicit values are never rewritten.
  if ((name === "type_text" || name === "press_key") && out.key_method === undefined) out.key_method = "sky_key";
  if (name === "click" && out.click_method === undefined && out.element_index === undefined
    && typeof out.x === "number" && typeof out.y === "number"
    && (out.mouse_button === undefined || out.mouse_button === "left")
    && (out.click_count === undefined || (typeof out.click_count === "number" && out.click_count <= 2))) {
    out.click_method = "sky_click";
  }
  return out;
}
